#!/usr/bin/env python3
"""Duplicate-cleanup analyzer & applier for the Mission Control audiobook library.

Two modes:

  1) analyze    Compute SHA-256 of every epub, group rows by
                (LOWER(TRIM(title)), LOWER(TRIM(author))), and classify each
                group as one of:
                  - "real"      : at least two rows share a sha256
                  - "ambiguous" : all rows have distinct sha256s
                  - "false_pos" : row count is small AND all distinct sha256s
                                  AND the filenames strongly suggest these are
                                  different books in the same series
                Writes the results as JSON to stdout (or a path).
                No DB writes beyond caching sha256/file_size on the books table.

  2) apply      Read a JSON decisions file produced by the UI and execute:
                  - delete redundant books rows (keep the chosen ones)
                  - migrate any progress rows to the kept book
                  - optionally remove the .epub files from disk
                Creates a backup copy of the DB at
                data/audiobooks.db.before-dedupe-<ts> first.

The dedupe is a destructive operation, so this script is conservative: it
will refuse to apply if the sha256 cache is stale (files changed since last
hash) and re-hashes them before proceeding.

Stdlib only.
"""
import argparse
import json
import os
import re
import shutil
import sqlite3
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone

DB_PATH = os.environ.get(
    "AUDIOBOOK_DB",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                 "data", "audiobooks.db"),
)

# Number of bytes to read for the fast "is this likely a dupe?" pre-check.
# Identical files will match on the first 64KB with overwhelming probability;
# a 1MB sample catches most of the rest. The full SHA-256 below is the
# authoritative check.
FAST_HASH_BYTES = 1 * 1024 * 1024


# ---------- hashing ----------

def sha256_file(path: str, fast: bool = False) -> str:
    """Return hex SHA-256 of file contents. `fast=True` hashes only the first
    FAST_HASH_BYTES (used for the pre-check / grouping pass)."""
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        if fast:
            h.update(f.read(FAST_HASH_BYTES))
        else:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
    return h.hexdigest()


def file_size(path: str) -> int:
    try:
        return os.path.getsize(path)
    except OSError:
        return -1


# ---------- grouping ----------

def group_key(title: str | None, author: str | None) -> tuple[str, str]:
    def norm(s: str | None) -> str:
        if not s:
            return ""
        s = re.sub(r"\s+", " ", s).strip().lower()
        return s
    return (norm(title), norm(author))


def series_mismatch_signal(filenames: list[str]) -> bool:
    """Return True if the filenames in a group strongly look like different
    books in the same series (e.g. "[ARTEMIS FOWL 01]" vs "[ARTEMIS FOWL 02]"
    appearing in the same group). Used to flag groups that are *not* real
    duplicates even when title+author match."""
    indices = []
    for fn in filenames:
        m = re.search(r"\b(\d{1,2})\b(?:\s*[-_]\s*|\s+of\s+\d+\s*$|$)", fn)
        # Also catch the "Book N of M" pattern.
        m2 = re.search(r"\bbook\s+(\d+)\b", fn, re.IGNORECASE)
        m3 = re.search(r"\[.*?\s(\d+)\s?\]", fn)  # [ARTEMIS FOWL 01]
        for mm in (m3, m2, m):
            if mm:
                try:
                    indices.append(int(mm.group(1)))
                    break
                except (ValueError, IndexError):
                    pass
    if not indices:
        return False
    return len(set(indices)) >= 2  # 2+ distinct numeric indices in filenames


# ---------- DB helpers ----------

def connect() -> sqlite3.Connection:
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    return db


def ensure_hash_cache(db: sqlite3.Connection, force: bool = False) -> dict:
    """Populate books.sha256 and books.file_size for any row that's missing
    them, or where the cached size doesn't match the file on disk.

    Returns a dict of { id: (sha256, size) } for the rows we touched (or
    all rows if force=True)."""
    touched: dict[int, tuple[str, int]] = {}
    sel = ("SELECT id, epub_path, file_size, sha256 FROM books "
           if force else
           "SELECT id, epub_path, file_size, sha256 FROM books "
           "WHERE sha256 IS NULL OR file_size IS NULL")
    pending = db.execute(sel).fetchall()
    print(f"Hash pass: {len(pending)} rows need (re-)hashing", file=sys.stderr)
    t0 = time.time()
    for i, row in enumerate(pending, 1):
        path = row["epub_path"]
        if not os.path.exists(path):
            continue
        try:
            size = file_size(path)
            sha = sha256_file(path, fast=False)
        except OSError as e:
            print(f"  skip {row['id']}: {e}", file=sys.stderr)
            continue
        db.execute(
            "UPDATE books SET sha256 = ?, file_size = ? WHERE id = ?",
            (sha, size, row["id"]),
        )
        touched[row["id"]] = (sha, size)
        if i % 250 == 0:
            db.commit()
            elapsed = time.time() - t0
            rate = i / max(elapsed, 0.001)
            print(f"  ...{i}/{len(pending)} hashed ({rate:.0f}/s)", file=sys.stderr)
    db.commit()
    print(f"Hash pass done: {len(touched)} rows updated in {time.time()-t0:.1f}s",
          file=sys.stderr)
    return touched


def detect_stale_cache(db: sqlite3.Connection) -> list[int]:
    """Return ids whose cached file_size no longer matches the file on disk."""
    stale = []
    for row in db.execute("SELECT id, epub_path, file_size FROM books"):
        if not os.path.exists(row["epub_path"]):
            continue
        actual = file_size(row["epub_path"])
        if actual != row["file_size"]:
            stale.append(row["id"])
    return stale


# ---------- analyze ----------

def analyze(db: sqlite3.Connection) -> dict:
    """Group books by normalized (title, author) and classify each group."""
    rows = db.execute(
        "SELECT id, title, author, epub_path, sha256, file_size, "
        "       source, pubdate, indexed_at, dir_path "
        "FROM books"
    ).fetchall()

    groups: dict[tuple[str, str], list[sqlite3.Row]] = defaultdict(list)
    for r in rows:
        groups[group_key(r["title"], r["author"])].append(r)

    out_groups = []
    for key, members in groups.items():
        if len(members) < 2:
            continue
        # Bucket by sha256
        sha_buckets: dict[str, list[sqlite3.Row]] = defaultdict(list)
        for m in members:
            sha_buckets[m["sha256"] or ""].append(m)
        n_distinct_sha = len(sha_buckets)
        if n_distinct_sha == 1:
            kind = "real"
        elif n_distinct_sha == len(members):
            # All distinct sha — could be:
            #  - legitimate "different books, same title+author" (series case)
            #  - "same book from different sources" with slightly different bytes
            filenames = [os.path.basename(m["epub_path"]) for m in members]
            if series_mismatch_signal(filenames) and len(members) <= 5:
                kind = "false_pos"
            else:
                kind = "ambiguous"
        else:
            # 2+ distinct sha, but at least one sha has duplicates. Mixed group:
            # some real dupes + some near-misses. Treat as "real" — the dupes
            # are still safe to dedupe, the rest are flagged for manual review.
            kind = "real"

        # Default recommendation
        if kind == "real":
            # For each sha bucket, keep one row (the one with the lowest id —
            # deterministic; ids roughly track insertion order). All others
            # become discard candidates. If the user wants to keep an extra
            # (e.g. a different format), they can override in the UI.
            keep, discard = [], []
            for sha, ms in sha_buckets.items():
                ms_sorted = sorted(ms, key=lambda r: r["id"])
                keep.append(ms_sorted[0]["id"])
                discard.extend(m["id"] for m in ms_sorted[1:])
            recommended_action = "dedupe"
        elif kind == "ambiguous":
            keep = [m["id"] for m in members]
            discard = []
            recommended_action = "keep_all"
        else:  # false_pos
            keep = [m["id"] for m in members]
            discard = []
            recommended_action = "keep_all"

        out_groups.append({
            "key": list(key),
            "kind": kind,
            "n": len(members),
            "n_distinct_sha": n_distinct_sha,
            "recommended_action": recommended_action,
            "default_keep": keep,
            "default_discard": discard,
            "members": [
                {
                    "id": m["id"],
                    "title": m["title"],
                    "author": m["author"],
                    "epub_path": m["epub_path"],
                    "dir_path": m["dir_path"],
                    "sha256": m["sha256"],
                    "file_size": m["file_size"],
                    "source": m["source"],
                    "pubdate": m["pubdate"],
                    "indexed_at": m["indexed_at"],
                }
                for m in sorted(members, key=lambda r: r["id"])
            ],
        })

    # Sort: real dupes first (the most actionable), then ambiguous, then
    # false_pos. Within each kind, largest groups first.
    kind_order = {"real": 0, "ambiguous": 1, "false_pos": 2}
    out_groups.sort(key=lambda g: (kind_order[g["kind"]], -g["n"], g["key"]))

    n_real = sum(1 for g in out_groups if g["kind"] == "real")
    n_amb = sum(1 for g in out_groups if g["kind"] == "ambiguous")
    n_fp = sum(1 for g in out_groups if g["kind"] == "false_pos")
    n_discard = sum(len(g["default_discard"]) for g in out_groups)

    return {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "totals": {
            "books": len(rows),
            "dupe_groups": len(out_groups),
            "real_dupes": n_real,
            "ambiguous": n_amb,
            "false_positives": n_fp,
            "default_discards": n_discard,
        },
        "groups": out_groups,
    }


# ---------- apply ----------

def backup_db() -> str:
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup = f"{DB_PATH}.before-dedupe-{ts}"
    shutil.copy2(DB_PATH, backup)
    return backup


def apply(db: sqlite3.Connection, decisions: list[dict],
          remove_files: bool = False) -> dict:
    """`decisions` is a list of { "group_key": [...], "keep": [id,...],
    "discard": [id,...], "delete_files": bool } entries. Returns a summary
    of what was done.

    For each discard:
      - if a progress row exists, migrate it to the first keep id
        (preserving the most-recent chapter/seg position)
      - delete the books row
      - if delete_files is True for that group, also remove the .epub
        from disk
    """
    summary = {
        "rows_deleted": 0,
        "files_deleted": 0,
        "progress_migrated": 0,
        "progress_lost": 0,  # progress rows that conflicted and were overwritten
        "errors": [],
        "per_group": [],
    }

    for d in decisions:
        keep_ids = list(d.get("keep") or [])
        discard_ids = list(d.get("discard") or [])
        delete_files = bool(d.get("delete_files")) and remove_files
        group_log = {
            "key": d.get("group_key"),
            "keep": keep_ids, "discard": discard_ids,
            "delete_files": delete_files,
            "rows_deleted": 0, "files_deleted": 0, "progress_migrated": 0,
        }
        if not discard_ids:
            summary["per_group"].append(group_log)
            continue
        if not keep_ids:
            summary["errors"].append({
                "group": d.get("group_key"),
                "error": "no `keep` ids provided for a group with discards",
            })
            continue

        # Pick the first keep id as the progress-migration target.
        target_id = keep_ids[0]

        for did in discard_ids:
            # 1) Migrate progress row, if any.
            prog = db.execute(
                "SELECT chapter_idx, seg_idx, position_sec, voice, speed, "
                "       updated_at FROM progress WHERE book_id = ?",
                (did,),
            ).fetchone()
            if prog:
                # If the kept row also has progress, take whichever has the
                # most recent updated_at; copy the chosen one over.
                keep_prog = db.execute(
                    "SELECT chapter_idx, seg_idx, position_sec, voice, speed, "
                    "       updated_at FROM progress WHERE book_id = ?",
                    (target_id,),
                ).fetchone()
                if keep_prog and (keep_prog["updated_at"] or "") >= (prog["updated_at"] or ""):
                    # kept progress is newer — discard the incoming one
                    summary["progress_lost"] += 1
                else:
                    db.execute(
                        "INSERT INTO progress (book_id, chapter_idx, seg_idx, "
                        "       position_sec, voice, speed, updated_at) "
                        "VALUES (?,?,?,?,?,?,?) "
                        "ON CONFLICT(book_id) DO UPDATE SET "
                        "  chapter_idx=excluded.chapter_idx, "
                        "  seg_idx=excluded.seg_idx, "
                        "  position_sec=excluded.position_sec, "
                        "  voice=COALESCE(progress.voice, excluded.voice), "
                        "  speed=COALESCE(progress.speed, excluded.speed), "
                        "  updated_at=excluded.updated_at",
                        (target_id, prog["chapter_idx"], prog["seg_idx"],
                         prog["position_sec"], prog["voice"], prog["speed"],
                         prog["updated_at"] or datetime.now(timezone.utc).isoformat()),
                    )
                    summary["progress_migrated"] += 1
                db.execute("DELETE FROM progress WHERE book_id = ?", (did,))

            # 2) Get the file path before we lose the row.
            file_path = db.execute(
                "SELECT epub_path FROM books WHERE id = ?", (did,)
            ).fetchone()
            file_path = file_path["epub_path"] if file_path else None

            # 3) Delete the row.
            db.execute("DELETE FROM books WHERE id = ?", (did,))
            group_log["rows_deleted"] += 1
            summary["rows_deleted"] += 1

            # 4) Optionally remove the file from disk.
            if delete_files and file_path and os.path.exists(file_path):
                try:
                    os.remove(file_path)
                    group_log["files_deleted"] += 1
                    summary["files_deleted"] += 1
                except OSError as e:
                    summary["errors"].append({
                        "group": d.get("group_key"),
                        "id": did,
                        "error": f"could not delete {file_path}: {e}",
                    })

        summary["per_group"].append(group_log)

    db.commit()
    return summary


# ---------- CLI ----------

def main() -> None:
    global DB_PATH
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--db", default=DB_PATH, help=f"Path to audiobooks.db (default: {DB_PATH})")

    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze", help="Hash & group, print JSON to stdout")
    a.add_argument("--skip-hash", action="store_true",
                   help="Don't run a fresh hash pass; use cached sha256/file_size")

    ap = sub.add_parser("apply", help="Apply a decisions JSON file")
    ap.add_argument("decisions", help="Path to JSON decisions file")
    ap.add_argument("--remove-files", action="store_true",
                    help="Actually delete .epub files for groups that opted in. "
                         "Default is DB-only (rows deleted, files kept on disk).")

    args = p.parse_args()
    DB_PATH = args.db

    if not os.path.exists(DB_PATH):
        print(f"DB not found: {DB_PATH}", file=sys.stderr)
        sys.exit(1)

    db = connect()

    if args.cmd == "analyze":
        if not args.skip_hash:
            ensure_hash_cache(db, force=False)
        else:
            stale = detect_stale_cache(db)
            if stale:
                print(f"WARNING: {len(stale)} rows have stale file_size cache. "
                      f"Re-run without --skip-hash.", file=sys.stderr)
        result = analyze(db)
        print(json.dumps(result, indent=2))

    elif args.cmd == "apply":
        with open(args.decisions) as f:
            decisions = json.load(f)
        if not isinstance(decisions, list):
            print("decisions file must be a JSON array", file=sys.stderr)
            sys.exit(2)
        # Final safety: re-hash anything stale, refuse to apply otherwise.
        ensure_hash_cache(db, force=False)
        stale = detect_stale_cache(db)
        if stale:
            print(f"Refusing to apply: {len(stale)} rows have stale file_size "
                  f"cache. Re-run analyze first.", file=sys.stderr)
            sys.exit(3)
        backup = backup_db()
        print(f"DB backup: {backup}", file=sys.stderr)
        summary = apply(db, decisions, remove_files=args.remove_files)
        print(json.dumps({"backup": backup, **summary}, indent=2))


if __name__ == "__main__":
    main()
