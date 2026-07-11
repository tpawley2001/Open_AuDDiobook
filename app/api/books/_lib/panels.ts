// P3 — live panel render-ahead + strict-defer GPU arbiter.
//
// Reads the precomputed plan (data/panels/<bookId>.json), maps a playback
// position (chapter, segment) -> the owning ~25s "scene", and renders that
// scene's panel via ComfyUI (DreamShaper XL turbo), caching the PNG to disk.
// Rendering runs ONE-at-a-time and only when GPU1 has comfortable headroom — if
// anything else is using the card, it defers and the UI just holds the last
// panel. Image gen is the lowest-priority GPU job by design.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { DB_PATH } from './config';
import { ttsBusy } from './ttsActivity';

const COMFY = process.env.COMFYUI_URL || 'http://127.0.0.1:8188';
const PANELS_DIR = join(dirname(DB_PATH), 'panels');     // data/panels
const IMG_ROOT = join(PANELS_DIR, 'img');                // data/panels/img/<book>/<scene>.png
// FLUX.1 schnell fp8 loaded = ~8.5GB VRAM (UNet + VAE; T5XXL fp8 stays
// on CPU via ComfyUI's automatic offload since the 5GB T5 doesn't fit
// alongside 8.5GB UNet on 12GB GPU1). ComfyUI reports VRAM free after its
// own model allocation, so the floor only needs to cover per-render
// activation headroom. 2000 starved renders for days whenever the v7
// precompute chain kept granite4 (~1.5GB free left) resident on GPU1;
// renders verified to complete fine at ~1.5GB free (2026-07-05), so 1000
// gates only genuinely-full-card situations.
const FLOOR_MIB = 1000;
const AHEAD = 2;            // how many upcoming scenes to keep rendered ahead of the cursor
// FLUX schnell is a distilled model — negative prompts have minimal effect.
// Kept minimal: just the "common word" suppression the v3 composer already
// handles by avoiding names. Removed "deformed hands, extra limbs" because
// FLUX produces clean hands and limbs by default; these tokens would
// weight the model toward producing them.
const NEG = 'text, speech bubble, watermark, signature, blurry, low quality, pastry, baked goods, food';

// Model files for FLUX.1 [schnell] fp8
const FLUX_UNET = 'flux1-schnell-fp8-e4m3fn.safetensors';
const FLUX_CLIP_L = 'clip_l.safetensors';
const FLUX_T5XXL = 't5xxl_fp8_e4m3fn.safetensors';
const FLUX_VAE = 'flux-vae-bf16.safetensors';

// FLUX.1 [schnell] optimal sampling: 4 steps, CFG 1.0, euler, simple scheduler.
// CFG > 1 with schnell causes artifacts (the model is trained for guidance-free
// sampling). Negative prompt is mostly ignored.
const FLUX_STEPS = 4;
const FLUX_CFG = 1.0;

// v7 scene chaining: frames after the first in a narrative scene render
// img2img from the scene's ESTABLISHING frame (scene_frame 0), so consecutive
// panels look like the same camera setup evolving. 0.6 denoise keeps the
// environment/palette while letting the action line change the subject; steps
// bumped so the effective denoised step count stays ~4 (steps × denoise).
const IMG2IMG_STEPS = 7;
const IMG2IMG_DENOISE = 0.6;

// v7 plans carry a per-scene seed so every frame of a narrative scene shares
// the same noise; v5/v6 plans fall back to the old per-panel seed.
function seedFor(p: PanelPlanItem): number {
  return p.scene_id != null ? p.scene_id * 1000 + 1 : p.idx + 1;
}

// FLUX prompt passthrough. The v3 composer already includes character visuals
// (no name) and a setting block — no need for the SDXL-era name-strip +
// (visual:1.2) emphasis. FLUX reads the full prompt and doesn't have
// SDXL's "Donut → pastry" problem.
function buildPrompt(p: PanelPlanItem): string {
  return p.prompt;
}

// P5 face-lock: per-character LoRAs (trained offline by scripts/lora/). When a
// frame's cast includes a mapped character, chain its LoRA onto the UNet and
// prepend the trigger token to the prompt. data/panels/loras.json is written
// by the trainer when a LoRA is installed; absent file = feature off. Capped
// at 2 LoRAs per frame — stacking more degrades FLUX schnell output.
const COMFY_LORA_DIR = process.env.COMFYUI_LORA_DIR ||
  join(process.env.HOME || process.cwd(), 'ComfyUI', 'models', 'loras');
interface LoraEntry { file: string; trigger: string; weight: number }
interface LoraMap { books: number[]; characters: Record<string, LoraEntry> }
let loraCache: { mtime: number; map: LoraMap | null } | null = null;
function loraMap(): LoraMap | null {
  const p = join(PANELS_DIR, 'loras.json');
  try {
    const mtime = statSync(p).mtimeMs;
    if (!loraCache || loraCache.mtime !== mtime)
      loraCache = { mtime, map: JSON.parse(readFileSync(p, 'utf8')) };
  } catch { loraCache = { mtime: 0, map: null }; }
  return loraCache.map;
}
function lorasFor(bookId: number, p: PanelPlanItem): LoraEntry[] {
  const m = loraMap();
  if (!m || !m.books.includes(bookId) || !p.who) return [];
  const out: LoraEntry[] = [];
  for (const w of p.who) {
    const e = m.characters[w.name];
    if (e && !out.includes(e) && existsSync(join(COMFY_LORA_DIR, e.file))) out.push(e);
    if (out.length >= 2) break;
  }
  return out;
}

export interface PanelPlanItem {
  idx: number; chapter_idx: number; chapter_title: string;
  seg_start: number; seg_end: number; words: number; est_sec: number;
  mood: string; prompt: string;
  // v7 (screenplay) plans only
  scene_id?: number;          // narrative scene this frame belongs to
  scene_frame?: number;       // 0 = establishing frame of the scene
  scene_first_idx?: number;   // panel idx of the scene's establishing frame
  who?: { name: string }[];   // frame cast (bible character names), v5+
}
interface Plan { book_id: number; title: string; planVersion: number;
                 panels: PanelPlanItem[];
                 byChapter: Map<number, PanelPlanItem[]>; }

const planCache = new Map<number, { mtime: number; plan: Plan }>();

export function loadPlan(bookId: number): Plan | null {
  const p = join(PANELS_DIR, `${bookId}.json`);
  if (!existsSync(p)) return null;
  const mtime = statSync(p).mtimeMs;
  const hit = planCache.get(bookId);
  if (hit && hit.mtime === mtime) return hit.plan;
  const raw = JSON.parse(readFileSync(p, 'utf8'));
  const byChapter = new Map<number, PanelPlanItem[]>();
  for (const it of raw.panels as PanelPlanItem[]) {
    if (!byChapter.has(it.chapter_idx)) byChapter.set(it.chapter_idx, []);
    byChapter.get(it.chapter_idx)!.push(it);
  }
  for (const arr of byChapter.values()) arr.sort((a, b) => a.seg_start - b.seg_start);
  const plan: Plan = { book_id: raw.book_id, title: raw.title, planVersion: raw.plan_version || 0, panels: raw.panels, byChapter };
  planCache.set(bookId, { mtime, plan });
  return plan;
}

/** Resolve a playback position to the index of the scene that owns it. */
export function sceneIdxForPosition(plan: Plan, chapter: number, seg: number): number | null {
  const arr = plan.byChapter.get(chapter);
  if (arr && arr.length) {
    for (const it of arr) if (seg >= it.seg_start && seg <= it.seg_end) return it.idx;
    // before/after any scene in this chapter -> nearest within chapter
    if (seg < arr[0].seg_start) return arr[0].idx;
    return arr[arr.length - 1].idx;
  }
  // chapter has no panels (front matter) -> first scene of the next chapter that does
  const next = plan.panels.find((it) => it.chapter_idx >= chapter);
  return next ? next.idx : (plan.panels[0]?.idx ?? null);
}

export function imgPath(bookId: number, sceneIdx: number): string {
  return join(IMG_ROOT, String(bookId), `${sceneIdx}.png`);
}
export function isCached(bookId: number, sceneIdx: number): boolean {
  return existsSync(imgPath(bookId, sceneIdx));
}

// ---- single-flight render worker + arbiter ----
const queue: { bookId: number; idx: number }[] = [];
let busy = false;
let lastDeferred = false;

async function vramFreeMiB(): Promise<number> {
  try {
    const r = await fetch(`${COMFY}/system_stats`, { signal: AbortSignal.timeout(4000) });
    const d = await r.json();
    const dev = d.devices?.[0];
    return dev ? Math.floor(dev.vram_free / 1048576) : -1;
  } catch { return -1; }
}

function workflow(bookId: number, p: PanelPlanItem, initImageName?: string) {
  // v3 composer already builds a long, settings-aware prompt.
  const loras = lorasFor(bookId, p);
  const prompt = (loras.length ? loras.map(l => l.trigger).join(', ') + ', ' : '') + buildPrompt(p);
  const base: Record<string, unknown> = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: FLUX_UNET, weight_dtype: 'fp8_e4m3fn' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: FLUX_CLIP_L, clip_name2: FLUX_T5XXL, type: 'flux' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: NEG, clip: ['2', 0] } },
    '7': { class_type: 'VAELoader', inputs: { vae_name: FLUX_VAE } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['7', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'panel', images: ['8', 0] } },
  };
  // face-lock LoRAs chain between the UNet loader and the sampler
  let modelSrc: [string, number] = ['1', 0];
  loras.forEach((l, i) => {
    const id = String(20 + i);
    base[id] = { class_type: 'LoraLoaderModelOnly',
                 inputs: { lora_name: l.file, strength_model: l.weight, model: modelSrc } };
    modelSrc = [id, 0];
  });
  if (initImageName) {
    // img2img from the scene's establishing frame (already 1216×832, our own
    // render) — same-scene frames inherit environment, palette and framing.
    base['10'] = { class_type: 'LoadImage', inputs: { image: initImageName } };
    base['5'] = { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['7', 0] } };
    base['6'] = { class_type: 'KSampler', inputs: { seed: seedFor(p), steps: IMG2IMG_STEPS, cfg: FLUX_CFG,
            sampler_name: 'euler', scheduler: 'simple', denoise: IMG2IMG_DENOISE,
            model: modelSrc, positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0] } };
  } else {
    base['5'] = { class_type: 'EmptySD3LatentImage', inputs: { width: 1216, height: 832, batch_size: 1 } };
    base['6'] = { class_type: 'KSampler', inputs: { seed: seedFor(p), steps: FLUX_STEPS, cfg: FLUX_CFG,
            sampler_name: 'euler', scheduler: 'simple', denoise: 1.0,
            model: modelSrc, positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0] } };
  }
  return base;
}

/** Upload a cached establishing PNG into ComfyUI's input dir so LoadImage can
 *  read it. Deterministic name per (book, scene) — re-uploads overwrite. */
async function uploadInitImage(bookId: number, establishingIdx: number): Promise<string | null> {
  try {
    const bytes = readFileSync(imgPath(bookId, establishingIdx));
    const name = `panel_init_${bookId}_${establishingIdx}.png`;
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name);
    form.append('overwrite', 'true');
    const r = await fetch(`${COMFY}/upload/image`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    return d?.name || name;
  } catch { return null; }
}

async function renderScene(bookId: number, p: PanelPlanItem): Promise<boolean> {
  // v7 chaining: non-establishing frames render img2img from the scene's
  // establishing frame when it's already cached. If it isn't (e.g. the user
  // landed mid-scene and the establishing render failed), fall back to plain
  // txt2img — the per-scene seed + scene-locked prompt still keep it close.
  let initImageName: string | undefined;
  if (p.scene_frame != null && p.scene_frame > 0 && p.scene_first_idx != null &&
      isCached(bookId, p.scene_first_idx)) {
    initImageName = (await uploadInitImage(bookId, p.scene_first_idx)) || undefined;
  }
  // front:true — panel renders are interactive (a listener is waiting);
  // jump ahead of any batch backlog (MC gallery jobs, orphaned panel jobs
  // from a previous app process). Without this, a backlog deeper than the
  // poll window causes every render to time out, resubmit, and deepen the
  // backlog — a runaway queue.
  const sub = await fetch(`${COMFY}/prompt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: workflow(bookId, p, initImageName), front: true }),
  });
  if (!sub.ok) return false;
  const { prompt_id } = await sub.json();
  // Poll window must cover worst-case queue wait + render. While the v7
  // precompute chain keeps granite4 on GPU1, ComfyUI thrash-swaps models and
  // a render takes ~41s (vs ~13s on an empty card); 90s abandoned jobs that
  // then completed uncollected while the app resubmitted duplicates.
  for (let i = 0; i < 240; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const h = await (await fetch(`${COMFY}/history/${prompt_id}`)).json();
    const rec = h[prompt_id];
    if (!rec) continue;
    if (rec.status?.status_str === 'error') return false;
    const img = rec.outputs && Object.values(rec.outputs as any)
      .flatMap((n: any) => n.images || [])[0] as any;
    if (img) {
      const u = `${COMFY}/view?filename=${encodeURIComponent(img.filename)}` +
                `&subfolder=${encodeURIComponent(img.subfolder || '')}&type=${img.type || 'output'}`;
      const bytes = Buffer.from(await (await fetch(u)).arrayBuffer());
      const dir = join(IMG_ROOT, String(bookId));
      mkdirSync(dir, { recursive: true });
      writeFileSync(imgPath(bookId, p.idx), bytes);
      return true;
    }
  }
  return false;
}

// One-time boot hygiene: ComfyUI's queue outlives app restarts, so panel
// jobs submitted by a previous app process linger as orphans — they render
// but nobody collects the output, and they delay live jobs. Delete every
// queued job that looks like ours (SaveImage prefix 'panel') on first pump.
let bootPurgeDone = false;
async function purgeOrphanPanelJobs(): Promise<void> {
  try {
    const r = await fetch(`${COMFY}/queue`, { signal: AbortSignal.timeout(4000) });
    const d = await r.json();
    const ids: string[] = [];
    for (const item of (d.queue_pending || []) as any[]) {
      const wf = item?.[2] || {};
      const isPanel = Object.values(wf).some((n: any) =>
        n?.class_type === 'SaveImage' && n?.inputs?.filename_prefix === 'panel');
      if (isPanel && item?.[1]) ids.push(item[1]);
    }
    if (ids.length) {
      await fetch(`${COMFY}/queue`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delete: ids }), signal: AbortSignal.timeout(4000),
      });
      console.log(`[p3] boot purge: removed ${ids.length} orphaned panel jobs from ComfyUI queue`);
    }
  } catch { /* best-effort */ }
}

async function pump() {
  if (busy) return;
  if (!bootPurgeDone) { bootPurgeDone = true; await purgeOrphanPanelJobs(); }
  let job: { bookId: number; idx: number } | undefined;
  while ((job = queue.shift())) { if (!isCached(job.bookId, job.idx)) break; job = undefined; }
  if (!job) return;
  // Yield to Kokoro: if a segment is being synthesized (or just was), defer the
  // render so the panel's PCIe/GPU burst doesn't collide with TTS and stutter
  // playback. Cheap, in-process check — no ComfyUI round-trip. Re-checks soon so
  // panels still render in the gaps between synths.
  if (ttsBusy()) {
    lastDeferred = true;
    queue.unshift(job);
    setTimeout(pump, 1500);
    return;
  }
  // Yield GPU1 to the job pipeline's cover-letter generator (see JOBS_FLAG).
  if (jobsLlmActive()) {
    if (Date.now() - lastFreeAttempt > 30000) {
      lastFreeAttempt = Date.now();
      console.log('[p3] job-pipeline LLM needs GPU1 — deferring renders + freeing VRAM');
      await freeVram();
    }
    lastDeferred = true;
    queue.unshift(job);
    setTimeout(pump, 5000);
    return;
  }
  const free = await vramFreeMiB();
  if (free >= 0 && free < FLOOR_MIB) {
    if (Date.now() - lastFreeAttempt > 30000) {
      lastFreeAttempt = Date.now();
      console.log(`[p3] vram ${free}MB < FLOOR_MIB ${FLOOR_MIB}MB — asking ComfyUI to free models`);
      await freeVram();
    }
    lastDeferred = true;
    queue.unshift(job);
    setTimeout(pump, 5000);
    return;
  }
  lastDeferred = false;
  busy = true;
  touchRenderFlag();
  const plan = loadPlan(job.bookId);
  const item = plan?.panels.find((x) => x.idx === job!.idx);
  try { if (item) await renderScene(job.bookId, item); }
  catch (e) { console.error(`[p3] render error: ${e}`); }
  finally { busy = false; setTimeout(pump, 50); }
}

let lastFreeAttempt = 0;

// GPU-yield handshake with the v7 precompute chain: while panels are being
// requested/rendered, keep data/panels/.render_active fresh; the precompute
// script pauses its granite4 calls whenever the flag's mtime is recent, so
// live renders get GPU1 to themselves (chain vs FLUX thrash turned ~13s
// renders into 2.5-minute ones). Chain resumes ~2 min after the last touch.
const RENDER_FLAG = join(PANELS_DIR, '.render_active');

// Reciprocal yield TO the job pipeline: automation/llm_guard.py touches this
// flag when a cover-letter LLM call fails because ComfyUI is holding GPU1
// (gemma4:12b and SDXL share the card). While it's fresh we defer new renders
// and free VRAM so the letter can generate; audio playback (Kokoro, GPU0) is
// unaffected — a listener just gets no NEW panels for a couple of minutes.
const JOBS_FLAG = join(PANELS_DIR, '.jobs_llm_active');
const JOBS_FLAG_FRESH_MS = 180_000;
function jobsLlmActive(): boolean {
  try { return Date.now() - statSync(JOBS_FLAG).mtimeMs < JOBS_FLAG_FRESH_MS; }
  catch { return false; }
}
let lastFlagTouch = 0;
function touchRenderFlag() {
  const now = Date.now();
  if (now - lastFlagTouch < 15000) return; // avoid hammering the fs
  lastFlagTouch = now;
  try { writeFileSync(RENDER_FLAG, String(now)); } catch { /* ignore */ }
}

function enqueue(bookId: number, idx: number) {
  if (isCached(bookId, idx)) return;
  touchRenderFlag();
  if (!queue.some((q) => q.bookId === bookId && q.idx === idx)) {
    queue.push({ bookId, idx });
  }
  pump();
}

/** Discard all pending render jobs for a book — used when the user skips
 *  chapters or jumps to a bookmark so the queue doesn't churn through stale
 *  scenes from the old position before reaching the new one. */
export function clearQueue(bookId: number) {
  // Remove all queued jobs for this book
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].bookId === bookId) queue.splice(i, 1);
  }
  // If the currently-rendering job is for this book, let it finish (it's
  // already mid-render and killing it mid-flight gains nothing). The queue
  // is now clean so the next pump tick will pick up the new position.
}

/** Ask ComfyUI to unload models + free VRAM — called when visual mode turns off
 *  so the ~7GB SDXL footprint goes back to the LLMs. Best-effort. */
export async function freeVram(): Promise<void> {
  try {
    await fetch(`${COMFY}/free`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(4000),
    });
  } catch { /* ignore */ }
}

/** Clear on-disk image cache, local queue, and ComfyUI for a book.
 *  Returns { ok: true } when done. Called from the panel API 'refresh' action. */
export async function refreshBook(bookId: number): Promise<{ ok: boolean }> {
  try {
    // 1. Clear on-disk PNG cache
    const dir = join(IMG_ROOT, String(bookId));
    if (existsSync(dir)) {
      const files = readdirSync(dir);
      for (const f of files) {
        if (f.endsWith('.png')) rmSync(join(dir, f));
      }
    }
    // 2. Clear in-memory queue for this book
    clearQueue(bookId);
    // 3. Invalidate plan cache so next loadPlan re-reads
    planCache.delete(bookId);
    // 4. Tell ComfyUI to clear its queue and free VRAM
    await fetch(`${COMFY}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(4000) }).catch(() => {});
    await fetch(`${COMFY}/queue`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true }),
    }).catch(() => {});
    await freeVram();
    console.log(`[p3] refreshed book ${bookId} — cache cleared, VRAM freed`);
    return { ok: true };
  } catch { return { ok: false }; }
}

/** Targeted recovery for the ↻ button: re-render just the scene the user is
 *  looking at — its establishing frame plus the render-ahead window — while
 *  keeping the rest of the book's cache and ComfyUI's loaded models. The old
 *  full-book refreshBook wipe deleted hours of renders and forced a cold
 *  warm-up, which made "clear cache" WORSEN most stuck states; it remains
 *  available for real pipeline resets (shift-click / scripts). */
export function resyncScene(bookId: number, chapter: number, seg: number): { ok: boolean; sceneIdx: number | null } {
  const plan = loadPlan(bookId);
  if (!plan) return { ok: false, sceneIdx: null };
  const sceneIdx = sceneIdxForPosition(plan, chapter, seg);
  if (sceneIdx == null) return { ok: false, sceneIdx: null };
  clearQueue(bookId);
  const targets = new Set<number>();
  const cur = plan.panels.find((p) => p.idx === sceneIdx);
  // The establishing frame drives img2img for the whole scene — if the
  // current panel looks wrong, its establishing may be the cause; redo both.
  if (cur?.scene_first_idx != null) targets.add(cur.scene_first_idx);
  for (let k = 0; k <= AHEAD; k++) targets.add(sceneIdx + k);
  const ordered = [...targets].sort((a, b) => a - b); // establishing first
  for (const idx of ordered) {
    if (!plan.panels.some((p) => p.idx === idx)) continue;
    try { rmSync(imgPath(bookId, idx), { force: true }); } catch { /* ignore */ }
  }
  for (const idx of ordered) {
    if (plan.panels.some((p) => p.idx === idx)) enqueue(bookId, idx);
  }
  console.log(`[p3] resync book ${bookId} scene ${sceneIdx} — re-rendering ${ordered.join(',')}`);
  return { ok: true, sceneIdx };
}

export type PanelStatus = 'ready' | 'rendering' | 'deferred';

/** Ensure the current scene + the next AHEAD scenes are rendered; return the
 *  current scene's status so the UI knows whether to swap or hold. */
export function ensureAndStatus(bookId: number, sceneIdx: number): PanelStatus {
  const plan = loadPlan(bookId);
  if (!plan) return 'deferred';
  // v7: render the narrative scene's establishing frame first — mid-scene
  // jumps need it as the img2img init for every later frame of the scene.
  const cur = plan.panels.find((p) => p.idx === sceneIdx);
  if (cur?.scene_first_idx != null && cur.scene_first_idx !== sceneIdx &&
      !isCached(bookId, cur.scene_first_idx)) {
    enqueue(bookId, cur.scene_first_idx);
  }
  for (let k = 0; k <= AHEAD; k++) {
    const idx = sceneIdx + k;
    if (plan.panels.some((p) => p.idx === idx)) enqueue(bookId, idx);
  }
  if (isCached(bookId, sceneIdx)) return 'ready';
  return lastDeferred ? 'deferred' : 'rendering';
}
