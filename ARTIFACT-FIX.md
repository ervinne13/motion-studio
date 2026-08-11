# RESUME 2026-08-12 — WAN/SCAIL debug + Tomie reel pipeline

Overnight session 2026-08-11 21:00 → 2026-08-12 06:00. Assignment was "debug WAN+SCAIL,
maybe one-shot it, we need videos for the agency."

**Paste this file's path to a new session to pick up.** Everything below is on the Linux box;
the git repo you mentioned is on your Mac and was not touched.

---

## 1. CODE CHANGES — `~/projects/motion-studio` (⚠️ NO GIT, un-versioned)

Backup of the pre-change file: **`lib/generate.js.bak-20260811-2056`**
Service is systemd: **`sudo systemctl restart motion-studio`** to load edits.
⚠️ Restart also runs `resumeOnStartup`, which re-queues jobs you just cancelled.

| file | change | why |
|---|---|---|
| `lib/project.js` | `DEFAULT_GEN_FRAMES` 29 → **76** | SCAIL-2 trained regime |
| `lib/generate.js` | `computeCondFrames` minFrames → **5** | trained anchor count |
| `lib/generate.js` | `ffmpegExtractTailFrames` + `ffmpegTrimFrames` → **`-qp 0`** | kill per-hop generational loss |

**The root cause**: `comfy_extras/nodes_scail.py:165` tooltip says *"SCAIL-2 trained at 5
(81-frame chunks, 76-frame step)"*. motion-studio had never run that: it used 61+8=69, then
29+8=37. `genFramesPerSegment 76` + anchor 5 = the trained 81-frame window.

⚠️ **Consider reverting the `-qp 0` change.** It was aimed at reducing loss across chained hops,
but the conclusion below is *don't chain*. Cost: stored segments went ~330KB → ~10.7MB, and
exports are `-c copy`.

---

## 2. TOOLS BUILT — all copied to `~/projects/reel-toolkit/`

| script | what it does |
|---|---|
| `anatomy_qa.py <dir>` | limb/hand QA gate. person/face/hand detectors + pose asymmetry. Writes 3x hand crops to `_hands/` for eyeball review |
| `crop_thighup.py [files]` | crops plates to true thigh-up at the hip-knee midpoint (text prompting CANNOT do this) |
| `screen_clip.py <video>` | screens a SCAIL driving clip for lip-sync / cuts / camera move / clean-window length. Exits 1 on reject. Also at `~/projects/motion-refs/` |
| `seg_texture.py <dir>` | per-segment lapvar + across-join vs within-segment delta |
| `h3_reels.py` | batch H3 i2v reels (edit `JOBS`, `PLATES`, `MEGAPIXELS`) |
| `speed_test.py` | the slow-motion A/B (event density vs adverbs vs camera move vs dialogue) |
| `tomie_reels.py` / `_v2.py` | ZiT plate batches (v2 = the hard-light/edges/texture recipe) |
| `framing_ab.py` | the framing-wording A/B (all four variants FAILED) |
| `arm_h_minimax.py` | H3 stock vs 4-step turbo |
| `vidserver.py` | phone preview page on **:3005** (`192.168.0.110:3005`, tailscale `100.77.155.20:3005`). Scratch process, dies on reboot |
| `launch_arm.sh` | motion-studio SCAIL arm launcher via its REST API |
| `wan_scail_findings.md` | the full measurement log |

---

## 3. THE SETTINGS THAT WON

**Lifestyle / candid reels → MiniMax H3 i2v on `~/ComfyUI-h3` :8189**
- fl2va int8 UNET + `qwen3vl_32b_minimax_h3_nvfp4_awq` (type `minimax`) + video & audio VAEs
- 20 steps, `res_multistep`, `simple`, fps 24, **`length` 124** (= 5.17s; trained range 124-362)
- ⭐⭐ **`megapixels 0.75`** — 0.5 (the saved workflow's default) cripples it, 1.0 is WORSE
- ⚠️ ComfyUI 0.30.1 renamed `ImageScaleToTotalPixels.multiple_of` → **`resolution_steps`**

**Choreographed dance → SCAIL**, trained regime, genFps **16**, **single window only** (~4.8s).
**Drafting → H3 + `minimax_h3_turbo_4step_ema_ckpt850` @0.75, `er_sde`, 4 steps (~2 min).**

**Tomie stills → ZiT** (`z_image_turbo_bf16` + `vrtltomie_2500` @2.25, 8 steps, res_multistep,
cfg 1 + ConditioningZeroOut), **1152x2048**, then `crop_thighup.py`.

### Measured, same plate/seed/prompt
| megapixels | output | FACE lapvar | face px |
|---|---|---|---|
| 0.50 | 672x768 | 11.9 | 11,558 |
| **0.75** | **832x960** | **35.7** | **42,252** |
| 1.00 | 960x1088 | 19.4 | 37,120 |

---

## 4. THE FIVE THINGS THAT COST ME TIME (read before repeating them)

1. ⛔⛔ **Whole-frame lapvar is a BROKEN quality metric.** Going 0.5→0.75MP it went DOWN
   (182.6→85.4) while real detail went UP 3x. It rewards more background in shot and LOWER
   resolution — both backwards. **Score FACE-CROP lapvar + face pixel count.**
2. ⛔ **0.5MP was never a RAM ceiling**, just the workflow default. RAM is a FIXED ~40/45GB
   (19,995MB checkpoint + 14,956MB encoder staged per run). Only VRAM scales; it sat at 12-13/16.
3. ⛔ **Text cannot produce thigh-up framing.** All 41 plates showed knees. Four wordings tested;
   best got knee_y/H 0.86, none reached "out of frame". Explicit "knees outside the picture" was
   the WORST. **Crop mechanically.**
4. ⛔ **The join is NOT fixable by tuning** and `WanSCAILInfinity` won't fix it either (it
   re-anchors at 81/5 internally too). Only a single window is join-free. ⚠️ n=3 joins measured —
   under-sampled, don't over-claim.
5. ⛔ **Post-hoc detailing is harmful.** ZIT Detail Pass on the same still: 0.72x / 0.80x / 0.81x.

---

## 5. OPEN / NEXT

- **Slow motion**: hypothesis is EVENT DENSITY, not playback speed — every beat I wrote had one
  action plus "slowly/gently/softly" plus "camera locked off". `speed_test.py` A/B was running at
  06:00: `S1_slow_locked` / `S2_dense_locked` / `S3_dense_camera` / `S4_dialogue`. **Check
  `~/ComfyUI-h3/output/claude_20260812/speed_test/`.**
- **Dialogue works like this** (documented syntax, S4 tests it):
  `The young woman with a quiet, warm voice (S1) says: <d>[English] ...</d>`
  IDs assigned in order voices first occur, stable across shots, language tag inside `<d>`.
- **15s one-shot** — 362 frames @24fps = 15.08s, the top of the trained range. Not yet run.
- ⛔ **DANCE REELS ARE BLOCKED ON THE CLIP LIBRARY.** `~/projects/motion-refs/` has **0 clips**.
  Both drivers on disk lip-sync (`nobody.mp4` best clean window 2.40s < the 2.5s needed;
  "Gentleman" killed at 7 segments for the same reason). Screen new clips with `screen_clip.py`.
- **Speed levers not yet tried**: Sage Attention + EasyCache (community reports ~3x),
  `--disable-pinned-memory` for the ~42s/clip model staging. Batching clips per model load would
  save more than any sampler change.
- **The real hardware lever is RAM, not GPU** — 128GB would lift the H3 resolution ceiling for a
  fraction of a card upgrade.

## 6. ⭐⭐ SUBJECT DISTANCE IS THE STRONGEST LEVER (his call, confirmed by measurement)

> *"Yep, it's always been that way, even Google Flow is like that. Make the subject go far and
> it'll lose identity quick."*

Final batch, all at 0.75MP, identical model/sampler/settings — face-crop lapvar and face pixels:

| reel | FACE lapvar | face px | she is |
|---|---|---|---|
| **11 knit_sill** | **35.7** | 42,252 (206px sq) | seated at the sill, filling the frame |
| 13 sunbar_floor | 12.5 | 19,428 (139px) | standing back, room visible |
| 15 mug_sill_lean | 10.9 | 18,135 (135px) | standing back, room visible |
| 16 chair_back | 10.4 | 20,067 (142px) | standing back, room visible |

⇒ **3x the face detail purely from being closer to the lens.** This outranks every other lever
found in the session (light direction, hard edges, fabric texture, even the 0.5→0.75MP change).
It is also model-agnostic — the same behaviour is well known on Google Flow and on WAN
([[reference_flow_veo_face_drift]]).

**Rule: compose CLOSE. Thigh-up minimum, and fill the frame.** Wide shots lose identity fast and
no amount of resolution or prompt craft buys it back.

## Output locations
- Reels: `~/ComfyUI-h3/output/claude_20260812/{reels_final,mp_test,speed_test,reels_cropped}`
- Earlier: `~/ComfyUI-h3/output/claude_20260811/{reels_h3,armH}`, `~/ComfyUI/output/claude_20260811/reels_video`
- Plates: `~/ComfyUI/output/claude_20260812/{tomie_reels_v2,tomie_reels_v3,plates_cropped,framing_ab}`
