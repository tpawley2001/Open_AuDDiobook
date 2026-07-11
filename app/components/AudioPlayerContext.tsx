'use client';

import React, { createContext, useContext, useState, useRef, useCallback, useEffect } from 'react';

// ---- types (mirrored from Audiobooks.tsx) ----
interface Chapter { idx: number; title: string; }
interface Progress {
  chapter_idx: number; seg_idx: number; position_sec: number;
  voice: string | null; speed: number | null;
}
interface BookDetail {
  id: number; title: string; author: string | null; series: string | null;
  series_index: number | null; pubdate: string | null; tags: string | null;
  description: string | null; language: string | null; cover: string | null;
  chapters: Chapter[]; chapterCount: number; chapterError: string | null;
  progress: Progress | null;
}
export interface Bookmark {
  id: number; book_id: number; chapter_idx: number; seg_idx: number;
  position_sec: number; label: string | null; excerpt: string | null;
  created_at: string | null;
}

// ---- context value type ----
export interface AudioPlayerValue {
  bookId: number | null;
  book: BookDetail | null;
  voices: string[];
  voice: string;
  rate: number;
  chapterIdx: number;
  segments: string[];
  segIdx: number;
  playing: boolean;
  loadingChapter: boolean;
  showToc: boolean;

  /** The book being viewed in the Reader (could differ from playing book) */
  openBookId: number | null;
  setOpenBookId: (id: number | null) => void;

  loadBook: (id: number) => Promise<void>;
  loadChapter: (c: number, autoplay: boolean, startSeg?: number) => Promise<void>;
  setVoice: (v: string) => void;
  setRate: (r: number) => void;
  setPlaying: (p: boolean) => void;
  setSegIdx: (s: number) => void;
  setShowToc: (v: boolean) => void;
  togglePlay: () => void;
  prevChapter: () => void;
  nextChapter: () => void;
  saveProgress: (extra?: Partial<Progress>) => void;
  /** Drop a manual bookmark. Defaults to the live play position; callers may
   *  override chapter/segment (e.g. read-mode page) and supply an excerpt.
   *  Resolves to the created bookmark, or null if no book is loaded. */
  addBookmark: (opts?: { chapter_idx?: number; seg_idx?: number; label?: string; excerpt?: string }) => Promise<Bookmark | null>;
  clearPlayer: () => void;
  segUrl: (c: number, s: number, v: string) => string;
}

const AudioPlayerCtx = createContext<AudioPlayerValue | null>(null);

export function useAudioPlayer() {
  const ctx = useContext(AudioPlayerCtx);
  if (!ctx) throw new Error('useAudioPlayer must be used within AudioPlayerProvider');
  return ctx;
}

export function AudioPlayerProvider({ children }: { children: React.ReactNode }) {
  const [bookId, setBookId] = useState<number | null>(null);
  const [book, setBook] = useState<BookDetail | null>(null);
  const [voices, setVoices] = useState<string[]>([]);
  const [voice, setVoice] = useState('af_heart');
  const [rate, setRate] = useState(1);
  const [chapterIdx, setChapterIdx] = useState(0);
  const [segments, setSegments] = useState<string[]>([]);
  const [segIdx, setSegIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [showToc, setShowToc] = useState(false);
  const [openBookId, setOpenBookId] = useState<number | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stateRef = useRef({ bookId: null as number | null, chapterIdx: 0, segIdx: 0, segCount: 0, voice, rate, playing: false });
  stateRef.current = { bookId, chapterIdx, segIdx, segCount: segments.length, voice, rate, playing };
  // Keep the loaded segment text reachable from imperative callbacks (e.g. for
  // building a bookmark excerpt) without threading it through every signature.
  const segmentsRef = useRef<string[]>([]);
  segmentsRef.current = segments;
  // When the user clicks a segment, the src changes and play() would fail
  // before the audio is loaded — causing onError → advance → jump loop.
  // Defer play until the canplay event fires.
  const pendingPlayRef = useRef(false);

  const segUrl = useCallback(
    (c: number, s: number, v: string) => `/api/books/${bookId}/audio/${c}/${s}?voice=${encodeURIComponent(v)}`,
    [bookId],
  );

  const saveProgress = useCallback((extra?: Partial<Progress>) => {
    const s = stateRef.current;
    if (s.bookId == null) return;
    navigator.sendBeacon?.(
      `/api/books/${s.bookId}/progress`,
      new Blob([JSON.stringify({
        chapter_idx: s.chapterIdx, seg_idx: s.segIdx,
        position_sec: audioRef.current?.currentTime || 0,
        voice: s.voice, speed: s.rate, ...extra,
      })], { type: 'application/json' }),
    );
  }, []);

  const addBookmark = useCallback(async (
    opts?: { chapter_idx?: number; seg_idx?: number; label?: string; excerpt?: string },
  ): Promise<Bookmark | null> => {
    const s = stateRef.current;
    if (s.bookId == null) return null;
    const chapter_idx = opts?.chapter_idx ?? s.chapterIdx;
    const seg_idx = opts?.seg_idx ?? s.segIdx;
    // Default the excerpt to the bookmarked segment's opening words so the saved
    // spot is recognizable in the list even without a user label.
    const excerpt = opts?.excerpt
      ?? (segmentsRef.current[seg_idx] || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    try {
      const r = await fetch(`/api/books/${s.bookId}/bookmarks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chapter_idx, seg_idx,
          position_sec: audioRef.current?.currentTime || 0,
          label: opts?.label ?? null, excerpt,
        }),
      });
      const d = await r.json();
      return d.bookmark ?? null;
    } catch { return null; }
  }, []);

  const loadChapter = useCallback(async (c: number, autoplay: boolean, startSeg = 0) => {
    if (!book || !bookId) return;
    let idx = c;
    setLoadingChapter(true);
    try {
      // Use the actual chapter indices from the book, not chapterCount,
      // since chapter indices are EPUB spine positions (e.g. 9, 10, ... 45)
      // and may not be 0-based sequential.
      const chapterIndices = (book.chapters || []).map((ch) => ch.idx);
      while (chapterIndices.includes(idx)) {
        const r = await fetch(`/api/books/${bookId}/chapter/${idx}`);
        const data = await r.json();
        if (data.segments && data.segments.length > 0) {
          setChapterIdx(idx);
          setSegments(data.segments);
          setSegIdx(Math.min(startSeg, data.segments.length - 1));
          if (autoplay) setPlaying(true);
          return;
        }
        idx += 1;
      }
      setPlaying(false);
    } finally { setLoadingChapter(false); }
  }, [book, bookId]);

  const loadBook = useCallback(async (id: number) => {
    setBookId(id);
    setBook(null);
    setSegments([]);
    setPlaying(false);
    const [bRes, vRes] = await Promise.all([
      fetch(`/api/books/${id}`).then((r) => r.json()),
      fetch('/api/books/voices').then((r) => r.json()).catch(() => ({ voices: [] })),
    ]);
    setBook(bRes);
    if (vRes.voices?.length) setVoices(vRes.voices);
    const p: Progress | null = bRes.progress;
    if (p) {
      if (p.voice) setVoice(p.voice);
      if (p.speed) setRate(p.speed);
    }
    // Load chapter after book state settles
    let idx = p?.chapter_idx ?? 0;
    setLoadingChapter(true);
    try {
      const chapterIndices = (bRes.chapters || []).map((ch: Chapter) => ch.idx);
      while (chapterIndices.includes(idx)) {
        const r = await fetch(`/api/books/${id}/chapter/${idx}`);
        const data = await r.json();
        if (data.segments && data.segments.length > 0) {
          setChapterIdx(idx);
          setSegments(data.segments);
          setSegIdx(Math.min(p?.seg_idx ?? 0, data.segments.length - 1));
          return;
        }
        idx += 1;
      }
    } finally { setLoadingChapter(false); }
  }, []);

  // drive the <audio> element from (chapterIdx, segIdx, voice, playing)
  useEffect(() => {
    const a = audioRef.current;
    if (!a || segments.length === 0 || !bookId) return;
    const want = segUrl(chapterIdx, segIdx, voice);
    const srcChanged = !a.src.endsWith(want);
    if (srcChanged) {
      a.src = want;
      a.load();
      segmentLoadedRef.current = false;
      // Defer play until canplay — calling play() immediately after src
      // change fails because the audio hasn't loaded yet, and the resulting
      // error triggers onError → advance → jump loop.
      pendingPlayRef.current = playing;
    }
    a.playbackRate = rate;
    if (!srcChanged) {
      // src didn't change — just play/pause toggle, safe to call immediately
      if (playing) a.play().catch(() => {});
      else a.pause();
    }
    for (const n of [segIdx + 1, segIdx + 2]) {
      if (n < segments.length) fetch(segUrl(chapterIdx, n, voice)).catch(() => {});
    }
  }, [chapterIdx, segIdx, voice, playing, segments, rate, segUrl, bookId]);

  // Deferred play: when src changes, wait for canplay before calling play().
  // `a.play()` can reject silently (browser autoplay policy, intermittent
  // NotAllowedError) — retry once after a short delay so a transient rejection
  // doesn't leave the audio loaded but silent.
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const tryPlay = () => {
      if (!pendingPlayRef.current) return;
      pendingPlayRef.current = false;
      a.play().catch((err) => {
        console.warn(`[audio] play() rejected: ${err.name || err.message} — retrying in 200ms`);
        // Retry once: transient NotAllowedError / AbortError can happen on
        // rapid segment transitions when the browser's autoplay gate flips.
        setTimeout(() => {
          if (pendingPlayRef.current) return; // already consumed by a later event
          a.play().catch((e2) => {
            console.warn(`[audio] play() retry also failed: ${e2.name || e2.message} — giving up`);
          });
        }, 200);
      });
    };
    const onCanPlay = () => tryPlay();
    const onLoadedData = () => tryPlay();
    a.addEventListener('canplay', onCanPlay);
    a.addEventListener('loadeddata', onLoadedData);
    return () => {
      a.removeEventListener('canplay', onCanPlay);
      a.removeEventListener('loadeddata', onLoadedData);
    };
  }, []);

  // apply rate live
  useEffect(() => { if (audioRef.current) audioRef.current.playbackRate = rate; }, [rate]);

  // persist progress on tab hide / unmount
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') saveProgress(); };
    document.addEventListener('visibilitychange', onHide);
    return () => { document.removeEventListener('visibilitychange', onHide); saveProgress(); };
  }, [saveProgress]);

  const advance = useCallback(() => {
    const s = stateRef.current;
    if (s.segIdx + 1 < s.segCount) { setSegIdx(s.segIdx + 1); saveProgress({ seg_idx: s.segIdx + 1 }); }
    else {
      // Find next chapter by position in the chapters array
      const chapters = book?.chapters || [];
      const curPos = chapters.findIndex((ch) => ch.idx === s.chapterIdx);
      if (curPos >= 0 && curPos < chapters.length - 1) {
        loadChapter(chapters[curPos + 1].idx, true, 0);
      }
    }
  }, [saveProgress, loadChapter, book]);

  // Track whether the current segment successfully loaded (canplay fired).
  // Used to distinguish "TTS server down / 502" (never loaded) from
  // "transient mid-playback glitch" (loaded then errored mid-stream).
  const segmentLoadedRef = useRef(false);
  // Bounded per-segment retry counter so a failing segment retries with backoff
  // instead of either dead-stopping (old behavior) or spinning forever. Keyed by
  // segment so it resets whenever we move to a new segment.
  const retryRef = useRef({ key: '', count: 0 });
  const MAX_SEG_RETRIES = 5;

  const onCanPlay = useCallback(() => {
    segmentLoadedRef.current = true;
    // Segment loaded OK — clear any accumulated retry count so a later,
    // unrelated mid-stream glitch on this same segment gets a fresh budget.
    retryRef.current = { key: '', count: 0 };
    // Deferred play is handled by the separate useEffect listening on 'canplay'.
    // This ref just flags that the segment loaded successfully.
  }, []);

  // Stale-bundle guard: long-lived tabs kept running old player code for days,
  // so shipped fixes (watchdog, beacons) never took effect. Poll the server
  // boot id every 60s; when it changes, reload — immediately if idle, else at
  // the next pause so we never interrupt playback.
  const bootRef = useRef<string | null>(null);
  const wantReloadRef = useRef(false);
  useEffect(() => {
    const check = async () => {
      try {
        const r = await fetch('/api/books/version');
        const { boot } = await r.json();
        if (bootRef.current === null) { bootRef.current = boot; return; }
        if (boot !== bootRef.current) wantReloadRef.current = true;
        if (wantReloadRef.current && !stateRef.current.playing) location.reload();
      } catch { /* server restarting — try again next tick */ }
    };
    const iv = setInterval(check, 60_000);
    check();
    return () => clearInterval(iv);
  }, []);
  // also apply a pending reload the moment the user pauses
  useEffect(() => {
    if (!playing && wantReloadRef.current) location.reload();
  }, [playing]);

  // Fire-and-forget diagnostics beacon → /api/books/log → journalctl. Browser
  // consoles are invisible after the fact; this puts client stall/error events
  // next to the server-side TTS logs so cutout reports can be diagnosed.
  const beacon = (msg: string) => {
    try {
      fetch('/api/books/log', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg }), keepalive: true,
      }).catch(() => {});
    } catch { /* never let diagnostics break playback */ }
  };

  const onEnded = advance;
  const onError = useCallback(() => {
    const a = audioRef.current;
    const s = stateRef.current;
    if (!s.playing) return;
    const code = a?.error?.code ?? -1;
    const msg = a?.error?.message ?? 'unknown';
    const hadLoaded = segmentLoadedRef.current;

    // code=1 (MEDIA_ERR_ABORTED) is NORMAL — it fires every time a.src changes
    // during segment transitions (a.load() aborts the previous stream). Do NOT
    // pause on abort; the new segment's canplay → play chain takes over.
    if (code === 1) return;

    console.warn(`[audio] onError code=${code} msg="${msg}" loaded=${hadLoaded} seg=${s.chapterIdx}/${s.segIdx} book=${s.bookId}`);
    beacon(`onError code=${code} msg="${msg}" loaded=${hadLoaded} seg=${s.bookId}/${s.chapterIdx}/${s.segIdx}`);

    // Everything else is recoverable and should NOT dead-stop playback:
    //   code=2 (NETWORK)        fetch choked — temp server/GPU hiccup
    //   code=3 (DECODE)         corrupt/mid-stream glitch — reload fixes it
    //   code=4 (SRC_NOT_SUPP.)  the route returned a 502 text body (Kokoro was
    //                           busy) instead of audio — this was the silent
    //                           dead-stop that made read-back "cut out"
    // Retry the current segment with backoff, bounded by MAX_SEG_RETRIES so a
    // genuinely poison segment doesn't loop forever. On exhaustion, skip past it
    // and keep the book going rather than halting the whole session.
    const segKey = `${s.bookId}/${s.chapterIdx}/${s.segIdx}`;
    if (retryRef.current.key !== segKey) retryRef.current = { key: segKey, count: 0 };
    retryRef.current.count += 1;

    if (retryRef.current.count > MAX_SEG_RETRIES) {
      console.warn(`[audio] seg ${segKey} failed ${MAX_SEG_RETRIES}x — skipping to next segment`);
      beacon(`seg ${segKey} failed ${MAX_SEG_RETRIES}x — skipped`);
      retryRef.current = { key: '', count: 0 };
      advance();
      return;
    }

    segmentLoadedRef.current = false;
    if (a) {
      a.src = '';
      a.removeAttribute('src');
      a.load();
    }
    const want = `/api/books/${s.bookId}/audio/${s.chapterIdx}/${s.segIdx}?voice=${encodeURIComponent(s.voice)}`;
    const doLoad = () => {
      if (!a || !audioRef.current) return;
      const sr = stateRef.current;
      if (!sr.playing) return; // user paused during the backoff delay
      // Guard: only retry if still on the same segment (user didn't advance)
      if (sr.chapterIdx !== s.chapterIdx || sr.segIdx !== s.segIdx) return;
      a.src = want;
      a.load();
      pendingPlayRef.current = true;
    };
    if (code === 3 && retryRef.current.count === 1) {
      // First decode glitch — retry immediately (likely corrupt in-flight data)
      doLoad();
    } else {
      // Back off before retrying so a busy TTS server has time to recover.
      // Grows 600ms → 1200ms → … capped, so we keep trying without hammering.
      const delay = Math.min(600 * retryRef.current.count, 3000);
      setTimeout(doLoad, delay);
    }
  }, [advance]);

  // Watchdog: some failure modes never fire 'error' at all — a play() retry
  // that gave up (element loaded but sitting paused, silent), a mid-stream
  // network stall (only 'stalled'/'waiting' fire, which nothing handles), or
  // a lost end-of-segment advance. In every case state says playing but
  // currentTime stops moving, and the old behavior was a dead-stop the user
  // had to fix with pause/play. Detect the freeze and kick the element:
  // ended → advance; loaded-but-paused → play(); otherwise reload the
  // segment. Kicks share onError's bounded retryRef budget so a poison
  // segment still gets skipped rather than looping forever.
  const wdRef = useRef({ t: -1, since: 0 });
  useEffect(() => {
    const iv = setInterval(() => {
      const a = audioRef.current;
      const s = stateRef.current;
      const now = Date.now();
      if (!a || !s.playing || !s.bookId || s.segCount === 0) { wdRef.current = { t: -1, since: now }; return; }
      if (a.currentTime !== wdRef.current.t) { wdRef.current = { t: a.currentTime, since: now }; return; }
      // still actively fetching (fresh synth can take a while) — give it longer
      const fetching = a.networkState === HTMLMediaElement.NETWORK_LOADING &&
                       a.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
      const limit = fetching ? 45_000 : a.paused ? 8_000 : 15_000;
      if (now - wdRef.current.since < limit) return;
      wdRef.current = { t: a.currentTime, since: now };

      if (a.ended) { advance(); return; } // ended but advance never happened

      const segKey = `${s.bookId}/${s.chapterIdx}/${s.segIdx}`;
      if (retryRef.current.key !== segKey) retryRef.current = { key: segKey, count: 0 };
      retryRef.current.count += 1;
      console.warn(`[audio] watchdog: frozen ${Math.round((limit) / 1000)}s+ (paused=${a.paused} net=${a.networkState} ready=${a.readyState}) seg=${segKey} kick #${retryRef.current.count}`);
      beacon(`watchdog frozen ${Math.round(limit / 1000)}s paused=${a.paused} net=${a.networkState} ready=${a.readyState} t=${a.currentTime.toFixed(1)} seg=${segKey} kick#${retryRef.current.count}`);
      if (retryRef.current.count > MAX_SEG_RETRIES) {
        retryRef.current = { key: '', count: 0 };
        advance();
        return;
      }
      if (a.paused && a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        a.play().catch(() => {}); // loaded but silent — just resume
        return;
      }
      a.src = `/api/books/${s.bookId}/audio/${s.chapterIdx}/${s.segIdx}?voice=${encodeURIComponent(s.voice)}`;
      a.load();
      pendingPlayRef.current = true;
    }, 4000);
    return () => clearInterval(iv);
  }, [advance]);

  const togglePlay = useCallback(() => setPlaying((p) => { if (p) saveProgress(); return !p; }), [saveProgress]);
  const prevChapter = useCallback(() => {
    if (!book) return;
    const chapters = book.chapters || [];
    const curPos = chapters.findIndex((ch) => ch.idx === chapterIdx);
    if (curPos > 0) loadChapter(chapters[curPos - 1].idx, playing, 0);
  }, [chapterIdx, playing, loadChapter, book]);
  const nextChapter = useCallback(() => {
    if (!book) return;
    const chapters = book.chapters || [];
    const curPos = chapters.findIndex((ch) => ch.idx === chapterIdx);
    if (curPos >= 0 && curPos < chapters.length - 1) loadChapter(chapters[curPos + 1].idx, playing, 0);
  }, [chapterIdx, playing, loadChapter, book]);

  // ---- Media Session: keep playback alive when the page is backgrounded ----
  // Mobile browsers (iOS Safari, Chrome Android) suspend a backgrounded tab's
  // <audio> element unless an active media session marks the page as a real
  // media app. Publishing metadata + transport handlers also lights up the OS
  // lock-screen / notification controls so the book keeps playing after you
  // switch away or lock the phone.
  const SEEK_SECONDS = 15;

  // metadata — refresh on book/chapter change so the lock screen shows the
  // right title, author and cover.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    if (!book) { navigator.mediaSession.metadata = null; return; }
    const chapterTitle = book.chapters.find((ch) => ch.idx === chapterIdx)?.title || `Chapter ${chapterIdx + 1}`;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: chapterTitle,
      artist: book.author || 'Unknown author',
      album: book.title,
      artwork: book.cover
        ? [96, 192, 256, 384, 512].map((s) => ({ src: book.cover!, sizes: `${s}x${s}`, type: 'image/jpeg' }))
        : [],
    });
  }, [book, chapterIdx]);

  // reflect play/pause state to the OS controls
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }, [playing]);

  // transport action handlers — re-registered when the chapter callbacks change
  // so they never capture a stale chapter index.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler); } catch { /* unsupported action */ }
    };
    set('play', () => setPlaying(true));
    set('pause', () => { setPlaying(false); saveProgress(); });
    set('previoustrack', () => prevChapter());
    set('nexttrack', () => nextChapter());
    set('seekbackward', (d) => {
      const a = audioRef.current; if (!a) return;
      a.currentTime = Math.max(0, a.currentTime - (d.seekOffset || SEEK_SECONDS));
    });
    set('seekforward', (d) => {
      const a = audioRef.current; if (!a) return;
      a.currentTime = a.currentTime + (d.seekOffset || SEEK_SECONDS);
    });
    return () => {
      for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward'] as MediaSessionAction[]) {
        set(action, null);
      }
    };
  }, [prevChapter, nextChapter, saveProgress]);

  // ---- Keyboard / TV remote support for tab casting ----
  // When tab-casting to a TV, the remote sends keyboard events (Space for
  // play/pause, arrows for seek, media keys for transport). Chrome's tab
  // casting does NOT forward Media Session actions to the sender page — it
  // only forwards keyboard events. So we need a global keydown listener.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Only intercept when no input/textarea is focused
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      const s = stateRef.current;
      if (s.bookId == null) return;

      switch (e.key) {
        case ' ':
        case 'MediaPlayPause':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowLeft':
        case 'MediaTrackPrevious':
          e.preventDefault();
          prevChapter();
          break;
        case 'ArrowRight':
        case 'MediaTrackNext':
          e.preventDefault();
          nextChapter();
          break;
        case 'ArrowUp':
        case 'ArrowDown':
          // Some TV remotes send these for seek — treat as seek
          e.preventDefault();
          const a = audioRef.current;
          if (!a) break;
          a.currentTime = Math.max(0, a.currentTime + (e.key === 'ArrowUp' ? 15 : -15));
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlay, prevChapter, nextChapter]);

  const clearPlayer = useCallback(() => {
    saveProgress();
    setBookId(null);
    setBook(null);
    setOpenBookId(null);
    setPlaying(false);
    setSegments([]);
    if (audioRef.current) { audioRef.current.pause(); audioRef.current.src = ''; }
  }, [saveProgress]);

  return (
    <AudioPlayerCtx.Provider value={{
      bookId, book, voices, voice, rate, chapterIdx, segments, segIdx,
      playing, loadingChapter, showToc,
      openBookId, setOpenBookId,
      loadBook, loadChapter, setVoice, setRate, setPlaying, setSegIdx, setShowToc,
      togglePlay, prevChapter, nextChapter, saveProgress, addBookmark, clearPlayer, segUrl,
    }}>
      {children}
      <audio ref={audioRef} onEnded={onEnded} onError={onError} onCanPlay={onCanPlay} preload="auto" />
    </AudioPlayerCtx.Provider>
  );
}