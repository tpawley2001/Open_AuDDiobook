import { NextRequest, NextResponse } from 'next/server';
import { getBook, getProgress, saveProgress, deleteProgress } from '../../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET  /api/books/[id]/progress -> saved resume position
// POST /api/books/[id]/progress { chapter_idx, seg_idx, position_sec, voice, speed }
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return NextResponse.json(getProgress(parseInt(id, 10)) || null);
}

export async function POST(
  req: NextRequest, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);
  if (!getBook(bookId)) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  saveProgress({
    book_id: bookId,
    chapter_idx: Math.max(0, parseInt(body.chapter_idx, 10) || 0),
    seg_idx: Math.max(0, parseInt(body.seg_idx, 10) || 0),
    position_sec: Math.max(0, parseFloat(body.position_sec) || 0),
    voice: typeof body.voice === 'string' ? body.voice : null,
    speed: Number.isFinite(body.speed) ? body.speed : null,
  });
  return NextResponse.json({ ok: true });
}

// DELETE /api/books/[id]/progress -> remove progress (remove from Continue reading)
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);
  const removed = deleteProgress(bookId);
  return NextResponse.json({ ok: true, removed });
}