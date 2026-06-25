import { NextRequest, NextResponse } from 'next/server';
import { renameBookmark, deleteBookmark } from '../../../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// PATCH  /api/books/[id]/bookmarks/[bid] { label }  -> rename a bookmark
// DELETE /api/books/[id]/bookmarks/[bid]            -> remove a bookmark
export async function PATCH(
  req: NextRequest, { params }: { params: Promise<{ id: string; bid: string }> },
) {
  const { bid } = await params;
  const body = await req.json().catch(() => ({}));
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 200) : '';
  const ok = renameBookmark(parseInt(bid, 10), label);
  return NextResponse.json({ ok });
}

export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string; bid: string }> },
) {
  const { bid } = await params;
  const removed = deleteBookmark(parseInt(bid, 10));
  return NextResponse.json({ ok: true, removed });
}
