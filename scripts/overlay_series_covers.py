#!/usr/bin/env python3
"""Overlay series order numbers on book covers.

For every book in the DB that has a series + series_index, extract the
original cover (from filesystem or EPUB), overlay a badge showing the
series number (e.g. "#3" or "Book 3 of 7"), and save to a cache
directory. The cover API route checks this cache first.

Usage:
    python3 scripts/overlay_series_covers.py [DB_PATH] [COVER_CACHE_DIR] [--ids ID1,ID2,...]
    python3 scripts/overlay_series_covers.py --ids-file path/to/new_book_ids.txt
"""

import os
import re
import sys
import sqlite3
import zipfile
import posixpath
import xml.etree.ElementTree as ET
from io import BytesIO

from PIL import Image, ImageDraw, ImageFont

# ---- paths ----
# Parse optional --ids / --ids-file flags BEFORE positional args so positional
# DB_PATH and COVER_CACHE_DIR still work the same way. Accepts both:
#   --ids 123,456          (comma-separated, takes next arg)
#   --ids=123,456
#   --ids-file path.txt
#   --ids-file=path.txt
_args = sys.argv[1:]
CLI_IDS = None
CLI_IDS_FILE = None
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

DB_PATH = sys.argv[1] if len(sys.argv) > 1 else os.environ.get(
    "AUDIOBOOK_DB",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                 "data", "audiobooks.db"))
COVER_CACHE = sys.argv[2] if len(sys.argv) > 2 else os.environ.get(
    "COVER_CACHE_DIR",
    os.path.join(os.path.dirname(DB_PATH), "cover_cache"))

# Resolve --ids / --ids-file into a set of book IDs to process (or None = all)
TARGET_IDS = None
if CLI_IDS:
    TARGET_IDS = {int(x) for x in CLI_IDS.split(",") if x.strip()}
    print(f"Filtering to {len(TARGET_IDS)} specific book ID(s)")
elif CLI_IDS_FILE and os.path.exists(CLI_IDS_FILE):
    with open(CLI_IDS_FILE) as f:
        TARGET_IDS = {int(line.strip()) for line in f if line.strip()}
    print(f"Filtering to {len(TARGET_IDS)} book ID(s) from {CLI_IDS_FILE}")

OPF_NS = "http://www.idpf.org/2007/opf"
DC_NS = "http://purl.org/dc/elements/1.1/"
CONTAINER_NS = "urn:oasis:names:tc:opendocument:xmlns:container"

# ---- font loading ----
FONT_PATHS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
]

def load_font(size):
    for p in FONT_PATHS:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def extract_cover_from_epub(epub_path):
    """Extract cover image bytes from an EPUB file. Returns (data, ext) or None."""
    try:
        with zipfile.ZipFile(epub_path) as z:
            names = set(z.namelist())
            # Read container.xml
            try:
                container = z.read("META-INF/container.xml")
            except KeyError:
                return None
            croot = ET.fromstring(container)
            rootfile = croot.find(f".//{{{CONTAINER_NS}}}rootfile")
            if rootfile is None:
                return None
            opf_name = rootfile.get("full-path")
            if not opf_name or opf_name not in names:
                return None
            opf = z.read(opf_name).decode("utf-8", errors="replace")
            opf_dir = posixpath.dirname(opf_name)

            # Build manifest
            manifest = {}
            for tag in re.findall(r'<item\b[^>]*/?>', opf, re.I):
                id_ = (re.search(r'id\s*=\s*"([^"]*)"', tag, re.I) or
                       re.search(r"id\s*=\s*'([^']*)'", tag, re.I))
                href = (re.search(r'href\s*=\s*"([^"]*)"', tag, re.I) or
                        re.search(r"href\s*=\s*'([^']*)'", tag, re.I))
                props = (re.search(r'properties\s*=\s*"([^"]*)"', tag, re.I) or
                         re.search(r"properties\s*=\s*'([^']*)'", tag, re.I))
                mtype = (re.search(r'media-type\s*=\s*"([^"]*)"', tag, re.I) or
                         re.search(r"media-type\s*=\s*'([^']*)'", tag, re.I))
                if id_ and href:
                    manifest[id_.group(1)] = {
                        "href": href.group(1),
                        "type": mtype.group(1) if mtype else "",
                        "props": props.group(1) if props else "",
                    }

            # Find cover image
            cover_href = None
            for _, it in manifest.items():
                if "cover-image" in it.get("props", "").lower() and it["type"].startswith("image/"):
                    cover_href = posixpath.normpath(posixpath.join(opf_dir, it["href"]))
                    break
            if not cover_href:
                # EPUB2: <meta name="cover" content="id">
                mc = re.search(r'<meta\b[^>]*name\s*=\s*["\']cover["\'][^>]*content\s*=\s*["\']([^"\']*)["\']', opf, re.I)
                if mc and mc.group(1) in manifest:
                    cover_href = posixpath.normpath(posixpath.join(opf_dir, manifest[mc.group(1)]["href"]))
            if not cover_href:
                # Fallback: any image with "cover" in id/href
                for _, it in manifest.items():
                    if it["type"].startswith("image/") and "cover" in (it.get("id", "") + it.get("href", "")).lower():
                        cover_href = posixpath.normpath(posixpath.join(opf_dir, it["href"]))
                        break
            if not cover_href or cover_href not in names:
                return None

            data = z.read(cover_href)
            ext = os.path.splitext(cover_href)[1].lower()
            return data, ext
    except Exception:
        return None


def overlay_series_badge(cover_data, ext, series_name, series_index, total_in_series):
    """Overlay a series number badge on the cover image. Returns PNG bytes."""
    # Open the cover
    try:
        img = Image.open(BytesIO(cover_data)).convert("RGBA")
    except Exception:
        return None

    # Resize to a reasonable working size if too large
    max_dim = 1200
    if max(img.size) > max_dim:
        ratio = max_dim / max(img.size)
        new_w = int(img.size[0] * ratio)
        new_h = int(img.size[1] * ratio)
        img = img.resize((new_w, new_h), Image.LANCZOS)

    w, h = img.size

    # ---- Badge design ----
    # A semi-transparent rounded pill in the bottom-right corner
    badge_text = f"#{int(series_index)}"
    if total_in_series > 1:
        badge_text = f"#{int(series_index)} of {total_in_series}"

    # Font sizes relative to cover
    font_size = max(24, int(w * 0.065))
    font = load_font(font_size)
    sub_font = load_font(max(14, int(font_size * 0.55)))

    # Measure text
    bbox = font.getbbox(badge_text)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]

    # Series name (smaller, above the number)
    series_label = series_name
    sbbox = sub_font.getbbox(series_label)
    sw, sh = sbbox[2] - sbbox[0], sbbox[3] - sbbox[1]

    # Badge dimensions
    padding_x = int(w * 0.035)
    padding_y = int(h * 0.025)
    badge_w = max(tw, sw) + padding_x * 2 + 20
    badge_h = th + sh + padding_y * 3
    badge_x = int(w - badge_w - w * 0.03)
    badge_y = int(h - badge_h - h * 0.03)

    # Create badge overlay
    badge = Image.new("RGBA", (int(badge_w), int(badge_h)), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(badge)

    # Rounded rectangle background
    radius = int(badge_h * 0.25)
    # Draw filled rounded rect
    bdraw.rounded_rectangle(
        [(0, 0), (badge_w - 1, badge_h - 1)],
        radius=radius,
        fill=(0, 0, 0, 180),  # semi-transparent black
    )

    # Series name text
    series_text_x = (badge_w - sw) // 2
    series_text_y = padding_y
    bdraw.text((series_text_x, series_text_y), series_label,
               fill=(255, 255, 255, 220), font=sub_font)

    # Number text
    num_text_x = (badge_w - tw) // 2
    num_text_y = padding_y + sh + int(padding_y * 0.5)
    bdraw.text((num_text_x, num_text_y), badge_text,
               fill=(255, 215, 0, 240), font=font)  # gold color

    # Paste badge onto cover
    img.paste(badge, (int(badge_x), int(badge_y)), badge)

    # Save as PNG (lossless, supports transparency)
    out = BytesIO()
    img.save(out, format="PNG")
    return out.getvalue()


def main():
    os.makedirs(COVER_CACHE, exist_ok=True)

    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row

    # If TARGET_IDS is set, only consider those books (for per-new-book
    # post-processing). Otherwise process all series books.
    if TARGET_IDS is not None:
        if not TARGET_IDS:
            print("No target IDs to process.")
            db.close()
            return
        placeholders = ",".join("?" * len(TARGET_IDS))
        books = db.execute(
            f"""SELECT id, title, series, series_index, epub_path,
                       cover_path, cover_href
                FROM books
                WHERE id IN ({placeholders})
                  AND series IS NOT NULL AND series_index IS NOT NULL
                ORDER BY series, series_index""",
            list(TARGET_IDS),
        ).fetchall()
    else:
        # Get all books with series + series_index, ordered by series then index
        books = db.execute("""
            SELECT id, title, series, series_index, epub_path, cover_path, cover_href
            FROM books
            WHERE series IS NOT NULL AND series_index IS NOT NULL
            ORDER BY series, series_index
        """).fetchall()

    if not books:
        print("No series books to process.")
        db.close()
        return

    # Pre-compute total per series. When processing a subset, we need to
    # count the FULL series in the DB so the "of N" total is accurate even
    # when only some books in the series are being processed this run.
    # "of M" total = the series LENGTH, which is max(books we own, highest
    # book number). Using a bare COUNT(*) produces nonsense like "#8 of 7"
    # when the library is missing a middle book (e.g. owning DCC 1,2,4-8 but
    # not 3). The highest index is capped at 200 so a corrupt index (a year
    # mis-parsed as a series number) can't inflate every badge in the series.
    series_totals = {}
    for row in db.execute(
        "SELECT series, COUNT(*) c, MAX(series_index) mx FROM books "
        "WHERE series IS NOT NULL AND series_index IS NOT NULL "
        "GROUP BY series"
    ).fetchall():
        count = row[1]
        mx = int(row[2]) if row[2] is not None else 0
        series_totals[row[0]] = mx if count < mx <= 200 else count

    processed = 0
    skipped = 0
    errors = 0

    for b in books:
        book_id = b["id"]
        series_name = b["series"]
        series_idx = b["series_index"]
        total = series_totals[series_name]
        epub_path = b["epub_path"]
        cover_path = b["cover_path"]
        cover_href = b["cover_href"]

        cache_path = os.path.join(COVER_CACHE, f"{book_id}.png")

        # Skip if already cached UNLESS this run was explicitly targeted at
        # this book (per-new-book mode from the watchdog). In targeted mode
        # we always regenerate so the "of N" total stays correct when new
        # series-mates are added.
        if os.path.exists(cache_path) and TARGET_IDS is None:
            skipped += 1
            continue

        # Extract cover
        cover_data = None
        ext = ".jpg"

        if cover_path and os.path.exists(cover_path):
            with open(cover_path, "rb") as f:
                cover_data = f.read()
            ext = os.path.splitext(cover_path)[1].lower()
        elif epub_path and os.path.exists(epub_path):
            result = extract_cover_from_epub(epub_path)
            if result:
                cover_data, ext = result

        if not cover_data:
            errors += 1
            print(f"  SKIP id={book_id} — no cover found for \"{b['title']}\"")
            continue

        # Overlay badge
        result = overlay_series_badge(cover_data, ext, series_name, series_idx, total)
        if result is None:
            errors += 1
            print(f"  ERROR id={book_id} — failed to process cover for \"{b['title']}\"")
            continue

        with open(cache_path, "wb") as f:
            f.write(result)
        processed += 1

        if processed % 50 == 0:
            print(f"  ...{processed} covers processed", flush=True)

    db.close()
    print(f"\nDone. {processed} covers generated, {skipped} already cached, {errors} errors")
    print(f"Cache: {COVER_CACHE}")


if __name__ == "__main__":
    main()
