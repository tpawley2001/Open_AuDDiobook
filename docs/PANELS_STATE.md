# Audiobook Visual Panels — Current State (handoff)

_Last updated: 2026-06-20._

This is the cross-agent handoff for the "motion-comic" visual layer in the
audiobooks app. If you're a fresh agent, read this first, then
`PANELS_CONTEXT_PLAN.md` for the next piece of work.

## TL;DR status
- **WORKING END-TO-END.** Panels render on schedule during listen mode and load
  fine. ✅
- **OPEN ISSUE (the active task):** panels are **disjointed** — recurring
  characters/locations look different every panel because the prompt generator
  sees each scene in isolation. Fix is designed in `PANELS_CONTEXT_PLAN.md`
  (not yet implemented).

## Services / infra
- **audiobooks app** — Next app, port **3002**. Owns DB, caches, TTS, and the
  panel orchestration.
- **ComfyUI** — Port **8188**. Text-to-image GPU backend.
- **LLM API** — OpenAI-compatible chat completions for the offline prompt-gen step.
- GPU requirements vary by TTS and rendering model choice.

## Render model + settings
The panels.ts GPU arbiter manages shared GPU access, deferring panel renders
when VRAM is tight. Panel generation is the lowest-priority GPU workload by
design. Render parameters (model, steps, CFG, resolution) are configured in
`panels.ts` — currently set for FLUX.1 schnell fp8 optimal sampling.

## Plan file format — `data/panels/<bookId>.json`
```
{ book_id, title, model, scene_target_sec:25, generated_at,
  panels: [ { idx, chapter_idx, chapter_title, seg_start, seg_end,
              words, est_sec, mood, style, prompt } ] }
```
Resume keys on `(chapter_idx, seg_start, seg_end)`.

## Known good / known gaps
- ✅ Recovery, scheduling, crossfade, arbiter, caching all verified.
- ⚠️ **Disjointed panels** — top priority, see context plan.
- TODO later (P5): LoRA palette; character consistency via IPAdapter/reference.
  Mobile UI. Living-panel motion = DROPPED (glances while working; motion wasted).
