import { readFile, writeFile, rename, mkdir } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';

// Per-project mutex: serialises concurrent load→modify→save sequences
const _locks = new Map();
export async function withProjectLock(id, fn) {
  const prev = _locks.get(id) ?? Promise.resolve();
  let release;
  _locks.set(id, new Promise(r => { release = r; }));
  try { await prev; return await fn(); }
  finally { release(); }
}

function dataDir() {
  return process.env.DATA_DIR || './data';
}

export function projectDir(id)  { return join(dataDir(), 'projects', id); }
export function uploadsDir(id)  { return join(projectDir(id), 'uploads'); }
export function thumbsDir(id)   { return join(projectDir(id), 'thumbs'); }
function projectFile(id)        { return join(projectDir(id), 'project.json'); }

// ── SCAIL-2 trained regime — FIXED, not user-configurable ──────────────────────
// comfy_extras/nodes_scail.py:165: "SCAIL-2 trained at 5 (81-frame chunks, 76-frame
// step)". Running outside this regime is what produced the artifacts we chased for
// weeks (see ARTIFACT-FIX.md): 61+8=69 and later 29+8=37 windows were both off-model.
// A base segment IS one full window; every extend segment re-generates the 5-frame
// anchor and adds 76 new frames, so the window is 76+5=81 again.
export const SCAIL_WINDOW_FRAMES = 81;  // full generated window (= base segment length)
export const SCAIL_STEP_FRAMES   = 76;  // new frames contributed by an extend segment
export const SCAIL_ANCHOR_FRAMES = 5;   // conditioning frames carried across each join

// Segment boundaries follow the trained regime: the first segment of a clip is one
// full 81-frame window, every segment after it steps 76. Gen frames are converted to
// source frames via the clip's own fps. The last segment gets whatever remains — it
// may be shorter than a step, which generateSegment handles.
export function computeSegments(clipId, totalFrames, clipFps, genFps) {
  const toSrcFrames = genFrames => Math.max(1, Math.round(genFrames / genFps * clipFps));
  const firstSpan   = toSrcFrames(SCAIL_WINDOW_FRAMES);
  const stepSpan    = toSrcFrames(SCAIL_STEP_FRAMES);

  const segments = [];
  for (let start = 0; start < totalFrames; ) {
    const span = segments.length === 0 ? firstSpan : stepSpan;
    segments.push({
      id:             `seg-${randomUUID().slice(0, 8)}`,
      sourceClipId:   clipId,
      startFrame:     start,
      frameCount:     Math.min(span, totalFrames - start),
      referenceImage: null,
      prompt:         null,
      generatedVideo: null,
      visible:        true,
      selected:       true,
    });
    start += span;
  }

  // A tail shorter than the 4-frame minimum window has no legal generation of its own —
  // it would have to round UP and read past the driving clip's EOF. Absorb it into the
  // previous segment instead; generateSegment floors that back to a legal step, so the
  // render ends up to 3 gen frames (~0.1s) short of the source rather than broken.
  const minTailSrc = toSrcFrames(4);
  if (segments.length > 1 && segments[segments.length - 1].frameCount < minTailSrc) {
    const tail = segments.pop();
    segments[segments.length - 1].frameCount += tail.frameCount;
  }
  return segments;
}

// Effective generation fps. With useSourceFps, use the clip's own fps. Otherwise
// use the target genFps but capped at the source fps — we never UPSCALE fps (a
// 24fps source stays 24, not bumped to the 30 target), only match or downscale.
export function effectiveGenFps(project, clipFps) {
  const src = clipFps || 24;
  if (project?.useSourceFps) return src;
  return Math.min(project?.genFps || 30, src);
}

export async function createProject() {
  const id = randomUUID().slice(0, 8);
  await mkdir(uploadsDir(id), { recursive: true });
  await mkdir(thumbsDir(id),  { recursive: true });

  const project = {
    id,
    name: 'untitled',
    createdAt: new Date().toISOString(),
    mode: 'subject-replacement',
    fps: 24,
    aspectRatio: '9:16',
    defaultPrompt: '',
    defaultSeed: -1,
    genFps: 30,
    genFramesPerSegment: SCAIL_STEP_FRAMES,  // recorded for reference only — no longer configurable
    useSourceFps: false,
    megapixels: '720p',
    sourceAdherence: 'balanced',
    projectReferenceImage: null,
    sourceClips: [],
    assets: [],
    segments: [],
    generatedAssets: [],
    frameEdits: {},
  };

  await writeFile(projectFile(id), JSON.stringify(project, null, 2));
  return project;
}

export async function loadProject(id) {
  const raw     = await readFile(projectFile(id), 'utf8');
  const project = JSON.parse(raw);
  // Migration: populate generatedAssets from existing segment.generatedVideo values
  if (!project.generatedAssets) project.generatedAssets = [];
  for (const seg of (project.segments || [])) {
    if (seg.generatedVideo) {
      const already = project.generatedAssets.some(a => a.filename === seg.generatedVideo);
      if (!already) {
        const idx = project.segments.indexOf(seg);
        project.generatedAssets.push({
          id:           `ga-${randomUUID().slice(0, 8)}`,
          filename:     seg.generatedVideo,
          segId:        seg.id,
          segmentIndex: idx,
          version:      0,
          createdAt:    new Date().toISOString(),
        });
      }
    }
  }
  return project;
}

export async function saveProject(project) {
  if (!project.createdAt) project.createdAt = new Date().toISOString();
  project.updatedAt = new Date().toISOString();
  const dest = projectFile(project.id);
  const tmp  = dest + `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
  await writeFile(tmp, JSON.stringify(project, null, 2));
  await rename(tmp, dest);
}
