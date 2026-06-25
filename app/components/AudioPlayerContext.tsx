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

  // Deferred play: when src changes, wait for canplay before calling play()
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onCanPlay = () => {
      if (pendingPlayRef.current) {
        pendingPlayRef.current = false;
        a.play().catch(() => {});
      }
    };
    a.addEventListener('canplay', onCanPlay);
    return () => a.removeEventListener('canplay', onCanPlay);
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

  // Track whether the current segment ever successfully loaded (canplay fired).
  // If onError fires before canplay (TTS server down, 502), don't advance —
  // just pause. Otherwise the player burns through every segment in a jump loop.
  const segmentLoadedRef = useRef(false);
  const errorRetryRef = useRef(0);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onCanPlay = useCallback(() => {
    segmentLoadedRef.current = true;
    errorRetryRef.current = 0;
  }, []);

  const onEnded = advance;
  const onError = useCallback(() => {
    const s = stateRef.current;
    if (!s.playing) return;
    if (!segmentLoadedRef.current) {
      // TTS server is down or segment never loaded — stop the jump loop
      setPlaying(false);
      return;
    }
    // Segment loaded but errored mid-play — retry with exponential backoff.
    // Don't advance — the segment worked before, this is a transient blip.
    // After 10 retries (~30s total), give up and pause so the user can
    // manually resume rather than silently skipping content.
    if (errorRetryRef.current < 10) {
      errorRetryRef.current += 1;
      const delay = Math.min(1000 * Math.pow(1.5, errorRetryRef.current), 8000);
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
      errorTimerRef.current = setTimeout(() => {
        const a = audioRef.current;
        if (a && stateRef.current.playing) { a.load(); a.play().catch(() => {}); }
      }, delay);
      return;
    }
    // Exhausted retries — pause and let the user manually resume
    setPlaying(false);
  }, []);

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
    const chapterTitle = book.chapters[chapterIdx]?.title || `Chapter ${chapterIdx + 1}`;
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