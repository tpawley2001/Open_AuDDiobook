import { NextResponse } from 'next/server';
import { existsSync, readFileSync, statSync } from 'fs';
import { imgPath } from '../../../_lib/panels';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/books/[id]/panel/[scene] -> the cached panel PNG (404 until rendered)
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string; scene: string }> },
) {
  const { id, scene } = await params;
  const p = imgPath(parseInt(id, 10), parseInt(scene, 10));
  if (!existsSync(p)) return new NextResponse('not rendered', { status: 404 });
  const data = readFileSync(p);
  const mtime = statSync(p).mtimeMs;
  const etag = `"${mtime}"`;
  return new NextResponse(new Uint8Array(data), {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache', 'ETag': etag },
  });
}
