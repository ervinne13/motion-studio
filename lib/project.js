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

// Default gen frames per segment. Short on purpose: WAN artifacts (smearing,
// identity drift) accumulate with segment length, so we trade more segments for
// cleaner ones. Must satisfy WAN2.1's (n-1) % 4 == 0 — 29 = 4×7+1.
export const DEFAULT_GEN_FRAMES = 29;

// Segment boundaries are derived from gen-frame settings.
// Source frames per segment = genFramesPerSegment / genFps * clipFps
export function computeSegments(clipId, totalFrames, clipFps, genFps, genFramesPerSegment) {
  const segSec      = genFramesPerSegment / genFps;
  const segSrcFrames = Math.round(segSec * clipFps);
  const count       = Math.ceil(totalFrames / segSrcFrames);
  return Array.from({ length: count }, (_, i) => ({
    id:             `seg-${randomUUID().slice(0, 8)}`,
    sourceClipId:   clipId,
    startFrame:     i * segSrcFrames,
    frameCount:     Math.min(segSrcFrames, totalFrames - i * segSrcFrames),
    referenceImage: null,
    prompt:         null,
    generatedVideo: null,
    visible:        true,
    selected:       true,
  }));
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
    genFramesPerSegment: DEFAULT_GEN_FRAMES,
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
