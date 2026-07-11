import { join } from 'path';

// Audiobook reader configuration. Overridable via .env; sensible defaults
// All settings overridable via .env.
export const LIBRARY_DIR =
  process.env.AUDIOBOOK_LIBRARY || join(process.cwd(), 'books');

export const DB_PATH =
  process.env.AUDIOBOOK_DB || join(process.cwd(), 'data', 'audiobooks.db');

export const CACHE_DIR =
  process.env.AUDIOBOOK_CACHE || join(process.cwd(), 'cache', 'audio');

// Pre-generated cover badges (series-number overlays) live here; the cover
// route serves them and the on-the-fly fallback writes to it.
export const COVER_CACHE_DIR =
  process.env.COVER_CACHE_DIR || join(process.cwd(), 'data', 'cover_cache');

export const KOKORO_URL =
  process.env.KOKORO_URL || 'http://127.0.0.1:8882/v1';

export const DEFAULT_VOICE = process.env.KOKORO_VOICE || 'af_heart';
