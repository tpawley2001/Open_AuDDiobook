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
    let title = hrefTitle.get(href)
      || hrefTitle.get(href.split('#')[0])
      || '';
    // When the TOC/nav has no title for this spine item, try extracting
    // the <h1> directly from the HTML. This fixes common print-to-ebook
    // EPUBS whose nav skips chapter entries for section-opening pages.
    if (!title) {
      const html = await readEntry(zip, href);
      if (html) {
        const h1 = html.match(/<h1\b[^>]*>(.*?)<\/h1>/i);
        if (h1) {
          const raw = stripTags(h1[1]);
          if (raw) {
            // If the H1 is a bare number (e.g. "1", "38"), prefix "Chapter "
            if (/^\d{1,3}$/.test(raw.trim())) {
              title = `Chapter ${raw.trim()}`;
            } else {
              title = titleCase(raw);
            }
          }
        }
      }
    }
    // Deliberately NOT "Chapter N+1" here: N is just this item's position
    // among ALL spine entries, including front/back matter with no real
    // title (copyright pages, ad inserts, etc). Minting a numbered chapter
    // label for those collides with the real "Chapter N" that appears later
    // in the book once actual numbered chapters start — e.g. an untitled
    // copyright page at position 2 would be labeled "Chapter 2", identical
    // to (and appearing before) the real Chapter 2. "Section N" keeps a
    // stable per-book label without impersonating a real chapter number.
    if (!title) title = `Section ${n + 1}`;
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
      // nav.xhtml can also contain page-list / landmarks <nav> blocks whose
      // <a> text is page numbers / guide labels, not chapter titles. A
      // whole-document match lets those clobber real titles keyed by the
      // same href (Map.set is last-write-wins and page-list comes after
      // toc in the document). Scope to the toc block specifically; fall
      // back to the whole doc if a book's nav doesn't tag epub:type="toc"
      // explicitly (rare/malformed).
      const tocMatch = nav.match(/<nav\b[^>]*\bepub:type=["'][^"']*\btoc\b[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i);
      const tocBlock = tocMatch ? tocMatch[1] : nav;
      for (const a of tocBlock.match(/<a\b[^>]*href=["'][^"']+["'][^>]*>[\s\S]*?<\/a>/gi) || []) {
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

/** Convert ALL-CAPS or mixed text to Title Case (e.g. "PROLOGUE" → "Prologue"). */
function titleCase(s: string): string {
  // Skip if already looks like Title Case (has mixed case)
  if (/[a-z]/.test(s) && /[A-Z]/.test(s)) return s;
  return s.replace(/\w\S*/g, (w) =>
    w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
  );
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

function mimeTypeForPath(path: string): string {
  const ext = path.toLowerCase().split('.').pop() || '';
  switch (ext) {
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'svg': return 'image/svg+xml';
    case 'webp': return 'image/webp';
    default: return 'image/jpeg';
  }
}

// Serves any raw file straight out of the epub zip by its exact internal
// path (e.g. an image referenced by a chapter's <img src>). zip.file() only
// looks up entries in JSZip's in-memory file table by exact name — there's
// no filesystem access, so a path that isn't a real zip entry just misses.
export async function extractAsset(
  epubPath: string, path: string,
): Promise<{ data: Buffer; type: string } | null> {
  const zip = await loadZip(epubPath);
  const f = zip.file(path);
  if (!f) return null;
  const data = await f.async('nodebuffer');
  return { data, type: mimeTypeForPath(path) };
}

export async function extractCover(
  epubPath: string, coverHref: string,
): Promise<{ data: Buffer; type: string } | null> {
  return extractAsset(epubPath, coverHref);
}

// Convert chapter XHTML into cleaned, authentic HTML for the "Book" reading
// mode — unlike chapterSegments() (which flattens to bare TTS paragraphs and
// deliberately drops <hr>/scene-break markers), this preserves real
// formatting (italics, headings, scene breaks, inline images) so the chapter
// renders close to how the original book actually looks.
export async function chapterHtml(
  epubPath: string, href: string, bookId: number,
): Promise<string> {
  const zip = await loadZip(epubPath);
  let html = await readEntry(zip, href);
  if (html == null) return '';

  const chapterDir = dirname(href);

  // body only, drop non-visual elements
  html = html.replace(/[\s\S]*?<body\b[^>]*>/i, '').replace(/<\/body>[\s\S]*$/i, '');
  html = html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '');

  // Defense in depth before this ever hits dangerouslySetInnerHTML: strip
  // inline event handlers and javascript: URLs. These are local library
  // files, not untrusted internet content, but there's no reason to trust
  // an arbitrary downloaded EPUB's markup any more than necessary.
  html = html
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son\w+\s*=\s*'[^']*'/gi, '')
    .replace(/(href|src)(\s*=\s*)(["'])\s*javascript:[^"']*\3/gi, '$1$2$3#$3');

  // Same page-number-artifact stripping as chapterSegments() (print-to-ebook
  // conversions leave literal page numbers in the text) — but, unlike
  // chapterSegments(), do NOT strip <hr> or scene-break-only paragraphs;
  // those are real formatting a visual reader should show.
  html = html.replace(
    /<(?:p|div|span|a|strong|em|h[1-6])\b[^>]*>\s*(?:[-–—]{2,}?\s*\d+\s*[-–—]{2,}?|\[\s*\d+\s*\]|\(\s*\d+\s*\)|Page\s*?\d+)\s*<\/(?:p|div|span|a|strong|em|h[1-6])>/gi,
    '',
  );
  html = html.replace(
    /<(?:p|div|span)\b[^>]*>\s*\d{1,5}\s*<\/(?:p|div|span)>/gi,
    '',
  );

  // Rewrite relative image references (<img src>, SVG <image xlink:href>) to
  // the asset-serving API so the browser can pull them straight from the zip.
  const rewriteSrc = (_m: string, pre: string, q: string, src: string) => {
    if (/^(?:https?:|data:)/i.test(src)) return `${pre}${q}${src}${q}`;
    const zipPath = joinPath(chapterDir, src);
    return `${pre}${q}/api/books/${bookId}/asset?path=${encodeURIComponent(zipPath)}${q}`;
  };
  html = html.replace(/(<img\b[^>]*\bsrc\s*=\s*)(["'])([^"']+)\2/gi, rewriteSrc);
  html = html.replace(/(<image\b[^>]*\bxlink:href\s*=\s*)(["'])([^"']+)\2/gi, rewriteSrc);

  return html.trim();
}
