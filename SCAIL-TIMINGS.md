# SCAIL Segment Timing Reference

## Overview

SCAIL generates video in chained segments. The base segment (seg1) generates from scratch. Every subsequent segment (seg2+) is an **extend** — it receives the tail of the previous segment as conditioning and continues from there.

Three constraints have to be satisfied simultaneously:

1. **WAN frame count rule** — every requested frame count must satisfy `(n - 1) % 4 == 0`
2. **Extend prepend** — the extend workflow prepends the conditioning frames to its output; these must be trimmed after download
3. **Source alignment** — the source video fed to the extend workflow must start slightly *before* the segment boundary so the conditioning frames align with source motion

Get any of the three wrong and you get either an invalid WAN request (silent wrong frame count), a visible jump at segment boundaries, or the generated subject drifting ahead of source.

---

## Final Implementation

These are the only formulas you need.

### 1. Compute conditioning frame count

```js
function computeCondFrames(frameCount, minFrames = 5) {
  // Find minimum L >= minFrames such that (frameCount + L - 1) % 4 == 0
  const target = ((1 - frameCount) % 4 + 4) % 4;
  let L = target === 0 ? 4 : target;
  while (L < minFrames) L += 4;
  return L;
}
```

`L` is the number of tail frames to take from the previous segment as conditioning. It is chosen so that `frameCount + L` is already a valid WAN count — no snapping needed.

| frameCount | L | frameCount + L | valid? |
|---|---|---|---|
| 81 | 8 | 89 | ✓ |
| 24 | 5 | 29 | ✓ |
| 10 | 7 | 17 | ✓ |
| 121 | 8 | 129 | ✓ |

### 2. Build the extend workflow

```js
const condFrames = computeCondFrames(frameCount);

w['228'].inputs.value             = frameCount + condFrames;        // total WAN request (valid, no snap)
w['229'].inputs.value             = Math.max(0, startFrame - condFrames); // source starts condFrames early
w['209:101'].inputs.previous_frame_count = condFrames;             // dynamic, matches what we upload
w['225'].inputs.file              = condVideoFilename;              // last condFrames of prev segment
```

`startFrame` here is `genStartFrame` — the segment's start position already converted to genFps units.

### 3. Prepare the conditioning clip

Before building the workflow, extract the last `condFrames` frames from the previous segment's trimmed output and upload that short clip:

```
ffmpeg -i prev_output.mp4 -vf "trim=start_frame={total-condFrames},setpts=PTS-STARTPTS" \
       -frames:v {condFrames} -c:v libx264 cond_tail.mp4
```

Upload `cond_tail.mp4` → use as `w['225'].inputs.file`.

### 4. After download, trim

```
ffmpeg -i raw_output.mp4 -vf "trim=start_frame={condFrames},setpts=PTS-STARTPTS" \
       -c:v libx264 segment.mp4
```

Result: exactly `frameCount` frames, no excess, no deficit.

### 5. Base segment

For the base (seg1), `snapFrameCount` is still used and no conditioning or trim applies:

```js
w['140'].inputs.value = snapFrameCount(frameCount);
```

---

## Why each piece exists

### The WAN `(n-1) % 4 == 0` constraint

WAN 2.1 silently outputs fewer frames than requested if the count is invalid. Requesting 86 frames (81 + 5) gives you 81 frames, not 86 — discovered empirically, not documented. `computeCondFrames` picks `L` so that `frameCount + L` is always valid, eliminating the need to snap and eliminating excess frames.

### The extend prepend

`WanSCAILToVideo` with `previous_frame_count = L` outputs `frameCount + L` frames: the first `L` are a reproduction of the conditioning clip, the remaining `frameCount` are new content. This is done inside the node and cannot be disabled. The trim step strips those `L` prepended frames so the stored file contains exactly `frameCount` frames.

Earlier approach: hardcoded `previous_frame_count = 5` in the workflow. This caused a 3-frame excess per extend segment because `snapFrameCount(81 + 5) = 89`, and `89 - 5 = 84 ≠ 81`.

### The source start offset

With `video_frame_offset = 0` (default), `WanSCAILToVideo` maps:
- Source frames `[0 .. L-1]` → conditioning reproduction (frames 1 to L of output)
- Source frames `[0 .. frameCount-1]` → new content (frames L+1 to L+frameCount of output)

New content starts from source frame **0** of the loaded clip. So if the loaded clip starts at the segment boundary (frame 81), new content correctly covers frames 81 → 161. ✓

But the conditioning frames (last `L` frames of the previous segment) correspond to source poses at roughly frames **81 - L → 80**. The model sees conditioning at those poses, then source starting at frame 81. There is a one-segment gap between where the conditioning came from and where the source starts — the model has to bridge it, which causes the generated subject to start slightly ahead of source and drift.

**Fix:** load the source `condFrames` earlier than the segment boundary.

```
skip_first_frames = max(0, genStartFrame - condFrames)
```

Now:
- Source `[0 .. L-1]` = original frames `(boundary - L)` to `(boundary - 1)` — these align with the conditioning frames
- Source `[L .. L+frameCount-1]` = original frames `boundary` to `boundary + frameCount - 1` — new content covers exactly the right range

Alignment at 24fps (same gen and source fps) is exact. At 30→24fps conversion there is a sub-frame rounding error (~0.25 frame), which is imperceptible.

### `previous_frame_count` must be dynamic

The original workflow had `previous_frame_count = 5` hardcoded via "get frame by index" nodes (exactly 5 nodes, fixed). After refactoring to `GetVideoComponents` (loads the full input clip), `previous_frame_count` became a plain integer on `WanSCAILToVideo` that the code can set directly. This enables the dynamic `L` value.

`video_frame_offset` stays at `0`. An earlier attempt set it to `5` to compensate for the drift, but this shifted the source window forward by 5 frames per segment, causing the generated subject to advance 5 source frames per extend segment — the opposite problem.
