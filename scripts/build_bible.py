#!/usr/bin/env python3
"""Auto-draft a character/location bible for a book (Layer A of panel consistency).

Sends chapter summaries (first N scenes' text) to the LLM and asks it to extract
recurring named entities with fixed visual descriptions. Writes
  data/panels/<bookId>.bible.json

If a hand-authored bible already exists, it is left untouched (manual always wins).

Usage:
  python3 build_bible.py <bookId> [--model M] [--max-chapters N]
"""
import argparse, json, os, re, sys, time, urllib.request

API = os.environ.get("AUDIOBOOKS_API", "http://127.0.0.1:3002")
LLAMASWAP = os.environ.get("LLAMASWAP_URL", "http://127.0.0.1:9292/v1/chat/completions")
OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "panels")

FRONTMATTER = re.compile(r"^(copyright|title page|dedication|epigraph|contents|"
                         r"table of contents|about the|acknowledg|also by|"
                         r"cover|map|part [ivx]+|colophon)\b", re.I)

BIBLE_SYS = (
    "You are a literary analyst extracting a character and location reference bible "
    "from a novel for use in comic-panel illustration. Given chapter summaries, "
    "identify the RECURRING named characters and locations that appear across "
    "multiple chapters. For each, provide a FIXED, CONCRETE visual description "
    "that an artist can use to draw them consistently in every panel. "
    "Respond with ONLY a compact JSON object:\n"
    '{"characters": [{"name": "...", "aliases": ["...", "..."], '
    '"visual": "one-line concrete visual description"}], '
    '"locations": [{"name": "...", "aliases": ["..."], '
    '"visual": "one-line concrete visual description"}]}\n'
    "Rules:\n"
    "- Only include entities that appear in MULTIPLE chapters (recurring).\n"
    "- Visual descriptions must be CONCRETE: species, build, clothing, hair, "
    "distinctive features, demeanor. No vague adjectives.\n"
    "- Aliases include nicknames, shortened names, and common references.\n"
    "- Limit to the 5-8 most important recurring characters and 3-5 locations.\n"
    "- No prose, no explanation outside the JSON."
)

def api_get(path):
    return json.load(urllib.request.urlopen(API + path, timeout=60))

def llm(model, sys_prompt, user_msg):
    body = {"model": model, "chat_template_kwargs": {"enable_thinking": False}, "temperature": 0.4, "max_tokens": 1200,
            "messages": [{"role": "system", "content": sys_prompt},
                         {"role": "user", "content": user_msg}]}
    r = urllib.request.Request(LLAMASWAP, data=json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    d = json.load(urllib.request.urlopen(r, timeout=180))
    return d["choices"][0]["message"]["content"].strip()

def parse_bible(text):
    m = re.search(r"\{.*\}", text, re.S)
    if m:
        try:
            o = json.loads(m.group(0))
            chars = o.get("characters", [])
            locs = o.get("locations", [])
            if chars or locs:
                return chars, locs
        except Exception:
            pass
    return [], []

def build_chapter_summaries(book_id, max_chapters):
    """Collect first ~200 words from each content chapter as a summary."""
    book = api_get(f"/api/books/{book_id}")
    summaries = []
    for ch in book["chapters"]:
        title = ch.get("title", "") or ""
        if FRONTMATTER.match(title.strip()):
            continue
        if max_chapters and len(summaries) >= max_chapters:
            break
        try:
            data = api_get(f"/api/books/{book_id}/chapter/{ch['idx']}")
        except Exception:
            continue
        segs = data.get("segments", [])
        # Take first ~200 words as a chapter summary
        words, buf = 0, []
        for s in segs:
            buf.append(s)
            words += len(s.split())
            if words >= 200:
                break
        if buf:
            summaries.append(f"Chapter: {title}\n{' '.join(buf)[:600]}")
    return book, summaries

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("book_id", type=int)
    ap.add_argument("--model", default="gemma4:e4b")
    ap.add_argument("--max-chapters", type=int, default=20)
    args = ap.parse_args()

    out_path = os.path.join(OUT_DIR, f"{args.book_id}.bible.json")
    if os.path.exists(out_path):
        print(f"Bible already exists at {out_path} — skipping (manual override wins)")
        return

    book, summaries = build_chapter_summaries(args.book_id, args.max_chapters)
    print(f"book {args.book_id}: {book['title']}")
    print(f"chapter summaries: {len(summaries)}")

    if not summaries:
        print("No content chapters found — cannot build bible")
        return

    user_msg = "Chapter summaries:\n\n" + "\n\n".join(summaries)
    print("Sending to LLM for entity extraction...")
    t0 = time.time()
    try:
        raw = llm(args.model, BIBLE_SYS, user_msg)
    except Exception as e:
        print(f"LLM error: {e}")
        return

    chars, locs = parse_bible(raw)
    print(f"Extracted: {len(chars)} characters, {len(locs)} locations  ({time.time()-t0:.1f}s)")

    bible = {
        "book_id": args.book_id,
        "title": book["title"],
        "author": "auto-draft",
        "generated_at": time.time(),
        "characters": chars,
        "locations": locs
    }

    os.makedirs(OUT_DIR, exist_ok=True)
    json.dump(bible, open(out_path, "w"), indent=1)
    print(f"Wrote {out_path}")
    for c in chars:
        print(f"  char: {c['name']} — {c['visual'][:80]}...")
    for l in locs:
        print(f"  loc:  {l['name']} — {l['visual'][:80]}...")

if __name__ == "__main__":
    main()
