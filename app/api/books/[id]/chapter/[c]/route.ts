import { NextResponse } from 'next/server';
import { getBook } from '../../../_lib/db';
import { parseStructure, chapterSegments } from '../../../_lib/epub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books/[id]/chapter/[c] -> ordered text segments for one chapter
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string; c: string }> },
) {
  const { id, c } = await params;
  const book = getBook(parseInt(id, 10));
  if (!book) return NextResponse.json({ error: 'not found' }, { status: 404 });

  const cIdx = parseInt(c, 10);
  try {
    const struct = await parseStructure(book.epub_path);
    const chapter = struct.chapters[cIdx];
    if (!chapter) return NextResponse.json({ error: 'no such chapter' }, { status: 404 });
    const segments = await chapterSegments(book.epub_path, chapter.href);
    return NextResponse.json({
      idx: cIdx,
      title: chapter.title,
      segments,
      segmentCount: segments.length,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
