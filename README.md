# AuDDiobooks — TTS-powered EPUB Reader

A self-hosted, AI-powered audiobook reader with:
- **Listen mode**: TTS narration via any OpenAI-compatible voice API (Kokoro, etc.)
- **Read mode**: Full-viewport e-reader with landscape side-by-side pages
- **Visual panels**: AI-generated scene illustrations synced to playback position
- **Bookmarks**: Save and resume across sessions
- **Google Cast**: Stream to Chromecast/Google TV devices
- **Mobile-optimized UI**: Touch-first design for phone/tablet
- **Library management**: Genre filtering, search, duplicate detection, series cover badges

Built with Next.js (React/TypeScript) on the frontend, Python pipelines for indexing/precompute, and a SQLite database.

> **Stack requirements:**
> - Node.js 22+ (for `node:sqlite` built-in module)
> - Python 3.10+ (pipeline scripts, stdlib-only for most)
> - An OpenAI-compatible TTS server (Kokoro TTS recommended)
> - _(Optional)_ An LLM API (OpenAI-compatible) + ComfyUI for AI panel generation

---

## Quick Start

```bash
# 1. Clone & install
git clone <repo-url> auddiobooks
cd auddiobooks
npm install

# 2. Configure
cp .env.example .env
# Edit .env to point to your EPUB library, TTS server, etc.

# 3. Create data directories
mkdir -p data data/panels data/cover_cache cache/audio

# 4. Index your library
python3 scripts/index_audiobooks.py

# 5. (Optional) Generate series-number cover badges
python3 scripts/overlay_series_covers.py

# 6. (Optional) Estimate listening times
python3 scripts/listening_time.py

# 7. Build & run
npm run build
npm run start     # serves on port 3002
```

Open `http://localhost:3002` in your browser.

---

## Architecture

```
auddiobooks/
├── app/                          # Next.js App Router
│   ├── api/books/                # REST API endpoints
│   │   ├── _lib/config.ts        # Environment config
│   │   ├── _lib/db.ts            # SQLite database layer
│   │   ├── _lib/epub.ts          # EPUB parsing (ZIP + regex)
│   │   └── _lib/panels.ts        # AI panel render-ahead + GPU arbiter
│   ├── components/               # React components
│   │   ├── Audiobooks.tsx        # Desktop library + reader
│   │   ├── MobileAudiobooks.tsx  # Mobile-optimized library + player
│   │   ├── AudioPlayerContext.tsx # Audio playback state management
│   │   ├── CastButton.tsx        # Google Cast integration
│   │   ├── Duplicates.tsx        # Duplicate book cleanup UI
│   │   ├── PanelStage.tsx        # AI visual panel display
│   │   └── PanelPrecomputeButton.tsx
│   ├── layout.tsx
│   ├── page.tsx
│   └── globals.css               # Design system (light/dark theme)
├── scripts/                      # Python pipeline scripts
│   ├── index_audiobooks.py       # Scan library -> SQLite DB
│   ├── process_new_books.py      # Orchestrator: index + overlay + estimate
│   ├── overlay_series_covers.py  # Badge covers with series numbers
│   ├── listening_time.py         # Estimate per-book listening duration
│   ├── dedupe_audiobooks.py      # SHA-256 duplicate analyzer & applier
│   ├── precompute_panels.py      # Generate AI panel plans via LLM
│   ├── build_bible.py            # Auto-draft character/location bible
│   └── ...
├── docs/                         # Architecture documentation
├── public/panels/                # Static panel gallery
├── types/                        # TypeScript type declarations
└── config files                  # next.config.ts, tsconfig.json, etc.
```

### Data Flow

```
EPUB Library ──► index_audiobooks.py ──► SQLite DB (data/audiobooks.db)
                       │
                       ▼
              overlay_series_covers.py ──► Cover PNGs (data/cover_cache/)
              listening_time.py        ──► listening_time_secs in DB
              
              precompute_panels.py     ──► Panel plans (data/panels/<id>.json)
                       │                        │
                       ▼                        ▼
              ComfyUI ◄──────── panels.ts ───► Panel PNGs (data/panels/img/<id>/)

Web UI ──► Next.js API ──► SQLite + EPUB parsing
                │
                ▼
         TTS Server ◄── Audio cache (cache/audio/)
```

---

## Configuration

### Required: TTS Backend

The app needs an OpenAI-compatible TTS API. [Kokoro TTS](https://github.com/remsky/Kokoro-FastAPI) is the reference:
- Exposes `POST /v1/audio/speech` and `GET /v1/audio/voices`
- Set `TTS_URL` in `.env`

Any OpenAI TTS API works — just point `TTS_URL` at it.

### Optional: AI Panel Generation

Two additional services for the visual panel feature:

1. **LLM** (prompt generation): An OpenAI-compatible chat completions API. Set `LLAMASWAP_URL` in `.env`.
   - Used by `scripts/precompute_panels.py` to analyze passages and generate structured scene descriptions
   - Tested with llama-swap (gemma4:e4b, thinking off) but any compatible endpoint works

2. **ComfyUI** (image rendering): A ComfyUI instance for text-to-image generation.
   - Set `COMFYUI_URL` in `.env` (default: `http://127.0.0.1:8188`)
   - The GPU arbiter in `panels.ts` manages render priority

### Required: EPUB Library

Point `AUDIOBOOK_LIBRARY` at your Calibre library or a directory of `.epub` files. The indexer supports:
- Calibre's `metadata.opf` layout (richer metadata)
- In-EPUB metadata (fallback)
- Filename-based title/author guessing (last resort)

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/books` | Paginated library listing with filters/sort |
| GET | `/api/books/:id` | Book details + chapter list |
| GET | `/api/books/:id/chapter/:c` | Text segments for one chapter |
| GET | `/api/books/:id/audio/:c/:seg?voice=&speed=` | TTS audio for one segment |
| GET | `/api/books/:id/chapter/:c/stream?voice=&speed=` | Concatenated chapter MP3 |
| GET | `/api/books/voices` | Available TTS voices |
| GET/POST/DELETE | `/api/books/:id/progress` | Playback position |
| GET/POST/DELETE | `/api/books/:id/bookmarks` | Manual bookmarks |
| GET | `/api/books/continue` | Recently-read books |
| GET/POST | `/api/books/:id/precompute` | Panel plan status/trigger |
| GET | `/api/books/:id/panel?chapter=&seg=` | Current panel status |
| GET | `/api/books/:id/cover` | Cover image with series badge |
| GET | `/api/books/duplicates/analyze` | Duplicate analysis |
| POST | `/api/books/duplicates/apply` | Apply dedupe decisions |

---

## Pipeline Scripts

### `scripts/process_new_books.py` (recommended entry point)
Run this when new books are added to your library. It chains index → overlay → estimate.

```bash
python3 scripts/process_new_books.py [LIBRARY_DIR] [DB_PATH]
```

### `scripts/index_audiobooks.py`
Full library scan. Idempotent (upserts by epub_path).

```bash
python3 scripts/index_audiobooks.py [LIBRARY_DIR] [DB_PATH]
```

### `scripts/precompute_panels.py`
Generate AI panel plans for a book. Requires an LLM backend.

```bash
python3 scripts/precompute_panels.py <bookId> [--count] [--max N] [--model M] [--force]
```

### `scripts/dedupe_audiobooks.py`
Analyze and apply duplicate removal.

```bash
python3 scripts/dedupe_audiobooks.py --db <DB_PATH> analyze
python3 scripts/dedupe_audiobooks.py --db <DB_PATH> apply <decisions.json>
```

---

## Port Conventions

The app uses port **3002** by default (configured in `package.json` scripts). This keeps it separate from the default Next.js dev port (3000).

---

## Systemd Service (Production)

A sample service file for running as a system daemon:

```ini
[Unit]
Description=AuDDiobooks Next.js App
After=network.target
Wants=kokoro-tts.service

[Service]
Type=simple
User=your-user
Group=your-group
WorkingDirectory=/path/to/auddiobooks
ExecStart=/usr/bin/npm run start
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

---

## Tech Notes

- **Node 22+** required for the built-in `node:sqlite` module (no native SQLite bindings)
- **EPUB parsing** uses regex + JSZip (no XML dependencies)
- **Audio caching**: Per-segment MP3s cached in `cache/audio/`. Per-chapter concatenated MP3s cached separately for Cast streaming
- **Cover badges**: Series-number overlays rendered via `sharp` (Node) or PIL (Python batch)
- **GPU arbiter**: Panel rendering defers when VRAM is tight — lowest priority GPU workload

---

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Hillyard Tech.
