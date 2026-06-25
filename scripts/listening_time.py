#!/usr/bin/env python3
"""Compute estimated listening time (1x speed) for each EPUB in the library.

Extracts all text from each EPUB, counts words, and estimates listening time
at 150 words per minute (standard audiobook narration speed). Updates the
`listening_time_secs` column in the audiobooks DB.

Usage:
    python3 scripts/listening_time.py [DB_PATH]

Runs idempotently — only processes books where listening_time_secs IS NULL
(unless --force is passed to re-process everything). Can also be limited to
specific book IDs via --ids or --ids-file (one ID per line). Use this for
per-book post-processing from the BookBot watchdog.
"""

import os
import sys
import re
import sqlite3
import zipfile
from pathlib import Path

# Parse CLI flags: --ids ID1,ID2,...  or  --ids-file path.txt
# Must happen BEFORE we read sys.argv[1] for DB_PATH.
CLI_IDS = None
CLI_IDS_FILE = None
_args = sys.argv[1:]
filtered = []
i = 0
while i < len(_args):
    a = _args[i]
    if a == "--ids" and i + 1 < len(_args):
        CLI_IDS = _args[i + 1]
        i += 2
        continue
    if a.startswith("--ids="):
        CLI_IDS = a.split("=", 1)[1]
        i += 1
        continue
    if a == "--ids-file" and i + 1 < len(_args):
        CLI_IDS_FILE = _args[i + 1]
        i += 2
        continue
    if a.startswith("--ids-file="):
        CLI_IDS_FILE = a.split("=", 1)[1]
        i += 1
        continue
    filtered.append(a)
    i += 1
sys.argv = [sys.argv[0]] + filtered

WPM = 150  # standard audiobook narration speed (words per minute)

DB_PATH = sys.argv[1] if len(sys.argv) > 1 else os.environ.get(
    "AUDIOBOOK_DB",
    os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "data", "audiobooks.db",
    ),
)

FORCE = "--force" in sys.argv
TARGET_IDS = None
if CLI_IDS:
    TARGET_IDS = {int(x) for x in CLI_IDS.split(",") if x.strip()}
    print(f"Filtering to {len(TARGET_IDS)} specific book ID(s)")
elif CLI_IDS_FILE and os.path.exists(CLI_IDS_FILE):
    with open(CLI_IDS_FILE) as f:
        TARGET_IDS = {int(line.strip()) for line in f if line.strip()}
    print(f"Filtering to {len(TARGET_IDS)} book ID(s) from {CLI_IDS_FILE}")


def _text(el):
    return el.text.strip() if el is not None and el.text else None


def get_text_from_xhtml(zipf, href):
    """Extract readable text from an EPUB XHTML/XHTML file."""
    try:
        raw = zipf.read(href).decode("utf-8", errors="replace")
    except KeyError:
        return ""
    # Strip xmlns attributes to make ElementTree happy
    raw = re.sub(r'\s+xmlns\s*=\s*"[^"]*"', "", raw)
    # Find body content
    body_match = re.search(r"<body[^>]*>(.*?)</body>", raw, re.DOTALL | re.IGNORECASE)
    if not body_match:
        # Try full doc as XML
        body_match = re.search(r"<body[^>]*>(.*?)</body>", raw, re.DOTALL | re.IGNORECASE)
    html = body_match.group(1) if body_match else raw
    # Strip script/style
    html = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", "", html, flags=re.DOTALL | re.IGNORECASE)
    # Block tags -> newlines
    html = re.sub(r"</(p|div|h[1-6]|li|blockquote|br|tr|section|article)>", "\n", html, flags=re.IGNORECASE)
    html = re.sub(r"<br\s*/?>", "\n", html, flags=re.IGNORECASE)
    # Strip remaining tags
    text = re.sub(r"<[^>]+>", " ", html)
    # Decode entities
    text = text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    text = re.sub(r"&#(\d+);", lambda m: chr(int(m.group(1))), text)
    text = re.sub(r"&#x([0-9a-fA-F]+);", lambda m: chr(int(m.group(1), 16)), text)
    # Collapse whitespace
    text = re.sub(r"\s+", " ", text).strip()
    # Filter page-number-only artifacts
    text = re.sub(r"(?:[-–—]{2,}?\s*\d+\s*[-–—]{2,}?|\[\s*\d+\s*\]|\(\s*\d+\s*\)|Page\s*\d+|page\s*\d+)", "", text)
    return text


def get_spine_order(zipf, opf_path):
    """Get ordered list of hrefs from EPUB OPF using simple regex parsing."""
    opf_dir = str(Path(opf_path).parent)
    try:
        raw = zipf.read(opf_path).decode("utf-8", errors="replace")
    except KeyError:
        return []

    # Build manifest: id -> href
    manifest = {}
    for match in re.finditer(r'<item\b[^>]*/?>', raw):
        attrs = match.group(0)
        item_id = re.search(r'id\s*=\s*"([^"]*)"', attrs)
        href = re.search(r'href\s*=\s*"([^"]*)"', attrs)
        if item_id and href:
            href_val = href.group(1)
            if opf_dir:
                href_val = str(Path(opf_dir) / href_val)
            manifest[item_id.group(1)] = href_val

    # Get spine order
    chapters = []
    spine_match = re.search(r'<spine\b[^>]*>(.*?)</spine>', raw, re.DOTALL | re.IGNORECASE)
    if spine_match:
        for itemref in re.finditer(r'<itemref\b[^>]*/?>', spine_match.group(1)):
            idref = re.search(r'idref\s*=\s*"([^"]*)"', itemref.group(0))
            if idref and idref.group(1) in manifest:
                chapters.append(manifest[idref.group(1)])

    return chapters


def count_words_in_epub(epub_path):
    """Count total words in an EPUB by extracting text from all spine chapters."""
    try:
        with zipfile.ZipFile(epub_path, "r") as zf:
            names = set(zf.namelist())

            # Find OPF via container.xml
            try:
                container_raw = zf.read("META-INF/container.xml").decode("utf-8", errors="replace")
            except KeyError:
                return 0
            rootfile_match = re.search(r'<rootfile\b[^>]*full-path\s*=\s*"([^"]*)"', container_raw)
            if not rootfile_match:
                return 0
            opf_path = rootfile_match.group(1)
            if not opf_path or opf_path not in names:
                return 0

            chapters = get_spine_order(zf, opf_path)
            if not chapters:
                return 0

            total_words = 0
            for href in chapters:
                text = get_text_from_xhtml(zf, href)
                words = len(text.split())
                total_words += words

            return total_words
    except (zipfile.BadZipFile, OSError):
        return 0


def main():
    if not os.path.exists(DB_PATH):
        print(f"DB not found: {DB_PATH}")
        return 1

    db = sqlite3.connect(DB_PATH)
    cur = db.execute("PRAGMA table_info(books)")
    cols = {row[1] for row in cur.fetchall()}

    # Add listening_time_secs column if missing
    if "listening_time_secs" not in cols:
        db.execute("ALTER TABLE books ADD COLUMN listening_time_secs INTEGER")
        print("Migration: added books.listening_time_secs column")
        cols.add("listening_time_secs")

    # Select books to process
    if TARGET_IDS is not None:
        if not TARGET_IDS:
            print("No target IDs to process.")
            db.close()
            return 0
        placeholders = ",".join("?" * len(TARGET_IDS))
        rows = db.execute(
            f"SELECT id, epub_path, listening_time_secs FROM books WHERE id IN ({placeholders})",
            list(TARGET_IDS),
        ).fetchall()
    elif FORCE:
        rows = db.execute(
            "SELECT id, epub_path, listening_time_secs FROM books"
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT id, epub_path, listening_time_secs FROM books WHERE listening_time_secs IS NULL"
        ).fetchall()

    if not rows:
        done = db.execute(
            "SELECT COUNT(*) FROM books WHERE listening_time_secs IS NOT NULL"
        ).fetchone()[0]
        total = db.execute("SELECT COUNT(*) FROM books").fetchone()[0]
        print(f"All {done}/{total} books already have listening times computed.")
        db.close()
        return 0

    print(f"Processing {len(rows)} EPUBs for listening time...")
    updated = 0
    errors = 0
    for i, (book_id, epub_path, existing) in enumerate(rows):
        # In TARGET_IDS mode, always process even if existing is set
        # (so a fresh new-book run actually computes the time).
        if existing is not None and not FORCE and TARGET_IDS is None:
            continue  # already computed, skip
        if not os.path.exists(epub_path):
            errors += 1
            continue

        word_count = count_words_in_epub(epub_path)
        if word_count > 0:
            listening_secs = int((word_count / WPM) * 60)  # convert wpm to seconds
            db.execute(
                "UPDATE books SET listening_time_secs = ? WHERE id = ?",
                (listening_secs, book_id),
            )
            updated += 1
            if i < 5 or (i % 500 == 0):
                h = listening_secs // 3600
                m = (listening_secs % 3600) // 60
                print(f"  [{i+1}/{len(rows)}] id={book_id}: {word_count} words -> {h}h {m}m")
        else:
            # Mark as 0 so we don't re-scan every time
            db.execute(
                "UPDATE books SET listening_time_secs = 0 WHERE id = ?",
                (book_id,),
            )
            errors += 1

        if (i + 1) % 500 == 0:
            db.commit()
            print(f"  ...{i+1}/{len(rows)} processed (committed)")

    db.commit()

    # Print stats
    with_time = db.execute(
        "SELECT COUNT(*) FROM books WHERE listening_time_secs > 0"
    ).fetchone()[0]
    zero = db.execute(
        "SELECT COUNT(*) FROM books WHERE listening_time_secs = 0"
    ).fetchone()[0]
    null_count = db.execute(
        "SELECT COUNT(*) FROM books WHERE listening_time_secs IS NULL"
    ).fetchone()[0]
    print(f"\nDone. Updated: {updated}, Errors/empty: {errors}")
    print(f"Stats: {with_time} with time > 0, {zero} with time = 0, {null_count} still NULL")
    print(f"DB: {DB_PATH}")
    db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())