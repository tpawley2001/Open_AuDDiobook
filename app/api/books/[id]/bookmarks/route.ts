import { NextRequest, NextResponse } from 'next/server';
import { getBook, listBookmarks, addBookmark } from '../../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET  /api/books/[id]/bookmarks         -> all manual bookmarks for the book
// POST /api/books/[id]/bookmarks { chapter_idx, seg_idx, position_sec, label, excerpt }
//   -> drop a new bookmark; returns the created row
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return NextResponse.json({ bookmarks: listBookmarks(parseInt(id, 10)) });
}

export async function POST(
  req: NextRequest, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);
  if (!getBook(bookId)) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 200) : null;
  const excerpt = typeof body.excerpt === 'string' ? body.excerpt.slice(0, 280) : null;
  const bookmark = addBookmark({
    book_id: bookId,
    chapter_idx: Math.max(0, parseInt(body.chapter_idx, 10) || 0),
    seg_idx: Math.max(0, parseInt(body.seg_idx, 10) || 0),
    position_sec: Math.max(0, parseFloat(body.position_sec) || 0),
    label: label || null,
    excerpt,
  });
  return NextResponse.json({ bookmark });
}
