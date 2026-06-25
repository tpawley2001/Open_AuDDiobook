import { NextRequest, NextResponse } from 'next/server';
import { listInProgress, coverVersion } from '../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books/continue?limit=  -> recently-read books for "Continue reading"
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  try {
    const limit = sp.get('limit') ? parseInt(sp.get('limit')!, 10) : 12;
    const books = listInProgress(limit).map((b) => ({
      ...b,
      cover: b.has_cover ? `/api/books/${b.id}/cover?v=${coverVersion(b.id)}` : null,
    }));
    return NextResponse.json({ books });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
