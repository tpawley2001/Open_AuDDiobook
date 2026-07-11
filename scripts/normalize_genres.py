#!/usr/bin/env python3
"""Normalize the genres column: drop junk tokens, map BISAC codes and
spelling variants to canonical names. Safe to re-run."""
import re
import sqlite3
from pathlib import Path

DB = Path.home() / "audiobooks/data/audiobooks.db"

DROP = {
    "", "-", "ebook", "book", "novel", "#genre", "epub3", "uk", "arc",
    "general", "retail", "(v5", "(v5.0)", "anthology", "bestseller",
    "new york times bestseller", "adult fiction", "genre fiction",
    "literature", "fiction, general",
}
MAP = {
    "fiction": "Fiction",
    "general fiction": "Fiction",
    "fantasy": "Fantasy",
    "fantasy fiction": "Fantasy",
    "mystery": "Mystery",
    "mysteries": "Mystery",
    "cozy mystery": "Cozy Mystery",
    "cosy mysteries": "Cozy Mystery",
    "cozy mysteries": "Cozy Mystery",
    "mystery cozy": "Cozy Mystery",
    "science fiction": "Science Fiction",
    "sci-fi & fantasy": "Science Fiction",
    "scifi": "Science Fiction",
    "thriller": "Thriller",
    "thrillers": "Thriller",
    "thriller & suspense": "Thriller",
    "thriller suspense": "Thriller",
    "suspense & thrillers": "Thriller",
    "suspense": "Suspense",
    "horror": "Horror",
    "horror fiction": "Horror",
    "horror tales": "Horror",
    "horror - general": "Horror",
    "fiction - horror": "Horror",
    "horror & ghost stories": "Horror",
    "young adult": "Young Adult",
    "fiction - young adult": "Young Adult",
    "fiction:young adult": "Young Adult",
    "ya": "Young Adult",
    "juvenile fiction": "Children's Books",
    "children's books": "Children's Books",
    "childrens books": "Children's Books",
    "literary": "Literary Fiction",
    "fiction, literary": "Literary Fiction",
    "literature & fiction": "Literary Fiction",
    "general & literary fiction": "Literary Fiction",
    "modern fiction": "Fiction",
    "crime": "Crime",
    "crime fiction": "Crime",
    "mystery & detective": "Mystery",
    "detective and mystery stories": "Mystery",
    "detective": "Mystery",
    "zombies": "Zombies",
    "zombie apocalypse": "Zombies",
    "vampires": "Vampires",
    "urban fantasy": "Urban Fantasy",
    "fantasy, urban": "Urban Fantasy",
    "paranormal": "Paranormal",
    "westerns": "Western",
    "western": "Western",
    "humour": "Humor",
    "humorous": "Humor",
    "nonfiction": "Nonfiction",
    "non-fiction": "Nonfiction",
    "biography & autobiography": "Biography",
    "biography": "Biography",
    "history": "History",
    "reference": "Reference",
    "poetry": "Poetry",
    "classics": "Classics",
    "action & adventure": "Action & Adventure",
    "space opera": "Space Opera",
    "dystopian": "Dystopian",
    "post-apocalyptic": "Post-Apocalyptic",
    "lesbian fiction": "LGBTQ+",
    "lesbian": "LGBTQ+",
    "gay": "LGBTQ+",
    "lgbt": "LGBTQ+",
}
BISAC = [
    (re.compile(r"^JUV", re.I), "Children's Books"),
    (re.compile(r"^JNF", re.I), "Children's Books"),
    (re.compile(r"^FIC042", re.I), "Christian Fiction"),
    (re.compile(r"^FIC022", re.I), "Mystery"),
    (re.compile(r"^FIC028", re.I), "Science Fiction"),
    (re.compile(r"^FIC009", re.I), "Fantasy"),
    (re.compile(r"^FIC015", re.I), "Horror"),
    (re.compile(r"^FIC030|^FIC031", re.I), "Thriller"),
    (re.compile(r"^FIC050", re.I), "Crime"),
    (re.compile(r"^FIC016", re.I), "Humor"),
    (re.compile(r"^FIC0\d{5}", re.I), None),  # other codes: drop
]

con = sqlite3.connect(DB)
rows = con.execute(
    "SELECT id, genres FROM books WHERE genres IS NOT NULL AND genres != ''"
).fetchall()
changed = 0
for rid, genres in rows:
    out = []
    for tok in genres.split(","):
        tok = tok.strip()
        low = tok.lower()
        if low in DROP:
            continue
        if low in MAP:
            tok = MAP[low]
        else:
            for pat, repl in BISAC:
                if pat.match(tok):
                    tok = repl
                    break
        if tok and tok not in out:
            out.append(tok)
    new = ", ".join(out)
    if new != genres:
        con.execute("UPDATE books SET genres=? WHERE id=?", (new, rid))
        changed += 1
con.commit()
print(f"normalized {changed} of {len(rows)} rows")
