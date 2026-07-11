#!/usr/bin/env python3
"""
Batch trigger precompute for all books that don't have a v5 panel plan.
Skips DCC books 1/2/3 (IDs: 9075, 9074, 9082).
Processes from newest to oldest.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

AUDIOBOOKS_DIR = os.environ.get("AUDIOBOOKS_DIR", os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))
DB_PATH = f"{AUDIOBOOKS_DIR}/data/audiobooks.db"
PANELS_DIR = f"{AUDIOBOOKS_DIR}/data/panels"
API_BASE = "http://127.0.0.1:3002/api/books"
SKIP_IDS = {9075, 9074, 9082}  # DCC 1, 2, 3

LOG_FILE = f"{AUDIOBOOKS_DIR}/data/batch_trigger_log.txt"

def log(msg):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)
    with open(LOG_FILE, "a") as f:
        f.write(line + "\n")

def get_all_book_ids():
    """Fetch all book IDs from SQLite, newest first."""
    import sqlite3
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    rows = conn.execute("SELECT id FROM books ORDER BY id DESC").fetchall()
    conn.close()
    return [r[0] for r in rows]

def check_plan_on_disk(book_id):
    """Fast filesystem check: does a v5+ plan exist?"""
    plan_path = f"{PANELS_DIR}/{book_id}.json"
    if not os.path.exists(plan_path):
        return False
    try:
        with open(plan_path) as f:
            plan = json.load(f)
        return plan.get("plan_version", 0) >= 5
    except (json.JSONDecodeError, IOError):
        return False

def trigger_precompute(book_id):
    """POST to start precompute. Returns status string."""
    url = f"{API_BASE}/{book_id}/precompute"
    data = json.dumps({}).encode()
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            result = json.loads(resp.read().decode())
            if result.get("started"):
                return "started"
            return f"unexpected: {result}"
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        if e.code == 409:
            return "already_running"
        elif e.code == 404:
            return "404_not_found"
        return f"HTTP_{e.code}"
    except Exception as e:
        return f"error: {e}"

def main():
    log("=== Batch precompute trigger started ===")
    
    all_ids = get_all_book_ids()
    log(f"Total books in library: {len(all_ids)}")
    
    # Skip DCC books
    target_ids = [bid for bid in all_ids if bid not in SKIP_IDS]
    log(f"Skipping DCC 1/2/3 ({len(all_ids) - len(target_ids)} books)")
    
    # Fast filesystem scan
    need_trigger = []
    for bid in target_ids:
        if not check_plan_on_disk(bid):
            need_trigger.append(bid)
    
    log(f"Books with existing v5 plan: {len(target_ids) - len(need_trigger)}")
    log(f"Books needing trigger: {len(need_trigger)}")
    log(f"Range: {need_trigger[-1]} (oldest) to {need_trigger[0]} (newest)")
    
    if not need_trigger:
        log("Nothing to trigger. Exiting.")
        return
    
    # Fire triggers
    triggered = 0
    already_run = 0
    failed = 0
    errors = []
    
    for i, bid in enumerate(need_trigger):
        status = trigger_precompute(bid)
        
        if status == "started":
            triggered += 1
        elif status == "already_running":
            already_run += 1
        else:
            failed += 1
            errors.append((bid, status))
        
        if (i + 1) % 500 == 0:
            log(f"Progress: [{i+1}/{len(need_trigger)}] trig={triggered} run={already_run} fail={failed}")
    
    # Final report
    log("=== COMPLETE ===")
    log(f"Triggered: {triggered}")
    log(f"Already running: {already_run}")
    log(f"Failed: {failed}")
    if errors:
        log(f"Total errors: {len(errors)}")
        for bid, err in errors[:10]:
            log(f"  ERROR Book {bid}: {err}")
    log("=== End ===")

if __name__ == "__main__":
    main()
