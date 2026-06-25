import { NextRequest, NextResponse } from 'next/server';
import { listBooks, coverVersion } from './_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books?q=&author=&genres=A,B&addedFrom=&addedTo=&pubFrom=&pubTo=&page=&pageSize=
// -> paginated library listing, with genre/date filters and a genre facet
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  try {
    // `genres` can come in as repeated ?genres=Foo&genres=Bar or as a single
    // comma-joined ?genres=Foo,Bar. Accept both.
    const genres = [
      ...sp.getAll('genres'),
      ...(sp.get('genres')?.split(',') ?? []),
    ]
      .map((s) => s.trim())
      .filter(Boolean);

    const result = listBooks({
      q: sp.get('q') || undefined,
      author: sp.get('author') || undefined,
      page: sp.get('page') ? parseInt(sp.get('page')!, 10) : undefined,
      pageSize: sp.get('pageSize') ? parseInt(sp.get('pageSize')!, 10) : undefined,
      genres: genres.length ? genres : undefined,
      addedFrom: sp.get('addedFrom') || undefined,
      addedTo: sp.get('addedTo') || undefined,
      pubFrom: sp.get('pubFrom') || undefined,
      pubTo: sp.get('pubTo') || undefined,
      hideDuplicates: sp.get('hideDuplicates') === '1',
      sort: (sp.get('sort') as 'author' | 'added' | 'title' | 'file_date') || undefined,
    });
    const books = result.books.map((b) => ({
      ...b,
      cover: b.has_cover ? `/api/books/${b.id}/cover?v=${coverVersion(b.id)}` : null,
    }));
    return NextResponse.json({ ...result, books });
  } catch (e) {
    return NextResponse.json(
      { error: (e as Error).message }, { status: 500 });
  }
}
