import { NextResponse } from 'next/server';
import { getBook, getProgress, coverVersion } from '../_lib/db';
import { parseStructure, chapterSegments } from '../_lib/epub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Chapters are considered "real" if they have enough content AND
// their title doesn't match a frontmatter/backmatter pattern. This
// combines word-count detection (catches "Chapter 3" stubs with 5
// words) with title-pattern detection (catches "Copyright" / "About
// the Author" even when they have 100+ words of legal text).
//
// Real narrative chapters always pass both checks. The threshold of
// 50 words is intentionally generous to keep edge-case real chapters
// (very short interludes, short epigraphs).
const MIN_CHAPTER_WORDS = 50;
// Mirrors the FRONTMATTER regex in scripts/precompute_panels.py and
// the UI TOC filter — but expanded to catch backmatter too.
const NON_NARRATIVE_TITLE = /^(copyright|title page|dedication|epigraph|contents|table of contents|about the author|acknowledg|also by|cover|map|colophon|mailing list|patreon|why do we keep meeting|one more!|the page where|connect with|author newsletter|review|please review)\b/i;
// Catch promotional backmatter whose title doesn't START with a known
// keyword but CONTAINS one (e.g. "The page where we tout Facebook...").
const NON_NARRATIVE_TITLE_CONTAINS = /\b(facebook groups?|newsletter|review|please review|connect with|sign up for|mailing list|patreon|goodreads|bookbub)\b/i;

export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const book = getBook(parseInt(id, 10));
  if (!book) return NextResponse.json({ error: 'not found' }, { status: 404 });

  let chapters: { idx: number; title: string }[] = [];
  let droppedChapters: { idx: number; title: string; words?: number }[] = [];
  let chapterError: string | null = null;
  try {
    const struct = await parseStructure(book.epub_path);
    // Fetch segments for each spine item in parallel to count words.
    // Cached after first call (structCache + the zip loader's own cache).
    const counts = await Promise.all(
      struct.chapters.map(async (c) => {
        try {
          const segs = await chapterSegments(book.epub_path, c.href);
          return segs.reduce((n, s) => n + s.split(/\s+/).filter(Boolean).length, 0);
        } catch {
          return 0;
        }
      }),
    );
    for (let i = 0; i < struct.chapters.length; i++) {
      const c = struct.chapters[i];
      const w = counts[i];
      // A chapter is kept only if it has enough content AND its title
      // doesn't match frontmatter/backmatter patterns.
      const titleLooksFront = NON_NARRATIVE_TITLE.test((c.title || '').trim())
                            || NON_NARRATIVE_TITLE_CONTAINS.test((c.title || '').trim());
      const keep = w >= MIN_CHAPTER_WORDS && !titleLooksFront;
      if (keep) {
        chapters.push({ idx: c.idx, title: c.title });
      } else {
        droppedChapters.push({ idx: c.idx, title: c.title, words: w });
      }
    }
  } catch (e) {
    chapterError = (e as Error).message;
  }

  const progress = getProgress(book.id) || null;

  return NextResponse.json({
    id: book.id,
    title: book.title,
    author: book.author,
    series: book.series,
    series_index: book.series_index,
    pubdate: book.pubdate,
    tags: book.tags,
    description: book.description,
    language: book.language,
    cover: book.has_cover ? `/api/books/${book.id}/cover?v=${coverVersion(book.id)}` : null,
    chapters,
    chapterCount: chapters.length,
    // Expose dropped chapters so the UI can show a hint ("12 hidden: title pages, etc.")
    // and so debug tools can inspect what's filtered.
    droppedChapterCount: droppedChapters.length,
    chapterError,
    progress,
  });
}
