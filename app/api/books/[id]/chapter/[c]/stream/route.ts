import { NextRequest, NextResponse } from 'next/server';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { getBook } from '../../../../_lib/db';
import { parseStructure, chapterSegments } from '../../../../_lib/epub';
import { CACHE_DIR, KOKORO_URL, DEFAULT_VOICE } from '../../../../_lib/config';
import { ttsNormalizeCaps } from '../../../../_lib/ttsText';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VOICE_RE = /^[a-z0-9_]+$/i;

// GET /api/books/[id]/chapter/[c]/stream?voice=&speed=
// Concatenates all TTS segments for a chapter into a single MP3 stream.
// This is the URL the Cast receiver plays — it gets one continuous audio
// file per chapter instead of per-segment URLs.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; c: string }> },
) {
  const { id, c } = await params;
  const sp = req.nextUrl.searchParams;
  let voice = sp.get('voice') || DEFAULT_VOICE;
  if (!VOICE_RE.test(voice)) voice = DEFAULT_VOICE;
  let speed = parseFloat(sp.get('speed') || '1');
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) speed = 1;
  // n1 = caps-normalization cache version (spelled-out caps in old entries)
  const speedKey = `${speed.toFixed(2)}n1`;

  const bookId = parseInt(id, 10);
  const cIdx = parseInt(c, 10);

  const book = getBook(bookId);
  if (!book) return new NextResponse('not found', { status: 404 });

  // Resolve segment text
  let segments: string[];
  try {
    const struct = await parseStructure(book.epub_path);
    const chapter = struct.chapters[cIdx];
    if (!chapter) return new NextResponse('no such chapter', { status: 404 });
    segments = await chapterSegments(book.epub_path, chapter.href);
  } catch (e) {
    return new NextResponse(`epub error: ${(e as Error).message}`, { status: 500 });
  }
  if (!segments.length) return new NextResponse('empty chapter', { status: 404 });

  const cacheDir = join(CACHE_DIR, String(bookId));
  const chapterCacheFile = join(cacheDir, `ch${cIdx}_${voice}_${speedKey}.mp3`);

  // Cache hit — serve the pre-concatenated chapter MP3
  if (existsSync(chapterCacheFile)) {
    const data = await readFile(chapterCacheFile);
    return new NextResponse(new Uint8Array(data), {
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=31536000',
        'X-Cache': 'HIT',
        'X-Segments': String(segments.length),
      },
    });
  }

  // Synthesize each segment and concatenate
  const mp3Chunks: Buffer[] = [];
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    let text = segments[sIdx];
    if (!text.trim()) text = '...';

    // Check per-segment cache first
    const segCacheFile = join(cacheDir, `${cIdx}_${sIdx}_${voice}_${speedKey}.mp3`);
    if (existsSync(segCacheFile)) {
      const data = await readFile(segCacheFile);
      mp3Chunks.push(data);
      continue;
    }

    // Synthesize via Kokoro
    try {
      const r = await fetch(`${KOKORO_URL}/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'kokoro', input: ttsNormalizeCaps(text), voice, response_format: 'mp3', speed,
        }),
      });
      if (!r.ok) {
        const body = await r.text().catch(() => '');
        return new NextResponse(`tts error at seg ${sIdx}: ${r.status} ${body.slice(0, 200)}`, { status: 502 });
      }
      const mp3 = Buffer.from(await r.arrayBuffer());
      mp3Chunks.push(mp3);

      // Cache individual segment
      try {
        await mkdir(cacheDir, { recursive: true });
        await writeFile(segCacheFile, new Uint8Array(mp3));
      } catch { /* best effort */ }
    } catch (e) {
      return new NextResponse(`tts unreachable at seg ${sIdx}: ${(e as Error).message}`, { status: 502 });
    }
  }

  // Concatenate all MP3 chunks
  const combined = Buffer.concat(mp3Chunks);

  // Cache the combined chapter MP3
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(chapterCacheFile, new Uint8Array(combined));
  } catch { /* best effort */ }

  return new NextResponse(new Uint8Array(combined), {
    headers: {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'public, max-age=31536000',
      'X-Cache': 'MISS',
      'X-Segments': String(segments.length),
    },
  });
}
