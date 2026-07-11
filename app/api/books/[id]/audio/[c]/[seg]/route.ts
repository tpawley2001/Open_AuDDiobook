import { NextRequest, NextResponse } from 'next/server';
import { mkdir, readFile, stat, unlink, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { getBook } from '../../../../_lib/db';
import { parseStructure, chapterSegments } from '../../../../_lib/epub';
import { CACHE_DIR, KOKORO_URL, DEFAULT_VOICE } from '../../../../_lib/config';
import { beginTtsSynth } from '../../../../_lib/ttsActivity';
import { ttsNormalizeCaps } from '../../../../_lib/ttsText';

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
  // n1 = caps-normalization cache version (spelled-out caps in old entries)
  const speedKey = `${speed.toFixed(2)}n1`;

  const bookId = parseInt(id, 10);
  const cIdx = parseInt(c, 10);
  const sIdx = parseInt(seg, 10);

  const book = getBook(bookId);
  if (!book) return new NextResponse('not found', { status: 404 });

  const cacheDir = join(CACHE_DIR, String(bookId));
  const cacheFile = join(cacheDir, `${cIdx}_${sIdx}_${voice}_${speedKey}.mp3`);

  // cache hit (skip zero-byte — stale scene-break artifacts)
  // one line per request → journalctl playback timeline (client stalls show
  // up as request gaps; server slowness shows up as MISS duration)
  if (existsSync(cacheFile)) {
    const st = await stat(cacheFile);
    if (st.size > 0) {
      console.log(`[audio] HIT ${bookId}/${cIdx}/${sIdx}`);
      const data = await readFile(cacheFile);
      return new NextResponse(new Uint8Array(data), {
        headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=31536000', 'X-Cache': 'HIT' },
      });
    }
    // zero-byte cache file — remove it and re-synthesize
    await unlink(cacheFile).catch(() => {});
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

  // synthesize via Kokoro (OpenAI-compatible).
  // Kokoro shares the GPU with the panel generator, so under VRAM contention a
  // request can transiently fail or hang. Retry with backoff and a hard timeout
  // so a momentary hiccup doesn't bubble a 502 up to the <audio> element (which
  // would dead-stop playback). Only give up after every attempt fails.
  const TTS_TIMEOUT_MS = 30_000;
  const TTS_ATTEMPTS = 3;
  let mp3: Buffer | null = null;
  let lastErr = '';
  // Signal the panel arbiter that Kokoro is working so it defers GPU/PCIe-heavy
  // panel renders until this synth finishes (yield to Kokoro during playback).
  const endSynth = beginTtsSynth();
  const t0 = Date.now();
  try {
  for (let attempt = 0; attempt < TTS_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      console.warn(`[audio] synth retry ${attempt} book=${bookId} c=${cIdx} s=${sIdx}: ${lastErr}`);
      await new Promise((res) => setTimeout(res, 400 * attempt));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TTS_TIMEOUT_MS);
    try {
      const r = await fetch(`${KOKORO_URL}/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'kokoro', input: ttsNormalizeCaps(text), voice, response_format: 'mp3', speed,
        }),
        signal: ctrl.signal,
      });
      if (!r.ok) {
        const body = await r.text().catch(() => '');
        lastErr = `tts error ${r.status}: ${body.slice(0, 200)}`;
        continue; // retry transient upstream failure
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length === 0) { lastErr = 'tts returned empty audio'; continue; }
      mp3 = buf;
      break;
    } catch (e) {
      const err = e as Error;
      lastErr = err.name === 'AbortError'
        ? `tts timeout after ${TTS_TIMEOUT_MS}ms`
        : `tts unreachable: ${err.message}`;
    } finally {
      clearTimeout(timer);
    }
  }
  } finally {
    endSynth();
  }
  const synthMs = Date.now() - t0;
  console.log(`[audio] MISS ${bookId}/${cIdx}/${sIdx} synth=${synthMs}ms len=${text.length}`);
  if (synthMs > 5000) {
    console.warn(`[audio] SLOW synth ${synthMs}ms book=${bookId} c=${cIdx} s=${sIdx} len=${text.length}`);
  }
  if (!mp3) {
    console.warn(`[audio] synth failed book=${bookId} c=${cIdx} s=${sIdx} voice=${voice}: ${lastErr}`);
    return new NextResponse(lastErr || 'tts failed', { status: 502 });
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
