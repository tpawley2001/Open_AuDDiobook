import { NextResponse } from 'next/server';
import { getBook } from '../../../../_lib/db';
import { parseStructure, chapterHtml } from '../../../../_lib/epub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books/[id]/chapter/[c]/html -> the chapter's real HTML (Book mode)
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string; c: string }> },
) {
  const { id, c } = await params;
  const bookId = parseInt(id, 10);
  const book = getBook(bookId);
  if (!book) return NextResponse.json({ error: 'not found' }, { status: 404 });

  const cIdx = parseInt(c, 10);
  try {
    const struct = await parseStructure(book.epub_path);
    const chapter = struct.chapters[cIdx];
    if (!chapter) return NextResponse.json({ error: 'no such chapter' }, { status: 404 });
    const html = await chapterHtml(book.epub_path, chapter.href, bookId);
    return NextResponse.json({ idx: cIdx, title: chapter.title, html });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
