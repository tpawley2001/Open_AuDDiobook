# Audiobook Visual Panels — Current State (handoff)

_Last updated: 2026-07-05 (v7 screenplay pass shipped)._

This is the cross-agent handoff for the "motion-comic" visual layer in the
audiobooks app. If you're a fresh agent, read this first, then
`PANELS_CONTEXT_PLAN.md` for the next piece of work.

## TL;DR status
- **WORKING END-TO-END.** Panels render on schedule during listen mode and load
  fine. ✅
- **v7 "SCREENPLAY" PIPELINE (2026-07-05).** The disjointed-panels issue is
  addressed structurally: Pass A segments each chapter into narrative SCENES
  (one location/cast/lighting, LLM-judged in 8-frame batches, cached at
  `data/panels/<id>.screenplay.json`); Pass B captions each ~25s FRAME inside
  its locked scene header, and the composer stamps identical location/lighting
  anchors on every frame of a scene. Renderer: per-scene seed
  (`scene_id*1000+1`) and non-establishing frames render **img2img from the
  scene's establishing frame** (denoise 0.6, steps 7; init PNG uploaded to
  ComfyUI as `panel_init_<book>_<idx>.png`). Scenes soft-cut at 12 frames
  (continuation scene, same header, fresh seed). `--priority-chapter N`
  computes the chapter being listened to first.
  Composer bugfix along the way: bible-character anchors are filtered BEFORE
  the 2-anchor cap (a non-bible name like "Victory" used to push Princess
  Donut's cat visual off the prompt → she rendered as a dog/woman).
  Pass A guards: 1600-token budget (700 truncated → all-"same" giant scenes),
  merge "new" scenes with identical where+time (granite4 over-segments), and
  `where_bible` alias validation (granite4 force-fits bible location names;
  unvalidated scenes anchor with their own `setting` description instead).
- **Full v7 regen chain running since 2026-07-05 12:16** —
  `scripts/regen_v7_chain.sh`, log `data/panels/regen_v7_chain.log`. Order:
  9080 (prio ch idx 27 = "Chapter 14") → 9075 → 9082 → 9074 → 9076 → 9078 →
  9079 → 9083 (bible built first) → 9081 (bible built first) → 678
  (--nonfiction). Resumable: re-run the script.
- **GPU-yield handshake (2026-07-05):** the chain and live FLUX renders
  thrashed GPU1 (renders degraded 13s→2.5min). panels.ts touches
  `data/panels/.render_active` while renders are queued/running; the
  precompute script pauses all LLM calls while that flag is <120s old
  (checked in `llm_with_retry`), the LLM TTL-unloads (llama-swap ttl 300),
  and renders run at full speed (~18s measured). Chain auto-resumes ~2 min
  after render activity stops. Related tuning: FLOOR_MIB 2000→1000,
  renderScene history-poll 90s→240s. Beware: MC Gallery (:3001) also
  submits ComfyUI jobs and can back up the queue.
- **↻ button reworked (2026-07-05):** click = targeted resync — deletes and
  re-renders ONLY the current scene (its establishing frame + AHEAD window,
  `resyncScene()` in panels.ts), ~20-40s recovery, cache and warm models kept.
  Shift+click = legacy full-book wipe (`refreshBook`). Panel image URLs are
  now versioned by PNG mtime (`?v=<mtimeMs>`) and PanelStage swaps on URL
  change (not scene change), so re-renders of the same scene actually display
  — the old static `?v=<planVersion>` + scene-idx-compare combo left the
  stage stuck on stale/404 images after every cache clear.
- 2026-07-05 ops note: an orphaned `next-server` had held :3002 since ~Jul 3
  while `audiobooks.service` crash-looped (36k restarts); killed the orphan,
  rebuilt, service healthy on the v7 renderer build.
- Power outage on 2026-06-20 caused no data loss; everything came back up.

## Services / infra (all on this box)
- **audiobooks app** — Next app, `~/audiobooks`, port **3002**,
  `audiobooks.service` (systemd, active). Owns DB, caches, Kokoro TTS, and the
  panel orchestration.
- **ComfyUI** — `~/ComfyUI`, port **8188**, `comfyui.service` (active). Own venv
  (`~/ComfyUI/venv`, torch 2.11.0+cu130). **Pinned to GPU1** via
  `/etc/systemd/system/comfyui.service.d/override.conf` (`CUDA_VISIBLE_DEVICES=1`).
  Passwordless `sudo -n systemctl restart comfyui` works.
- **llama-swap** — `http://127.0.0.1:9292/v1/chat/completions`, serves
  `gemma4:e4b` (thinking off) for the offline prompt-gen step; was `granite4:latest` until 2026-12. GPU0.
- GPU0 (8GB) = Kokoro TTS + llama-server (sacred, never disrupt). GPU1 (12GB) =
  ComfyUI render target + occasional llama tensor-split.

## Render model + settings (DreamShaper XL Turbo)
`dreamshaperXL_turboV2_1.safetensors`, **1216×832**, **8 steps, CFG 2.0,
sampler dpmpp_sde, scheduler karras**, seed = sceneIdx+1. ~13–15s/panel, peak
~7GB on GPU1. Negative: `text, speech bubble, watermark, signature, blurry, low
quality, deformed hands, extra limbs`.

## File map
- `scripts/precompute_panels.py` — **P2 offline prompt-gen.** Walks chapters →
  groups segments into ~25s scenes (2.5 wps) → granite4 returns `{mood, prompt}`
  per scene → mood→style preset. Writes resumable `data/panels/<bookId>.json`
  (checkpoints every 10). Flags: `--count` (size only), `--max N` (smoke test),
  `--model M`. **This is where the disjointedness originates** (each scene sent
  in isolation, see SYS_PROMPT / `llm()` ~lines 45–66).
- `app/api/books/_lib/panels.ts` — **P3 live render-ahead + GPU arbiter.**
  `loadPlan`, `sceneIdxForPosition(chapter,seg)`, `ensureAndStatus(bookId,sceneIdx)`
  renders current + `AHEAD=2`, single-flight, arbiter gate `vram_free <
  FLOOR_MIB(3000)` → defer+hold + 5s backoff (image gen is lowest priority,
  never evicts). Caches to `data/panels/img/<book>/<scene>.png`.
- `app/api/books/[id]/panel/route.ts` (+ `[scene]`) — API:
  `GET /api/books/[id]/panel?chapter=&seg=` →
  `{sceneIdx,status:ready|rendering|deferred,url,mood,chapterTitle,total}`;
  `GET /api/books/[id]/panel/[scene]` → cached PNG; `POST {action:'free'}` →
  ComfyUI `/free` (hands ~7GB back to LLMs when visual mode off).
- `app/components/PanelStage.tsx` — **P4 UI.** Mounted top of LISTEN block in
  `Audiobooks.tsx` (desktop only; not in MobileAudiobooks yet). Polls panel API
  per segment, crossfades on new ready sceneIdx, HOLDS last frame on
  deferred/rendering, mood tag, 🎬 fullscreen cinema overlay.

## Plan file format — `data/panels/<bookId>.json`
```
{ book_id, title, model, scene_target_sec:25, generated_at,
  panels: [ { idx, chapter_idx, chapter_title, seg_start, seg_end,
              words, est_sec, mood, style, prompt } ] }
```
Resume keys on `(chapter_idx, seg_start, seg_end)`.

## Current book
- **Dungeon Crawler Carl book 1**, book id **9075**. Precompute COMPLETE:
  **1465 panels** in `data/panels/9075.json`. Mood mix: grim 654, tense 648,
  action 134, tender 13, wondrous 11, comedic 4, eerie 1.
- ~40 panel PNGs cached so far in `data/panels/img/9075/` (grows as listened).
- A live listen session was active post-reboot (render-ahead at scene ~352),
  confirming the P3 worker resumed correctly.

## Known good / known gaps
- ✅ Recovery, scheduling, crossfade, arbiter, caching all verified.
- ⚠️ **Disjointed panels** — top priority, see context plan.
- TODO later (P5): LoRA palette; character consistency via IPAdapter/reference
  (hard in SDXL, deferred). Mobile UI. Living-panel motion = DROPPED (the listener
  glances while working; motion wasted).
