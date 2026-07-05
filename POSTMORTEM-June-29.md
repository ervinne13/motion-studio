# Postmortem — June 29, 2026

End-of-project retrospective before the rewrite. Covers what was built, what hurt, and the early design thinking for the successor app.

---

## What Motion Studio became

A browser-based video composition tool built around a canvas timeline. Two generation modes: **Subject Replacement** (replace a subject's appearance per-segment using Qwen-edited reference frames) and **Motion Capture** (animate a static reference image to match source video motion). Segments are 5s slices of source video, queued through WAN2.1 / SCAIL2 on ComfyUI.

The PRIMARY use case it was designed for was Subject Replacement — each segment gets its own reference image, typically a Qwen I2I edit of an actual source frame so the reference already matches body position and scene geometry, which is what prevents face/body drift.

---

## Pain points

### 1. ComfyUI's undocumented behavior caused most of the back-and-forth

Every integration surprise came from ComfyUI not documenting its own behavior:

- `VHS_VideoCombine` outputs under the `gifs` key in history, not `videos`. Found through trial and error.
- The extend workflow's `LoadVideo` node (225) reads from `/input`, not `/output`. Required adding a re-upload step that isn't obvious from the workflow JSON.
- `WanSCAILToVideo` with `previous_frame_count=5` silently **prepends 5 conditioning frames** to its output. Naive concat produced visible jumps. Fix: request `frameCount + 5` in extend segments, trim first 5 frames on concat.

### 2. Frame count constraint — derived empirically, not from docs

WAN2.1 requires frame counts satisfying `(n-1) % 4 == 0` (valid: 1, 5, 9, 13, 17, 21, 25, 29...). If you request 24 you silently get 21. We had to figure this out by observing output, not by reading anything official.

### 3. The video_frame_offset alignment — still slightly open

The extend workflow's `WanSCAILToVideo` nodes had `video_frame_offset=0`. With `previous_frame_count=5`, the model aligned conditioning frames against source frames 0–4 and generated new content also starting from frame 0 — effectively 5 source frames ahead of where the segment should begin.

Fix applied (2026-06-24): set `video_frame_offset=5` on both nodes in `workflows/scale-extended-motion.api.json`. 2-segment tests at 16fps were smooth. At 24fps/81 frames, user noted a "slight remaining advancement." The correct offset may not be exactly 5, or VFR source drift is a separate contributing factor. **This remains unresolved at a fine level.**

### 4. Workflow JSON edited by node ID

Patching the API JSON by node IDs like `198`, `209`, `225` is fragile. A node rename or reconnection on the ComfyUI side breaks generation silently. There's no schema, no contract.

### 5. Job persistence — not designed in from the start

Finished projects show "No generation runs for this project" because jobs aren't persisted into the project JSON — they live only in memory for the session. This is in the Backlog but should have been a day-one data model decision.

### 6. Files grew too large

`server.js` reached 1151 lines. `public/js/app.js` reached 2587 lines. ComfyUI polling, ffmpeg concat, project CRUD, canvas hit-testing, and generation queuing are all interleaved. Any change touches the whole file.

---

## What worked well

- **Canvas timeline architecture** — the right call for dense frame data. Zoom levels, lazy thumbnail loading, scroll-based rendering, hit-testing all held up.
- **Project JSON data model** — `sourceClips` + segments with `sourceClipId` + per-segment `referenceImage` is solid and extensible.
- **`lib/` directory** — `video.js`, `queue.js`, `generate.js`, `comfyui.js` are clean and reusable.
- **Reference inheritance** — assign a reference image to seg-1, it inherits downstream until overridden. Scales to long projects without per-segment clicking.
- **The pipeline itself** — upload → base segment → download → re-upload → extend → download → ffmpeg concat with 5-frame trim — proven working end-to-end.

---

## Rewrite scope

The successor app is **not motion-capture-focused**. Motion capture becomes one mode among several. The primary additions:

- **WAN 2.2** workflows alongside WAN 2.1
- **img2video** — no source video required. User provides an image + prompt, generates 5s segments. Target use case: advertisement-style content (rotating shoe, foot/worm-view running animation) that motion capture can't produce.
- **Last-frame chaining** for img2video sequences — last frame of generated seg-N becomes the conditioning input for seg-N+1, enabling coherent multi-segment sequences from a single starting image.

---

## Early naming thoughts

"Motion Studio" no longer fits — it implies motion capture as the core, which it isn't anymore. Candidates: **Reel**, **Sequence**, **Compose**. "Reel" is short, implies assembled segments, not mode-specific. Decision deferred.

---

## Timeline UX — segment mode tagging (unresolved, needs proper design)

The open question for the rewrite: in a mixed project (some segments are MoCap, some are Subject Replacement, some are img2video), how do you tag each segment's generation mode without clicking through every segment individually?

**Proposal discussed (not finalized):**

Row presence in the timeline canvas as the mode signal:

| Row | Content | Implied mode |
|---|---|---|
| MoCap row | Reference image | Motion Capture — animate this image using source video motion |
| Refs row | Reference image | Subject Replacement — replace subject appearance |
| Neither | — | img2video — pure generation from prompt + optional image |

The row you drop into IS the declaration. Inheritance handles the 7-segment problem: drop once on seg-1's MoCap row, it spans forward through all segments until explicitly overridden.

Conflict rule: if both MoCap and Refs rows are populated for the same segment, MoCap wins and the Refs slot dims.

**Status: needs proper design thinking before implementing.**

---

## Recommendations for the rewrite (summary)

| Area | Decision |
|---|---|
| Frame math | `lib/frames.js` — `snapToWAN(n)`, `extendFrameCount(n)`, `trimOffset` as named exports. Encode the constraint, don't derive it at runtime. |
| Workflow dispatch | One JSON config per workflow type. Map `segment.mode` → workflow file. No hardcoded node IDs in application code. |
| Job persistence | Write job results into `project.json` as each segment completes. Never rely on in-memory session state for history. |
| Server structure | Split `server.js` into `routes/projects.js`, `routes/generate.js`, `routes/preview.js`. |
| Frontend | Split `app.js` into `timeline.js` (canvas), `player.js` (preview), `properties.js` (right panel), `assets.js` (left panel). |
| WAN 2.2 frame constraint | Verify empirically before assuming `(n-1) % 4 == 0` still applies. Don't carry over assumptions. |
| video_frame_offset | Test `offset=4` and `offset=6` to dial in the remaining slight advancement. Also test with a known CFR source to rule out VFR drift as a separate factor. |
| Canvas timeline | Keep it. It's the right architecture. Just modularize internally. |
