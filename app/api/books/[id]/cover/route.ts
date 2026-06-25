import { NextResponse } from 'next/server';
import { readFile, existsSync, writeFile, mkdirSync } from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import { getBook, seriesCount } from '../../_lib/db';
import { extractCover } from '../../_lib/epub';

export const runtime = 'nodejs';

const COVER_CACHE = join(process.cwd(), 'data', 'cover_cache');
try { mkdirSync(COVER_CACHE, { recursive: true }); } catch { /* ignore */ }

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Generate a series-badge SVG overlay and composite it onto the cover. */
async function overlayBadge(
  coverBuffer: Buffer,
  seriesName: string,
  seriesIndex: number,
  seriesTotal: number,
): Promise<Buffer> {
  const img = sharp(coverBuffer);
  const meta = await img.metadata();
  const w = meta.width || 400;
  const h = meta.height || 600;

  const fontSize = Math.max(24, Math.round(w * 0.065));
  const subFontSize = Math.max(14, Math.round(fontSize * 0.55));
  // Match the Python batch overlay: "#N of M" when the series has more than
  // one numbered book, otherwise just "#N".
  const badgeText = seriesTotal > 1
    ? `#${Math.round(seriesIndex)} of ${seriesTotal}`
    : `#${Math.round(seriesIndex)}`;
  const paddingX = Math.round(w * 0.035);
  const paddingY = Math.round(h * 0.025);

  // Rough text width estimate
  const estSeriesW = seriesName.length * subFontSize * 0.6;
  const estNumW = badgeText.length * fontSize * 0.65;
  const pillW = Math.max(estSeriesW, estNumW) + paddingX * 2 + 20;
  const pillH = subFontSize + fontSize + paddingY * 3 + 8;
  const pillX = w - pillW - Math.round(w * 0.03);
  const pillY = h - pillH - Math.round(h * 0.03);
  const radius = Math.round(pillH * 0.25);

  const seriesTextX = pillX + (pillW - estSeriesW) / 2;
  const seriesTextY = pillY + paddingY + subFontSize;
  const numTextX = pillX + (pillW - estNumW) / 2;
  const numTextY = pillY + paddingY * 2 + subFontSize + fontSize + 4;

  const overlay = Buffer.from(`
    <svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}"
            rx="${radius}" ry="${radius}" fill="rgba(0,0,0,0.7)" />
      <text x="${seriesTextX}" y="${seriesTextY}"
            fill="rgba(255,255,255,0.9)" font-family="sans-serif"
            font-size="${subFontSize}px" text-anchor="middle">${escapeXml(seriesName)}</text>
      <text x="${numTextX}" y="${numTextY}"
            fill="#ffd700" font-family="sans-serif" font-weight="bold"
            font-size="${fontSize}px" text-anchor="middle">${escapeXml(badgeText)}</text>
    </svg>
  `);

  return sharp(coverBuffer)
    .resize(w, h, { fit: 'inside', withoutEnlargement: true })
    .composite([{ input: overlay, top: 0, left: 0 }])
    .png()
    .toBuffer();
}

// GET /api/books/[id]/cover -> PNG cover with optional series badge overlay
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const book = getBook(parseInt(id, 10));
  if (!book) return new NextResponse('not found', { status: 404 });

  const cachedPath = join(COVER_CACHE, `${id}.png`);

  // 1) Check pre-generated cache (from batch script — has "of N" totals)
  if (existsSync(cachedPath)) {
    const data = await new Promise<Buffer>((resolve, reject) =>
      readFile(cachedPath, (err, buf) => err ? reject(err) : resolve(buf)));
    return new NextResponse(new Uint8Array(data), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' },
    });
  }

  // 2) On-the-fly badge for series books not yet cached
  if (book.series && book.series_index != null) {
    try {
      let coverBuffer: Buffer | null = null;
      if (book.cover_path && existsSync(book.cover_path)) {
        coverBuffer = await new Promise<Buffer>((resolve, reject) =>
          readFile(book.cover_path!, (err, buf) => err ? reject(err) : resolve(buf)));
      } else if (book.cover_href) {
        const cover = await extractCover(book.epub_path, book.cover_href);
        if (cover) coverBuffer = cover.data;
      }
      if (coverBuffer) {
        const total = seriesCount(book.series);
        const badged = await overlayBadge(
          coverBuffer, book.series, book.series_index, total);
        // Cache asynchronously (don't block response)
        writeFile(cachedPath, badged, () => {});
        return new NextResponse(new Uint8Array(badged), {
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' },
        });
      }
    } catch {
      /* fall through to original cover */
    }
  }

  // 3) Original cover (no series, or cover extraction failed)
  try {
    if (book.cover_path) {
      const data = await new Promise<Buffer>((resolve, reject) =>
        readFile(book.cover_path!, (err, buf) => err ? reject(err) : resolve(buf)));
      const ext = book.cover_path.toLowerCase().split('.').pop();
      const type = ext === 'png' ? 'image/png' : 'image/jpeg';
      return new NextResponse(new Uint8Array(data), {
        headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=604800' },
      });
    }
    if (book.cover_href) {
      const cover = await extractCover(book.epub_path, book.cover_href);
      if (cover) {
        return new NextResponse(new Uint8Array(cover.data), {
          headers: { 'Content-Type': cover.type, 'Cache-Control': 'public, max-age=604800' },
        });
      }
    }
  } catch {
    /* fall through to 404 */
  }
  return new NextResponse('no cover', { status: 404 });
}
