#!/usr/bin/env python3
"""Fill in blank `genres` for library books via the local LLM (llama-swap).

Targets only rows where genres IS NULL/empty, so it is safe to re-run and
resumes naturally after an interruption. Books are classified in small
batches against a FIXED taxonomy (the canonical names normalize_genres.py
maps to), using title/author/series plus tags and a description snippet as
hints. Answers outside the taxonomy are dropped; books the model can't
place are left blank rather than guessed.

Usage:
  python3 enrich_genres.py [--model gemma4:e4b] [--batch 8]
                           [--limit N] [--dry-run]

Run normalize_genres.py afterwards (belt-and-braces; output is already
canonical).
"""
import argparse
import json
import re
import shutil
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DB = Path.home() / "audiobooks/data/audiobooks.db"
LLAMASWAP = "http://127.0.0.1:9292/v1/chat/completions"

# Canonical taxonomy = the value set normalize_genres.py maps onto, plus a
# few the library needs that the normalizer never emits (Romance, LitRPG).
TAXONOMY = [
    "Fiction", "Fantasy", "Urban Fantasy", "Science Fiction", "Space Opera",
    "Dystopian", "Post-Apocalyptic", "LitRPG", "Mystery", "Cozy Mystery",
    "Crime", "Thriller", "Suspense", "Horror", "Zombies", "Vampires",
    "Paranormal", "Romance", "Western", "Humor", "Young Adult",
    "Children's Books", "Literary Fiction", "Classics", "Action & Adventure",
    "Christian Fiction", "LGBTQ+", "Nonfiction", "Biography", "History",
    "Reference", "Poetry",
]
CANON = {g.lower(): g for g in TAXONOMY}

def build_sys(bold: bool) -> str:
    # Pass 1 is conservative (leave unknowns blank); --bold pass 2 pushes the
    # model to use its knowledge of well-known titles/authors instead of punting.
    unsure = (
        "- Many of these are well-known books: use your knowledge of the title "
        "and author to classify them. Return an empty genres array only if the "
        "book is truly obscure and the metadata gives no hint.\n"
        if bold else
        "- If you genuinely cannot tell, return an empty genres array for that "
        "book. Never invent a guess from the id alone.\n"
    )
    return (
        "You classify books into genres for a personal audiobook library. "
        "For each book you are given an id, title, author, and sometimes series, "
        "publisher tags, or a description snippet. Assign 1-3 genres per book, "
        "chosen ONLY from this list:\n"
        + ", ".join(TAXONOMY)
        + "\n\nRespond with ONLY a JSON array, one object per input book, "
        'in the same order: [{"id": 123, "genres": ["Fantasy", "Young Adult"]}]\n'
        "Rules:\n"
        "- Use only genres from the list, spelled exactly as given.\n"
        "- Prefer the most specific applicable genre (e.g. 'Cozy Mystery' over "
        "'Mystery', 'Space Opera' over 'Science Fiction'); add 'Young Adult' or "
        "\"Children's Books\" as a second genre when the audience fits.\n"
        + unsure +
        "- No prose, no markdown fences, nothing outside the JSON array."
    )


SYS = build_sys(False)


def llm(model: str, user_msg: str, timeout: int = 240) -> str:
    body = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": 1500,
        "messages": [
            {"role": "system", "content": SYS},
            {"role": "user", "content": user_msg},
        ],
    }
    for attempt in range(2):
        req = urllib.request.Request(
            LLAMASWAP, data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"})
        d = json.load(urllib.request.urlopen(req, timeout=timeout))
        content = (d["choices"][0]["message"].get("content") or "").strip()
        if content:
            return content
        # Reasoning-mode models can return empty content unless thinking is
        # disabled (llama-server only honours it via chat_template_kwargs) — retry once with it off.
        body["chat_template_kwargs"] = {"enable_thinking": False}
    return ""


def parse_answers(text: str) -> dict[int, list[str]]:
    m = re.search(r"\[.*\]", text, re.S)
    if not m:
        return {}
    try:
        arr = json.loads(m.group(0))
    except Exception:
        return {}
    out: dict[int, list[str]] = {}
    if not isinstance(arr, list):
        return {}
    for item in arr:
        if not isinstance(item, dict):
            continue
        try:
            bid = int(item.get("id"))
        except (TypeError, ValueError):
            continue
        genres = []
        for g in item.get("genres") or []:
            canon = CANON.get(str(g).strip().lower())
            if canon and canon not in genres:
                genres.append(canon)
        out[bid] = genres[:3]
    return out


def book_line(row) -> str:
    bid, title, author, series, tags, desc = row
    parts = [f"id={bid}", f"title={title!r}"]
    if author:
        parts.append(f"author={author!r}")
    if series:
        parts.append(f"series={series!r}")
    if tags and tags.strip():
        parts.append(f"tags={tags.strip()[:120]!r}")
    if desc and len(desc.strip()) > 30:
        snippet = re.sub(r"<[^>]+>|\s+", " ", desc).strip()[:300]
        parts.append(f"description={snippet!r}")
    return "; ".join(parts)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="gemma4:e4b")
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--limit", type=int, default=0, help="stop after N books (0 = all)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--bold", action="store_true",
                    help="second-pass prompt: classify well-known books from title/author knowledge")
    args = ap.parse_args()

    global SYS
    SYS = build_sys(args.bold)

    con = sqlite3.connect(DB, timeout=30)
    con.execute("PRAGMA busy_timeout=10000")

    rows = con.execute(
        """SELECT id, title, author, series, tags, description FROM books
            WHERE genres IS NULL OR TRIM(genres) = ''
            ORDER BY id"""
    ).fetchall()
    if args.limit:
        rows = rows[: args.limit]
    print(f"[{datetime.now(timezone.utc).isoformat()}] {len(rows)} blank-genre books, "
          f"model={args.model}, batch={args.batch}, dry_run={args.dry_run}", flush=True)
    if not rows:
        return 0

    if not args.dry_run:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup = DB.with_name(DB.name + f".before-genre-enrich-{stamp}")
        if not any(DB.parent.glob(DB.name + ".before-genre-enrich-*")):
            shutil.copy2(DB, backup)
            print(f"backup: {backup}", flush=True)

    done = updated = skipped = failed = 0
    t0 = time.time()
    for i in range(0, len(rows), args.batch):
        chunk = rows[i:i + args.batch]
        msg = "Classify these books:\n" + "\n".join(book_line(r) for r in chunk)
        try:
            answers = parse_answers(llm(args.model, msg))
        except Exception as e:
            print(f"  batch @{i}: LLM error {e!r} — retrying once", flush=True)
            time.sleep(5)
            try:
                answers = parse_answers(llm(args.model, msg))
            except Exception as e2:
                print(f"  batch @{i}: failed twice ({e2!r}), skipping", flush=True)
                failed += len(chunk)
                done += len(chunk)
                continue

        for row in chunk:
            bid = row[0]
            genres = answers.get(bid) or []
            if genres:
                if args.dry_run:
                    print(f"  would set {bid}: {', '.join(genres)}  ({row[1][:60]})", flush=True)
                else:
                    con.execute("UPDATE books SET genres=? WHERE id=? AND (genres IS NULL OR TRIM(genres)='')",
                                (", ".join(genres), bid))
                updated += 1
            else:
                skipped += 1
        if not args.dry_run:
            con.commit()
        done += len(chunk)
        if done % 80 < args.batch or done == len(rows):
            rate = done / max(time.time() - t0, 1e-9)
            eta = (len(rows) - done) / max(rate, 1e-9)
            print(f"progress {done}/{len(rows)} — updated={updated} skipped={skipped} "
                  f"failed={failed} — {rate*60:.0f} books/min, ETA {eta/60:.0f} min", flush=True)

    print(f"[{datetime.now(timezone.utc).isoformat()}] done: updated={updated}, "
          f"left blank={skipped}, failed batches covered {failed} books", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
