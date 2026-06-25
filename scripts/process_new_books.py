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
  3. delete new_book_ids.txt so a later run with no new books does nothing.

Idempotent and safe to run repeatedly. Stdlib only.

Usage:
    python3 scripts/process_new_books.py [LIBRARY_DIR] [DB_PATH]

LIBRARY_DIR / DB_PATH are optional and forwarded to the indexer; omit them to
use the indexer's own defaults (the standard library + data/audiobooks.db).
"""
import os
import sys
import subprocess

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
INDEXER = os.path.join(SCRIPTS_DIR, "index_audiobooks.py")
OVERLAY = os.path.join(SCRIPTS_DIR, "overlay_series_covers.py")
LISTENING_TIME = os.path.join(SCRIPTS_DIR, "listening_time.py")

DEFAULT_DB = os.path.join(
    os.path.dirname(SCRIPTS_DIR), "data", "audiobooks.db")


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
