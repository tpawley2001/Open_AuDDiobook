#!/usr/bin/env python3
"""Infer series/order for books missing that metadata.

Cascade: title-pattern extraction → epub-content scan (copyright/title pages) →
series-mate matching → Wikipedia API → Open Library API.

Usage:
    python3 scripts/infer_series.py [DB_PATH] [--ids-file path]
    python3 scripts/infer_series.py [DB_PATH] [--ids ID1,ID2,...]

Without --ids-file or --ids, processes ALL books with NULL series (bulk mode).

Pipeline integration (called by process_new_books.py):
  1. after index_audiobooks.py  (which writes new_book_ids.txt)
  2. before overlay_series_covers.py
"""

import json
import os
import re
import sqlite3
import sys
import time
import urllib.parse
import urllib.request
import urllib.error
import zipfile

# ── Config ──────────────────────────────────────────────────────────────────
WIKIPEDIA_DELAY = 0.3     # seconds between Wikipedia API calls
OPENLIBRARY_DELAY = 0.3   # seconds between Open Library API calls
MAX_WIKI_PAGES = 3        # max Wikipedia search results to check per book
USER_AGENT = "AudiobooksLibrary/1.0 (series-inference script)"

# ── DB helpers ───────────────────────────────────────────────────────────────

def connect(db_path):
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    return conn


def parse_ids(args):
    """Return a set of book IDs to process, or None = all books with NULL series."""
    ids = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--ids-file" and i + 1 < len(args):
            path = args[i + 1]
            if os.path.exists(path):
                with open(path) as f:
                    ids = {int(line.strip()) for line in f if line.strip()}
            i += 2
            continue
        if a.startswith("--ids-file="):
            path = a.split("=", 1)[1]
            if os.path.exists(path):
                with open(path) as f:
                    ids = {int(line.strip()) for line in f if line.strip()}
            i += 1
            continue
        if a == "--ids" and i + 1 < len(args):
            ids = {int(x) for x in args[i + 1].split(",") if x.strip()}
            i += 2
            continue
        if a.startswith("--ids="):
            ids = {int(x) for x in a.split("=", 1)[1].split(",") if x.strip()}
            i += 1
            continue
        i += 1
    return ids


def get_bare_ids(db):
    """Return IDs of books with NULL/empty series."""
    rows = db.execute(
        "SELECT id FROM books WHERE series IS NULL OR series = ''"
    ).fetchall()
    return {r["id"] for r in rows}


def get_book(db, book_id):
    row = db.execute(
        "SELECT id, title, author, series, series_index, epub_path FROM books WHERE id = ?",
        (book_id,),
    ).fetchone()
    return dict(row) if row else None


def canonicalize_series(db, series_name):
    """If the library already has this series under different casing, adopt
    the existing spelling so the new book groups with its series-mates
    (SQLite GROUP BY series is case-sensitive)."""
    if not series_name:
        return series_name
    row = db.execute(
        "SELECT series FROM books WHERE series = ? COLLATE NOCASE "
        "AND series IS NOT NULL AND series != '' LIMIT 1",
        (series_name,),
    ).fetchone()
    return row["series"] if row else series_name


def update_series(db, book_id, series, series_index):
    db.execute(
        "UPDATE books SET series = ?, series_index = ? WHERE id = ?",
        (series, series_index, book_id),
    )


def get_author_series(db, author):
    """Return list of (series_name, min_idx, max_idx, count) for an author."""
    rows = db.execute(
        """SELECT series, MIN(series_index) as min_idx, MAX(series_index) as max_idx,
                  COUNT(*) as cnt
           FROM books
           WHERE author = ? AND series IS NOT NULL AND series != ''
           GROUP BY series
           ORDER BY cnt DESC""",
        (author,),
    ).fetchall()
    return [(r["series"], r["min_idx"], r["max_idx"], r["cnt"]) for r in rows]


def get_existing_series(db, series_name):
    """Return set of series_index values that already exist in a series."""
    rows = db.execute(
        "SELECT series_index FROM books WHERE series = ? AND series_index IS NOT NULL",
        (series_name,),
    ).fetchall()
    return {r["series_index"] for r in rows}


def _clean_author(author):
    """Normalize author: 'Koontz, Dean' → 'Dean Koontz'."""
    if not author:
        return ""
    if "," in author:
        parts = [p.strip() for p in author.split(",", 1)]
        return f"{parts[1]} {parts[0]}"
    return author.strip()


# ── HTTP helper ─────────────────────────────────────────────────────────────

def _json_get(url, delay=0.3, retries=2):
    """Make a JSON GET request with politeness delay. Returns parsed JSON or None."""
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=10) as resp:
                time.sleep(delay)
                return json.loads(resp.read().decode())
        except (urllib.error.HTTPError, urllib.error.URLError,
                OSError, json.JSONDecodeError) as e:
            if attempt < retries - 1:
                time.sleep(1)
            continue
    return None


# ── Strategy 1: Title-pattern extraction ────────────────────────────────────

TITLE_PATTERNS = [
    # "Discworld 01 - The Colour of Magic"
    (re.compile(r"^([A-Za-z][A-Za-z\s'\.\-]{2,}?)\s+(\d{1,2}(?:\.\d+)?)\s*[–\-]\s+", re.I),
     lambda m: (m.group(1).strip().title(), float(m.group(2)))),
    # "Discworld #01"
    (re.compile(r"^([A-Za-z][A-Za-z\s'\.\-]{2,}?)\s*#\s*(\d+)\b", re.I),
     lambda m: (m.group(1).strip().title(), float(m.group(2)))),
    # "Title: Series Name Book N" at end
    (re.compile(r":\s+([A-Z][A-Za-z\s'&\.]{3,}?)\s*,?\s*Book\s+(\d+(?:\.\d+)?)\s*$", re.I),
     lambda m: (m.group(1).strip().title(), float(m.group(2)))),
    # "(Series Name Book N)" or "(Series Name #N)"
    (re.compile(r"\(([A-Za-z][A-Za-z\s']{3,}?)\s+(?:Book\s+)?#?(\d+)\)", re.I),
     lambda m: (m.group(1).strip().title(), float(m.group(2)))),
    # "Book N of Series Name"
    (re.compile(r"\bBook\s+(\d+)\s+of\s+([A-Za-z][A-Za-z\s'&\.]{3,}?)$", re.I),
     lambda m: (m.group(2).strip().title(), float(m.group(1)))),
    # "Series Name, Book N" at end
    (re.compile(r"\b([A-Za-z][A-Za-z\s'&\.]{3,}?),\s*Book\s+(\d+(?:\.\d+)?)\s*$", re.I),
     lambda m: (m.group(1).strip().title(), float(m.group(2)))),
]


def infer_from_title(book):
    """Return (series, series_index) from title patterns, or (None, None)."""
    title = book["title"] or ""
    clean = re.sub(r"\s+", " ", title).strip()
    for pattern, extract in TITLE_PATTERNS:
        m = pattern.search(clean)
        if m:
            series, idx = extract(m)
            if series and len(series) > 2:
                return (series, idx)
            if idx and not series:
                return (None, idx)
    return (None, None)


# ── Strategy 1.5: epub-content scan ─────────────────────────────────────────
# Many self-published books carry no series metadata anywhere except their own
# copyright/title pages ("Confessions of a Trash Droid, Book 2, Illegal
# Operation"). Scan a handful of front- and back-matter documents for
# high-confidence series statements.

# Front/back matter (title page, copyright, colophon) is reliably small, and
# zip entry order often isn't reading order — so scan every SMALL document
# rather than trusting position.
_CONTENT_SIZE_CAP = 25_000    # docs bigger than this are real chapters — skip
_CONTENT_MAX_DOCS = 40        # safety cap on documents scanned per book

# A series-name run: capitalized start, letters/spaces/apostrophes/&, no
# sentence punctuation (so a match can't leak across sentence boundaries).
_NAME = r"[A-Z][A-Za-z'&\s]{2,60}?"

CONTENT_PATTERNS = [
    # "Series Name, Book N" (copyright-page style)
    (re.compile(rf"({_NAME}),\s*Book\s+(\d{{1,2}})\b"),
     lambda m: (m.group(1), float(m.group(2)))),
    # "Book N of/in the Series Name series"
    (re.compile(rf"\bBook\s+(\d{{1,2}})\s+(?:of|in)\s+(?:the\s+)?({_NAME})\s+[Ss]eries\b"),
     lambda m: (m.group(2), float(m.group(1)))),
    # "the Series Name series, Book N"
    (re.compile(rf"({_NAME})\s+[Ss]eries,?\s+Book\s+(\d{{1,2}})\b"),
     lambda m: (m.group(1), float(m.group(2)))),
]


def _strip_author_prefix(name, author):
    """Drop a leading author name the regex may have swallowed:
    'Michael Cheney Confessions of a Trash Droid' → 'Confessions of a Trash Droid'."""
    if not name or not author:
        return name
    for variant in (_clean_author(author), author.strip()):
        if variant and name.lower().startswith(variant.lower() + " "):
            return name[len(variant):].strip()
    return name


def infer_from_epub_content(book):
    """Scan the epub's front/back matter for a series statement.
    Returns (series, series_index) or (None, None)."""
    path = book.get("epub_path")
    if not path or not os.path.exists(path):
        return (None, None)
    try:
        z = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError):
        return (None, None)
    try:
        candidates = [i.filename for i in z.infolist()
                      if i.filename.lower().endswith((".xhtml", ".html", ".htm"))
                      and i.file_size <= _CONTENT_SIZE_CAP][:_CONTENT_MAX_DOCS]
        for name in candidates:
            try:
                text = z.read(name).decode("utf-8", "replace")
            except (KeyError, OSError):
                continue
            text = " ".join(re.sub(r"<[^>]+>", " ", text).split())
            for pattern, extract in CONTENT_PATTERNS:
                m = pattern.search(text)
                if not m:
                    continue
                series, idx = extract(m)
                series = _strip_author_prefix(series.strip(), book.get("author"))
                # Reject junk: too short, absurd index, or the "series" is
                # just the book's own title.
                if (not series or len(series) < 3 or not (1 <= idx <= 60)
                        or series.lower() == (book.get("title") or "").lower().strip()):
                    continue
                return (series, idx)
    finally:
        z.close()
    return (None, None)


# ── Strategy 2: Series-mate matching ────────────────────────────────────────

def infer_from_series_mates(db, book, author_series_cache, other_null_books=None):
    """If author has books in a known series, check if this book fills a gap.

    Strategy: for books 2,3,N of a series, the book 1 often has no series
    marker in its filename. If we see a series with entries at positions
    2,3,N but no entry at position 1, and only ONE book is missing,
    assume it's book 1.

    When multiple books by the same author are all missing series info,
    this strategy can't tell which gap each belongs to — it falls through
    to Wikipedia instead.

    Returns (series, series_index) or (None, None).
    """
    author = book["author"]
    if not author:
        return (None, None)
    if author not in author_series_cache:
        author_series_cache[author] = get_author_series(db, author)

    series_list = author_series_cache[author]
    if not series_list:
        return (None, None)

    title = (book["title"] or "").lower().strip()
    if not title:
        return (None, None)

    for series_name, min_idx, max_idx, cnt in series_list:
        if not series_name:
            continue

        existing_idxs = get_existing_series(db, series_name)
        if not existing_idxs:
            continue

        # Find gaps in the series: numbers that are missing
        sorted_idxs = sorted(existing_idxs)
        all_idxs = set(sorted_idxs)

        # Gap is always at position 1 if missing (book 1 never marked)
        # OR the next number after the last known entry
        gaps = []
        for expected in range(1, int(sorted_idxs[-1]) + 2):
            if expected not in all_idxs:
                gaps.append(expected)

        if not gaps:
            continue

        # Only assign via series-mate if there's exactly 1 gap.
        # If there are multiple gaps, multiple books could fill them
        # and we can't distinguish which goes where — fall through
        # to Wikipedia which handles each book individually.
        if len(gaps) > 1:
            continue

        gap = gaps[0]
        return (series_name, float(gap))

    return (None, None)


# ── Strategy 3: Wikipedia API ───────────────────────────────────────────────

POSITION_WORDS = {
    "first": 1, "second": 2, "third": 3, "fourth": 4, "fifth": 5,
    "sixth": 6, "seventh": 7, "eighth": 8, "ninth": 9, "tenth": 10,
    "eleventh": 11, "twelfth": 12, "thirteenth": 13, "fourteenth": 14,
    "fifteenth": 15,
}


def _wiki_search(book):
    """Search Wikipedia for the book. Returns list of (title, page_id) tuples."""
    title = book["title"] or ""
    author = _clean_author(book["author"] or "")

    # Build focused search query
    # Strip parentheticals like "(novel)", "(book)" etc.
    clean_title = re.sub(r"\s*\([^)]*\)", "", title).strip()
    if not clean_title:
        clean_title = title

    # Build search query — do NOT encode individual parts, encode the whole
    # query string at the end
    q_parts = []
    q_parts.append(f"intitle:{clean_title}")
    if author:
        author_last = author.split()[-1] if author.split() else ""
        if author_last:
            q_parts.append(author_last)

    base_url = (
        "https://en.wikipedia.org/w/api.php"
        "?action=query"
        "&list=search"
        f"&srsearch={urllib.parse.quote(' '.join(q_parts))}"
        f"&srlimit={MAX_WIKI_PAGES}"
        "&format=json"
    )
    data = _json_get(base_url, delay=WIKIPEDIA_DELAY)
    results = []
    if data:
        for r in data.get("query", {}).get("search", []):
            page_title = r.get("title", "")
            results.append((page_title, r.get("pageid")))

    # If no results found, try with "(novel)" suffix
    if not results and title:
        novel_parts = [f"intitle:{clean_title}", "(novel)"]
        if author_last:
            novel_parts.append(author_last)
        data2 = _json_get(
            "https://en.wikipedia.org/w/api.php"
            "?action=query"
            "&list=search"
            f"&srsearch={urllib.parse.quote(' '.join(novel_parts))}"
            f"&srlimit={MAX_WIKI_PAGES}"
            "&format=json",
            delay=WIKIPEDIA_DELAY,
        )
        if data2:
            for r in data2.get("query", {}).get("search", []):
                page_title = r.get("title", "")
                results.append((page_title, r.get("pageid")))
    return results


def _wiki_get_wikitext(page_title):
    """Get the wikitext of the first section of a Wikipedia page."""
    data = _json_get(
        f"https://en.wikipedia.org/w/api.php"
        f"?action=parse"
        f"&page={urllib.parse.quote(page_title)}"
        f"&prop=wikitext"
        f"&section=0"
        f"&format=json"
        f"&redirects=1",
        delay=WIKIPEDIA_DELAY,
    )
    if not data:
        return None, None
    p = data.get("parse", {})
    wt = p.get("wikitext", {})
    content = wt.get("*") if isinstance(wt, dict) else None
    if content is None:
        return None, None
    return p.get("title", page_title), content


def _extract_series_from_wikitext(title, content):
    """Parse wikitext for series info. Returns (series_name, series_index) or (None, None)."""
    series_name = None
    series_index = None

    # 1) Infobox: find | series = ... line
    series_line = None
    for line in content.split("\n"):
        stripped = line.strip()
        if re.match(r"^\|\s*series\s*=", stripped, re.I):
            series_line = stripped.split("=", 1)[1].strip()
            break

    if not series_line:
        return (None, None)

    # Extract series name and position from the infobox value.
    # Known patterns:
    #   {{ubl|''SeriesName''|1st novel – ...}}  → name=SeriesName  pos=1
    #   ''[[SeriesName]]'' #3                     → name=SeriesName  pos=3
    #   ''SeriesName''                            → name=SeriesName
    #   SeriesName                                → name=SeriesName

    # Handle ubl template: {{ubl|''Name''|...}}
    m = re.search(r"\{\{ubl\|\s*''([^'']+)''", series_line, re.I)
    if m:
        series_name = m.group(1).strip()
        # Check for position in the ubl args: "1st novel" pattern
        pm = re.search(r"(\d+)(?:st|nd|rd|th)\s+(?:novel|book|volume)", series_line, re.I)
        if pm:
            series_index = float(pm.group(1))
    else:
        # Handle ''SeriesName'' #N or [[SeriesName]] #N or just ''SeriesName''
        m = re.search(r"''([^'']+)''", series_line)
        if m:
            series_name = m.group(1).strip()
        else:
            # Bare value (no italics markup)
            m = re.search(r"\[\[([^\]|]+?)(?:\|[^\]]+)?\]\]", series_line)
            if m:
                series_name = m.group(1).strip()
            else:
                series_name = series_line

        # Check for #N position suffix
        if series_name:
            pm = re.search(r"#\s*(\d+(?:\.\d+)?)\s*$", series_line)
            if pm:
                series_index = float(pm.group(1))

    if not series_name:
        return (None, None)

    # Clean remaining wiki markup from the name
    series_name = re.sub(r"\[\[([^\]|]+)\|([^\]]+)\]\]", r"\1", series_name)
    series_name = re.sub(r"\[\[([^\]]+)\]\]", r"\1", series_name)
    series_name = re.sub(r"''([^']+)''", r"\1", series_name)
    series_name = re.sub(r"\{\{[^}]+\}\}", "", series_name)
    series_name = series_name.strip().strip("'\"")

    if not series_name or len(series_name) < 2:
        return (None, None)

    # 2) If no position from infobox, try the extract text
    if series_index is None:
        safe_series = re.escape(series_name)
        for word, num in POSITION_WORDS.items():
            pattern = re.compile(
                rf"\b{word}\s+(?:book|novel|installment|volume|entry)?\s*"
                rf"(?:in|of)\s+(?:the\s+)?"
                rf"(?:'''')?{safe_series}(?:'''\s*)?series",
                re.I
            )
            if pattern.search(content):
                series_index = float(num)
                break

    # Numeric: "Book 3 of the Series" or "the 3rd book"
    if series_index is None:
        safe_series = re.escape(series_name)
        for pat in [
            rf"(?:Book|Novel|Volume)\s+(\d+)\s+(?:of|in)\s+(?:the\s+)?{safe_series}",
            rf"\bis\s+the\s+(\d+)(?:st|nd|rd|th)\s+(?:book|novel)\s+(?:in|of)\s+(?:the\s+)?{safe_series}",
        ]:
            m = re.search(pat, content, re.I)
            if m:
                series_index = float(m.group(1))
                break

    # 3) From preceded_by / followed_by — infer sequence
    if series_index is None:
        has_preceded = bool(re.search(
            r"^\|\s*preceded_by\s*=", content, re.MULTILINE | re.I))
        has_followed = bool(re.search(
            r"^\|\s*followed_by\s*=", content, re.MULTILINE | re.I))
        if has_followed and not has_preceded:
            series_index = 1.0

    return (series_name.title(), series_index)


def lookup_wikipedia(book):
    """Query Wikipedia for series info. Returns (series, series_index) or (None, None)."""
    results = _wiki_search(book)
    if not results:
        return (None, None)

    title = (book["title"] or "").lower().strip()
    author = _clean_author(book["author"] or "").lower().strip()
    author_last = author.split()[-1] if author.split() else ""

    best_score = -1
    best_page = None

    for page_title, page_id in results:
        pt_lower = page_title.lower().strip()
        score = 0

        # Title exact match (highest score)
        if title and title in pt_lower:
            score += 10
        # Partial title match
        if title and any(word in pt_lower for word in title.split()[:3]):
            score += 5
        # Author last name in page title
        if author_last and author_last in pt_lower:
            score += 3
        # Filter out non-book pages and adaptations
        if any(skip in pt_lower for skip in ["(film)", "(album)", "(song)", "(tv series)",
                                               "(film series)", "(tv film)", "(television)",
                                               "list of", "bibliography"]):
            score -= 20
        # Boosts for book pages
        if any(hint in pt_lower for hint in ["(novel)", "(book)"]):
            score += 15
        elif author_last and author_last in pt_lower.split():
            # Author name as a word in the title = good sign of a book page
            score += 3
        # If the page title starts with the exact book title and contains
        # author name, it's likely the right page
        if title and pt_lower.startswith(title.lower()):
            score += 5
        # Penalize pages whose title is just author name + book title
        # (often adaptations): "Author's Book Title" instead of "Book Title"
        if author_last and f"{author_last.lower()}s" in pt_lower:
            # "Pratchett's" → probably an adaptation page
            if not any(hint in pt_lower for hint in ["(novel)", "(book)"]):
                score -= 5

        if score > best_score:
            best_score = score
            best_page = page_title

    if best_score < 5:
        return (None, None)

    resolved_title, content = _wiki_get_wikitext(best_page)
    if not content:
        return (None, None)

    return _extract_series_from_wikitext(resolved_title or best_page, content)


# ── Strategy 4: Open Library API (fallback) ─────────────────────────────────

def lookup_openlibrary(book):
    """Query Open Library API for series info. Returns (series, series_index) or (None,None)."""
    title = book["title"] or ""
    author = _clean_author(book["author"] or "")

    q_parts = []
    if title:
        clean_title = title.split("(")[0].split(":")[0].split(",")[0].strip()[:60]
        if clean_title:
            q_parts.append(f'title:"{urllib.parse.quote(clean_title)}"')
    if author:
        q_parts.append(f'author:"{urllib.parse.quote(author)}"')
    if not q_parts:
        return (None, None)

    data = _json_get(
        f"https://openlibrary.org/search.json?q={'+'.join(q_parts)}&limit=3",
        delay=OPENLIBRARY_DELAY,
    )
    if not data:
        return (None, None)

    for doc in data.get("docs", []):
        series_list = doc.get("series")
        if not series_list:
            seed = doc.get("seed", [])
            series_list = [s.split("/")[-1] for s in seed if "/series/" in s]

        if series_list:
            series_name = series_list[0].strip()
            if series_name and len(series_name) > 2:
                # Try to get position from work details
                work_key = doc.get("key")
                if work_key:
                    work_data = _json_get(
                        f"https://openlibrary.org{work_key}.json",
                        delay=OPENLIBRARY_DELAY,
                    )
                    if work_data:
                        pos = work_data.get("series_position")
                        if pos is not None:
                            try:
                                idx = float(pos)
                                return (series_name.title(), idx)
                            except (ValueError, TypeError):
                                pass
                return (series_name.title(), None)

    return (None, None)


# ── Main ────────────────────────────────────────────────────────────────────

def main():
    db_path = None
    ids_arg = [a for a in sys.argv[1:] if not a.startswith("--")]
    if ids_arg:
        db_path = ids_arg[0]
    else:
        db_path = os.environ.get(
            "AUDIOBOOK_DB",
            os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                         "data", "audiobooks.db"))

    target_ids = parse_ids(sys.argv[1:])

    db = connect(db_path)

    if target_ids is None or len(target_ids) == 0:
        target_ids = get_bare_ids(db)
        mode = "bulk"
    else:
        bare = get_bare_ids(db)
        target_ids = target_ids & bare
        mode = "incremental"

    if not target_ids:
        print("→ infer_series: no books need series info — nothing to do")
        db.close()
        return 0

    print(f"→ infer_series ({mode}): checking {len(target_ids)} book(s) for series info")

    author_series_cache = {}
    updated_ids = []
    stats = {"title": 0, "content": 0, "series-mate": 0, "wikipedia": 0, "openlibrary": 0}

    for bid in sorted(target_ids):
        book = get_book(db, bid)
        if not book:
            continue

        series, series_index = (None, None)
        source = None

        # Cascade 1: title-pattern extraction (fast, local)
        series, series_index = infer_from_title(book)
        if series:
            source = "title"

        # Cascade 1.5: epub-content scan — copyright/title pages (local)
        if not series:
            series, series_index = infer_from_epub_content(book)
            if series:
                source = "content"

        # Cascade 2: series-mate matching (fast, local)
        if not series:
            series, series_index = infer_from_series_mates(db, book, author_series_cache)
            if series and series_index:
                source = "series-mate"

        # Web lookups only in incremental mode (1-20 new books = fast enough;
        # bulk mode with 3000+ entries would take hours).
        if mode == "incremental":
            if not series:
                series, series_index = lookup_wikipedia(book)
                if series:
                    source = "wikipedia"

            if not series:
                series, series_index = lookup_openlibrary(book)
                if series:
                    source = "openlibrary"

        if series:
            series = canonicalize_series(db, series)
            update_series(db, book["id"], series, series_index)
            updated_ids.append(book["id"])
            idx_str = f"index={series_index}" if series_index else "index=None"
            print(f"  [{book['id']}] \"{book['title']}\" → series=\"{series}\" {idx_str} (via {source})")
            stats[source] = stats.get(source, 0) + 1

    db.commit()

    # Append newly-series'd IDs to the new_book_ids.txt so overlay picks them up
    if updated_ids and mode == "incremental":
        ids_path = os.path.join(os.path.dirname(db_path), "new_book_ids.txt")
        existing = set()
        if os.path.exists(ids_path):
            with open(ids_path) as f:
                existing = {int(line.strip()) for line in f if line.strip()}
        existing.update(updated_ids)
        with open(ids_path, "w") as f:
            for bid in sorted(existing):
                f.write(f"{bid}\n")
        print(f"  -> Appended {len(updated_ids)} new ID(s) to {ids_path} "
              f"(now {len(existing)} total)")

    db.close()

    parts = " + ".join(f"{k}={v}" for k, v in stats.items() if v > 0)
    print(f"→ infer_series done: {len(updated_ids)} updated ({parts})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
