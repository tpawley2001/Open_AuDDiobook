#!/usr/bin/env python3
"""Process newly-added audiobooks: index, then badge covers + estimate time.

This is the SINGLE entry point every "new books were added" path should call
(the BookBot manual "Process" button, the hermes BookBot watchdog, the nightly
arr_cleanup, or a human at the shell). It guarantees the cover series-number
overlay and listening-time estimate always run *together* with the indexer,
instead of each caller re-implementing the chain (and some of them forgetting
the overlay — which is why series-number badges kept going missing).

Pipeline:
  1. run index_audiobooks.py  -> upserts rows, writes data/new_book_ids.txt
       (the NEW book ids PLUS every existing series-mate of a new book, so the
        "#N of M" totals get bumped when a series grows).
  2. if that file is non-empty, run overlay_series_covers.py and
     listening_time.py against just those ids (--ids-file), regenerating their
     cached cover badges and listening-time estimates.
  2b. chapter-title sanity check: hit the live audiobooks API for each
      new/affected book id and flag ones whose derived chapter titles look
      like page numbers instead of real chapter names (the nav.xhtml
      page-list bug fixed 2026-07-10 — see epub.ts buildTocTitles). Best
      effort / log-only; never blocks the pipeline (service may be down).
  3. delete new_book_ids.txt so a later run with no new books does nothing.

Idempotent and safe to run repeatedly. Stdlib only.

Usage:
    python3 scripts/process_new_books.py [LIBRARY_DIR] [DB_PATH]

LIBRARY_DIR / DB_PATH are optional and forwarded to the indexer; omit them to
use the indexer's own defaults (the standard library + data/audiobooks.db).
"""
import json
import os
import re
import sys
import subprocess
import urllib.error
import urllib.request

# ── paths ──────────────────────────────────────────────────────────────────────
SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
INDEXER = os.path.join(SCRIPTS_DIR, "index_audiobooks.py")
INFER_SERIES = os.path.join(SCRIPTS_DIR, "infer_series.py")
OVERLAY = os.path.join(SCRIPTS_DIR, "overlay_series_covers.py")
LISTENING_TIME = os.path.join(SCRIPTS_DIR, "listening_time.py")

DEFAULT_DB = os.path.join(
    os.path.dirname(SCRIPTS_DIR), "data", "audiobooks.db")
AUDIOBOOKS_API_BASE = os.environ.get("AUDIOBOOKS_API_BASE", "http://localhost:3002")


def _run(label, args, timeout):
    """Run a child script, stream a one-line status, return (ok, stdout)."""
    print(f"  -> {label} …", flush=True)
    try:
        r = subprocess.run([sys.executable] + args,
                           capture_output=True, text=True, timeout=timeout)
    except Exception as e:  # noqa: BLE001 — report and keep going
        print(f"     {label} FAILED: {e}")
        return False, ""
    if r.returncode != 0:
        print(f"     {label} FAILED (exit {r.returncode}): "
              f"{(r.stderr or r.stdout or '')[-400:].strip()}")
        return False, r.stdout or ""
    # Echo the child's final "Done."/summary line so logs stay informative.
    tail = ""
    for line in (r.stdout or "").splitlines():
        s = line.strip()
        if s.startswith("Done.") or s.startswith("Total rows"):
            tail = s
    if tail:
        print(f"     {tail}")
    return True, r.stdout or ""


def _check_chapter_titles(book_ids, base_url=AUDIOBOOKS_API_BASE, timeout=10):
    """Best-effort sanity check: flag books whose derived chapter titles look
    like page numbers instead of real chapter names (the nav.xhtml page-list
    bug fixed 2026-07-10 — see epub.ts buildTocTitles). Never raises; a fetch
    failure (service down, book still indexing) just skips that book."""
    print(f"  -> chapter title check ({len(book_ids)} book(s)) …", flush=True)
    flagged = 0
    for bid in book_ids:
        try:
            with urllib.request.urlopen(f"{base_url}/api/books/{bid}", timeout=timeout) as r:
                data = json.load(r)
        except (urllib.error.URLError, OSError, ValueError) as e:
            print(f"     chapter check skipped for book {bid}: {e}")
            continue
        chapters = data.get("chapters") or []
        if not chapters:
            continue
        numeric = sum(1 for c in chapters if re.fullmatch(r"\d{1,4}", (c.get("title") or "").strip()))
        if numeric and numeric / len(chapters) > 0.25:
            flagged += 1
            title = data.get("title") or f"book {bid}"
            print(f"     ⚠️  '{title}' (id {bid}): {numeric}/{len(chapters)} chapter titles "
                  f"look like bare page numbers, not real chapter names — likely a TOC/nav parse issue")
    print(f"     chapter title check: {flagged} book(s) flagged" if flagged else "     chapter title check: OK")


def main():
    library = sys.argv[1] if len(sys.argv) > 1 else None
    db_path = sys.argv[2] if len(sys.argv) > 2 else os.environ.get(
        "AUDIOBOOK_DB", DEFAULT_DB)
    new_ids_file = os.path.join(os.path.dirname(db_path), "new_book_ids.txt")

    if not os.path.exists(INDEXER):
        print(f"indexer not found at {INDEXER} — nothing to do")
        return 1

    # 1) Index. Forward LIBRARY/DB positionally only when provided so the
    #    indexer's own defaults still apply when called bare.
    index_args = [INDEXER]
    if library:
        index_args += [library, db_path]
    elif len(sys.argv) > 2:
        index_args += [sys.argv[1], db_path]
    ok, _ = _run("index_audiobooks", index_args, timeout=1800)
    if not ok:
        return 1  # don't post-process against a stale/failed index

    # 1b) Infer series for books that are missing it — runs AFTER the indexer
    #     but BEFORE cover overlay, so newly-discovered series info gets badged.
    #     Uses the same new_book_ids.txt the indexer wrote so it only processes
    #     new/affected books (fast) rather than the entire library.
    if os.path.exists(new_ids_file) and os.path.exists(INFER_SERIES):
        _run("infer_series",
             [INFER_SERIES, db_path, "--ids-file", new_ids_file], timeout=600)
    elif os.path.exists(INFER_SERIES):
        # No new-book marker but script exists — run in bulk mode as a safety
        # net so existing books with NULL series get a chance to be resolved.
        _run("infer_series (bulk catch-up)",
             [INFER_SERIES, db_path], timeout=3600)

    # 2) Post-process.
    affected = []
    if os.path.exists(new_ids_file):
        try:
            with open(new_ids_file) as f:
                affected = [ln.strip() for ln in f if ln.strip()]
        except OSError:
            affected = []

    # Cover overlay is TARGETED (--ids-file): it regenerates the badges for the
    # new books AND their existing series-mates, whose "of N" totals shift when
    # the series grows. Only meaningful when the indexer flagged something.
    if affected and os.path.exists(OVERLAY):
        print(f"  {len(affected)} new/affected book(s): regenerating cover badges")
        _run("overlay_series_covers",
             [OVERLAY, db_path, "--ids-file", new_ids_file], timeout=900)
    elif affected:
        print(f"     (skipping missing {os.path.basename(OVERLAY)})")

    # Listening time runs in BARE mode EVERY time as a safety net: bare mode
    # computes the estimate for every book whose listening_time_secs is still
    # NULL, so a book gets a read-time no matter how it entered the index —
    # including stragglers added by paths that bypass this wrapper. It's a cheap
    # no-op (one query) when nothing is missing, so it's safe to always run.
    if os.path.exists(LISTENING_TIME):
        _run("listening_time", [LISTENING_TIME, db_path], timeout=1800)
    else:
        print(f"     (skipping missing {os.path.basename(LISTENING_TIME)})")

    # 2b) Chapter-title sanity check against the live audiobooks API. See
    # module docstring; best-effort, never blocks the pipeline.
    if affected:
        _check_chapter_titles(affected)

    # 3) Done — clear the marker so the next no-op run stays quiet.
    _safe_unlink(new_ids_file)
    return 0


def _safe_unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


if __name__ == "__main__":
    sys.exit(main())
