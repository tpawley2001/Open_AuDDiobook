import { NextRequest, NextResponse } from 'next/server';
import { statSync } from 'fs';
import { loadPlan, sceneIdxForPosition, ensureAndStatus, isCached, imgPath, freeVram, clearQueue, refreshBook, resyncScene } from '../../_lib/panels';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/books/[id]/panel
//   { action: 'free' }    -> release ComfyUI VRAM
//   { action: 'refresh' } -> clear image cache, queue, VRAM, then re-kick renders
export async function POST(
  req: NextRequest, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);
  const body = await req.json().catch(() => ({}));
  if (body.action === 'free') { await freeVram(); return NextResponse.json({ ok: true }); }
  if (body.action === 'refresh') {
    // With a playback position: targeted resync of just the current scene
    // (fast — one or two renders). Without: legacy full-book wipe.
    if (Number.isFinite(body.chapter) && Number.isFinite(body.seg)) {
      return NextResponse.json(resyncScene(bookId, body.chapter, body.seg));
    }
    const result = await refreshBook(bookId);
    return NextResponse.json(result);
  }
  return NextResponse.json({ ok: false }, { status: 400 });
}

// GET /api/books/[id]/panel?chapter=&seg=
//   Resolves the playback position to its scene, kicks render-ahead, and reports
//   whether the current scene's panel is ready (swap), rendering, or deferred (hold).
export async function GET(
  req: NextRequest, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);
  const plan = loadPlan(bookId);
  if (!plan) return NextResponse.json({ error: 'no panel plan for this book' }, { status: 404 });

  const sp = req.nextUrl.searchParams;
  const chapter = parseInt(sp.get('chapter') || '0', 10);
  const seg = parseInt(sp.get('seg') || '0', 10);

  // If the caller signals a position jump (chapter skip, bookmark jump),
  // discard stale queued renders so the pump doesn't churn through old scenes.
  if (sp.get('clear') === '1') clearQueue(bookId);

  const sceneIdx = sceneIdxForPosition(plan, chapter, seg);
  if (sceneIdx == null) return NextResponse.json({ status: 'deferred', sceneIdx: null });

  const status = ensureAndStatus(bookId, sceneIdx);
  const item = plan.panels.find((p) => p.idx === sceneIdx);
  // Version the URL with the PNG's mtime, not the (static) plan version — a
  // re-render of the SAME scene (cache clear, plan regen) must produce a new
  // URL, or the browser keeps serving its cached copy (or a cached 404).
  let url: string | null = null;
  if (isCached(bookId, sceneIdx)) {
    let v = String(plan.planVersion);
    try { v = String(Math.floor(statSync(imgPath(bookId, sceneIdx)).mtimeMs)); } catch { /* keep plan version */ }
    url = `/api/books/${bookId}/panel/${sceneIdx}?v=${v}`;
  }
  return NextResponse.json({
    sceneIdx,
    status,
    planVersion: plan.planVersion,
    url,
    mood: item?.mood ?? null,
    chapterTitle: item?.chapter_title ?? null,
    total: plan.panels.length,
  });
}
