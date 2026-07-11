import { NextRequest, NextResponse } from 'next/server';
import { getBook } from '../../_lib/db';
import { extractAsset } from '../../_lib/epub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books/[id]/asset?path=<zip-internal-path>
// Serves a raw file (image, etc.) straight out of the book's EPUB zip.
// Used by Book-mode chapter HTML to resolve <img src>/<image xlink:href>
// pointing at assets embedded inside the epub.
export async function GET(
  req: NextRequest, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const book = getBook(parseInt(id, 10));
  if (!book) return new NextResponse('not found', { status: 404 });

  const path = req.nextUrl.searchParams.get('path');
  if (!path) return new NextResponse('missing path', { status: 400 });

  const asset = await extractAsset(book.epub_path, path);
  if (!asset) return new NextResponse('not found', { status: 404 });

  return new NextResponse(new Uint8Array(asset.data), {
    headers: {
      'Content-Type': asset.type,
      'Cache-Control': 'public, max-age=31536000',
    },
  });
}
