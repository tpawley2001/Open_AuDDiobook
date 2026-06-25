import { readFile } from 'fs/promises';
import JSZip from 'jszip';

// Minimal EPUB reader: resolves the spine into an ordered chapter list and
// extracts readable text segments per chapter. Uses regex parsing (EPUB XML is
// well-formed enough for our needs) to avoid heavy XML deps.

export interface Chapter {
  idx: number;
  title: string;
  href: string;     // zip path, no anchor
}

export interface EpubStructure {
  opfDir: string;
  chapters: Chapter[];
  coverHref: string | null;
}

// ---- tiny in-memory cache of parsed structure (keyed by path+mtime-ish) ----
const structCache = new Map<string, EpubStructure>();
const MAX_CACHE = 64;

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i'))
    || tag.match(new RegExp(`${name}\\s*=\\s*'([^']*)'`, 'i'));
  return m ? m[1] : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function joinPath(dir: string, href: string): string {
  href = href.split('#')[0];
  if (!dir) return normalize(href);
  return normalize(`${dir}/${href}`);
}
function normalize(p: string): string {
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}
function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

async function loadZip(epubPath: string): Promise<JSZip> {
  const buf = await readFile(epubPath);
  return JSZip.loadAsync(buf);
}

async function readEntry(zip: JSZip, path: string): Promise<string | null> {
  const f = zip.file(path);
  return f ? f.async('string') : null;
}

export async function parseStructure(epubPath: string): Promise<EpubStructure> {
  const cached = structCache.get(epubPath);
  if (cached) return cached;

  const zip = await loadZip(epubPath);
  const container = await readEntry(zip, 'META-INF/container.xml');
  if (!container) throw new Error('no container.xml');
  const rootfile = container.match(/<rootfile\b[^>]*>/i)?.[0];
  const opfPath = rootfile && attr(rootfile, 'full-path');
  if (!opfPath) throw new Error('no OPF rootfile');
  const opf = await readEntry(zip, opfPath);
  if (!opf) throw new Error('OPF missing');
  const opfDir = dirname(opfPath);

  // manifest: id -> { href, type, props }
  const manifest = new Map<string, { href: string; type: string; props: string }>();
  for (const tag of opf.match(/<item\b[^>]*\/?>/gi) || []) {
    const id = attr(tag, 'id');
    const href = attr(tag, 'href');
    if (!id || !href) continue;
    manifest.set(id, {
      href,
      type: attr(tag, 'media-type') || '',
      props: attr(tag, 'properties') || '',
    });
  }

  // spine order
  const spine: string[] = [];
  const spineBlock = opf.match(/<spine\b[^>]*>([\s\S]*?)<\/spine>/i)?.[1] || '';
  for (const tag of spineBlock.match(/<itemref\b[^>]*\/?>/gi) || []) {
    const idref = attr(tag, 'idref');
    if (idref) spine.push(idref);
  }

  // cover image href
  let coverHref: string | null = null;
  for (const [, it] of manifest) {
    if (/cover-image/i.test(it.props) && it.type.startsWith('image/')) {
      coverHref = joinPath(opfDir, it.href); break;
    }
  }
  if (!coverHref) {
    const metaCover = (opf.match(/<meta\b[^>]*name=["']cover["'][^>]*>/i)?.[0]
      && attr(opf.match(/<meta\b[^>]*name=["']cover["'][^>]*>/i)![0], 'content')) || null;
    if (metaCover && manifest.has(metaCover)) {
      coverHref = joinPath(opfDir, manifest.get(metaCover)!.href);
    }
  }

  // TOC titles: prefer EPUB3 nav, else NCX
  const hrefTitle = await buildTocTitles(zip, opf, manifest, opfDir);

  const chapters: Chapter[] = [];
  let n = 0;
  for (const idref of spine) {
    const it = manifest.get(idref);
    if (!it) continue;
    if (!/x?html/i.test(it.type)) continue;
    const href = joinPath(opfDir, it.href);
    const title = hrefTitle.get(href)
      || hrefTitle.get(href.split('#')[0])
      || `Chapter ${n + 1}`;
    chapters.push({ idx: n, title, href });
    n++;
  }

  const struct: EpubStructure = { opfDir, chapters, coverHref };
  if (structCache.size >= MAX_CACHE) structCache.delete(structCache.keys().next().value as string);
  structCache.set(epubPath, struct);
  return struct;
}

async function buildTocTitles(
  zip: JSZip, opf: string,
  manifest: Map<string, { href: string; type: string; props: string }>,
  opfDir: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();

  // EPUB3 nav document
  let navHref: string | null = null;
  for (const [, it] of manifest) {
    if (/\bnav\b/i.test(it.props)) { navHref = joinPath(opfDir, it.href); break; }
  }
  if (navHref) {
    const nav = await readEntry(zip, navHref);
    if (nav) {
      const navDir = dirname(navHref);
      for (const a of nav.match(/<a\b[^>]*href=["'][^"']+["'][^>]*>[\s\S]*?<\/a>/gi) || []) {
        const href = attr(a, 'href');
        const text = stripTags(a.replace(/^<a\b[^>]*>/i, '').replace(/<\/a>$/i, ''));
        if (href && text) map.set(joinPath(navDir, href), text);
      }
      if (map.size) return map;
    }
  }

  // NCX (EPUB2): find toc item by media-type or spine toc attr
  let ncxHref: string | null = null;
  for (const [, it] of manifest) {
    if (it.type === 'application/x-dtbncx+xml') { ncxHref = joinPath(opfDir, it.href); break; }
  }
  if (ncxHref) {
    const ncx = await readEntry(zip, ncxHref);
    if (ncx) {
      const ncxDir = dirname(ncxHref);
      for (const np of ncx.match(/<navPoint\b[\s\S]*?<\/navPoint>/gi) || []) {
        const label = stripTags(np.match(/<navLabel\b[\s\S]*?<\/navLabel>/i)?.[0] || '');
        const src = attr(np.match(/<content\b[^>]*>/i)?.[0] || '', 'src');
        if (label && src) map.set(joinPath(ncxDir, src), label);
      }
    }
  }
  return map;
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Convert chapter XHTML into ordered, TTS-sized text segments.
const MAX_SEG = 600; // chars; keeps each Kokoro request quick to first-audio

export async function chapterSegments(
  epubPath: string, href: string,
): Promise<string[]> {
  const zip = await loadZip(epubPath);
  let html = await readEntry(zip, href);
  if (html == null) return [];

  // body only, drop non-spoken elements
  html = html.replace(/[\s\S]*?<body\b[^>]*>/i, '').replace(/<\/body>[\s\S]*$/i, '');
  html = html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '');

  // Strip page-number-only elements before text extraction.
  // These are common in print-to-ebook conversions and would be read aloud
  // as e.g. "dash dash 42 dash dash" by the TTS engine.
  //
  // Pattern 1: any element wrapping em-dash|hyphen|bracket page numbers
  //   e.g. <p class="calibre1">— 42 —</p>, <span class="pagenum">[42]</span>
  html = html.replace(
    /<(?:p|div|span|a|strong|em|h[1-6])\b[^>]*>\s*(?:[-–—]{2,}?\s*\d+\s*[-–—]{2,}?|\[\s*\d+\s*\]|\(\s*\d+\s*\)|Page\s*?\d+)\s*<\/(?:p|div|span|a|strong|em|h[1-6])>/gi,
    '',
  );
  // Pattern 2: bare paragraphs / divs / spans whose entire text is just digits
  //   e.g. <p>42</p>  <div>101</div>  <span>1206</span>
  // Conservative: only p/div/span (not headings which may hold verse numbers)
  html = html.replace(
    /<(?:p|div|span)\b[^>]*>\s*\d{1,5}\s*<\/(?:p|div|span)>/gi,
    '',
  );
  // Pattern 3: <hr/> elements often used as page separators
  html = html.replace(/<hr\b[^>]*\/?>/gi, '');

  // block boundaries -> newlines so paragraphs survive tag stripping
  html = html
    .replace(/<\/(p|div|h[1-6]|li|blockquote|br|tr|section|article)\s*>/gi, '\n')
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<h[1-6]\b[^>]*>/gi, '\n');

  const text = decodeEntities(html.replace(/<[^>]+>/g, ''))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{2,}/g, '\n');

  const paras = text.split('\n').map((p) => p.trim()).filter(Boolean);

  // Filter out paragraphs that are page-number-only artifacts (common in
  // print-to-ebook conversions). These are entire paragraphs matching:
  //   — 42 —    [42]    (42)    Page 42    42
  const PAGE_NUM_RE = /^(?:[-–—]{2,}?\s*\d+\s*[-–—]{2,}?|\[\s*\d+\s*\]|\(\s*\d+\s*\)|Page\s*?\d+|page\s*?\d+|\d{1,5})$/;
  let filtered = paras.filter((p) => !PAGE_NUM_RE.test(p));

  // Drop scene-break-only paragraphs — typically *** or * * * used as section
  // separators. Also drop any paragraph with no speakable content (only
  // punctuation, whitespace, or special characters). Kokoro returns 0-byte
  // audio for these, which causes the browser audio element to error and
  // playback to stop. Tested failures: ., !, ?, ***, * * *, •.
  const HAS_WORD_CHARS = /[a-zA-Z0-9\u00C0-\u024F\u0400-\u04FF\u4E00-\u9FFF]/;
  filtered = filtered.filter((p) => HAS_WORD_CHARS.test(p));

  const segs: string[] = [];
  for (const para of filtered) {
    if (para.length <= MAX_SEG) { segs.push(para); continue; }
    // split long paragraph on sentence boundaries, accumulate up to MAX_SEG
    const sentences = para.match(/[^.!?]+[.!?]+[\])'"`]*|\S[^.!?]*$/g) || [para];
    let cur = '';
    for (const s of sentences) {
      const t = s.trim();
      if (!t) continue;
      if (cur && (cur.length + 1 + t.length) > MAX_SEG) { segs.push(cur); cur = t; }
      else cur = cur ? `${cur} ${t}` : t;
      while (cur.length > MAX_SEG) { segs.push(cur.slice(0, MAX_SEG)); cur = cur.slice(MAX_SEG); }
    }
    if (cur) segs.push(cur);
  }
  return segs;
}

export async function extractCover(
  epubPath: string, coverHref: string,
): Promise<{ data: Buffer; type: string } | null> {
  const zip = await loadZip(epubPath);
  const f = zip.file(coverHref);
  if (!f) return null;
  const data = await f.async('nodebuffer');
  const ext = coverHref.toLowerCase().split('.').pop() || '';
  const type = ext === 'png' ? 'image/png'
    : ext === 'gif' ? 'image/gif'
    : ext === 'svg' ? 'image/svg+xml'
    : 'image/jpeg';
  return { data, type };
}
