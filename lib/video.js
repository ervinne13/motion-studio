import { spawn } from 'child_process';
import { mkdir, access, writeFile, unlink } from 'fs/promises';
import { join, resolve } from 'path';
import { tmpdir } from 'os';

async function probeDuration(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'v:0', filePath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', d => out += d);
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`ffprobe exited ${code}`));
      try {
        const data = JSON.parse(out);
        const dur  = parseFloat(data.streams?.[0]?.duration);
        resolve(isNaN(dur) ? 3 : dur);
      } catch { reject(new Error('ffprobe parse failed')); }
    });
    proc.on('error', reject);
  });
}

export async function concatVideosWithXFade(inputPaths, outputPath, fadeDuration = 0.5) {
  if (inputPaths.length === 1) {
    const { copyFile } = await import('fs/promises');
    await copyFile(inputPaths[0], outputPath);
    return;
  }

  const durations = await Promise.all(inputPaths.map(probeDuration));

  // Build chained xfade filter_complex
  let filterParts = [];
  let lastLabel   = '[0:v]';
  let cumOffset   = 0;
  for (let i = 0; i < inputPaths.length - 1; i++) {
    cumOffset += durations[i] - fadeDuration;
    const outLabel = i === inputPaths.length - 2 ? '[vout]' : `[v${i}]`;
    filterParts.push(
      `${lastLabel}[${i + 1}:v]xfade=transition=fade:duration=${fadeDuration}:offset=${cumOffset.toFixed(4)}${outLabel}`
    );
    lastLabel = `[v${i}]`;
  }

  const args = ['-y'];
  inputPaths.forEach(p => args.push('-i', p));
  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '[vout]',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'fast',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-an',
    outputPath,
  );

  await new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: 'ignore' });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg xfade exited ${code}`)));
    proc.on('error', reject);
  });
}

// Extract the very last frame of a video and save it as a PNG image.
export async function extractLastFrame(videoPath, outputPath) {
  await new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-sseof', '-0.1', '-i', videoPath,
      '-vframes', '1', '-q:v', '2', outputPath,
    ], { stdio: 'ignore' });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg last-frame extract failed (${code})`)));
    proc.on('error', reject);
  });
}

// width×height of an image file (PNG/JPG/etc.), via ffprobe.
export function probeImageSize(imagePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', imagePath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', d => (out += d));
    proc.on('close', code => {
      const [w, h] = out.trim().split('x').map(n => parseInt(n, 10));
      code === 0 && w && h ? resolve({ width: w, height: h }) : reject(new Error(`ffprobe image size failed for ${imagePath}`));
    });
    proc.on('error', reject);
  });
}

export async function probeVideo(videoPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-select_streams', 'v:0',
      videoPath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    proc.stdout.on('data', d => out += d);

    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`ffprobe exited ${code}`));
      try {
        const { streams: [s] } = JSON.parse(out);
        const [num, den] = s.r_frame_rate.split('/').map(Number);
        const fps = num / den;
        const totalFrames = s.nb_frames
          ? parseInt(s.nb_frames, 10)
          : Math.round(parseFloat(s.duration) * fps);
        resolve({ fps: Math.round(fps * 100) / 100, totalFrames, width: s.width, height: s.height });
      } catch {
        reject(new Error('Failed to parse ffprobe output'));
      }
    });

    proc.on('error', reject);
  });
}

// Extract a consecutive range of frames using timestamp-based fast seek.
// Output: <outputDir>/frame_<N>.jpg for each N in [startFrame, endFrame].
// fps is required for the seek calculation.
export async function extractFrameRange(videoPath, startFrame, endFrame, outputDir, fps) {
  await mkdir(outputDir, { recursive: true });

  const count = endFrame - startFrame + 1;

  // Skip if all files already on disk
  const cached = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      access(join(outputDir, `frame_${startFrame + i}.jpg`)).then(() => true).catch(() => false)
    )
  );
  if (cached.every(Boolean)) return;

  // Seek to the approximate start time — fast regardless of where in the video we are
  const seekTime = Math.max(0, startFrame / fps);

  await new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y',
      '-ss', String(seekTime),
      '-i', videoPath,
      '-vframes', String(count),
      '-q:v', '3',
      '-start_number', String(startFrame),
      join(outputDir, 'frame_%d.jpg')
    ], { stdio: 'ignore' });

    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)));
    proc.on('error', reject);
  });
}

// Mix audio from audioSourcePath into silent videoPath → outputPath.
// Uses -shortest so the output ends when the shorter stream ends.
export async function mixAudio(videoPath, audioSourcePath, outputPath, audioStartSec = 0) {
  return new Promise((resolve, reject) => {
    const ssArgs = audioStartSec > 0 ? ['-ss', String(audioStartSec.toFixed(6))] : [];
    const proc = spawn('ffmpeg', [
      '-y',
      '-i', videoPath,
      ...ssArgs, '-i', audioSourcePath,
      '-map', '0:v',
      '-map', '1:a?',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-shortest',
      outputPath,
    ], { stdio: 'ignore' });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg audio mix exited ${code}`)));
    proc.on('error', reject);
  });
}

// Returns true if the video file has at least one audio stream.
export async function hasAudioStream(videoPath) {
  return new Promise(resolve => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-select_streams', 'a:0',
      videoPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', d => out += d);
    proc.on('close', () => {
      try { resolve((JSON.parse(out).streams ?? []).length > 0); }
      catch { resolve(false); }
    });
    proc.on('error', () => resolve(false));
  });
}

// Re-encode a video to a target frame rate (used to align clip FPS with project genFps).
export async function convertFps(inputPath, outputPath, targetFps) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-filter:v', `fps=${targetFps}`,
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast',
      '-c:a', 'copy',
      outputPath,
    ], { stdio: 'ignore' });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg fps convert failed (${code})`)));
    proc.on('error', reject);
  });
}

// Split a video at splitFrame into left (frames 0..splitFrame-1) and right (splitFrame..end).
export async function splitVideoAtFrame(inputPath, leftPath, rightPath, splitFrame) {
  await new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-vf', `trim=start_frame=0:end_frame=${splitFrame},setpts=PTS-STARTPTS`,
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-an',
      leftPath,
    ], { stdio: 'ignore' });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg split-left failed (${code})`)));
    proc.on('error', reject);
  });
  await new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-vf', `trim=start_frame=${splitFrame},setpts=PTS-STARTPTS`,
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-an',
      rightPath,
    ], { stdio: 'ignore' });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg split-right failed (${code})`)));
    proc.on('error', reject);
  });
}

// Concatenate video files using ffmpeg concat demuxer (stream copy — fast, no re-encode).
// All inputs must have compatible codec/resolution (WAN2.1 output always will).
export async function concatVideos(inputPaths, outputPath) {
  const listPath = join(tmpdir(), `ms_concat_${Date.now()}.txt`);
  const listContent = inputPaths.map(p => `file '${resolve(p).replace(/'/g, "'\\''")}'`).join('\n');
  await writeFile(listPath, listContent);

  try {
    await new Promise((resolve, reject) => {
      const proc = spawn('ffmpeg', [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-c', 'copy',
        outputPath,
      ], { stdio: 'ignore' });
      proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg concat exited ${code}`)));
      proc.on('error', reject);
    });
  } finally {
    await unlink(listPath).catch(() => {});
  }
}
