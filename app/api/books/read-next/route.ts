import { NextRequest, NextResponse } from 'next/server';
import { listReadNext, addReadNext, coverVersion } from '../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books/read-next -> the user's "To read next" queue, newest first
export async function GET() {
  try {
    const books = listReadNext().map((b) => ({
      ...b,
      cover: b.has_cover ? `/api/books/${b.id}/cover?v=${coverVersion(b.id)}` : null,
    }));
    return NextResponse.json({ books });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

// POST /api/books/read-next  { id }  -> add a book to the queue (idempotent)
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const id = parseInt(String(body?.id), 10);
    if (!Number.isFinite(id)) {
      return NextResponse.json({ error: 'id required' }, { status: 400 });
    }
    if (!addReadNext(id)) {
      return NextResponse.json({ error: 'book not found' }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
