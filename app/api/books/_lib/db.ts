import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, COVER_CACHE_DIR } from './config';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { existsSync, readFileSync, unlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';

const execFileP = promisify(execFile);

// Path to the dedupe analyzer — runs as a subprocess so its 6,350-file hash
// pass doesn't block the Node event loop. Lives one level above app/.
const DEDUPE_SCRIPT = join(process.cwd(), 'scripts', 'dedupe_audiobooks.py');

// Single shared connection (node:sqlite is built into Node 25 here — no native dep).
let _db: DatabaseSync | null = null;
function db(): DatabaseSync {
  if (!_db) {
    _db = new DatabaseSync(DB_PATH);
    // Runtime migration: ensure the manual-bookmarks table exists even on DBs
    // created before this feature shipped (index_audiobooks.py also creates it,
    // but we must not require a re-index to start bookmarking).
    _db.exec(`
      CREATE TABLE IF NOT EXISTS bookmarks (
        id            INTEGER PRIMARY KEY,
        book_id       INTEGER NOT NULL,
        chapter_idx   INTEGER NOT NULL DEFAULT 0,
        seg_idx       INTEGER NOT NULL DEFAULT 0,
        position_sec  REAL    DEFAULT 0,
        label         TEXT,
        excerpt       TEXT,
        created_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id);
      CREATE TABLE IF NOT EXISTS read_next (
        book_id   INTEGER PRIMARY KEY,
        added_at  TEXT
      );
    `);
  }
  return _db;
}

export interface BookRow {
  id: number;
  calibre_id: string | null;
  title: string;
  author: string | null;
  author_sort: string | null;
  series: string | null;
  series_index: number | null;
  pubdate: string | null;
  tags: string | null;
  genres: string | null;
  description: string | null;
  language: string | null;
  source: string | null;
  dir_path: string;
  epub_path: string;
  cover_path: string | null;
  cover_href: string | null;
  has_cover: number;
  indexed_at: string | null;
  listening_time_secs: number | null;
}

export interface ProgressRow {
  book_id: number;
  chapter_idx: number;
  seg_idx: number;
  position_sec: number;
  voice: string | null;
  speed: number | null;
  updated_at: string | null;
}

export interface ListBookItem {
  id: number;
  title: string;
  author: string | null;
  series: string | null;
  series_index: number | null;
  has_cover: number;
  genres: string[];
  pubdate: string | null;
  indexed_at: string | null;
  listening_time_secs: number | null;
}

export interface ListResult {
  books: ListBookItem[];
  total: number;
  page: number;
  pageSize: number;
  /** Facets computed over the currently-filtered (but pre-paged) result set. */
  facets: { genres: { name: string; count: number }[] };
}

export interface ListBooksOpts {
  q?: string;
  author?: string;
  page?: number;
  pageSize?: number;
  /** Multi-select genre filter — match books whose `genres` column contains
   *  ANY of the supplied names (OR semantics). Empty/undefined = no filter. */
  genres?: string[];
  /** Indexed_at lower bound, inclusive (ISO prefix or full ISO). */
  addedFrom?: string;
  /** Indexed_at upper bound, inclusive (ISO prefix or full ISO). */
  addedTo?: string;
  /** Pubdate lower bound, inclusive. Compared as a string prefix on the
   *  ISO `pubdate` column, so callers can pass 'YYYY', 'YYYY-MM', or
   *  'YYYY-MM-DD'. */
  pubFrom?: string;
  /** Pubdate upper bound, inclusive. Same prefix-comparison rules. */
  pubTo?: string;
  /** When true, suppress byte-identical duplicate books from the listing by
   *  keeping only the lowest-id row per sha256 content hash. Different books
   *  that share metadata are kept (distinct hashes); unhashed rows are kept. */
  hideDuplicates?: boolean;
  /** Sort order. 'author' (default): author → series → title.
   *  'added': most recently indexed first.
   *  'title': alphabetical by title.
   *  'file_date': most recently modified on disk first (file_mtime). */
  sort?: 'author' | 'added' | 'title' | 'file_date';
}

/** Split a comma-joined `genres` cell into a clean, ordered string array.
 *  Mirrors the Python normalizer in scripts/index_audiobooks.py. */
function splitGenres(g: string | null): string[] {
  if (!g) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of g.split(',')) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

export function listBooks(opts: ListBooksOpts): ListResult {
  const page = Math.max(1, opts.page || 1);
  const pageSize = Math.min(120, Math.max(1, opts.pageSize || 48));
  const where: string[] = [];
  const params: Record<string, string | number> = {};

  if (opts.q && opts.q.trim()) {
    const like = `%${opts.q.trim()}%`;
    where.push(
      '(title LIKE :q OR author LIKE :q OR series LIKE :q OR tags LIKE :q OR genres LIKE :q)'
    );
    params.q = like;
  }
  if (opts.author && opts.author.trim()) {
    where.push('author = :author');
    params.author = opts.author.trim();
  }
  if (opts.genres && opts.genres.length) {
    // OR-of-LIKEs against the comma-joined `genres` cell. We pad the bounds
    // with `,` so we never get a false positive on a partial token (e.g.
    // matching "Fic" inside "Science Fiction"). One bind per genre keeps
    // prepared-statement caches happy.
    const parts = opts.genres.map((_, i) => {
      params[`g${i}`] = `%,${opts.genres![i]},%`;
      return `(',' || genres || ',') LIKE :g${i}`;
    });
    where.push(`(${parts.join(' OR ')})`);
  }
  if (opts.addedFrom) {
    where.push('indexed_at >= :addedFrom');
    params.addedFrom = opts.addedFrom;
  }
  if (opts.addedTo) {
    where.push('indexed_at <= :addedTo');
    params.addedTo = opts.addedTo;
  }
  if (opts.pubFrom) {
    where.push('pubdate >= :pubFrom');
    params.pubFrom = opts.pubFrom;
  }
  if (opts.pubTo) {
    where.push('pubdate <= :pubTo');
    params.pubTo = opts.pubTo;
  }
  if (opts.hideDuplicates) {
    // Hide only TRUE content-identical copies: keep the lowest-id row per
    // sha256 (the content hash populated by the dedupe script). This never
    // hides genuinely different books that merely share sloppy title/author
    // metadata (e.g. several "Artemis Fowl" series entries all titled
    // "Artemis Fowl"), because their bytes — and thus their sha256 — differ.
    // Rows without a hash yet (sha256 IS NULL) get a per-row group key, so
    // they are always kept rather than collapsed together. Instant.
    where.push(
      "id IN (SELECT MIN(id) FROM books GROUP BY COALESCE(sha256, 'unhashed:' || id))"
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = (db()
    .prepare(`SELECT COUNT(*) AS n FROM books ${whereSql}`)
    .get(params) as { n: number }).n;

  // Genre facet: top 30 genres by count across the currently-filtered set
  // (excluding the genre filter itself, so the chips stay stable while you
  // type or change other filters). Done in SQL via LIKE-matching each
  // distinct genre token — the column is small enough that this is fine.
  const facetRows = db().prepare(
    `SELECT genres FROM books ${whereSql}
       ${whereSql ? 'AND' : 'WHERE'} genres IS NOT NULL AND genres != ''`
  ).all(params) as Array<{ genres: string }>;
  const counts = new Map<string, number>();
  for (const r of facetRows) {
    for (const g of splitGenres(r.genres)) {
      counts.set(g, (counts.get(g) || 0) + 1);
    }
  }
  const facets = {
    genres: [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 30)
      .map(([name, count]) => ({ name, count })),
  };

  const rows = db().prepare(
        `SELECT id, title, author, series, series_index, has_cover,
                genres, pubdate, indexed_at, listening_time_secs
           FROM books ${whereSql}
           ORDER BY ${opts.sort === 'added'
             ? 'indexed_at IS NULL, indexed_at DESC, title'
             : opts.sort === 'title'
             ? 'title COLLATE NOCASE, author_sort IS NULL, author_sort, author'
             : opts.sort === 'file_date'
             ? 'file_mtime IS NULL, file_mtime DESC, title'
             : 'author_sort IS NULL, author_sort, author, series, series_index, title'}
           LIMIT :limit OFFSET :offset`
  ).all({ ...params, limit: pageSize, offset: (page - 1) * pageSize }) as Array<{
    id: number; title: string; author: string | null; series: string | null;
    series_index: number | null; has_cover: number;
    genres: string | null; pubdate: string | null; indexed_at: string | null;
    listening_time_secs: number | null;
  }>;

  const books: ListBookItem[] = rows.map((r) => ({
    id: r.id, title: r.title, author: r.author, series: r.series,
    series_index: r.series_index, has_cover: r.has_cover,
    genres: splitGenres(r.genres),
    pubdate: r.pubdate, indexed_at: r.indexed_at,
    listening_time_secs: r.listening_time_secs,
  }));

  return { books, total, page, pageSize, facets };
}

export interface InProgressItem extends Pick<BookRow,
  'id' | 'title' | 'author' | 'series' | 'series_index' | 'has_cover'> {
  chapter_idx: number;
  seg_idx: number;
  updated_at: string | null;
}

// Books the user has started, most-recently-read first.
export function listInProgress(limit = 12): InProgressItem[] {
  return db().prepare(
    `SELECT b.id, b.title, b.author, b.series, b.series_index, b.has_cover,
            p.chapter_idx, p.seg_idx, p.updated_at
       FROM progress p
       JOIN books b ON b.id = p.book_id
      ORDER BY p.updated_at IS NULL, p.updated_at DESC
      LIMIT :limit`
  ).all({ limit }) as InProgressItem[];
}

export function getBook(id: number): BookRow | undefined {
  return db().prepare('SELECT * FROM books WHERE id = ?').get(id) as BookRow | undefined;
}

/** The "of M" total used by the cover series-number badge: the series LENGTH,
 *  = max(books owned, highest book number). A bare COUNT(*) would render
 *  nonsense like "#8 of 7" when a middle book is missing from the library
 *  (e.g. owning Dungeon Crawler Carl 1,2,4-8 but not 3). The highest index is
 *  capped at 200 so a corrupt index (a year mis-parsed as a number) can't
 *  inflate the total. Mirrors series_totals in scripts/overlay_series_covers.py
 *  so the on-the-fly route and the batch script render identical badges. */
export function seriesCount(series: string): number {
  const row = db().prepare(
    `SELECT COUNT(*) AS n, MAX(series_index) AS mx FROM books
      WHERE series = ? AND series_index IS NOT NULL`
  ).get(series) as { n: number; mx: number | null } | undefined;
  if (!row) return 0;
  const mx = row.mx != null ? Math.floor(row.mx) : 0;
  return row.n < mx && mx <= 200 ? mx : row.n;
}

/** Cache-busting version token for a book's cover URL. Returns the mtime
 *  (seconds) of the pre-generated badge PNG, so the URL changes whenever the
 *  overlay is regenerated (e.g. a series total bumps from "of 7" to "of 8").
 *  Without this, the cover route's 7-day Cache-Control means browsers keep
 *  serving the OLD (often pill-less) cover for a week after it's fixed.
 *  Falls back to 0 when no badge file exists yet (raw cover / not-yet-rendered). */
export function coverVersion(id: number): number {
  try {
    return Math.floor(statSync(join(COVER_CACHE_DIR, `${id}.png`)).mtimeMs / 1000);
  } catch {
    return 0;
  }
}

export function getProgress(bookId: number): ProgressRow | undefined {
  return db().prepare('SELECT * FROM progress WHERE book_id = ?')
    .get(bookId) as ProgressRow | undefined;
}

export function deleteProgress(bookId: number): boolean {
  const result = db().prepare('DELETE FROM progress WHERE book_id = ?').run(bookId);
  return (result as any).changes > 0;
}

export function saveProgress(p: {
  book_id: number; chapter_idx: number; seg_idx: number;
  position_sec: number; voice?: string | null; speed?: number | null;
}): void {
  db().prepare(
    `INSERT INTO progress
       (book_id, chapter_idx, seg_idx, position_sec, voice, speed, updated_at)
     VALUES (:book_id, :chapter_idx, :seg_idx, :position_sec, :voice, :speed, :updated_at)
     ON CONFLICT(book_id) DO UPDATE SET
       chapter_idx=excluded.chapter_idx, seg_idx=excluded.seg_idx,
       position_sec=excluded.position_sec, voice=excluded.voice,
       speed=excluded.speed, updated_at=excluded.updated_at`
  ).run({
    book_id: p.book_id,
    chapter_idx: p.chapter_idx,
    seg_idx: p.seg_idx,
    position_sec: p.position_sec,
    voice: p.voice ?? null,
    speed: p.speed ?? null,
    updated_at: new Date().toISOString(),
  });
}

// ============================ To Read Next ============================
// A user-curated queue of books to pick up next — added from the library
// grid (right-click on desktop, long-press on mobile), removed manually.

export interface ReadNextItem extends Pick<BookRow,
  'id' | 'title' | 'author' | 'series' | 'series_index' | 'has_cover' | 'listening_time_secs'> {
  added_at: string | null;
}

// Newest additions first, so the freshest pick leads the strip.
export function listReadNext(limit = 50): ReadNextItem[] {
  return db().prepare(
    `SELECT b.id, b.title, b.author, b.series, b.series_index, b.has_cover,
            b.listening_time_secs, r.added_at
       FROM read_next r
       JOIN books b ON b.id = r.book_id
      ORDER BY r.added_at DESC, r.book_id DESC
      LIMIT :limit`
  ).all({ limit }) as ReadNextItem[];
}

export function readNextIds(): number[] {
  return (db().prepare('SELECT book_id FROM read_next').all() as
    Array<{ book_id: number }>).map((r) => r.book_id);
}

export function addReadNext(bookId: number): boolean {
  if (!getBook(bookId)) return false;
  db().prepare(
    `INSERT INTO read_next (book_id, added_at) VALUES (?, ?)
     ON CONFLICT(book_id) DO NOTHING`
  ).run(bookId, new Date().toISOString());
  return true;
}

export function removeReadNext(bookId: number): boolean {
  const result = db().prepare('DELETE FROM read_next WHERE book_id = ?').run(bookId);
  return (result as { changes: number }).changes > 0;
}

// ============================ Bookmarks ============================
// Manual, named, MANY-per-book markers the user drops to save a spot and
// return to it later — distinct from the single auto-resume `progress` row.

export interface BookmarkRow {
  id: number;
  book_id: number;
  chapter_idx: number;
  seg_idx: number;
  position_sec: number;
  label: string | null;
  excerpt: string | null;
  created_at: string | null;
}

export function listBookmarks(bookId: number): BookmarkRow[] {
  return db().prepare(
    `SELECT * FROM bookmarks WHERE book_id = ?
      ORDER BY chapter_idx, seg_idx, id`
  ).all(bookId) as BookmarkRow[];
}

export function addBookmark(b: {
  book_id: number; chapter_idx: number; seg_idx: number;
  position_sec?: number; label?: string | null; excerpt?: string | null;
}): BookmarkRow {
  const info = db().prepare(
    `INSERT INTO bookmarks
       (book_id, chapter_idx, seg_idx, position_sec, label, excerpt, created_at)
     VALUES (:book_id, :chapter_idx, :seg_idx, :position_sec, :label, :excerpt, :created_at)`
  ).run({
    book_id: b.book_id,
    chapter_idx: b.chapter_idx,
    seg_idx: b.seg_idx,
    position_sec: b.position_sec ?? 0,
    label: b.label ?? null,
    excerpt: b.excerpt ?? null,
    created_at: new Date().toISOString(),
  });
  return db().prepare('SELECT * FROM bookmarks WHERE id = ?')
    .get(Number(info.lastInsertRowid)) as BookmarkRow;
}

export function renameBookmark(id: number, label: string): boolean {
  const result = db().prepare('UPDATE bookmarks SET label = ? WHERE id = ?')
    .run(label, id);
  return (result as { changes: number }).changes > 0;
}

export function deleteBookmark(id: number): boolean {
  const result = db().prepare('DELETE FROM bookmarks WHERE id = ?').run(id);
  return (result as { changes: number }).changes > 0;
}

// ============================ Dedupe ============================

export interface DedupeGroupMember {
  id: number; title: string; author: string | null;
  epub_path: string; dir_path: string;
  sha256: string | null; file_size: number | null;
  source: string | null; pubdate: string | null; indexed_at: string | null;
}

export interface DedupeGroup {
  key: string[];                // [normalized_title, normalized_author]
  kind: 'real' | 'ambiguous' | 'false_pos';
  n: number;
  n_distinct_sha: number;
  recommended_action: 'dedupe' | 'keep_all';
  default_keep: number[];
  default_discard: number[];
  members: DedupeGroupMember[];
}

export interface DedupeAnalysis {
  schema_version: number;
  generated_at: string;
  totals: {
    books: number;
    dupe_groups: number;
    real_dupes: number;
    ambiguous: number;
    false_positives: number;
    default_discards: number;
  };
  groups: DedupeGroup[];
}

/** Run the dedupe analyzer (Python subprocess) and return the JSON result.
 *  Skips the hashing pass if `useCache` is true and the cache is fresh. */
export async function analyzeDuplicates(useCache = false): Promise<DedupeAnalysis> {
  if (!existsSync(DEDUPE_SCRIPT)) {
    throw new Error(`dedupe script not found at ${DEDUPE_SCRIPT}`);
  }
  // execFile('python3', args) — the script is the first arg after the
  // interpreter. The script's --db is a top-level argparse arg, so it has
  // to come BEFORE the subcommand.
  const args = [DEDUPE_SCRIPT, '--db', DB_PATH, 'analyze'];
  if (useCache) args.push('--skip-hash');
  const { stdout } = await execFileP('python3', args, { maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(stdout) as DedupeAnalysis;
}

export interface DedupeDecision {
  group_key: string[];
  keep: number[];
  discard: number[];
  delete_files: boolean;
}

export interface DedupeApplyResult {
  backup: string;
  rows_deleted: number;
  files_deleted: number;
  progress_migrated: number;
  progress_lost: number;
  errors: unknown[];
  per_group: unknown[];
}

/** Apply user decisions via the Python dedupe script. Returns the JSON
 *  summary. `removeFiles` toggles whether .epub files on disk are deleted. */
export async function applyDuplicates(
  decisions: DedupeDecision[], removeFiles: boolean,
): Promise<DedupeApplyResult> {
  // The Python script reads the decisions from a file, so write to a temp
  // file and pass the path. Using a unique name avoids collisions if two
  // requests run in parallel.
  const path = join(tmpdir(), `dedupe-${Date.now()}-${process.pid}.json`);
  require('node:fs').writeFileSync(path, JSON.stringify(decisions));
  try {
    const args = [
      DEDUPE_SCRIPT, '--db', DB_PATH, 'apply', path,
    ];
    if (removeFiles) args.push('--remove-files');
    const { stdout } = await execFileP('python3', args, { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout) as DedupeApplyResult;
  } finally {
    try { unlinkSync(path); } catch { /* ignore */ }
  }
}

/** Compute a per-group display status for the UI, given the current
 *  decision state. `auto` means the user hasn't touched the group yet. */
export function summarizeDecisions(
  analysis: DedupeAnalysis,
  decisions: Record<string, { keep: number[]; discard: number[]; delete_files: boolean }>,
): { groupsAuto: number; groupsCustom: number; rowsToDiscard: number; filesToDelete: number } {
  let groupsAuto = 0, groupsCustom = 0, rowsToDiscard = 0, filesToDelete = 0;
  for (const g of analysis.groups) {
    const key = JSON.stringify(g.key);
    const dec = decisions[key];
    if (!dec || (dec.discard.length === g.default_discard.length && dec.delete_files === false)) {
      groupsAuto++;
      rowsToDiscard += g.default_discard.length;
    } else {
      groupsCustom++;
      rowsToDiscard += dec.discard.length;
      if (dec.delete_files) filesToDelete += dec.discard.length;
    }
  }
  return { groupsAuto, groupsCustom, rowsToDiscard, filesToDelete };
}
