#!/usr/bin/env python3
"""
Index all books in the audiobooks library for visual panel images.

Iterates books from newest-added to oldest-added (by auto-increment ID),
checks which books need panel plans, and optionally triggers the precompute
pipeline for each.

Usage:
    python3 scripts/index_all_for_images.py --dry-run          # just show what needs doing
    python3 scripts/index_all_for_images.py --batch N          # trigger N books then exit
    python3 scripts/index_all_for_images.py --all              # trigger every book that needs it
    python3 scripts/index_all_for_images.py --resume           # re-check books with no plan or outdated plan
    python3 scripts/index_all_for_images.py --since-id 9075    # only books >= this ID (newer)
"""

import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request

AUDIOBOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(AUDIOBOOKS_DIR, "data", "audiobooks.db")
PANELS_DIR = os.path.join(AUDIOBOOKS_DIR, "data", "panels")
API_BASE = "http://127.0.0.1:3002/api/books"

# Minimum acceptable plan version
MIN_PLAN_VERSION = 5


def get_db():
    """Return a read-only connection to the audiobooks SQLite DB."""
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def get_all_books(conn, since_id=None, limit=None):
    """Fetch books ordered by id DESC (newest added first)."""
    query = "SELECT id, title, author, series, series_index FROM books"
    params = []
    if since_id is not None:
        query += " WHERE id >= ?"
        params.append(since_id)
    query += " ORDER BY id DESC"
    if limit is not None:
        query += " LIMIT ?"
        params.append(limit)
    return conn.execute(query, params).fetchall()


def check_plan_status(book_id):
    """Check via API whether a book already has a panel plan and its version."""
    url = f"{API_BASE}/{book_id}/precompute"
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode())
            return data
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return {"hasPlan": False, "hasBible": False, "planVersion": 0, "panelCount": 0, "running": False}
        print(f"  [WARN] HTTP {e.code} checking book {book_id}: {e.read().decode()[:200]}")
        return None
    except Exception as e:
        print(f"  [WARN] could not check book {book_id}: {e}")
        return None


def trigger_precompute(book_id):
    """POST to the precompute API to start panel generation."""
    url = f"{API_BASE}/{book_id}/precompute"
    data = json.dumps({}).encode()
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode())
            return body
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        if e.code == 409:
            return {"started": False, "reason": "already_running"}
        print(f"  [WARN] HTTP {e.code} triggering book {book_id}: {body[:200]}")
        return None
    except Exception as e:
        print(f"  [WARN] could not trigger book {book_id}: {e}")
        return None


def needs_plan(status):
    """Determine if a book needs a new panel plan."""
    if status is None:
        return False  # skip uncheckable books
    if not status.get("hasPlan"):
        return True
    version = status.get("planVersion", 0)
    if version < MIN_PLAN_VERSION:
        return True
    return False


def main():
    parser = argparse.ArgumentParser(
        description="Index all audiobooks for visual panel images, newest to oldest."
    )
    parser.add_argument("--dry-run", action="store_true",
                        help="Only list books that need precompute, don't trigger anything")
    parser.add_argument("--batch", type=int, metavar="N",
                        help="Trigger at most N books that need precompute, then exit")
    parser.add_argument("--all", action="store_true",
                        help="Trigger precompute for every book that needs it (one at a time)")
    parser.add_argument("--resume", action="store_true",
                        help="Check all books, skip those already with a v5 plan")
    parser.add_argument("--since-id", type=int, metavar="ID",
                        help="Only process books with id >= this value (newer books)")
    parser.add_argument("--limit", type=int, metavar="N",
                        help="Only inspect the newest N books total")
    parser.add_argument("--min-version", type=int, default=MIN_PLAN_VERSION,
                        help=f"Minimum acceptable plan version (default: {MIN_PLAN_VERSION})")
    args = parser.parse_args()

    # Determine effective min plan version
    effective_min_version = args.min_version if args.min_version != MIN_PLAN_VERSION else MIN_PLAN_VERSION

    mode = "dry-run" if args.dry_run else ("batch" if args.batch else "all" if args.all else "resume" if args.resume else "dry-run")

    print(f"Audiobooks Panel Indexer")
    print(f"  Mode:     {mode}")
    print(f"  Min plan: v{effective_min_version}")
    if args.since_id:
        print(f"  Since ID: {args.since_id}+")
    if args.limit:
        print(f"  Max inspect: {args.limit}")
    print()

    conn = get_db()
    books = get_all_books(conn, since_id=args.since_id, limit=args.limit)
    total = len(books)
    print(f"Found {total} book(s) in library (newest first).")
    print()

    # Phase 1: Check status of all books
    need_precompute = []
    skipped_with_plan = 0
    skipped_no_db_check = 0
    already_running = 0
    errors = 0

    for i, book in enumerate(books):
        book_id = book["id"]
        title = book["title"][:60]
        print(f"  [{i+1}/{total}] Book {book_id}: {title} ... ", end="", flush=True)

        status = check_plan_status(book_id)
        if status is None:
            print("SKIP (check failed)")
            skipped_no_db_check += 1
            errors += 1
            continue

        if status.get("running"):
            print(f"RUNNING ({status.get('elapsed', 0)}s elapsed) — skip")
            already_running += 1
            continue

        if status.get("hasPlan") and status.get("planVersion", 0) >= effective_min_version:
            print(f"OK v{status['planVersion']} ({status.get('panelCount', 0)} panels) — skip")
            skipped_with_plan += 1
            continue

        if status.get("hasPlan"):
            print(f"STALE v{status['planVersion']} ({status.get('panelCount', 0)} panels) — needs regenerate")
        else:
            print(f"NO PLAN — needs precompute")
        need_precompute.append((book_id, title, status))

    # Summary
    print()
    print(f"Results:")
    print(f"  Need precompute:  {len(need_precompute)}")
    print(f"  Already up-to-date: {skipped_with_plan}")
    print(f"  Already running:    {already_running}")
    print(f"  Errors/skipped:     {errors}")

    if not need_precompute:
        print()
        print("Nothing to do! All books have panel plans.")
        return

    # Phase 2: Trigger precomputes
    if args.dry_run:
        print()
        print("[DRY RUN] Would trigger precompute for these books:")
        for book_id, title, status in need_precompute:
            plan_info = f" (stale v{status['planVersion']})" if status.get("hasPlan") else ""
            print(f"  POST /api/books/{book_id}/precompute  # {title}{plan_info}")
        print()
        print(f"Run with --resume or --batch N to actually trigger them.")
        return

    batch_count = args.batch if args.batch else len(need_precompute)
    triggered = 0
    failed = 0

    print()
    print(f"Triggering precompute for up to {batch_count} book(s)...")
    print()

    for book_id, title, status in need_precompute:
        if triggered >= batch_count:
            print(f"Reached batch limit ({batch_count}). Stopping.")
            break

        plan_info = f" (stale v{status['planVersion']})" if status.get("hasPlan") else ""
        print(f"  Triggering book {book_id}: {title}{plan_info} ... ", end="", flush=True)

        result = trigger_precompute(book_id)
        if result is None:
            print("FAILED")
            failed += 1
        elif result.get("started"):
            print(f"OK (pid={result.get('pid', '?')})")
            triggered += 1
        elif result.get("reason") == "already_running":
            print("already running")
            triggered += 1  # counts as done
        else:
            print(f"unexpected: {result}")
            failed += 1

        # Brief pause between triggers to avoid overwhelming the API
        time.sleep(1)

    print()
    print(f"Triggered: {triggered}, Failed: {failed}")

    if args.all and failed == 0 and triggered == len(need_precompute):
        print("All books are now being processed.")
        print("Each book takes 40-80 minutes. Check progress with:")
        print(f"  curl -s {API_BASE}/<id>/precompute")
        print("Or check plan files in:")
        print(f"  ls {PANELS_DIR}/*.json | wc -l")
    elif args.batch and triggered == batch_count:
        remaining = len(need_precompute) - triggered - failed
        if remaining > 0:
            print(f"\n{remaining} book(s) still need precompute. Run again to continue.")

    print("Done.")


if __name__ == "__main__":
    main()
