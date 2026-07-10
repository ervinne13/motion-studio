import { readFile, writeFile, rename, mkdir, readdir } from 'fs/promises';
import { join } from 'path';
import { generateSegment, generateProbe, generateQwenEdit, generateRife2x, generateEsrgan2x, generateWan22, generateSeedVR1440 } from './generate.js';
import { loadProject, saveProject, projectDir, withProjectLock } from './project.js';
import { concatVideos, concatVideosWithXFade, mixAudio } from './video.js';
import { dirname } from 'path';
import { log, inlineLog } from './term.js';

const DATA_DIR  = process.env.DATA_DIR    || './data';
const COMFYUI   = process.env.COMFYUI_SERVER || 'http://127.0.0.1:8188';
const QUEUE_DIR = join(DATA_DIR, 'queue');
const POLL_MS   = 5000;

let _pollTimer       = null;
let _processingJobId = null;
let _queuePaused     = false;
let _tickLock        = false; // prevents concurrent tick() calls during awaits
let _tickEpoch       = 0;    // incremented by watchdog to invalidate a stuck tick's lock
const _listeners     = new Map(); // jobId → Set<(job) => void>
const _globalListeners = new Set(); // fires for every job update

// ── Queue file mutex ───────────────────────────────────────────
// Serialises all read-modify-write operations on queue log files.
// Without this, concurrent enqueue + patchJob writes lose each other's data.
let _queueLockChain = Promise.resolve();
function withQueueLock(fn) {
  const next = _queueLockChain.then(fn);
  // Swallow errors so a failed fn doesn't break the chain for subsequent callers
  _queueLockChain = next.catch(() => {});
  return next;
}

// ── File helpers ───────────────────────────────────────────────

function todayFile() {
  return join(QUEUE_DIR, `${new Date().toISOString().slice(0, 10)}.json`);
}

async function readLogFile(filePath) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); }
  catch { return []; }
}

async function writeLogFile(filePath, jobs) {
  await mkdir(QUEUE_DIR, { recursive: true });
  const tmp = join(QUEUE_DIR, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(tmp, JSON.stringify(jobs, null, 2));
  await rename(tmp, filePath);
}

// Returns [filePath, jobs] pairs, newest first, across all log files
async function allLogFiles() {
  try {
    const files = (await readdir(QUEUE_DIR))
      .filter(f => f.endsWith('.json') && !f.startsWith('.'))
      .sort()
      .reverse();
    const pairs = [];
    for (const f of files) {
      const fp   = join(QUEUE_DIR, f);
      const jobs = await readLogFile(fp);
      pairs.push([fp, jobs]);
    }
    return pairs;
  } catch {
    return [];
  }
}

async function findJob(jobId) {
  for (const [fp, jobs] of await allLogFiles()) {
    const hit = jobs.find(j => j.id === jobId);
    if (hit) return { job: hit, filePath: fp, jobs };
  }
  return null;
}

async function patchJob(jobId, updates) {
  let notifyJob = null;
  await withQueueLock(async () => {
    const found = await findJob(jobId);
    if (!found) return;
    const { filePath, jobs } = found;
    const idx = jobs.findIndex(j => j.id === jobId);
    Object.assign(jobs[idx], updates);
    await writeLogFile(filePath, jobs);
    notifyJob = jobs[idx];
  });
  if (!notifyJob) return null;
  for (const cb of (_listeners.get(jobId) ?? [])) cb(notifyJob);
  for (const cb of _globalListeners) cb(notifyJob);
  return notifyJob;
}

// ── Eligibility check ──────────────────────────────────────────

// Returns the next pending job that is ready to run (dependency resolved),
// cascading failure on blocked jobs whose dependency failed.
// rife-2x jobs are always prioritised — they cut to the front of the queue.
async function nextEligible() {
  // Scan oldest-first so we drain in creation order
  const pairs = (await allLogFiles()).reverse(); // oldest first
  let firstEligible = null;
  for (const [fp, jobs] of pairs) {
    for (const job of jobs) {
      if (job.status !== 'pending' && job.status !== 'waiting') continue;

      let ready = false;
      if (!job.dependsOn) {
        ready = true;
      } else {
        const depFound = await findJob(job.dependsOn);
        const dep = depFound?.job;
        if (!dep || dep.status === 'failed') {
          await patchJob(job.id, {
            status: 'failed',
            completedAt: new Date().toISOString(),
            error: 'Dependency failed',
          });
          continue;
        }
        if (dep.status === 'cancelled') continue;
        if (dep.status === 'done') ready = true;
      }

      if (ready) {
        // rife-2x jobs are quick — always run them next regardless of queue order
        if (job.params?.jobType === 'rife-2x') return job;
        if (!firstEligible) firstEligible = job;
      }
    }
  }
  return firstEligible;
}

// ── ComfyUI availability ───────────────────────────────────────

async function checkComfyUI() {
  if (process.env.MOCK_GENERATE === 'true') return { free: true, running: 0, pending: 0, runningPromptIds: [] };
  try {
    const res  = await fetch(`${COMFYUI}/queue`, { signal: AbortSignal.timeout(4000) });
    const data = await res.json();
    const running = data.queue_running.length;
    const pending = data.queue_pending.length;
    // queue_running entries are [number, promptId, workflow, ...]
    const runningPromptIds = (data.queue_running ?? []).map(e => e[1]).filter(Boolean);
    return { free: running === 0 && pending === 0, running, pending, runningPromptIds };
  } catch (err) {
    return { free: false, running: -1, pending: -1, runningPromptIds: [], error: err.message };
  }
}

// If ComfyUI is running a prompt that belongs to one of our reset jobs, interrupt it.
async function maybeInterruptZombie(runningPromptIds) {
  if (!runningPromptIds.length) return;
  for (const [, jobs] of await allLogFiles()) {
    for (const job of jobs) {
      if (!job.comfyPromptId) continue;
      if (!runningPromptIds.includes(job.comfyPromptId)) continue;
      // Only interrupt if we no longer consider this job as running (it got reset on restart)
      if (!['pending', 'waiting', 'failed', 'cancelled'].includes(job.status)) continue;
      log(`[queue] zombie detected: ComfyUI running our old prompt ${job.comfyPromptId} (job ${job.id}, status=${job.status}) — interrupting`);
      try {
        await fetch(`${COMFYUI}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(4000) });
        log(`[queue] zombie interrupted`);
      } catch (err) {
        log(`[queue] zombie interrupt failed: ${err.message}`);
      }
      return; // one interrupt is enough
    }
  }
}

// ── Queue-idle retry ───────────────────────────────────────────

// After a failed job is retried, reset any downstream jobs that only failed due to dependency.
async function resetDependencyFailed(parentIds) {
  const next = new Set();
  for (const [fp, jobs] of await allLogFiles()) {
    let changed = false;
    for (const job of jobs) {
      if (job.status !== 'failed' || job.error !== 'Dependency failed') continue;
      if (!parentIds.has(job.dependsOn)) continue;
      Object.assign(job, { status: 'pending', startedAt: null, completedAt: null, error: null, progress: null, comfyPromptId: null });
      next.add(job.id);
      changed = true;
    }
    if (changed) await writeLogFile(fp, jobs);
  }
  if (next.size > 0) await resetDependencyFailed(next);
}

// Called when the queue goes idle. Resets failed jobs that opted into retry.
// Only touches jobs created with retryOnFailure=true; never touches old unrelated failures.
async function maybeScheduleRetries() {
  const MAX_RETRIES = 3;
  const RETRY_WINDOW_MS = 48 * 60 * 60 * 1000; // only retry jobs queued within last 48h
  const cutoff = Date.now() - RETRY_WINDOW_MS;
  let anyReset = false;
  const retriedIds = new Set();

  for (const [fp, jobs] of await allLogFiles()) {
    let changed = false;
    for (const job of jobs) {
      if (job.status !== 'failed') continue;
      if (!job.params?.retryOnFailure) continue;
      if (job.error === 'Dependency failed') continue; // handled via parent
      if (new Date(job.queuedAt).getTime() < cutoff) continue; // never touch old history
      const retryCount = job.retryCount ?? 0;
      if (retryCount >= MAX_RETRIES) continue;
      Object.assign(job, { status: 'pending', startedAt: null, completedAt: null, error: null, progress: null, comfyPromptId: null, retryCount: retryCount + 1 });
      retriedIds.add(job.id);
      changed = true;
      anyReset = true;
      log(`[queue] retry ${job.retryCount}/${MAX_RETRIES} scheduled for job ${job.id}`);
    }
    if (changed) await writeLogFile(fp, jobs);
  }

  if (retriedIds.size > 0) await resetDependencyFailed(retriedIds);
  return anyReset;
}

// ── Poller ─────────────────────────────────────────────────────

let _waitCheckCount = 0;

async function tick() {
  if (_processingJobId) return;
  if (_queuePaused) return;
  if (_tickLock) return;
  _tickLock = true;
  const myEpoch = ++_tickEpoch;
  try {
    await _tickBody();
  } finally {
    // Only release the lock if the watchdog hasn't already stolen it (epoch mismatch)
    if (_tickEpoch === myEpoch) _tickLock = false;
  }
}

async function _tickBody() {

  const job = await nextEligible();
  if (!job) {
    if (_waitCheckCount > 0) log('');  // flush any inline line
    _waitCheckCount = 0;
    const anyRetried = await maybeScheduleRetries();
    if (anyRetried) {
      log('[queue] retried failed jobs, restarting poller');
      setTimeout(tick, 1000);
      return;
    }
    log('[queue] no eligible jobs, stopping poller');
    stopPoller();
    return;
  }

  const { free, running, pending, runningPromptIds, error } = await checkComfyUI();
  if (!free) {
    _waitCheckCount++;
    const detail = error
      ? `unreachable (${error})`
      : `ComfyUI busy — running=${running} pending=${pending}`;
    inlineLog(`[queue] waiting for seg ${job.params?.segmentIndex} · check #${_waitCheckCount} · ${detail}`);
    // Mark as 'waiting' only on first discovery (avoid repeated disk writes)
    if (job.status === 'pending') {
      await patchJob(job.id, { status: 'waiting' });
    }
    return;
  }

  if (_waitCheckCount > 0) {
    log(`[queue] ComfyUI free after ${_waitCheckCount} check(s)`);
    _waitCheckCount = 0;
  }

  _processingJobId = job.id;
  await patchJob(job.id, { status: 'running', startedAt: new Date().toISOString() });
  log(`[queue] starting ${job.params?.jobType ?? 'segment'} job (${job.id})`);

  // Watchdog: if ComfyUI goes idle while job is still "running" after 45 min, self-heal.
  // NOTE: if SeedVR 1440p is re-enabled, bump this — chunked upscale runs ~13 min per
  // ≤49-frame pass (several passes/segment) and can exceed 45 min.
  const WATCHDOG_MS   = 45 * 60 * 1000;
  const WATCHDOG_INTERVAL = 60 * 1000;
  const watchdogStart = Date.now();
  const watchdog = setInterval(async () => {
    if (_processingJobId !== job.id) { clearInterval(watchdog); return; }
    if (Date.now() - watchdogStart < WATCHDOG_MS) return;
    try {
      const res  = await fetch(`${COMFYUI}/queue`);
      const data = await res.json();
      const queueRunning = (data.queue_running ?? []).length;
      const queuePending = (data.queue_pending ?? []).length;
      if (queueRunning === 0 && queuePending === 0) {
        log(`[queue] watchdog: ComfyUI idle but job ${job.id} still running — marking failed and releasing`);
        clearInterval(watchdog);
        const cur = await findJob(job.id);
        if (cur?.job?.status === 'running') {
          await patchJob(job.id, {
            status: 'failed',
            completedAt: new Date().toISOString(),
            error: 'ComfyUI went idle — job timed out (watchdog)',
            progress: null,
          });
        }
        _processingJobId = null;
        // Steal the tick lock: bump epoch so the old stuck tick's finally won't re-acquire it,
        // then release immediately so the next tick() can proceed.
        _tickEpoch++;
        _tickLock = false;
        setTimeout(tick, 300);
      }
    } catch { /* ComfyUI unreachable — leave to normal timeout */ }
  }, WATCHDOG_INTERVAL);

  try {
    let result;
    const onQueued = async (promptId, workflow) => {
      log(`[queue] job ${job.id} submitted to ComfyUI as prompt ${promptId}`);
      await patchJob(job.id, { comfyPromptId: promptId, comfyWorkflow: workflow ?? null });
    };

    if (job.params?.jobType === 'qwen-edit') {
      result = await generateQwenEdit({ ...job.params, onQueued, existingPromptId: job.comfyPromptId ?? null });
    } else if (job.params?.jobType === 'probe') {
      result = await generateProbe({
        ...job.params,
        existingPromptId: job.comfyPromptId ?? null,
        onQueued,
        onProgress: async (done, total, phase) => {
          await patchJob(job.id, { progress: { done, total, phase } });
        },
      });
    } else if (job.params?.jobType === 'rife-2x' || job.params?.jobType === 'rife-segment') {
      result = await generateRife2x({
        inputVideoPath:   job.params.inputPath,
        outputPath:       job.params.outputPath,
        existingPromptId: job.comfyPromptId ?? null,
        onQueued,
        multiplier:       job.params.rifeMultiplier ?? 2,
      });
    } else if (job.params?.jobType === 'esrgan-2x') {
      result = await generateEsrgan2x({
        inputVideoPath:   job.params.inputPath,
        outputPath:       job.params.outputPath,
        existingPromptId: job.comfyPromptId ?? null,
        onQueued,
      });
    } else if (job.params?.jobType === 'seedvr-1440') {
      result = await generateSeedVR1440({
        inputVideoPath:   job.params.inputPath,
        outputPath:       job.params.outputPath,
        existingPromptId: job.comfyPromptId ?? null,
        onQueued,
      });
    } else if (job.params?.jobType === 'wan22-i2v') {
      result = await generateWan22({
        firstFrameImagePath: job.params.firstFrameImagePath,
        prompt:              job.params.prompt ?? '',
        durationSec:         job.params.durationSec ?? 3,
        outputPath:          job.params.outputPath,
        existingPromptId:    job.comfyPromptId ?? null,
        onQueued,
      });
    } else if (job.params?.jobType === 'auto-render') {
      const { projectId, includeAudio, fadeTransition, rifeMultiplier } = job.params;
      const project = await loadProject(projectId);
      const genDir  = join(projectDir(projectId), 'generated');
      const { stat, rename: fsRename, unlink: fsUnlink } = await import('fs/promises');

      const genSegs = project.segments.filter(s => s.generatedVideo && s.selected !== false);
      if (!genSegs.length) throw new Error('No generated segments to render');

      // Resolve the best per-segment source, then MERGE first and RIFE the merged clip.
      // generateRife2x runs one pass when the merged clip fits VRAM (zero seams) and
      // auto-chunks only when it must — far fewer boundary "micro-snaps" than RIFE-ing
      // each short generation segment. Upscaled variants: ESRGAN → _2x, SeedVR → _1440.
      const rifeOn = rifeMultiplier > 0;
      const exists = p => stat(p).then(() => true).catch(() => false);

      const inputs = [];
      for (const seg of genSegs) {
        const orig       = join(genDir, seg.generatedVideo);
        const esrganPath = orig.replace(/\.mp4$/i, '_2x.mp4');
        const seedvrPath = orig.replace(/\.mp4$/i, '_1440.mp4');
        const rifePath   = orig.replace(/\.mp4$/i, '_rife.mp4');
        const esrganRife = orig.replace(/\.mp4$/i, '_2x_rife.mp4');
        const seedvrRife = orig.replace(/\.mp4$/i, '_1440_rife.mp4');

        let chosen = orig;
        if (!rifeOn) {
          // 1x-fps render: prefer any already-RIFE'd/upscaled variant, else the base.
          for (const p of [seedvrRife, esrganRife, rifePath, seedvrPath, esrganPath]) {
            if (await exists(p)) { chosen = p; break; }
          }
        } else {
          // 2x-fps render: feed the best UPSCALED (non-RIFE'd) variant into the merge;
          // RIFE happens once on the merged clip below.
          if      (await exists(seedvrPath)) chosen = seedvrPath;
          else if (await exists(esrganPath)) chosen = esrganPath;
        }
        inputs.push(chosen);
      }

      const stamp      = Date.now();
      const concatPath = join(genDir, `export_${stamp}_concat.mp4`);
      if (fadeTransition && inputs.length > 1) {
        await concatVideosWithXFade(inputs, concatPath, 0.5);
      } else {
        await concatVideos(inputs, concatPath);
      }

      // Interpolate the merged clip (chunk-safe inside generateRife2x) when 2x-fps asked.
      let videoPath = concatPath;
      if (rifeOn) {
        const rifedPath = join(genDir, `export_${stamp}_rifed.mp4`);
        await generateRife2x({ inputVideoPath: concatPath, outputPath: rifedPath, multiplier: rifeMultiplier });
        await fsUnlink(concatPath).catch(() => {});
        videoPath = rifedPath;
      }

      // 2x-fps output carries the _{mult}x suffix so it matches the filename the
      // UI/downloads previously expected from the rife-2x job.
      const outFile = `export_${stamp}${rifeOn ? `_${rifeMultiplier}x` : ''}.mp4`;
      const outPath = join(genDir, outFile);

      if (includeAudio && project.sourceClips?.length) {
        const firstSeg   = genSegs[0];
        const srcClip    = project.sourceClips.find(c => c.id === firstSeg.sourceClipId) ?? project.sourceClips[0];
        const clipFps    = srcClip.fps || project.fps || 30;
        const audioStart = (firstSeg.startFrame ?? 0) / clipFps;
        const audioSrc   = join(projectDir(projectId), 'uploads', srcClip.filename);
        await mixAudio(videoPath, audioSrc, outPath, audioStart);
        await fsUnlink(videoPath).catch(() => {});
      } else {
        await fsRename(videoPath, outPath);
      }

      // Keep the mobile/desktop preview in sync (the old rife-2x done-handler did this copy).
      if (rifeOn) {
        const { copyFile } = await import('fs/promises');
        await copyFile(outPath, join(genDir, 'preview_2x.mp4'))
          .catch(e => log(`[queue] preview_2x copy failed: ${e.message}`));
      }

      await withProjectLock(projectId, async () => {
        const p = await loadProject(projectId);
        p.finalRender = { filename: outFile, createdAt: new Date().toISOString() };
        await saveProject(p);
      }).catch(e => log(`[queue] finalRender save failed: ${e.message}`));
      result = { outputPath: outPath, outputFile: outFile };
    } else {
      // Resolve prevOutputLocalPath from dependency result; fall back to params for mid-stream batches.
      let prevOutputLocalPath = job.params.prevOutputLocalPath ?? null;
      if (job.dependsOn) {
        const depFound = await findJob(job.dependsOn);
        prevOutputLocalPath = depFound?.job?.result?.prevOutputLocalPath ?? prevOutputLocalPath;
        log(`[queue] job ${job.id} depends on ${job.dependsOn}, prevOutputLocalPath=${prevOutputLocalPath}`);
      }

      result = await generateSegment({
        ...job.params,
        prevOutputLocalPath,
        onQueued,
        existingPromptId: job.comfyPromptId ?? null,
        onProgress: async (done, total, phase) => {
          log(`[queue] job ${job.id} progress: ${phase} (${done}/${total})`);
          await patchJob(job.id, { progress: { done, total, phase } });
        },
      });
    }

    // Don't overwrite if job was cancelled while running
    const current = await findJob(job.id);
    if (current?.job?.status === 'cancelled') {
      log(`[queue] job ${job.id} was cancelled, ignoring result`);
    } else {
      const outputPath = result?.outputPath ?? result;
      log(`[queue] job ${job.id} done, output=${outputPath}`);
      if (job.params?.jobType === 'rife-2x' && outputPath) {
        const { copyFile } = await import('fs/promises');
        await copyFile(outputPath, join(dirname(outputPath), 'preview_2x.mp4'))
          .catch(e => log(`[queue] preview_2x copy failed: ${e.message}`));
        if (job.params?.isAutoRender && job.params?.projectId && job.params?.outputFile) {
          await withProjectLock(job.params.projectId, async () => {
            const p = await loadProject(job.params.projectId);
            p.finalRender = { filename: job.params.outputFile, createdAt: new Date().toISOString() };
            await saveProject(p);
          }).catch(e => log(`[queue] finalRender save failed: ${e.message}`));
          log(`[queue] finalRender saved for project ${job.params.projectId}: ${job.params.outputFile}`);
        }
      }
      await patchJob(job.id, {
        status: 'done',
        completedAt: new Date().toISOString(),
        result: typeof result === 'string' ? { outputPath: result } : result,
        progress: null,
      });
    }
  } catch (err) {
    const current = await findJob(job.id);
    if (!['cancelled', 'done', 'failed'].includes(current?.job?.status)) {
      const isTransient = /timed out|fetch failed|ECONNREFUSED|ECONNRESET|network|restarted.*prompt lost/i.test(err.message);
      const autoRetries = job.params?._autoRetries ?? 0;
      if (isTransient && autoRetries < 3) {
        log(`[queue] job ${job.id} transient failure (${err.message}), auto-retry ${autoRetries + 1}/3`);
        await patchJob(job.id, {
          status: 'pending',
          startedAt: null,
          progress: null,
          error: null,
          params: { ...job.params, _autoRetries: autoRetries + 1 },
        });
      } else {
        log(`[queue] job ${job.id} failed: ${err.message}`);
        await patchJob(job.id, {
          status: 'failed',
          completedAt: new Date().toISOString(),
          error: err.message,
          progress: null,
        });
      }
    }
  } finally {
    clearInterval(watchdog);
    if (_processingJobId === job.id) _processingJobId = null;
    setTimeout(tick, 300);
  }
}

function startPoller() {
  if (_pollTimer) return;
  tick();
  _pollTimer = setInterval(tick, POLL_MS);
}

function stopPoller() {
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
}

// ── Public API ─────────────────────────────────────────────────

export async function enqueue(params, dependsOn = null) {
  const job = {
    id:          `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    dependsOn,
    status:      'pending',
    queuedAt:    new Date().toISOString(),
    startedAt:   null,
    completedAt: null,
    progress:    null,
    params,
    result:      null,
    error:       null,
  };
  await withQueueLock(async () => {
    const filePath = todayFile();
    const jobs = await readLogFile(filePath);
    jobs.push(job);
    await writeLogFile(filePath, jobs);
  });
  startPoller();
  return job;
}

export async function getJob(jobId) {
  const found = await findJob(jobId);
  return found?.job ?? null;
}

export async function cancelJob(jobId) {
  const found = await findJob(jobId);
  if (!found) return null;
  const { job } = found;
  if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
  log(`[queue] cancelling job ${jobId} (was ${job.status})`);
  return patchJob(jobId, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
    progress: null,
  });
}

export async function cancelProjectPending(projectId) {
  // Collect ids first (without holding lock), then cancel via patchJob so SSE fires per job.
  const toCancel = [];
  for (const [, jobs] of await allLogFiles()) {
    for (const job of jobs) {
      if (job.params?.projectId !== projectId) continue;
      if (job.status === 'pending' || job.status === 'waiting') toCancel.push(job.id);
    }
  }
  for (const id of toCancel) {
    await cancelJob(id);
    log(`[queue] cancel-project: cancelled job ${id}`);
  }
  return toCancel.length;
}

export async function cancelAllPending() {
  let count = 0;
  await withQueueLock(async () => {
    const pairs = await allLogFiles();
    for (const [fp, jobs] of pairs) {
      let dirty = false;
      for (const job of jobs) {
        if (job.status === 'pending' || job.status === 'waiting') {
          job.status = 'cancelled';
          job.completedAt = new Date().toISOString();
          job.progress = null;
          dirty = true;
          count++;
          log(`[queue] cancel-all-pending: cancelled job ${job.id}`);
        }
      }
      if (dirty) await writeLogFile(fp, jobs);
    }
  });
  return count;
}

// Forcibly clears _processingJobId so the queue can move on without waiting
// for an in-flight waitForResult to resolve. Safe: tick()'s finally block
// will set _processingJobId = null again (no-op) and re-schedule tick().
export function forceRelease(jobId) {
  if (_processingJobId !== jobId) return false;
  log(`[queue] force-releasing stuck job ${jobId}`);
  _processingJobId = null;
  setTimeout(tick, 300);
  return true;
}

// Returns today's jobs plus any non-terminal jobs from previous days (carry-over),
// falling back to the most recent non-empty file when today has nothing at all.
export async function getTodayJobs() {
  const todayPath = todayFile();
  const today = await readLogFile(todayPath);

  // Collect pending/waiting/running jobs from previous days so they stay visible after midnight
  const carryOver = [];
  for (const [fp, jobs] of await allLogFiles()) {
    if (fp === todayPath) continue;
    carryOver.push(...jobs.filter(j => ['pending', 'waiting', 'running', 'paused'].includes(j.status)));
  }

  if (today.length > 0 || carryOver.length > 0) return [...carryOver, ...today];

  // Fallback: nothing today and no active carry-over — show most recent historical file
  for (const [, jobs] of await allLogFiles()) {
    if (jobs.length > 0) return jobs;
  }
  return [];
}

// Returns all done jobs across all log files (for startup sync across midnight)
export async function getAllDoneJobs() {
  const results = [];
  for (const [, jobs] of await allLogFiles()) {
    results.push(...jobs.filter(j => j.status === 'done'));
  }
  return results;
}

// Returns all jobs (any status) for a specific project, across all log files
export async function getJobsForProject(projectId) {
  const results = [];
  for (const [, jobs] of await allLogFiles()) {
    results.push(...jobs.filter(j => j.params?.projectId === projectId));
  }
  return results;
}

export function isQueuePaused() { return _queuePaused; }

async function _patchAllByStatus(fromStatuses, toStatus) {
  const changed = [];
  await withQueueLock(async () => {
    for (const [fp, jobs] of await allLogFiles()) {
      let dirty = false;
      for (const job of jobs) {
        if (!fromStatuses.includes(job.status)) continue;
        job.status = toStatus;
        dirty = true;
        changed.push(job);
      }
      if (dirty) await writeLogFile(fp, jobs);
    }
  });
  for (const job of changed) {
    for (const cb of (_listeners.get(job.id) ?? [])) cb(job);
    for (const cb of _globalListeners) cb(job);
  }
  return changed;
}

export async function pauseAllJobs() {
  _queuePaused = true;
  stopPoller();
  log('[queue] queue paused');
  return _patchAllByStatus(['pending', 'waiting'], 'paused');
}

export async function resumeAllJobs() {
  _queuePaused = false;
  log('[queue] queue resumed');
  const changed = await _patchAllByStatus(['paused'], 'pending');
  if (changed.length > 0) startPoller();
  return changed;
}

// ── Per-project pause ──────────────────────────────────────────
// Pauses only one project's jobs (pending/waiting → paused) WITHOUT touching the
// global _queuePaused flag, so the poller keeps running and other projects proceed.
async function _patchProjectByStatus(projectId, fromStatuses, toStatus) {
  const changed = [];
  await withQueueLock(async () => {
    for (const [fp, jobs] of await allLogFiles()) {
      let dirty = false;
      for (const job of jobs) {
        if (job.params?.projectId !== projectId) continue;
        if (!fromStatuses.includes(job.status)) continue;
        job.status = toStatus;
        dirty = true;
        changed.push(job);
      }
      if (dirty) await writeLogFile(fp, jobs);
    }
  });
  for (const job of changed) {
    for (const cb of (_listeners.get(job.id) ?? [])) cb(job);
    for (const cb of _globalListeners) cb(job);
  }
  return changed;
}

export async function pauseProject(projectId) {
  const changed = await _patchProjectByStatus(projectId, ['pending', 'waiting'], 'paused');
  log(`[queue] paused project ${projectId} (${changed.length} jobs); other projects keep running`);
  return changed;
}

export async function resumeProject(projectId) {
  const changed = await _patchProjectByStatus(projectId, ['paused'], 'pending');
  if (changed.length > 0) startPoller();
  log(`[queue] resumed project ${projectId} (${changed.length} jobs)`);
  return changed;
}

export async function isProjectPaused(projectId) {
  for (const [, jobs] of await allLogFiles()) {
    for (const job of jobs) {
      if (job.params?.projectId === projectId && job.status === 'paused') return true;
    }
  }
  return false;
}

export function subscribeAll(callback) {
  _globalListeners.add(callback);
  return () => _globalListeners.delete(callback);
}

export function subscribeJob(jobId, callback) {
  if (!_listeners.has(jobId)) _listeners.set(jobId, new Set());
  _listeners.get(jobId).add(callback);
  return () => _listeners.get(jobId)?.delete(callback);
}

export async function resumeOnStartup() {
  // Reset any jobs left in "running" state from a previous crashed server.
  // Leave "paused" jobs paused, but do NOT globally pause the queue — pause is now
  // per-project, so paused jobs in one project must not stall the others.
  await withQueueLock(async () => {
    const pairs = await allLogFiles();
    let resetCount = 0;
    for (const [fp, jobs] of pairs) {
      let dirty = false;
      for (const job of jobs) {
        if (job.status === 'paused') continue;
        if (job.status === 'running' || job.status === 'waiting') {
          log(`[queue] startup: resetting orphaned ${job.status} job ${job.id} → pending`);
          job.status = 'pending';
          job.startedAt = null;
          job.progress = null;
          dirty = true;
          resetCount++;
        }
      }
      if (dirty) await writeLogFile(fp, jobs);
    }
    if (resetCount > 0) log(`[queue] startup: reset ${resetCount} orphaned job(s)`);
  });

  // One-time zombie check: if ComfyUI is still running a prompt from a reset job, interrupt it.
  try {
    const { runningPromptIds, running } = await checkComfyUI();
    if (running > 0) await maybeInterruptZombie(runningPromptIds);
  } catch { /* non-fatal */ }

  const job = await nextEligible();
  if (job) {
    log(`[queue] startup: found pending job ${job.id}, starting poller`);
    startPoller();
  } else {
    log('[queue] startup: no pending jobs');
  }
}
