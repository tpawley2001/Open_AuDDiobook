#!/usr/bin/env python3
"""Index the EPUB library into a SQLite DB for the Mission Control audiobook reader.

Walks the library for every `.epub`. For each book:
  * if a sibling `metadata.opf` exists (Calibre layout) it is parsed (richer);
  * otherwise the OPF embedded inside the EPUB zip is parsed;
  * failing that, title/author are guessed from the filename.

Rows are upserted keyed by epub_path, so the script is re-runnable to refresh.
Cover handling: a sibling cover.(jpg|png) is recorded as cover_path; otherwise the
cover image *inside* the EPUB is recorded as cover_href so the API can extract it.
Stdlib only.

Usage:
    python3 scripts/index_audiobooks.py [LIBRARY_DIR] [DB_PATH]
"""
import os
import re
import sys
import glob
import html
import hashlib
import sqlite3
import zipfile
import posixpath
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

LIBRARY = sys.argv[1] if len(sys.argv) > 1 else os.environ.get(
    "AUDIOBOOK_LIBRARY",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                 "..", "books"))
DB_PATH = sys.argv[2] if len(sys.argv) > 2 else os.environ.get(
    "AUDIOBOOK_DB",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                 "data", "audiobooks.db"))

OPF_NS = "http://www.idpf.org/2007/opf"
DC_NS = "http://purl.org/dc/elements/1.1/"
CONTAINER_NS = "urn:oasis:names:tc:opendocument:xmlns:container"
NS = {"opf": OPF_NS, "dc": DC_NS}

SCHEMA = """
CREATE TABLE IF NOT EXISTS books (
    id            INTEGER PRIMARY KEY,
    calibre_id    TEXT,
    title         TEXT NOT NULL,
    author        TEXT,
    author_sort   TEXT,
    series        TEXT,
    series_index  REAL,
    pubdate       TEXT,           -- ISO 8601 publication date (dc:date)
    tags          TEXT,           -- raw subject list, comma-joined
    genres        TEXT,           -- normalized genre list, comma-joined (UI filter)
    description   TEXT,
    language      TEXT,
    source        TEXT,          -- 'calibre' | 'embedded' | 'filename'
    dir_path      TEXT NOT NULL,
    epub_path     TEXT NOT NULL UNIQUE,
    cover_path    TEXT,          -- filesystem cover, if any
    cover_href    TEXT,          -- cover path inside the epub zip, if any
    has_cover     INTEGER DEFAULT 0,
    indexed_at    TEXT,          -- ISO 8601 — when this row was added to our DB
    sha256        TEXT,          -- content hash, populated lazily by dedupe
    file_size     INTEGER,       -- cached size in bytes
    file_mtime    REAL           -- st_mtime of epub on disk (Unix timestamp)
);
-- Indexes that ONLY reference columns present in v1 of the schema (title,
-- author, series). The newer indexes (on `genres`, `pubdate`, `indexed_at`,
-- `sha256`, `file_size`) are created by the migration in main() so they can
-- be skipped on DBs that are missing those columns.
CREATE INDEX IF NOT EXISTS idx_books_title  ON books(title);
CREATE INDEX IF NOT EXISTS idx_books_author ON books(author);
CREATE INDEX IF NOT EXISTS idx_books_series ON books(series);

CREATE TABLE IF NOT EXISTS progress (
    book_id       INTEGER PRIMARY KEY,
    chapter_idx   INTEGER DEFAULT 0,
    seg_idx       INTEGER DEFAULT 0,
    position_sec  REAL    DEFAULT 0,
    voice         TEXT,
    speed         REAL,
    updated_at    TEXT
);

-- Manual, named, many-per-book markers (the "drop a bookmark, return later"
-- feature) — distinct from the single auto-resume `progress` row above.
CREATE TABLE IF NOT EXISTS bookmarks (
    id            INTEGER PRIMARY KEY,
    book_id       INTEGER NOT NULL,
    chapter_idx   INTEGER NOT NULL DEFAULT 0,
    seg_idx       INTEGER NOT NULL DEFAULT 0,
    position_sec  REAL    DEFAULT 0,
    label         TEXT,           -- optional user label
    excerpt       TEXT,           -- snippet of the bookmarked segment, for display
    created_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id);
"""

TAG_RE = re.compile(r"<[^>]+>")


def normalize_genres(tags):
    """Turn a raw `tags` string (comma-joined dc:subject list, possibly
    Calibre "Category.Subcategory" syntax) into a clean genre list suitable
    for an in-UI filter chip strip.

    - splits on comma
    - for "Children's Books.4-7" keeps the parent ("Children's Books")
    - trims whitespace, strips surrounding quotes
    - preserves first-seen order, dedupes case-insensitively
    - drops empties and overly long tokens
    """
    if not tags:
        return []
    seen, out = set(), []
    for raw in str(tags).split(","):
        g = raw.strip().strip('"').strip("'")
        if not g:
            continue
        # Calibre stores categories like "Fiction.Thrillers" or
        # "Children's Books.4-7" — keep the parent category.
        g = g.split(".", 1)[0].strip()
        if not g or len(g) > 60:
            continue
        key = g.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(g)
    return out


def strip_html(s):
    if not s:
        return None
    s = html.unescape(s)
    s = TAG_RE.sub(" ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s or None


def _text(el):
    return el.text.strip() if el is not None and el.text else None


def parse_metadata(root):
    """Parse a <package> root element into a metadata dict, or None."""
    md = root.find("opf:metadata", NS)
    if md is None:
        return None
    title = _text(md.find("dc:title", NS))
    if not title:
        return None

    authors, author_sort = [], None
    for cr in md.findall("dc:creator", NS):
        role = cr.get(f"{{{OPF_NS}}}role")
        name = (cr.text or "").strip()
        if not name:
            continue
        if role in (None, "aut"):
            authors.append(name)
            if author_sort is None:
                author_sort = cr.get(f"{{{OPF_NS}}}file-as")

    calibre_id = None
    for ident in md.findall("dc:identifier", NS):
        if ident.get(f"{{{OPF_NS}}}scheme") == "calibre":
            calibre_id = (ident.text or "").strip()

    tags = [t for t in (_text(s) for s in md.findall("dc:subject", NS)) if t]

    series = series_index = None
    cover_id = None
    for m in md.findall("opf:meta", NS):
        name = m.get("name")
        if name == "calibre:series":
            series = m.get("content")
        elif name == "calibre:series_index":
            try:
                series_index = float(m.get("content"))
            except (TypeError, ValueError):
                pass
        elif name == "cover":
            cover_id = m.get("content")

    return {
        "calibre_id": calibre_id,
        "title": title,
        "author": ", ".join(authors) if authors else None,
        "author_sort": author_sort,
        "series": series,
        "series_index": series_index,
        "pubdate": _text(md.find("dc:date", NS)),
        "tags": ", ".join(tags) if tags else None,
        "description": strip_html(_text(md.find("dc:description", NS))),
        "language": _text(md.find("dc:language", NS)),
        "_cover_id": cover_id,
    }


def cover_href_from_package(root, opf_dir, cover_id):
    """Resolve the cover image's path inside the zip from the manifest."""
    manifest = root.find("opf:manifest", NS)
    if manifest is None:
        return None
    items = manifest.findall("opf:item", NS)
    href = None
    # 1) properties="cover-image" (EPUB3)
    for it in items:
        if "cover-image" in (it.get("properties") or ""):
            href = it.get("href")
            break
    # 2) <meta name=cover content=ID> -> matching item id (EPUB2)
    if not href and cover_id:
        for it in items:
            if it.get("id") == cover_id:
                href = it.get("href")
                break
    # 3) any image item whose id/href mentions "cover"
    if not href:
        for it in items:
            mt = it.get("media-type") or ""
            if mt.startswith("image/") and "cover" in (
                    (it.get("id") or "") + (it.get("href") or "")).lower():
                href = it.get("href")
                break
    if not href:
        return None
    return posixpath.normpath(posixpath.join(opf_dir, href))


def parse_embedded(epub_path):
    """Open the EPUB zip, find + parse its OPF, return (meta, cover_href)."""
    try:
        with zipfile.ZipFile(epub_path) as z:
            names = set(z.namelist())
            try:
                container = z.read("META-INF/container.xml")
            except KeyError:
                return None, None
            croot = ET.fromstring(container)
            rootfile = croot.find(f".//{{{CONTAINER_NS}}}rootfile")
            if rootfile is None:
                return None, None
            opf_name = rootfile.get("full-path")
            if not opf_name or opf_name not in names:
                return None, None
            proot = ET.fromstring(z.read(opf_name))
            meta = parse_metadata(proot)
            if not meta:
                return None, None
            cover = cover_href_from_package(
                proot, posixpath.dirname(opf_name), meta.get("_cover_id"))
            if cover and cover not in names:
                cover = None
            return meta, cover
    except (zipfile.BadZipFile, ET.ParseError, OSError):
        return None, None


def clean_series_name(raw):
    """Post-process a series name to remove common artifacts."""
    if not raw:
        return None
    import re as _re
    s = raw.strip()
    # Strip trailing " NN-" or " N-" artifacts (e.g. "A Song Of Ice And Fire 01-")
    s = _re.sub(r'\s+\d{1,2}-(?:\d{1,2})?\s*$', '', s).strip()
    # Fix apostrophe case: "Devil'S Reach" -> "Devil's Reach"
    s = s.replace("'S ", "'s ").replace("'S", "'s")
    # Fix "Mc" suffix -> "MC"
    if s.endswith(' Mc'):
        s = s[:-3] + ' MC'
    # Reject "Stand-Alone" (not a real series)
    if s.lower() in ('stand-alone', 'standalone', 'stand alone'):
        return None
    # Reject short garbage (2-3 char abbreviations like "Hh-", "Ss-")
    if len(s) <= 3:
        return None
    # Fix stray dash-space: "Club- Houston" -> "Club - Houston"
    s = _re.sub(r'(\w)-\s', r'\1 - ', s)
    return s if len(s) > 3 else None


def meta_from_filename(epub_path):
    base = os.path.splitext(os.path.basename(epub_path))[0]
    title, author = base, None

    # Try to extract series from [Bracket N] pattern in filename or dirname
    series, series_index = None, None
    dn = os.path.basename(os.path.dirname(epub_path))
    combined = dn + ' / ' + base
    bracket_matches = list(re.finditer(r'\[([^\]]+?)\s*(\d+(?:\.\d+)?)\s*\]', combined, re.I))
    if bracket_matches:
        # Take the last bracket (most specific to this book)
        raw_name = bracket_matches[-1].group(1).strip().strip('_')
        raw_num = float(bracket_matches[-1].group(2))
        # Skip generic patterns like [epub], [retail], [illus]
        generic = {'epub', 'retail', 'illus', 'illustrated', 'cover',
                   'v5', 'v5.0', 'v6', 'v6.0', 'v4', 'v4.0', 't1'}
        if raw_name.lower() not in generic:
            series = raw_name.title() if raw_name.isupper() and len(raw_name) > 3 else raw_name.title()
            series_index = raw_num

    # Pattern 2: "Series Name N - Title" in dirname (e.g. "Jack Ryan 1 - Without Remorse")
    if not series:
        m = re.search(r'^([A-Za-z][A-Za-z\s\.\'\-]{2,}?)\s+(\d{1,2})\s*[-\u2013]\s*', dn)
        if m:
            name = m.group(1).strip()
            num = float(m.group(2))
            if len(name) > 3 and not name[-1].isdigit():
                series = name.title()
                series_index = num

    # Pattern 2b: "<author prefix> - Series Name NN - Title" — the series name
    # sits between two dashes, preceded by an author chunk that may contain a
    # comma (e.g. "Dinniman, Matt - Dungeon Crawler Carl 08 - A Parade of
    # Horribles"). Pattern 2 is anchored at ^ and the leading "Lastname, First"
    # comma breaks it, so this catches the common scene-release layout. The
    # bracketed "[Series NN]" form is handled by Pattern 1 above and wins first.
    if not series:
        m = re.search(r'[-–]\s*([A-Z][A-Za-z\s\.\'&]{3,}?)\s+(\d{1,2})\s*[-–]\s', dn)
        if m:
            name = m.group(1).strip()
            num = float(m.group(2))
            if len(name) > 3 and not name[-1].isdigit():
                series = name.title()
                series_index = num

    # Pattern 3: "Book N" in filename (e.g. "Series Name Book 3 - Title")
    if not series:
        m = re.search(r'([A-Z][A-Za-z\s]{3,}?)\s+Book\s+(\d+)', combined, re.I)
        if m:
            name = m.group(1).strip()
            num = float(m.group(2))
            if len(name) > 3:
                series = name.title()
                series_index = num

    # Pattern 4: "(Series Name #N)" or "(Series Name Book N)" in title/filename
    if not series:
        m = re.search(r'\(([A-Z][A-Za-z\s]{3,}?)\s+(?:Book\s+)?#?(\d+)\)', combined)
        if m:
            name = m.group(1).strip()
            num = float(m.group(2))
            if len(name) > 3:
                series = name.title()
                series_index = num

    # Pattern 5: "Title: Series Name Book N" / "Title: Series Name, Book N"
    # / "Series Name, Book N" (comma variant) at end of filename.
    # (e.g. "The Butcher's Masquerade: Dungeon Crawler Carl Book 5"
    #       "A Parade of Horribles - Dungeon Crawler Carl, Book 8")
    if not series:
        # First try colon-delimited form (allows apostrophes/ampersands/dots in name)
        m = re.search(r':\s+([A-Z][A-Za-z\s\'&\.]{3,}?)\s*(?:,)?\s*Book\s+(\d+(?:\.\d+)?)\s*$', base, re.I)
        if not m:
            # Then try comma-delimited form (more permissive char class for series name)
            m = re.search(r'\b([A-Z][A-Za-z][A-Za-z\s\'&\.]{2,}?)\s*,\s*Book\s+(\d+(?:\.\d+)?)\s*$', base, re.I)
        if m:
            name = m.group(1).strip().rstrip(',')
            num = float(m.group(2))
            if len(name) > 3:
                series = name.title()
                series_index = num

    if " - " in base:
        left, right = base.rsplit(" - ", 1)
        # Heuristic: "Title - Author" (author is the shorter, name-like tail)
        if len(right) <= 40:
            title, author = left.strip(), right.strip() or None
    title = re.sub(r"\s+", " ", title).strip() or base
    return {"calibre_id": None, "title": title, "author": author,
            "author_sort": None, "series": series, "series_index": series_index,
            "pubdate": None, "tags": None, "description": None,
            "language": None, "_cover_id": None}


def find_fs_cover(dir_path):
    for name in ("cover.jpg", "cover.jpeg", "cover.png"):
        p = os.path.join(dir_path, name)
        if os.path.exists(p):
            return p
    return None


def sha256_file(path):
    """Full hex SHA-256 of file contents. Returns None on read error."""
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def file_size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return None


def file_mtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return None


def main():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    db.executescript(SCHEMA)

    # Idempotent migration for DBs created before the `genres` column /
    # the new indexes existed. Order matters: add the column FIRST (it may
    # not exist yet on an old DB), then create the indexes that reference it.
    cur = db.execute("PRAGMA table_info(books)")
    cols = {row[1] for row in cur.fetchall()}
    if "genres" not in cols:
        db.execute("ALTER TABLE books ADD COLUMN genres TEXT")
        print("Migration: added books.genres column")
        cols.add("genres")
    # Re-run the index portion of SCHEMA now that columns are guaranteed
    # to exist. CREATE INDEX IF NOT EXISTS is a no-op for indexes that
    # already exist, so this is safe to run on every invocation.
    db.executescript("""
        CREATE INDEX IF NOT EXISTS idx_books_genres ON books(genres);
        CREATE INDEX IF NOT EXISTS idx_books_pubdate ON books(pubdate);
        CREATE INDEX IF NOT EXISTS idx_books_indexed_at ON books(indexed_at);
    """)
    # Second migration: the dedupe tool added sha256 / file_size columns
    # (and matching indexes). These are intentionally NOT in the base schema
    # above because old DBs would choke on the CREATE INDEX statements.
    for col, decl in (("sha256", "TEXT"), ("file_size", "INTEGER")):
        if col not in cols:
            db.execute(f"ALTER TABLE books ADD COLUMN {col} {decl}")
            print(f"Migration: added books.{col} column")
            cols.add(col)
    if "file_mtime" not in cols:
        db.execute("ALTER TABLE books ADD COLUMN file_mtime REAL")
        print("Migration: added books.file_mtime column")
        cols.add("file_mtime")
    db.executescript("""
        CREATE INDEX IF NOT EXISTS idx_books_sha256 ON books(sha256);
        CREATE INDEX IF NOT EXISTS idx_books_file_size ON books(file_size);
    """)
    # back-fill rows where genres is null but tags is set
    pending = db.execute(
        "SELECT id, tags FROM books WHERE (genres IS NULL OR genres = '') "
        "AND tags IS NOT NULL AND tags != ''"
    ).fetchall()
    if pending:
        for row_id, tags in pending:
            db.execute(
                "UPDATE books SET genres = ? WHERE id = ?",
                (", ".join(normalize_genres(tags)) or None, row_id),
            )
        db.commit()
        print(f"Migration: back-filled genres for {len(pending)} books")

    # Cache of existing (file_size, sha256) keyed by epub_path so re-runs only
    # re-hash files whose size changed (or that are new). Keeps the dedupe
    # (content-hash) view accurate without paying the full hash cost every run.
    hash_cache = {
        row[0]: (row[1], row[2])
        for row in db.execute("SELECT epub_path, file_size, sha256 FROM books")
    }

    # Set of epub_paths that already exist in the DB. Used to detect NEW books
    # (rows being inserted vs. updated) so post-processing (cover overlay +
    # listening time) can run per-new-book rather than re-scanning the whole
    # library on every watchdog tick.
    existing_paths = set(hash_cache.keys())

    now = datetime.now(timezone.utc).isoformat()
    n = {"calibre": 0, "embedded": 0, "filename": 0}
    hashed_now = reused = 0
    total_seen = 0

    # Track book IDs of NEWLY inserted rows (not updates) so post-processing
    # scripts (cover overlay + listening time) can target only those books.
    # Also track existing books in the SAME SERIES as any newly inserted book
    # so the overlay script can regenerate their cover badges with the
    # correct updated "of N" total (e.g. adding book 5 of 6 should bump
    # books 1-4 from "of 5" to "of 6").
    new_book_ids = []
    affected_series_names = set()
    for dirpath, _dirs, files in os.walk(LIBRARY):
        epubs = sorted(f for f in files if f.lower().endswith(".epub"))
        if not epubs:
            continue
        sibling_opf = os.path.join(dirpath, "metadata.opf")
        has_sibling_opf = "metadata.opf" in files
        for fname in epubs:
            total_seen += 1
            epub_path = os.path.join(dirpath, fname)
            meta = source = cover_href = None

            if has_sibling_opf:
                try:
                    root = ET.parse(sibling_opf).getroot()
                    meta = parse_metadata(root)
                    if meta:
                        source = "calibre"
                        cover_href = cover_href_from_package(
                            root, "", meta.get("_cover_id"))
                except ET.ParseError:
                    meta = None

            if not meta:
                meta, cover_href = parse_embedded(epub_path)
                if meta:
                    source = "embedded"

            if not meta:
                meta = meta_from_filename(epub_path)
                source = "filename"

            # If meta came from calibre/embedded but lacks series info,
            # fall back to the filename parser just for series fields.
            # This preserves filename-extracted series info across reindexes
            # even when the EPUB's own metadata doesn't carry it (common for
            # EPUBs whose titles mention series info like "Book 5" but whose
            # <meta name="calibre:series"> tags are absent).
            if meta is not None and source in ("calibre", "embedded") and not meta.get("series"):
                fname_meta = meta_from_filename(epub_path)
                if fname_meta.get("series"):
                    meta["series"] = fname_meta["series"]
                    meta["series_index"] = fname_meta["series_index"]

            fs_cover = find_fs_cover(dirpath)
            # cover_href only meaningful when there is no filesystem cover and
            # it points inside this epub (calibre sibling hrefs are filesystem)
            if source == "calibre":
                cover_href = None  # calibre cover is the sibling cover.jpg
            has_cover = 1 if (fs_cover or cover_href) else 0
            genres_str = ", ".join(normalize_genres(meta.get("tags"))) or None

            # Content hash for the dedupe (content-hash) view. Reuse the cached
            # sha256 when the file size is unchanged; only (re-)hash new or
            # modified files so re-runs stay fast.
            size = file_size(epub_path)
            mtime = file_mtime(epub_path)
            cached_size, cached_sha = hash_cache.get(epub_path, (None, None))
            if cached_sha is not None and cached_size == size:
                sha = cached_sha
                reused += 1
            else:
                sha = sha256_file(epub_path)
                hashed_now += 1

            db.execute(
                """INSERT INTO books
                     (calibre_id,title,author,author_sort,series,series_index,
                      pubdate,tags,genres,description,language,source,dir_path,
                      epub_path,cover_path,cover_href,has_cover,indexed_at,
                      sha256,file_size,file_mtime)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(epub_path) DO UPDATE SET
                      calibre_id=excluded.calibre_id, title=excluded.title,
                      author=excluded.author, author_sort=excluded.author_sort,
                      series=excluded.series, series_index=excluded.series_index,
                      pubdate=excluded.pubdate, tags=excluded.tags,
                      genres=excluded.genres,
                      description=excluded.description, language=excluded.language,
                      source=excluded.source, dir_path=excluded.dir_path,
                      cover_path=excluded.cover_path, cover_href=excluded.cover_href,
                      has_cover=excluded.has_cover,
                      sha256=excluded.sha256, file_size=excluded.file_size,
                      file_mtime=excluded.file_mtime""",
                (meta["calibre_id"], meta["title"], meta["author"],
                 meta["author_sort"], meta["series"], meta["series_index"],
                 meta["pubdate"], meta["tags"], genres_str,
                 meta["description"], meta["language"], source, dirpath,
                 epub_path, fs_cover, cover_href, has_cover, now,
                 sha, size, mtime),
            )
            n[source] += 1

            # If this epub_path was NOT in the DB at scan start, this is a new
            # book. Record its ID for downstream post-processing (cover overlay
            # + listening time estimation). Safe to query by path since the
            # UNIQUE constraint on epub_path guarantees exactly one match.
            if epub_path not in existing_paths:
                new_id = db.execute(
                    "SELECT id FROM books WHERE epub_path = ?", (epub_path,)
                ).fetchone()
                if new_id:
                    new_book_ids.append(new_id[0])
                # If this new book has a series, mark that series as affected
                # so existing books in the same series also get their cover
                # badge regenerated with the new "of N" total.
                if meta.get("series"):
                    affected_series_names.add(meta["series"])
            if total_seen % 500 == 0:
                db.commit()
                print(f"  ...{total_seen} epubs processed", flush=True)

    db.commit()
    total = db.execute("SELECT COUNT(*) FROM books").fetchone()[0]
    with_genres = db.execute(
        "SELECT COUNT(*) FROM books WHERE genres IS NOT NULL AND genres != ''"
    ).fetchone()[0]

    # Write the IDs of newly-inserted books (and any existing books in the
    # same series) to a sibling file so downstream scripts (cover overlay,
    # listening time) can process only those books rather than re-scanning
    # the whole library. Located next to the DB so the watchdog can pass it
    # to the next stage.
    affected_ids = set(new_book_ids)
    if affected_series_names:
        # Find existing books in any affected series (skip ones already in
        # new_book_ids since the set handles dedup)
        series_placeholders = ",".join("?" * len(affected_series_names))
        for row in db.execute(
            f"SELECT id FROM books WHERE series IN ({series_placeholders})",
            list(affected_series_names),
        ).fetchall():
            affected_ids.add(row[0])

    db.close()

    print(f"Done. epubs seen={total_seen}  "
          f"calibre={n['calibre']} embedded={n['embedded']} "
          f"filename={n['filename']}")
    print(f"Hashes: {hashed_now} computed, {reused} reused from cache")
    print(f"Total rows in DB: {total}  ({with_genres} with genres)  ->  {DB_PATH}")

    if affected_ids:
        new_ids_path = os.path.join(os.path.dirname(DB_PATH), "new_book_ids.txt")
        with open(new_ids_path, "w") as f:
            for bid in affected_ids:
                f.write(f"{bid}\n")
        print(f"Affected book IDs ({len(affected_ids)}, {len(new_book_ids)} new + "
              f"{len(affected_ids) - len(new_book_ids)} series-mates) -> {new_ids_path}")


if __name__ == "__main__":
    main()
