import { NextRequest, NextResponse } from 'next/server';
import { loadPlan, sceneIdxForPosition, ensureAndStatus, isCached, freeVram, clearQueue } from '../../_lib/panels';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/books/[id]/panel { action: 'free' } -> release ComfyUI VRAM (visual mode off)
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (body.action === 'free') { await freeVram(); return NextResponse.json({ ok: true }); }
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
  return NextResponse.json({
    sceneIdx,
    status,
    planVersion: plan.planVersion,
    url: isCached(bookId, sceneIdx) ? `/api/books/${bookId}/panel/${sceneIdx}?v=${plan.planVersion}` : null,
    mood: item?.mood ?? null,
    chapterTitle: item?.chapter_title ?? null,
    total: plan.panels.length,
  });
}
