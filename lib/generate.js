import { readFile, rename, unlink } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { uploadImage, uploadVideo, queuePrompt, waitForResult, downloadOutput, checkPromptAlive } from './comfyui.js';
import { SCAIL_ANCHOR_FRAMES } from './project.js';
import { log } from './term.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS  = join(__dirname, '../workflows');

// WAN2.1 requires (n-1) % 4 == 0. Round up to the next valid count.
function snapFrameCount(n) {
  if (n <= 1) return 1;
  const rem = (n - 1) % 4;
  return rem === 0 ? n : n + (4 - rem);
}

// The anchor is FIXED at the SCAIL-2 trained value. Per the node's own tooltip
// (comfy_extras/nodes_scail.py:165): "SCAIL-2 trained at 5 (81-frame chunks, 76-frame
// step)". With SCAIL_STEP_FRAMES (76) new frames this is exactly the trained window:
// 76 + 5 = 81, and (81-1) % 4 == 0.
// ⛔ Do NOT raise it. Raising the anchor to fight join snap (tried 16 on 2026-08-11)
// pushes it 3.2x out of distribution — the opposite of the fix. See ARTIFACT-FIX.md.
//
// Because the anchor is fixed, the window is newFrames + 5, and WAN needs (n-1) % 4 == 0
// — so newFrames must be a multiple of 4. 76 is. A SHORT tail (last segment of a clip, or
// a hand-split segment) is floored to the nearest multiple of 4: it drops at most 3 gen
// frames (~0.1s) off the very end rather than asking the driving video for frames past
// its EOF. Below one step of 4 there is no legal window, so 4 is the floor.
function snapExtendFrames(frameCount) {
  const floored = Math.floor(frameCount / 4) * 4;
  return floored >= 4 ? floored : 4;
}

// Read frame count from container metadata — fast, no frame decoding.
function probeVideoFrameCount(videoPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_frames',
      '-of', 'csv=p=0', videoPath,
    ]);
    let out = '';
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', () => {});
    proc.on('close', code => {
      const n = parseInt(out.trim(), 10);
      code === 0 && !isNaN(n) ? resolve(n) : reject(new Error(`ffprobe frame count failed for ${videoPath}`));
    });
  });
}

// Extract the last nFrames from a video using a known total frame count.
function ffmpegExtractTailFrames(inputPath, outputPath, totalFrames, nFrames) {
  return new Promise((resolve, reject) => {
    const startFrame = totalFrames - nFrames;
    const args = [
      '-y', '-i', inputPath,
      '-vf', `trim=start_frame=${startFrame},setpts=PTS-STARTPTS`,
      '-frames:v', String(nFrames),
      // Lossless: these frames are fed straight back into the model as conditioning,
      // so any quantisation here compounds once per hop. Size is irrelevant (temp file).
      '-c:v', 'libx264', '-qp', '0', '-preset', 'fast', '-an',
      outputPath,
    ];
    const proc = spawn('ffmpeg', args);
    proc.stderr.on('data', () => {});
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg tail extract failed (${code})`)));
  });
}

async function loadWorkflow(name) {
  return JSON.parse(await readFile(join(WORKFLOWS, name), 'utf8'));
}

// VHS_VideoCombine stores results under 'gifs', not 'videos'
function firstVideoOutput(outputs) {
  for (const nodeOutputs of Object.values(outputs)) {
    if (nodeOutputs.gifs?.length)   return nodeOutputs.gifs[0];
    if (nodeOutputs.videos?.length) return nodeOutputs.videos[0];
    // SaveVideo node (used by wan22 workflow) puts mp4 output under 'images' with animated=true
    if (nodeOutputs.images?.length) {
      const vid = nodeOutputs.images.find(i => /\.(mp4|webm|mov)$/i.test(i.filename));
      if (vid) return vid;
    }
  }
  throw new Error('No video output found in ComfyUI result');
}

function resolveMegapixels(megapixels) {
  const n = parseFloat(megapixels);
  return isNaN(n) ? 0.5 : n;
}

// Source-video adherence presets — the SCAIL pose driver's strength + release point.
// Higher = tighter motion/pose tracking but more face leakage/distortion. pose_start
// stays 0. (pose_strength range 0–10, useful ~0.5–1.0; pose_end is a 0–1 step fraction —
// dropping it below 1 releases the face in late denoising steps, which fixes distortion.)
const POSE_PRESETS = {
  strong:   { pose_strength: 0.99, pose_end: 1.0 },   // tightest motion, most face leakage
  balanced: { pose_strength: 0.80, pose_end: 0.70 },  // default — releases the face late (fixes distortion)
  weak:     { pose_strength: 0.60, pose_end: 0.50 },  // identity-preserving, looser motion
};
function resolvePose(sourceAdherence) {
  return POSE_PRESETS[sourceAdherence] ?? POSE_PRESETS.balanced;
}

function buildBase(wf, { imageFilename, videoFilename, fps, frameCount, startFrame, prompt, seed, prefix, replacementMode, megapixels, sourceAdherence }) {
  const w = structuredClone(wf);
  const pose = resolvePose(sourceAdherence);
  w['58'].inputs.image                           = imageFilename;
  w['113'].inputs.video                          = videoFilename;
  w['135'].inputs.value                          = fps;
  w['137'].inputs.text                           = prompt;
  w['139'].inputs.seed                           = seed;
  w['140'].inputs.value                          = snapFrameCount(frameCount);
  w['141'].inputs.value                          = startFrame;
  w['49'].inputs.filename_prefix                 = prefix;
  w['138:101'].inputs.replacement_mode           = replacementMode;
  w['138:101'].inputs.pose_strength              = pose.pose_strength;
  w['138:101'].inputs.pose_start                 = 0;
  w['138:101'].inputs.pose_end                   = pose.pose_end;
  w['138:107'].inputs.replacement_mode           = replacementMode;
  w['138:102'].inputs['resize_type.megapixels']  = resolveMegapixels(megapixels);
  return w;
}

function buildExtend(wf, { imageFilename, videoFilename, fps, frameCount, startFrame, prompt, seed, prefix, prevVideoFile, condFrames, replacementMode, megapixels, sourceAdherence }) {
  const w = structuredClone(wf);
  const pose = resolvePose(sourceAdherence);
  w['211'].inputs.image                          = imageFilename;
  w['210'].inputs.video                          = videoFilename;
  w['201'].inputs.value                          = fps;
  w['202'].inputs.text                           = prompt;
  w['208'].inputs.seed                           = seed;
  // frameCount is already a multiple of 4 (snapExtendFrames), so frameCount + 5 is a valid
  // 4n+1 window — no snap needed. After generation the 5 prepended anchor frames are
  // trimmed, leaving exactly frameCount new frames.
  w['228'].inputs.value                          = frameCount + condFrames;
  // Load source condFrames earlier so conditioning frames align with source motion,
  // and new content begins exactly at the segment boundary after trim.
  w['229'].inputs.value                          = Math.max(0, startFrame - condFrames);
  w['225'].inputs.file                           = prevVideoFile;
  w['207'].inputs.filename_prefix                = prefix;
  w['209:101'].inputs.previous_frame_count       = condFrames;
  w['209:101'].inputs.replacement_mode           = replacementMode;
  w['209:101'].inputs.pose_strength              = pose.pose_strength;
  w['209:101'].inputs.pose_start                 = 0;
  w['209:101'].inputs.pose_end                   = pose.pose_end;
  w['209:107'].inputs.replacement_mode           = replacementMode;
  w['209:102'].inputs['resize_type.megapixels']  = resolveMegapixels(megapixels);
  return w;
}

function ffmpegExtract(inputPath, outputPath, startSec, durSec) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-ss', String(startSec), '-t', String(durSec),
      '-i', inputPath,
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-an',
      outputPath,
    ];
    const proc = spawn('ffmpeg', args);
    proc.stderr.on('data', () => {});
    proc.on('close', code => code === 0 ? resolve(outputPath) : reject(new Error(`ffmpeg extract failed (${code})`)));
  });
}

function ffmpegConcat(segPaths, outputPath) {
  return new Promise((resolve, reject) => {
    // Build filter: seg0 as-is, seg1+ trim first 5 frames
    const filterParts = segPaths.map((_, i) =>
      i === 0
        ? `[${i}:v]setpts=PTS-STARTPTS[v${i}]`
        : `[${i}:v]trim=start_frame=5,setpts=PTS-STARTPTS[v${i}]`
    );
    const concatIn  = segPaths.map((_, i) => `[v${i}]`).join('');
    const filter    = [
      ...filterParts,
      `${concatIn}concat=n=${segPaths.length}:v=1:a=0[out]`,
    ].join(';');

    const inputs = segPaths.flatMap(p => ['-i', p]);
    const args   = [
      '-y', ...inputs,
      '-filter_complex', filter,
      '-map', '[out]',
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast',
      outputPath,
    ];

    const proc = spawn('ffmpeg', args);
    proc.on('close', code => code === 0 ? resolve(outputPath) : reject(new Error(`ffmpeg concat failed (${code})`)));
  });
}

// Trim the first N frames from a video using an exact frame-accurate filter.
function ffmpegTrimFrames(inputPath, outputPath, skipFrames) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-i', inputPath,
      '-vf', `trim=start_frame=${skipFrames},setpts=PTS-STARTPTS`,
      // Lossless: this stored segment is the source for the NEXT hop's conditioning
      // tail, so a crf re-encode here is a generational loss paid on every join.
      '-c:v', 'libx264', '-qp', '0', '-preset', 'fast', '-an',
      outputPath,
    ];
    const proc = spawn('ffmpeg', args);
    proc.stderr.on('data', () => {});
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg trim failed (${code})`)));
  });
}

/**
 * Generate a single segment and return paths for the next segment to use.
 *
 * @param {object} opts
 * @param {number}  opts.segmentIndex        - 0 = base workflow, 1+ = extend workflow
 * @param {string}  opts.motionVideoPath     - local path to motion reference video
 * @param {string}  opts.referenceImagePath  - local path to reference image for this segment
 * @param {number}  opts.genFps
 * @param {number}  opts.frameCount          - gen frames for this segment
 * @param {number}  opts.startFrame          - start frame in motion video
 * @param {string}  opts.prompt
 * @param {number}  opts.seed
 * @param {string}  opts.outputPath          - full local path for the output .mp4
 * @param {string}  opts.jobPrefix           - ComfyUI filename prefix
 * @param {string}  [opts.prevOutputLocalPath] - local path to previous segment output (extend only)
 * @param {function} [opts.onProgress]
 * @returns {Promise<{ outputPath: string, prevOutputLocalPath: string }>}
 */
export async function generateSegment({
  segmentIndex,
  useBaseWorkflow    = false,
  motionVideoPath,
  referenceImagePath,
  genFps,
  frameCount,
  startFrame,
  clipFps            = 30,
  prompt             = '',
  seed               = Math.floor(Math.random() * 2 ** 32),
  mode               = 'subject-replacement',
  outputPath,
  jobPrefix,
  prevOutputLocalPath = null,
  megapixels          = 0.5,
  sourceAdherence     = 'balanced',
  existingPromptId   = null,
  onProgress         = () => {},
  onQueued           = () => {},
}) {
  // ── Mock mode: extract source segment instead of running ComfyUI ──
  if (process.env.MOCK_GENERATE === 'true') {
    const { mkdir } = await import('fs/promises');
    const { dirname } = await import('path');
    await mkdir(dirname(outputPath), { recursive: true });
    onProgress(0, 1, 'extracting');
    const startSec = startFrame / clipFps;
    const durSec   = frameCount / genFps;
    await ffmpegExtract(motionVideoPath, outputPath, startSec, durSec);
    onProgress(1, 1, 'done');
    return { outputPath, comfyInputFilename: `mock-${outputPath.split('/').pop()}` };
  }

  const [baseWF, extendWF] = await Promise.all([
    loadWorkflow('scail-base-motion.api.json'),
    loadWorkflow('scail-extended-motion.api.json'),
  ]);

  onProgress(0, 1, 'uploading');
  const [videoFilename, imageFilename] = await Promise.all([
    uploadVideo(motionVideoPath),
    uploadImage(referenceImagePath),
  ]);

  onProgress(0, 1, 'generating');

  const replacementMode = mode === 'subject-replacement';
  let workflow;
  const isBase = segmentIndex === 0 || useBaseWorkflow;
  if (isBase) {
    workflow = buildBase(baseWF, {
      imageFilename, videoFilename, fps: genFps,
      frameCount, startFrame, prompt, seed, prefix: jobPrefix, replacementMode, megapixels, sourceAdherence,
    });
  } else {
    if (!prevOutputLocalPath) throw new Error('prevOutputLocalPath required for extend segment');
    const condFrames    = SCAIL_ANCHOR_FRAMES;
    const genFrameCount = snapExtendFrames(frameCount);
    if (genFrameCount !== frameCount) {
      log(`[generate] extend segment ${segmentIndex + 1}: short tail ${frameCount}f → ${genFrameCount}f (anchor fixed at ${condFrames}, window ${genFrameCount + condFrames})`);
    }
    const condTailPath = outputPath + '.condtail.mp4';
    const totalPrevFrames = await probeVideoFrameCount(prevOutputLocalPath);
    await ffmpegExtractTailFrames(prevOutputLocalPath, condTailPath, totalPrevFrames, condFrames);
    const condVideoFilename = await uploadVideo(condTailPath);
    await unlink(condTailPath);
    workflow = buildExtend(extendWF, {
      imageFilename, videoFilename, fps: genFps,
      frameCount: genFrameCount, startFrame, prompt, seed, prefix: jobPrefix,
      prevVideoFile: condVideoFilename, condFrames, replacementMode, megapixels, sourceAdherence,
    });
  }

  let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
  if (promptId) {
    log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (server restart recovery)`);
  } else {
    promptId = await queuePrompt(workflow);
    await onQueued(promptId, workflow);
  }
  const outputs  = await waitForResult(promptId);
  const vid      = firstVideoOutput(outputs);

  await downloadOutput(vid.filename, vid.subfolder, outputPath);

  if (!isBase) {
    // Trim the prepended anchor frames, leaving exactly the step's new frames.
    const trimmedPath = outputPath + '.trimtmp.mp4';
    await ffmpegTrimFrames(outputPath, trimmedPath, SCAIL_ANCHOR_FRAMES);
    await unlink(outputPath);
    await rename(trimmedPath, outputPath);
  }

  onProgress(1, 1, 'done');
  // Return the local output path so the next extend segment can extract its conditioning tail.
  return { outputPath, prevOutputLocalPath: outputPath };
}

// WAN is a video model: at frameCount=1 it has no temporal context and produces
// a degraded frame even when the full generation is good. So the probe renders a
// SHORT clip and extracts a mid frame. 5 is the smallest WAN-legal count that adds
// temporal context ((5-1)%4==0 → 2 latent frames vs 1), keeping the probe near its
// original ~20-30s. Bump PROBE_FRAMES if 5 still looks off.
const PROBE_FRAMES = Number(process.env.PROBE_FRAMES) || 5;

/**
 * Probe: run the base SCAIL workflow for a short clip to eyeball the identity
 * insertion ("did SCAIL land?") quickly, without touching segmentation.
 *
 * Reuses the exact base workflow so the probe renders the identical insertion path
 * as production (a separate image workflow could drift and mispredict), at the same
 * megapixels the real generation uses. Renders PROBE_FRAMES frames and extracts the
 * middle one as a PNG.
 */
export async function generateProbe({
  motionVideoPath,
  referenceImagePath,
  genFps,
  startFrame        = 0,
  clipFps           = 30,
  prompt            = '',
  seed              = Math.floor(Math.random() * 2 ** 32),
  mode              = 'subject-replacement',
  megapixels        = 0.5,
  sourceAdherence   = 'balanced',
  outputPath,        // .png
  jobPrefix,
  existingPromptId  = null,
  onQueued          = () => {},
  onProgress        = () => {},
}) {
  // ── Mock mode: pull a source frame instead of running ComfyUI ──
  if (process.env.MOCK_GENERATE === 'true') {
    const { mkdir } = await import('fs/promises');
    await mkdir(dirname(outputPath), { recursive: true });
    onProgress(0, 1, 'extracting');
    const srcFrame = Math.max(0, Math.round(startFrame / genFps * clipFps));
    await ffmpegExtractFrame(motionVideoPath, outputPath, srcFrame);
    onProgress(1, 1, 'done');
    return { outputPath };
  }

  const baseWF = await loadWorkflow('scail-base-motion.api.json');

  onProgress(0, 1, 'uploading');
  const [videoFilename, imageFilename] = await Promise.all([
    uploadVideo(motionVideoPath),
    uploadImage(referenceImagePath),
  ]);

  onProgress(0, 1, 'generating');
  const replacementMode = mode === 'subject-replacement';
  const workflow = buildBase(baseWF, {
    imageFilename, videoFilename, fps: genFps,
    frameCount: PROBE_FRAMES, startFrame, prompt, seed,
    prefix: jobPrefix, replacementMode, megapixels, sourceAdherence,
  });

  let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
  if (promptId) {
    log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (probe recovery)`);
  } else {
    promptId = await queuePrompt(workflow);
    await onQueued(promptId, workflow);
  }
  const outputs = await waitForResult(promptId);
  const vid     = firstVideoOutput(outputs);

  // Download the short probe clip, then extract the middle frame (representative
  // of real generation quality, unlike frame 0 which is closest to the conditioning).
  const tmpVid = outputPath.replace(/\.png$/i, '') + '.probe.mp4';
  await downloadOutput(vid.filename, vid.subfolder, tmpVid);
  await ffmpegExtractFrame(tmpVid, outputPath, Math.floor(PROBE_FRAMES / 2));
  await unlink(tmpVid).catch(() => {});

  onProgress(1, 1, 'done');
  return { outputPath };
}

// ── Qwen image edit ────────────────────────────────────────────

function firstImageOutput(outputs) {
  for (const nodeOutputs of Object.values(outputs)) {
    if (nodeOutputs.images?.length) return nodeOutputs.images[0];
  }
  throw new Error('No image output found in ComfyUI result');
}

function ffmpegExtractFrame(videoPath, outputPng, frameIndex) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-i', videoPath,
      '-vf', `select='eq(n\\,${frameIndex})'`,
      '-frames:v', '1',
      '-vsync', '0',
      outputPng,
    ];
    const proc = spawn('ffmpeg', args);
    proc.stderr.on('data', () => {});
    proc.on('close', code => code === 0 ? resolve(outputPng) : reject(new Error(`ffmpeg frame extract failed (${code})`)));
  });
}

function buildQwenRegular(wf, { frameFilename, supportFilename, prompt, prefix }) {
  const w = structuredClone(wf);
  w['41'].inputs.image           = frameFilename;
  w['172'].inputs.image          = supportFilename;
  w['170:149'].inputs.prompt     = prompt;
  w['9'].inputs.filename_prefix  = prefix;
  return w;
}

function buildQwenNsfw(wf, { frameFilename, prompt, prefix }) {
  const w = structuredClone(wf);
  w['16'].inputs.image           = frameFilename;
  w['1'].inputs.string_b         = prompt;
  w['6'].inputs.filename_prefix  = prefix;
  return w;
}

export async function generateEsrgan2x({ inputVideoPath, outputPath, existingPromptId = null, onQueued = () => {} }) {
  const wf = await loadWorkflow('real-esrgan-2x-upscale-video.api.json');
  const w = structuredClone(wf);
  const videoFilename = await uploadVideo(inputVideoPath);
  w['2'].inputs.file = videoFilename;
  w['7'].inputs.filename_prefix = `motion-studio/esrgan-${Date.now()}`;
  let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
  if (promptId) {
    log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (server restart recovery)`);
  } else {
    promptId = await queuePrompt(w);
    await onQueued(promptId, w);
  }
  const outputs = await waitForResult(promptId);
  const vid = firstVideoOutput(outputs);
  await downloadOutput(vid.filename, vid.subfolder, outputPath);
  return outputPath;
}

// ── SeedVR2.5 1440p upscale (ByteDance) ────────────────────────
// STUB: wired for the queue/UI plumbing but the workflow + node IDs are not yet
// finalised. Drop the exported API JSON at workflows/seedvr2-1440-upscale.api.json,
// then set SEEDVR_NODES below to the correct node ids once imported.
const SEEDVR_NODES = {
  loadVideo:      null,   // TODO: node id of the LoadVideo (input) node
  filenamePrefix: null,   // TODO: node id of the VHS_VideoCombine (output) node, or null to skip
};

// SeedVR OOMs above ~53 frames per pass (49/53 tested safe, 81 can fail). Segments
// longer than this are auto-split into balanced sub-chunks, upscaled, then concatenated.
// Override via env if a bigger cap proves stable on your box.
const SEEDVR_MAX_FRAMES = Number(process.env.SEEDVR_MAX_FRAMES) || 49;

// Count exact decoded frames (accurate for short clips; instant at ≤100 frames).
function ffprobeFrameCount(inputPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-count_frames', '-show_entries', 'stream=nb_read_frames',
      '-of', 'default=nokey=1:noprint_wrappers=1', inputPath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', d => (out += d));
    proc.on('close', code => {
      const n = parseInt(out.trim(), 10);
      if (code === 0 && Number.isFinite(n)) resolve(n);
      else reject(new Error(`ffprobe frame count failed (${code})`));
    });
    proc.on('error', reject);
  });
}

// Frame-accurate extract of [startFrame, endFrame) into its own clip (fps preserved).
function ffmpegExtractFrameRange(inputPath, outputPath, startFrame, endFrame) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-i', inputPath,
      '-vf', `trim=start_frame=${startFrame}:end_frame=${endFrame},setpts=PTS-STARTPTS`,
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-an',
      outputPath,
    ];
    const proc = spawn('ffmpeg', args);
    proc.stderr.on('data', () => {});
    proc.on('close', code => code === 0 ? resolve(outputPath) : reject(new Error(`ffmpeg frame-range extract failed (${code})`)));
  });
}

// Plain video concat, no frame trimming (unlike ffmpegConcat which drops the first 5).
function ffmpegConcatPlain(segPaths, outputPath) {
  return new Promise((resolve, reject) => {
    const filterParts = segPaths.map((_, i) => `[${i}:v]setpts=PTS-STARTPTS[v${i}]`);
    const concatIn    = segPaths.map((_, i) => `[v${i}]`).join('');
    const filter      = [...filterParts, `${concatIn}concat=n=${segPaths.length}:v=1:a=0[out]`].join(';');
    const inputs = segPaths.flatMap(p => ['-i', p]);
    const args   = ['-y', ...inputs, '-filter_complex', filter, '-map', '[out]', '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', outputPath];
    const proc = spawn('ffmpeg', args);
    proc.stderr.on('data', () => {});
    proc.on('close', code => code === 0 ? resolve(outputPath) : reject(new Error(`ffmpeg concat failed (${code})`)));
  });
}

// One SeedVR pass over a single ≤SEEDVR_MAX_FRAMES clip.
async function seedvrUpscalePass(inputVideoPath, outputPath, { existingPromptId = null, onQueued = () => {} } = {}) {
  const wf = await loadWorkflow('seedvr2-1440-upscale.api.json');
  const w  = structuredClone(wf);
  const videoFilename = await uploadVideo(inputVideoPath);

  if (!SEEDVR_NODES.loadVideo || !w[SEEDVR_NODES.loadVideo]) {
    throw new Error('SeedVR workflow not yet configured — set SEEDVR_NODES.loadVideo in lib/generate.js after importing seedvr2-1440-upscale.api.json');
  }
  w[SEEDVR_NODES.loadVideo].inputs.file = videoFilename;
  if (SEEDVR_NODES.filenamePrefix && w[SEEDVR_NODES.filenamePrefix]) {
    w[SEEDVR_NODES.filenamePrefix].inputs.filename_prefix = `motion-studio/seedvr-${Date.now()}`;
  }

  let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
  if (promptId) {
    log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (server restart recovery)`);
  } else {
    promptId = await queuePrompt(w);
    await onQueued(promptId, w);
  }
  const outputs = await waitForResult(promptId);
  const vid = firstVideoOutput(outputs);
  await downloadOutput(vid.filename, vid.subfolder, outputPath);
  return outputPath;
}

export async function generateSeedVR1440({ inputVideoPath, outputPath, existingPromptId = null, onQueued = () => {} }) {
  const totalFrames = await ffprobeFrameCount(inputVideoPath);

  // Fits in a single pass — upscale directly (restart-recovery works here).
  if (totalFrames <= SEEDVR_MAX_FRAMES) {
    return seedvrUpscalePass(inputVideoPath, outputPath, { existingPromptId, onQueued });
  }

  // Too long: split into the fewest balanced chunks each ≤ cap, upscale, concat.
  const nChunks = Math.ceil(totalFrames / SEEDVR_MAX_FRAMES);
  const per     = Math.ceil(totalFrames / nChunks);
  log(`[generate] SeedVR: ${totalFrames} frames > ${SEEDVR_MAX_FRAMES} cap — splitting into ${nChunks} chunks of ~${per}`);

  const tmpDir    = dirname(outputPath);
  const stamp     = Date.now();
  const chunkIns  = [];
  const chunkOuts = [];
  try {
    for (let i = 0; i < nChunks; i++) {
      const start = i * per;
      const end   = Math.min(totalFrames, start + per); // exclusive
      if (start >= end) break;
      const chunkIn  = join(tmpDir, `_sv_${stamp}_in${i}.mp4`);
      const chunkOut = join(tmpDir, `_sv_${stamp}_out${i}.mp4`);
      await ffmpegExtractFrameRange(inputVideoPath, chunkIn, start, end);
      chunkIns.push(chunkIn);
      // Only surface the first chunk's promptId to the queue (restart recovery restarts the batch).
      await seedvrUpscalePass(chunkIn, chunkOut, { existingPromptId: null, onQueued: i === 0 ? onQueued : () => {} });
      chunkOuts.push(chunkOut);
    }
    await ffmpegConcatPlain(chunkOuts, outputPath);
    return outputPath;
  } finally {
    for (const p of [...chunkIns, ...chunkOuts]) await unlink(p).catch(() => {});
  }
}

// RIFE loads every frame into VRAM at once with no internal chunking, so it OOMs
// on long / high-res video. We cap total load as frames × per-frame megapixels;
// under the cap the whole clip RIFEs in ONE pass (zero seams — the ideal). Over it,
// we balance-split into the fewest chunks that each fit, RIFE them, and concat.
// Splitting the merged clip into a few large chunks yields far fewer boundary
// "micro-snaps" than RIFE-ing each short generation segment individually.
const RIFE_MAX_MPFRAMES = Number(process.env.RIFE_MAX_MPFRAMES) || 400;

// width×height of the first video stream, in pixels.
function ffprobeResolution(inputPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', inputPath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', d => (out += d));
    proc.on('close', code => {
      const [w, h] = out.trim().split('x').map(n => parseInt(n, 10));
      code === 0 && w && h ? resolve({ w, h }) : reject(new Error(`ffprobe resolution failed for ${inputPath}`));
    });
    proc.on('error', reject);
  });
}

// One RIFE pass over a single clip that already fits VRAM.
async function rife2xPass(inputVideoPath, outputPath, { existingPromptId = null, onQueued = () => {}, multiplier = 2 } = {}) {
  const wf = await loadWorkflow('interpolate-frames-rife2x.api.json');
  const w = structuredClone(wf);
  w['2'].inputs.multiplier = multiplier;
  w['7'].inputs.expression = `a * ${multiplier}`;
  const videoFilename = await uploadVideo(inputVideoPath);
  w['6'].inputs.file = videoFilename;
  let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
  if (promptId) {
    log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (rife recovery)`);
  } else {
    promptId = await queuePrompt(w);
    await onQueued(promptId, w);
  }
  const outputs = await waitForResult(promptId);
  const vid = firstVideoOutput(outputs);
  await downloadOutput(vid.filename, vid.subfolder, outputPath);
  return outputPath;
}

export async function generateRife2x({ inputVideoPath, outputPath, existingPromptId = null, onQueued = () => {}, multiplier = 2 }) {
  const [frames, res] = await Promise.all([
    ffprobeFrameCount(inputVideoPath).catch(() => 0),
    ffprobeResolution(inputVideoPath).catch(() => ({ w: 0, h: 0 })),
  ]);
  const mpPerFrame = (res.w * res.h) / 1e6;
  const load       = frames * mpPerFrame;

  // Fits in one pass — RIFE directly (zero seams; restart-recovery works here).
  if (!load || load <= RIFE_MAX_MPFRAMES) {
    return rife2xPass(inputVideoPath, outputPath, { existingPromptId, onQueued, multiplier });
  }

  // Too heavy: balance-split into the fewest chunks that each fit under the cap.
  const nChunks = Math.ceil(load / RIFE_MAX_MPFRAMES);
  const per     = Math.ceil(frames / nChunks);
  log(`[generate] RIFE: ${frames}f × ${mpPerFrame.toFixed(2)}MP = ${load.toFixed(0)} MP·frames > ${RIFE_MAX_MPFRAMES} — splitting into ${nChunks} chunks of ~${per}`);

  const tmpDir    = dirname(outputPath);
  const stamp     = Date.now();
  const chunkIns  = [];
  const chunkOuts = [];
  try {
    for (let i = 0; i < nChunks; i++) {
      const start = i * per;
      const end   = Math.min(frames, start + per); // exclusive
      if (start >= end) break;
      const chunkIn  = join(tmpDir, `_rife_${stamp}_in${i}.mp4`);
      const chunkOut = join(tmpDir, `_rife_${stamp}_out${i}.mp4`);
      await ffmpegExtractFrameRange(inputVideoPath, chunkIn, start, end);
      chunkIns.push(chunkIn);
      // Only surface the first chunk's promptId (a restart restarts the batch).
      await rife2xPass(chunkIn, chunkOut, { existingPromptId: null, onQueued: i === 0 ? onQueued : () => {}, multiplier });
      chunkOuts.push(chunkOut);
    }
    await ffmpegConcatPlain(chunkOuts, outputPath);
    return outputPath;
  } finally {
    for (const p of [...chunkIns, ...chunkOuts]) await unlink(p).catch(() => {});
  }
}

function buildWan22(wf, { imageFilename, prompt, durationSec }) {
  const w    = structuredClone(wf);
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  w['97'].inputs.image       = imageFilename;
  w['129:93'].inputs.text    = prompt;
  w['129:161'].inputs.value  = durationSec;
  w['108'].inputs.filename_prefix = `motion-studio/${date}/wan22_${Date.now()}`;
  return w;
}

export async function generateWan22({
  firstFrameImagePath,
  prompt       = '',
  durationSec  = 3,
  outputPath,
  existingPromptId = null,
  onQueued     = () => {},
}) {
  const wf            = await loadWorkflow('wan-22-image2video.api.json');
  const imageFilename = await uploadImage(firstFrameImagePath);
  const workflow      = buildWan22(wf, { imageFilename, prompt, durationSec });

  let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
  if (promptId) {
    log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (server restart recovery)`);
  } else {
    promptId = await queuePrompt(workflow);
    await onQueued(promptId, workflow);
  }
  const outputs = await waitForResult(promptId);
  const vid     = firstVideoOutput(outputs);
  await downloadOutput(vid.filename, vid.subfolder, outputPath);
  return outputPath;
}

// ── Qwen image edit ────────────────────────────────────────────

export async function generateQwenEdit({ videoPath, frameIndex, prompt, supportImagePath, nsfw, outputPath, prefix, existingPromptId = null, onQueued = () => {} }) {
  const tmpFrame = join(dirname(outputPath), `_frame_${Date.now()}.png`);
  try {
    await ffmpegExtractFrame(videoPath, tmpFrame, frameIndex);
    const frameFilename = await uploadImage(tmpFrame);

    let workflow;
    if (nsfw) {
      const wf = await loadWorkflow('qwen-image-edit-nsfw.api.json');
      workflow = buildQwenNsfw(wf, { frameFilename, prompt: prompt || '', prefix });
    } else {
      const wf = await loadWorkflow('qwen-image-edit.api.json');
      const supportFilename = supportImagePath ? await uploadImage(supportImagePath) : frameFilename;
      workflow = buildQwenRegular(wf, { frameFilename, supportFilename, prompt: prompt || '', prefix });
    }

    let promptId = existingPromptId && await checkPromptAlive(existingPromptId) ? existingPromptId : null;
    if (promptId) {
      log(`[generate] re-attaching to existing ComfyUI prompt ${promptId} (server restart recovery)`);
    } else {
      promptId = await queuePrompt(workflow);
      await onQueued(promptId, workflow);
    }
    const outputs  = await waitForResult(promptId);
    const img      = firstImageOutput(outputs);
    await downloadOutput(img.filename, img.subfolder, outputPath);
    return outputPath;
  } finally {
    unlink(tmpFrame).catch(() => {});
  }
}
