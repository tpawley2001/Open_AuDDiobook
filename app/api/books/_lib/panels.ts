// P3 — live panel render-ahead + strict-defer GPU arbiter.
//
// Reads the precomputed plan (data/panels/<bookId>.json), maps a playback
// position (chapter, segment) -> the owning ~25s "scene", and renders that
// scene's panel via ComfyUI (DreamShaper XL turbo), caching the PNG to disk.
// Rendering runs ONE-at-a-time and only when GPU1 has comfortable headroom — if
// anything else is using the card, it defers and the UI just holds the last
// panel. Image gen is the lowest-priority GPU job by design.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { DB_PATH } from './config';

const COMFY = process.env.COMFYUI_URL || 'http://127.0.0.1:8188';
const PANELS_DIR = join(dirname(DB_PATH), 'panels');     // data/panels
const IMG_ROOT = join(PANELS_DIR, 'img');                // data/panels/img/<book>/<scene>.png
// FLUX.1 schnell fp8 loaded = ~8.5GB VRAM (UNet + VAE; T5XXL fp8 stays
// on CPU via ComfyUI's automatic offload since the 5GB T5 doesn't fit
// alongside 8.5GB UNet on 12GB GPU1). FLOOR_MIB lowered to 2000 so the
// arbiter doesn't block renders when ComfyUI already has models loaded.
// The old 9000 threshold was too conservative — ComfyUI reports VRAM free
// after its own model allocation, so 2000 is enough headroom for the
// render to proceed without OOM.
const FLOOR_MIB = 2000;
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

// FLUX prompt passthrough. The v3 composer already includes character visuals
// (no name) and a setting block — no need for the SDXL-era name-strip +
// (visual:1.2) emphasis. FLUX reads the full prompt and doesn't have
// SDXL's "Donut → pastry" problem.
function buildPrompt(p: PanelPlanItem): string {
  return p.prompt;
}

export interface PanelPlanItem {
  idx: number; chapter_idx: number; chapter_title: string;
  seg_start: number; seg_end: number; words: number; est_sec: number;
  mood: string; prompt: string;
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

function workflow(p: PanelPlanItem) {
  // v3 composer already builds a long, settings-aware prompt.
  const prompt = buildPrompt(p);
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: FLUX_UNET, weight_dtype: 'fp8_e4m3fn' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: FLUX_CLIP_L, clip_name2: FLUX_T5XXL, type: 'flux' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: NEG, clip: ['2', 0] } },
    '5': { class_type: 'EmptySD3LatentImage', inputs: { width: 1216, height: 832, batch_size: 1 } },
    '6': { class_type: 'KSampler', inputs: { seed: p.idx + 1, steps: FLUX_STEPS, cfg: FLUX_CFG,
            sampler_name: 'euler', scheduler: 'simple', denoise: 1.0,
            model: ['1', 0], positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0] } },
    '7': { class_type: 'VAELoader', inputs: { vae_name: FLUX_VAE } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['7', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'panel', images: ['8', 0] } },
  };
}

async function renderScene(bookId: number, p: PanelPlanItem): Promise<boolean> {
  const sub = await fetch(`${COMFY}/prompt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: workflow(p) }),
  });
  if (!sub.ok) return false;
  const { prompt_id } = await sub.json();
  for (let i = 0; i < 90; i++) {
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

async function pump() {
  if (busy) return;
  let job: { bookId: number; idx: number } | undefined;
  while ((job = queue.shift())) { if (!isCached(job.bookId, job.idx)) break; job = undefined; }
  if (!job) return;
  const free = await vramFreeMiB();
  if (free >= 0 && free < FLOOR_MIB) {        // GPU busy -> defer, hold last panel, retry later
    // ComfyUI may be holding FLUX (8.5GB) loaded from a prior render and
    // refusing to unload it. If we've been deferring for a while, ask
    // ComfyUI to free its models and retry once. This breaks the
    // "model stuck in VRAM → deferred forever" loop that was the main
    // bug after the FLUX swap.
    if (Date.now() - lastFreeAttempt > 30000) {  // at most once / 30s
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
  const plan = loadPlan(job.bookId);
  const item = plan?.panels.find((x) => x.idx === job!.idx);
  try { if (item) await renderScene(job.bookId, item); }
  catch { /* swallow — lowest priority, try again next tick */ }
  finally { busy = false; setTimeout(pump, 50); }
}

let lastFreeAttempt = 0;

function enqueue(bookId: number, idx: number) {
  if (isCached(bookId, idx)) return;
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

export type PanelStatus = 'ready' | 'rendering' | 'deferred';

/** Ensure the current scene + the next AHEAD scenes are rendered; return the
 *  current scene's status so the UI knows whether to swap or hold. */
export function ensureAndStatus(bookId: number, sceneIdx: number): PanelStatus {
  const plan = loadPlan(bookId);
  if (!plan) return 'deferred';
  for (let k = 0; k <= AHEAD; k++) {
    const idx = sceneIdx + k;
    if (plan.panels.some((p) => p.idx === idx)) enqueue(bookId, idx);
  }
  if (isCached(bookId, sceneIdx)) return 'ready';
  return lastDeferred ? 'deferred' : 'rendering';
}
