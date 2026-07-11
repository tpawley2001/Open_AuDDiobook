#!/usr/bin/env python3
"""
Sequential precompute pipeline runner.

Processes books one at a time from newest to oldest, running
precompute_panels.py directly (not via API). Skips books that
already have a v5 plan. Excludes DCC 1/2/3 (IDs 9075, 9074, 9082).

Run in background for long-running batch:
    nohup python3 scripts/sequential_precompute_runner.py &

Check progress:
    tail -f data/panel_batch_progress.json
"""

import json
import os
import sqlite3
import subprocess
import sys
import time
import datetime

AUDIOBOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(AUDIOBOOKS_DIR, "data", "audiobooks.db")
PANELS_DIR = os.path.join(AUDIOBOOKS_DIR, "data", "panels")
SCRIPTS_DIR = os.path.join(AUDIOBOOKS_DIR, "scripts")
SKIP_IDS = {9075, 9074, 9082}  # DCC 1, 2, 3
# Extra books to skip (e.g., externally running)
EXTRA_SKIP = set()
MIN_PLAN_VERSION = 5
PROGRESS_FILE = os.path.join(AUDIOBOOKS_DIR, "data", "panel_batch_progress.json")

# LLM endpoint
LLAMASWAP_URL = os.environ.get("LLAMASWAP_URL", "http://127.0.0.1:10099/v1/chat/completions")


def log(msg):
    ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)


def load_progress():
    """Load progress state from JSON file."""
    if os.path.exists(PROGRESS_FILE):
        try:
            with open(PROGRESS_FILE) as f:
                return json.load(f)
        except (json.JSONDecodeError, IOError):
            pass
    return {
        "started_at": None,
        "current_book_id": None,
        "completed": [],
        "failed": [],
        "total_needed": 0,
        "last_book_id": None,
    }


def save_progress(progress):
    """Save progress state atomically."""
    tmp = PROGRESS_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(progress, f, indent=2)
    os.replace(tmp, PROGRESS_FILE)


def has_v5_plan(book_id):
    """Check if a v5+ plan already exists on disk."""
    plan_path = os.path.join(PANELS_DIR, f"{book_id}.json")
    if not os.path.exists(plan_path):
        return False
    try:
        with open(plan_path) as f:
            plan = json.load(f)
        return plan.get("plan_version", 0) >= MIN_PLAN_VERSION
    except (json.JSONDecodeError, IOError):
        return False


def get_books_needing_plans():
    """Return list of book IDs that need precompute, newest first."""
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    rows = conn.execute("SELECT id FROM books ORDER BY id DESC").fetchall()
    conn.close()

    all_ids = [r[0] for r in rows]
    target_ids = [bid for bid in all_ids if bid not in SKIP_IDS and bid not in EXTRA_SKIP]
    needing = [bid for bid in target_ids if not has_v5_plan(bid)]
    return needing


def run_precompute(book_id):
    """
    Run precompute_panels.py for a single book.
    Returns True on success, False on failure.
    """
    script = os.path.join(SCRIPTS_DIR, "precompute_panels.py")
    env = os.environ.copy()
    env["LLAMASWAP_URL"] = LLAMASWAP_URL

    log(f"  Starting precompute for book {book_id}...")
    start = time.time()

    try:
        result = subprocess.run(
            ["python3", script, str(book_id), "--force"],
            cwd=AUDIOBOOKS_DIR,
            env=env,
            capture_output=True,
            text=True,
            timeout=7200,  # 2h max per book (most take 40-80 min)
        )
        elapsed = time.time() - start
        elapsed_str = f"{elapsed/60:.1f}min"

        if result.returncode == 0:
            log(f"  Book {book_id} completed in {elapsed_str}")
            return True
        else:
            # Log stderr for debugging
            stderr = result.stderr.strip()[:500]
            log(f"  Book {book_id} FAILED in {elapsed_str}: {stderr}")
            return False

    except subprocess.TimeoutExpired:
        log(f"  Book {book_id} TIMEOUT after 2h")
        return False
    except Exception as e:
        log(f"  Book {book_id} ERROR: {e}")
        return False


def main():
    progress = load_progress()
    now = datetime.datetime.now().isoformat()

    if progress.get("started_at") is None:
        progress["started_at"] = now

    needing = get_books_needing_plans()
    progress["total_needed"] = len(needing)
    save_progress(progress)

    log(f"=== Sequential Precompute Runner ===")
    log(f"Total books needing plans: {len(needing)}")
    log(f"LLM endpoint: {LLAMASWAP_URL}")
    log(f"Progress file: {PROGRESS_FILE}")
    log(f"")

    if not needing:
        log("No books need plans. Exiting.")
        return

    # Determine where to resume from
    last_completed = progress.get("last_book_id")
    resume_from = None
    if last_completed and progress.get("completed"):
        # Find the next book after the last completed one
        completed_set = set(progress.get("completed", []))
        for bid in needing:
            if bid not in completed_set and bid not in progress.get("failed", []):
                resume_from = bid
                break
    else:
        resume_from = needing[0]

    if resume_from:
        start_idx = 0
        for i, bid in enumerate(needing):
            if bid == resume_from:
                start_idx = i
                break
        log(f"Resuming from book {resume_from} (index {start_idx}/{len(needing)})")
    else:
        log("All books are done!")
        return

    # Process sequentially
    for i in range(start_idx, len(needing)):
        book_id = needing[i]
        remaining = len(needing) - i

        if book_id in progress.get("completed", []):
            continue
        if book_id in progress.get("failed", []):
            # Retry failed books
            progress["failed"] = [f for f in progress["failed"] if f != book_id]

        # Check again (book might have gotten a plan between runs)
        if has_v5_plan(book_id):
            log(f"[{i+1}/{len(needing)}] Book {book_id}: already has v5 plan — skip")
            progress["completed"].append(book_id)
            progress["last_book_id"] = book_id
            save_progress(progress)
            continue

        log(f"[{i+1}/{len(needing)}] Book {book_id} ({remaining} remaining)")
        progress["current_book_id"] = book_id
        save_progress(progress)

        success = run_precompute(book_id)

        if success:
            progress["completed"].append(book_id)
        else:
            progress["failed"].append(book_id)

        progress["current_book_id"] = None
        progress["last_book_id"] = book_id
        save_progress(progress)

        eta_minutes = (len(needing) - i - 1) * 60  # rough ~60min per book
        eta_str = f"~{eta_minutes/60:.1f}h ({eta_minutes/24/60:.1f}d)" if eta_minutes > 120 else f"~{eta_minutes}min"
        log(f"  Progress: {len(progress['completed'])} done, "
            f"{len(progress['failed'])} failed, "
            f"{remaining - 1} remaining (ETA: {eta_str})")

        # Brief pause between books for system to settle
        time.sleep(5)

    # Final report
    log("=== BATCH COMPLETE ===")
    log(f"Completed: {len(progress['completed'])}")
    log(f"Failed: {len(progress['failed'])}")
    if progress["failed"]:
        log(f"Failed IDs: {progress['failed']}")
    log(f"Elapsed: {time.time() - time.mktime(datetime.datetime.fromisoformat(progress['started_at']).timetuple()):.0f}s")


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--skip", type=int, nargs="*", default=[],
                        help="Book IDs to skip (e.g. --skip 9081)")
    args = parser.parse_args()
    EXTRA_SKIP.update(args.skip)
    main()
