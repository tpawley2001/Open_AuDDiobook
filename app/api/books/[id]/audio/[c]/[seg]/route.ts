import { NextRequest, NextResponse } from 'next/server';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { getBook } from '../../../../_lib/db';
import { parseStructure, chapterSegments } from '../../../../_lib/epub';
import { CACHE_DIR, TTS_URL, DEFAULT_VOICE } from '../../../../_lib/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VOICE_RE = /^[a-z0-9_]+$/i;

// GET /api/books/[id]/audio/[c]/[seg]?voice=&speed=
// Streams the cached mp3 for one text segment, synthesizing via Kokoro on miss.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; c: string; seg: string }> },
) {
  const { id, c, seg } = await params;
  const sp = req.nextUrl.searchParams;
  let voice = sp.get('voice') || DEFAULT_VOICE;
  if (!VOICE_RE.test(voice)) voice = DEFAULT_VOICE;
  let speed = parseFloat(sp.get('speed') || '1');
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) speed = 1;
  const speedKey = speed.toFixed(2);

  const bookId = parseInt(id, 10);
  const cIdx = parseInt(c, 10);
  const sIdx = parseInt(seg, 10);

  const book = getBook(bookId);
  if (!book) return new NextResponse('not found', { status: 404 });

  const cacheDir = join(CACHE_DIR, String(bookId));
  const cacheFile = join(cacheDir, `${cIdx}_${sIdx}_${voice}_${speedKey}.mp3`);

  // cache hit
  if (existsSync(cacheFile)) {
    const data = await readFile(cacheFile);
    return new NextResponse(new Uint8Array(data), {
      headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=31536000', 'X-Cache': 'HIT' },
    });
  }

  // resolve segment text
  let text: string | undefined;
  try {
    const struct = await parseStructure(book.epub_path);
    const chapter = struct.chapters[cIdx];
    if (!chapter) return new NextResponse('no such chapter', { status: 404 });
    const segments = await chapterSegments(book.epub_path, chapter.href);
    text = segments[sIdx];
  } catch (e) {
    return new NextResponse(`epub error: ${(e as Error).message}`, { status: 500 });
  }
  if (text == null) return new NextResponse('no such segment', { status: 404 });
  if (!text.trim()) text = '...'; // keep timing/indexing aligned for empty segs

  // synthesize via Kokoro (OpenAI-compatible)
  let mp3: Buffer;
  try {
    const r = await fetch(`${TTS_URL}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'kokoro', input: text, voice, response_format: 'mp3', speed,
      }),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      return new NextResponse(`tts error ${r.status}: ${body.slice(0, 200)}`, { status: 502 });
    }
    mp3 = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    return new NextResponse(`tts unreachable: ${(e as Error).message}`, { status: 502 });
  }

  // cache (best effort) then stream
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(cacheFile, new Uint8Array(mp3));
  } catch { /* streaming still works without cache */ }

  return new NextResponse(new Uint8Array(mp3), {
    headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=31536000', 'X-Cache': 'MISS' },
  });
}
