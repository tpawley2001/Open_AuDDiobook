'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Search, Play, Pause, SkipBack, SkipForward, ChevronLeft,
  ChevronRight, BookOpen, Loader2, Mic2, List, X, Filter,
  Calendar, Tag, Files, ChevronDown, RotateCcw, RotateCw,
  ArrowLeft, MoreHorizontal, Clock, ListPlus, ListX,
} from 'lucide-react';
import { useAudioPlayer } from './AudioPlayerContext';
import CastButton from './CastButton';

// ---- types (mirrored from Audiobooks.tsx) ----
interface BookListItem {
  id: number; title: string; author: string | null;
  series: string | null; series_index: number | null;
  has_cover: number; cover: string | null;
  genres?: string[];
  pubdate?: string | null;
  indexed_at?: string | null;
  listening_time_secs?: number | null;
}
interface GenreFacet { name: string; count: number; }
interface Listing {
  books: BookListItem[]; total: number; page: number; pageSize: number;
  facets: { genres: GenreFacet[] };
}
interface ContinueItem extends BookListItem { chapter_idx: number; seg_idx: number; updated_at: string | null; }
interface ReadNextItem extends BookListItem { added_at: string | null; }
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

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const ADDED_PRESETS = [
  { label: 'All time', value: 'all' },
  { label: 'Last 7 days', value: '-7d' },
  { label: 'Last 30 days', value: '-30d' },
  { label: 'Last 90 days', value: '-90d' },
  { label: 'Last year', value: '-365d' },
];
const PUB_PRESETS = [
  { label: 'Any year', from: '', to: '' },
  { label: 'Before 2000', from: '', to: '1999' },
  { label: '2000s', from: '2000', to: '2009' },
  { label: '2010s', from: '2010', to: '2019' },
  { label: '2020s', from: '2020', to: '2029' },
  { label: 'This year', from: String(new Date().getFullYear()), to: '' },
];

function addedPresetToFrom(value: string): string | undefined {
  if (!value || value === 'all') return undefined;
  if (!value.startsWith('-')) return value;
  const days = parseInt(value.slice(2), 10);
  if (!Number.isFinite(days)) return undefined;
  const d = new Date(Date.now() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function formatListeningTime(secs: number | null | undefined): string {
  if (secs == null || secs <= 0) return '';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

// ============================================
// MOBILE AUDIOBOOKS — Music Streaming UX
// ============================================

export default function MobileAudiobooks() {
  const ap = useAudioPlayer();
  const { openBookId, setOpenBookId, loadBook, bookId: playingBookId } = ap;

  // ---- library state ----
  const [query, setQuery] = useState('');
  const [selectedGenres, setSelectedGenres] = useState<string[]>([]);
  const [addedPreset, setAddedPreset] = useState('all');
  const [pubPreset, setPubPreset] = useState(0);
  const [hideDupes, setHideDupes] = useState(true);
  const [sort, setSort] = useState<'author' | 'added' | 'title' | 'file_date'>('added');
  const [listing, setListing] = useState<Listing | null>(null);
  const [page, setPage] = useState(1);
  const [loadingList, setLoadingList] = useState(false);
  const [continueItems, setContinueItems] = useState<ContinueItem[]>([]);
  const [readNextItems, setReadNextItems] = useState<ReadNextItem[]>([]);
  const [showFilters, setShowFilters] = useState(false);
  // Long-press action sheet target (grid/strip card held down)
  const [sheetBook, setSheetBook] = useState<BookListItem | null>(null);
  const lpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lpFired = useRef(false);

  const buildListUrl = useCallback((q: string, p: number) => {
    const sp = new URLSearchParams();
    sp.set('q', q); sp.set('page', String(p)); sp.set('pageSize', '48');
    if (selectedGenres.length) sp.set('genres', selectedGenres.join(','));
    const addedFrom = addedPresetToFrom(addedPreset);
    if (addedFrom) sp.set('addedFrom', addedFrom);
    const pub = PUB_PRESETS[pubPreset];
    if (pub.from) sp.set('pubFrom', pub.from);
    if (pub.to) sp.set('pubTo', pub.to);
    if (hideDupes) sp.set('hideDuplicates', '1');
    if (sort !== 'author') sp.set('sort', sort);
    return `/api/books?${sp.toString()}`;
  }, [selectedGenres, addedPreset, pubPreset, hideDupes, sort]);

  const fetchList = useCallback(async (q: string, p: number) => {
    setLoadingList(true);
    try {
      const r = await fetch(buildListUrl(q, p));
      setListing(await r.json());
    } finally { setLoadingList(false); }
  }, [buildListUrl]);

  const fetchContinue = useCallback(async () => {
    try {
      const r = await fetch('/api/books/continue');
      const d = await r.json();
      setContinueItems(d.books || []);
    } catch { /* ignore */ }
  }, []);

  const fetchReadNext = useCallback(async () => {
    try {
      const r = await fetch('/api/books/read-next');
      const d = await r.json();
      setReadNextItems(d.books || []);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => fetchList(query, page), 300);
    return () => clearTimeout(t);
  }, [query, page, fetchList]);
  useEffect(() => { setPage(1); }, [query, selectedGenres, addedPreset, pubPreset, hideDupes, sort]);
  useEffect(() => {
    if (openBookId === null) { fetchContinue(); fetchReadNext(); }
  }, [openBookId, fetchContinue, fetchReadNext]);

  const filtersActive = selectedGenres.length > 0 || addedPreset !== 'all' || pubPreset !== 0;
  const clearFilters = useCallback(() => {
    setSelectedGenres([]); setAddedPreset('all'); setPubPreset(0);
  }, []);
  const toggleGenre = useCallback((g: string) => {
    setSelectedGenres(cur => cur.includes(g) ? cur.filter(x => x !== g) : [...cur, g]);
  }, []);

  const handleOpen = useCallback((id: number) => {
    setOpenBookId(id);
    loadBook(id);
  }, [setOpenBookId, loadBook]);

  const handleRemoveContinue = useCallback(async (id: number) => {
    try {
      await fetch(`/api/books/${id}/progress`, { method: 'DELETE' });
      setContinueItems(cur => cur.filter(b => b.id !== id));
    } catch { /* ignore */ }
  }, []);

  const handleAddReadNext = useCallback(async (id: number) => {
    try {
      await fetch('/api/books/read-next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      fetchReadNext();
    } catch { /* ignore */ }
  }, [fetchReadNext]);

  const handleRemoveReadNext = useCallback(async (id: number) => {
    try {
      await fetch(`/api/books/read-next/${id}`, { method: 'DELETE' });
      setReadNextItems(cur => cur.filter(b => b.id !== id));
    } catch { /* ignore */ }
  }, []);

  // Long-press (touch) / long-tap-context-menu handlers for a card. iOS Safari
  // never fires contextmenu, so a 500ms touch timer covers it; Android fires
  // contextmenu on long-press, which we intercept to open the same sheet.
  const longPress = useCallback((b: BookListItem) => ({
    onTouchStart: () => {
      lpFired.current = false;
      lpTimer.current = setTimeout(() => {
        lpFired.current = true;
        (navigator as any).vibrate?.(10);
        setSheetBook(b);
      }, 500);
    },
    onTouchMove: () => { if (lpTimer.current) clearTimeout(lpTimer.current); },
    onTouchEnd: () => { if (lpTimer.current) clearTimeout(lpTimer.current); },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      lpFired.current = true;
      setSheetBook(b);
    },
  }), []);
  // Suppress the tap that follows a long-press so it doesn't also open the book.
  const guardedOpen = useCallback((id: number) => {
    if (lpFired.current) { lpFired.current = false; return; }
    handleOpen(id);
  }, [handleOpen]);

  // ---- computed values (must be before any conditional return for hook rules) ----
  const showContinue = !query.trim() && !filtersActive && continueItems.length > 0;
  const showReadNext = !query.trim() && !filtersActive && readNextItems.length > 0;
  const readNextIds = useMemo(() => new Set(readNextItems.map(b => b.id)), [readNextItems]);
  const totalPages = listing ? Math.max(1, Math.ceil(listing.total / listing.pageSize)) : 1;
  const facetGenres = listing?.facets.genres ?? [];
  const visibleGenres = useMemo(() => {
    const fromFacet = facetGenres.map(f => f.name);
    const extras = selectedGenres.filter(g => !fromFacet.includes(g));
    return fromFacet.concat(extras);
  }, [facetGenres, selectedGenres]);
  const facetCountByName = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of facetGenres) m.set(f.name, f.count);
    return m;
  }, [facetGenres]);

  // ---- view routing ----
  // If a book is open (either being viewed or currently playing), show NowPlaying
  if (openBookId !== null) {
    return <NowPlaying bookId={openBookId} onBack={() => setOpenBookId(null)} />;
  }

  // Otherwise show the Library

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* Search bar + filter toggle */}
      <div style={{
        padding: '8px 12px',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        flexShrink: 0,
        borderBottom: '1px solid var(--mc-border-default)',
      }}>
        <div style={{ position: 'relative', flex: 1 }}>
          <Search size={16} style={{ position: 'absolute', left: 10, top: 12, color: 'var(--mc-text-tertiary)' }} />
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search books..."
            style={{
              width: '100%', padding: '10px 10px 10px 32px',
              background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
              border: '1px solid var(--mc-border-default)', borderRadius: 10,
              outline: 'none', fontSize: '0.875rem',
            }}
          />
        </div>
        <button
          onClick={() => setShowFilters(!showFilters)}
          style={{
            width: 44, height: 44, borderRadius: 10,
            border: '1px solid var(--mc-border-default)',
            background: showFilters ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
            color: showFilters ? '#fff' : 'var(--mc-text-secondary)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            cursor: 'pointer', flexShrink: 0,
          }}
        >
          <Filter size={18} />
        </button>
      </div>

      {/* Filter panel (collapsible) */}
      {showFilters && (
        <div style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--mc-border-default)',
          background: 'var(--mc-bg-secondary)',
          display: 'flex', flexDirection: 'column', gap: 8,
          flexShrink: 0,
        }}>
          {/* Genre chips */}
          {visibleGenres.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', overflowX: 'auto' }}>
              {visibleGenres.map(g => {
                const on = selectedGenres.includes(g);
                const count = facetCountByName.get(g);
                return (
                  <button
                    key={g}
                    onClick={() => toggleGenre(g)}
                    style={{
                      padding: '6px 12px', borderRadius: 20,
                      border: on ? '2px solid var(--mc-primary-500)' : '1px solid var(--mc-border-default)',
                      background: on ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
                      color: on ? '#fff' : 'var(--mc-text-secondary)',
                      fontSize: '0.75rem', fontWeight: on ? 600 : 400,
                      cursor: 'pointer', whiteSpace: 'nowrap',
                      display: 'flex', alignItems: 'center', gap: 4,
                      minHeight: 36,
                    }}
                  >
                    {g}
                    {count != null && <span style={{ opacity: 0.7, fontSize: '0.6875rem' }}>{count}</span>}
                  </button>
                );
              })}
            </div>
          )}

          {/* Dropdown row */}
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              value={addedPreset}
              onChange={e => setAddedPreset(e.target.value)}
              style={mobileSelect}
            >
              {ADDED_PRESETS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
            <select
              value={String(pubPreset)}
              onChange={e => setPubPreset(parseInt(e.target.value, 10))}
              style={mobileSelect}
            >
              {PUB_PRESETS.map((p, i) => <option key={i} value={String(i)}>{p.label}</option>)}
            </select>
            <select
              value={sort}
              onChange={e => setSort(e.target.value as any)}
              style={mobileSelect}
            >
              <option value="author">By Author</option>
              <option value="added">Recently Added</option>
              <option value="title">By Title</option>
              <option value="file_date">File Date</option>
            </select>
          </div>

          {/* Action row */}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {filtersActive && (
              <button onClick={clearFilters} style={{
                padding: '6px 12px', borderRadius: 8,
                border: '1px solid var(--mc-border-default)',
                background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-secondary)',
                fontSize: '0.75rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4,
                minHeight: 36,
              }}>
                <X size={14} /> Clear
              </button>
            )}
            <button onClick={() => setHideDupes(!hideDupes)} style={{
              padding: '6px 12px', borderRadius: 20,
              border: hideDupes ? '2px solid var(--mc-primary-500)' : '1px solid var(--mc-border-default)',
              background: hideDupes ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
              color: hideDupes ? '#fff' : 'var(--mc-text-secondary)',
              fontSize: '0.75rem', fontWeight: hideDupes ? 600 : 400,
              cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4,
              minHeight: 36,
            }}>
              <Files size={14} /> {hideDupes ? 'Dupes hidden' : 'All copies'}
            </button>
          </div>
        </div>
      )}

      {/* Scrollable content */}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0, paddingBottom: 8 }}>
        {/* Continue Listening strip */}
        {showContinue && (
          <div style={{ padding: '12px 12px 4px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
              <Play size={16} style={{ color: 'var(--mc-primary-400)' }} />
              <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 700, color: 'var(--mc-text-primary)' }}>
                Continue Listening
              </h3>
            </div>
            <div style={{ display: 'flex', gap: 10, overflowX: 'auto', paddingBottom: 8, scrollSnapType: 'x mandatory' }}>
              {continueItems.map(b => (
                <div key={b.id} style={{ position: 'relative', width: 130, flexShrink: 0, scrollSnapAlign: 'start' }}>
                  <button
                    onClick={() => guardedOpen(b.id)}
                    {...longPress(b)}
                    style={{
                      width: '100%', padding: 0, border: 'none', background: 'none',
                      cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column',
                      WebkitTouchCallout: 'none', userSelect: 'none',
                    } as React.CSSProperties}
                  >
                    <div style={{
                      aspectRatio: '2/3', borderRadius: 8, overflow: 'hidden',
                      background: 'var(--mc-bg-tertiary)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
                    }}>
                      {b.cover
                        ? <img src={b.cover} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        : <BookOpen size={28} color="var(--mc-text-tertiary)" />}
                    </div>
                    <div style={{ padding: '6px 2px' }}>
                      <div style={{
                        fontSize: '0.75rem', fontWeight: 600, color: 'var(--mc-text-primary)',
                        lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                      }}>
                        {b.title}
                      </div>
                      <div style={{ fontSize: '0.6875rem', color: 'var(--mc-text-tertiary)', marginTop: 2 }}>
                        Ch. {b.chapter_idx + 1}
                        {b.listening_time_secs != null && b.listening_time_secs > 0 && (
                          <> · {formatListeningTime(b.listening_time_secs)}</>
                        )}
                      </div>
                    </div>
                  </button>
                  <button
                    onClick={e => { e.stopPropagation(); handleRemoveContinue(b.id); }}
                    style={{
                      position: 'absolute', top: 4, right: 4,
                      width: 24, height: 24, borderRadius: '50%',
                      border: 'none', background: 'rgba(0,0,0,0.6)', color: '#fff',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      cursor: 'pointer', fontSize: 12,
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* To read next strip */}
        {showReadNext && (
          <div style={{ padding: '12px 12px 4px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
              <ListPlus size={16} style={{ color: 'var(--mc-primary-400)' }} />
              <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 700, color: 'var(--mc-text-primary)' }}>
                To Read Next
              </h3>
            </div>
            <div style={{ display: 'flex', gap: 10, overflowX: 'auto', paddingBottom: 8, scrollSnapType: 'x mandatory' }}>
              {readNextItems.map(b => (
                <div key={b.id} style={{ position: 'relative', width: 130, flexShrink: 0, scrollSnapAlign: 'start' }}>
                  <button
                    onClick={() => guardedOpen(b.id)}
                    {...longPress(b)}
                    style={{
                      width: '100%', padding: 0, border: 'none', background: 'none',
                      cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column',
                      WebkitTouchCallout: 'none', userSelect: 'none',
                    } as React.CSSProperties}
                  >
                    <div style={{
                      aspectRatio: '2/3', borderRadius: 8, overflow: 'hidden',
                      background: 'var(--mc-bg-tertiary)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
                    }}>
                      {b.cover
                        ? <img src={b.cover} alt="" loading="lazy" draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        : <BookOpen size={28} color="var(--mc-text-tertiary)" />}
                    </div>
                    <div style={{ padding: '6px 2px' }}>
                      <div style={{
                        fontSize: '0.75rem', fontWeight: 600, color: 'var(--mc-text-primary)',
                        lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                      }}>
                        {b.title}
                      </div>
                      <div style={{
                        fontSize: '0.6875rem', color: 'var(--mc-text-tertiary)', marginTop: 2,
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      }}>
                        {b.author || 'Unknown'}
                      </div>
                    </div>
                  </button>
                  <button
                    onClick={e => { e.stopPropagation(); handleRemoveReadNext(b.id); }}
                    style={{
                      position: 'absolute', top: 4, right: 4,
                      width: 24, height: 24, borderRadius: '50%',
                      border: 'none', background: 'rgba(0,0,0,0.6)', color: '#fff',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      cursor: 'pointer', fontSize: 12,
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Book count */}
        <div style={{ padding: '4px 12px 8px' }}>
          <span style={{ fontSize: '0.75rem', color: 'var(--mc-text-tertiary)' }}>
            {listing ? `${listing.total.toLocaleString()} books` : 'Loading...'}
          </span>
        </div>

        {/* Loading */}
        {loadingList && !listing && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
            <Loader2 className="animate-spin" size={28} />
          </div>
        )}

        {/* Book grid — 3 columns on phone */}
        <div style={{
          display: 'grid', gap: 10, padding: '0 12px',
          gridTemplateColumns: 'repeat(3, 1fr)',
        }}>
          {listing?.books.map(b => (
            <button
              key={b.id}
              onClick={() => guardedOpen(b.id)}
              {...longPress(b)}
              style={{
                padding: 0, border: 'none', background: 'none',
                cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column',
                WebkitTouchCallout: 'none', userSelect: 'none',
              } as React.CSSProperties}
            >
              <div style={{
                aspectRatio: '2/3', borderRadius: 8, overflow: 'hidden',
                background: 'var(--mc-bg-tertiary)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                boxShadow: '0 1px 4px rgba(0,0,0,0.2)',
              }}>
                {b.cover
                  ? <img src={b.cover} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  : <BookOpen size={24} color="var(--mc-text-tertiary)" />}
              </div>
              <div style={{ padding: '4px 2px' }}>
                <div style={{
                  fontSize: '0.6875rem', fontWeight: 600, color: 'var(--mc-text-primary)',
                  lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                }}>
                  {b.title}
                </div>
                <div style={{
                  fontSize: '0.625rem', color: 'var(--mc-text-tertiary)', marginTop: 1,
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>
                  {b.author || 'Unknown'}
                </div>
                {b.listening_time_secs != null && b.listening_time_secs > 0 && (
                  <div style={{ fontSize: '0.625rem', color: 'var(--mc-primary-400)', marginTop: 1, fontWeight: 600 }}>
                    {formatListeningTime(b.listening_time_secs)}
                  </div>
                )}
              </div>
            </button>
          ))}
        </div>

        {/* Empty state */}
        {listing && !loadingList && listing.total === 0 && (
          <div style={{
            padding: '3rem 1rem', textAlign: 'center',
            color: 'var(--mc-text-tertiary)', fontSize: '0.875rem',
          }}>
            No books match your filters.
          </div>
        )}

        {/* Pagination */}
        {listing && listing.total > listing.pageSize && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            gap: 12, padding: '16px 12px',
          }}>
            <button
              onClick={() => setPage(Math.max(1, page - 1))}
              disabled={page <= 1}
              style={{
                padding: '8px 16px', borderRadius: 8,
                border: '1px solid var(--mc-border-default)',
                background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
                cursor: page <= 1 ? 'not-allowed' : 'pointer',
                opacity: page <= 1 ? 0.4 : 1, fontSize: '0.8125rem',
                display: 'flex', alignItems: 'center', gap: 4,
                minHeight: 40,
              }}
            >
              <ChevronLeft size={16} /> Prev
            </button>
            <span style={{ color: 'var(--mc-text-secondary)', fontSize: '0.8125rem' }}>
              {page} / {totalPages}
            </span>
            <button
              onClick={() => setPage(Math.min(totalPages, page + 1))}
              disabled={page >= totalPages}
              style={{
                padding: '8px 16px', borderRadius: 8,
                border: '1px solid var(--mc-border-default)',
                background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
                cursor: page >= totalPages ? 'not-allowed' : 'pointer',
                opacity: page >= totalPages ? 0.4 : 1, fontSize: '0.8125rem',
                display: 'flex', alignItems: 'center', gap: 4,
                minHeight: 40,
              }}
            >
              Next <ChevronRight size={16} />
            </button>
          </div>
        )}

        {/* Bottom spacer for mini-player */}
        <div style={{ height: 8 }} />
      </div>

      {/* Long-press action sheet */}
      {sheetBook && (
        <div
          onClick={() => setSheetBook(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: 200,
            background: 'rgba(0,0,0,0.5)',
            display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--mc-bg-secondary)',
              borderRadius: '16px 16px 0 0',
              border: '1px solid var(--mc-border-default)',
              borderBottom: 'none',
              padding: '12px 16px calc(16px + env(safe-area-inset-bottom))',
              display: 'flex', flexDirection: 'column', gap: 6,
            }}
          >
            <div style={{
              width: 36, height: 4, borderRadius: 2, background: 'var(--mc-border-default)',
              alignSelf: 'center', marginBottom: 6,
            }} />
            <div style={{
              fontSize: '0.875rem', fontWeight: 700, color: 'var(--mc-text-primary)',
              lineHeight: 1.3, marginBottom: 2,
            }}>
              {sheetBook.title}
            </div>
            <div style={{ fontSize: '0.75rem', color: 'var(--mc-text-tertiary)', marginBottom: 8 }}>
              {sheetBook.author || 'Unknown'}
            </div>
            <button
              onClick={() => { const id = sheetBook.id; setSheetBook(null); handleOpen(id); }}
              style={sheetBtn}
            >
              <Play size={18} /> Open book
            </button>
            {readNextIds.has(sheetBook.id) ? (
              <button
                onClick={() => { handleRemoveReadNext(sheetBook.id); setSheetBook(null); }}
                style={sheetBtn}
              >
                <ListX size={18} /> Remove from To Read Next
              </button>
            ) : (
              <button
                onClick={() => { handleAddReadNext(sheetBook.id); setSheetBook(null); }}
                style={sheetBtn}
              >
                <ListPlus size={18} /> Add to To Read Next
              </button>
            )}
            <button
              onClick={() => setSheetBook(null)}
              style={{ ...sheetBtn, justifyContent: 'center', color: 'var(--mc-text-tertiary)' }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const sheetBtn: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 10,
  width: '100%', minHeight: 48, padding: '10px 12px',
  borderRadius: 12, border: '1px solid var(--mc-border-default)',
  background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
  fontSize: '0.875rem', fontWeight: 600, cursor: 'pointer', textAlign: 'left',
};

// ============================================
// NOW PLAYING — Full-screen music-player UX
// ============================================

// ---- read-mode themes (mirrored from Audiobooks.tsx) ----
const READER_THEMES: Record<string, { bg: string; text: string; muted: string; panel: string; panelText: string; border: string }> = {
  dark: { bg: 'var(--mc-bg-tertiary)', text: 'var(--mc-text-primary)', muted: 'var(--mc-text-tertiary)', panel: 'rgba(0,0,0,0.72)', panelText: '#fff', border: 'rgba(255,255,255,0.12)' },
  sepia: { bg: '#f4ecd8', text: '#5b4636', muted: '#8c7b66', panel: 'rgba(244,236,216,0.92)', panelText: '#5b4636', border: 'rgba(91,70,54,0.15)' },
  light: { bg: '#ffffff', text: '#111111', muted: '#666666', panel: 'rgba(255,255,255,0.92)', panelText: '#111111', border: 'rgba(0,0,0,0.12)' },
};

function ModeToggle({ mode, setMode }: { mode: 'listen' | 'read'; setMode: (m: 'listen' | 'read') => void }) {
  return (
    <div style={{
      display: 'inline-flex', gap: 2, padding: 2,
      borderRadius: 999, background: 'var(--mc-bg-tertiary)',
      border: '1px solid var(--mc-border-subtle)',
    }}>
      <button onClick={() => setMode('listen')} style={{
        display: 'inline-flex', alignItems: 'center', gap: 4,
        padding: '0.32rem 0.75rem', borderRadius: 999,
        border: 'none', cursor: 'pointer', fontSize: 'var(--mc-text-xs)',
        background: mode === 'listen' ? 'var(--mc-primary-600)' : 'transparent',
        color: mode === 'listen' ? '#fff' : 'var(--mc-text-secondary)',
        fontWeight: mode === 'listen' ? 600 : 500,
        transition: 'background 0.15s, color 0.15s',
      }}>
        <Mic2 size={14} /> Listen
      </button>
      <button onClick={() => setMode('read')} style={{
        display: 'inline-flex', alignItems: 'center', gap: 4,
        padding: '0.32rem 0.75rem', borderRadius: 999,
        border: 'none', cursor: 'pointer', fontSize: 'var(--mc-text-xs)',
        background: mode === 'read' ? 'var(--mc-primary-600)' : 'transparent',
        color: mode === 'read' ? '#fff' : 'var(--mc-text-secondary)',
        fontWeight: mode === 'read' ? 600 : 500,
        transition: 'background 0.15s, color 0.15s',
      }}>
        <BookOpen size={14} /> Read
      </button>
    </div>
  );
}

function NowPlaying({ bookId, onBack }: { bookId: number; onBack: () => void }) {
  const ap = useAudioPlayer();
  const {
    book, voices, voice, rate, chapterIdx, segments, segIdx,
    playing, loadingChapter,
    setVoice, setRate, setPlaying, setSegIdx, togglePlay, prevChapter, nextChapter,
    loadChapter, saveProgress,
  } = ap;

  const [showChapters, setShowChapters] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const segListRef = useRef<HTMLDivElement | null>(null);

  // read-mode state
  const [mode, setMode] = useState<'listen' | 'read'>('listen');
  const [readerTheme, setReaderTheme] = useState<'dark' | 'sepia' | 'light'>('dark');
  const [fontSize, setFontSize] = useState(16);
  const [showReadBar, setShowReadBar] = useState(true);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [readPage, setReadPage] = useState(0);
  // When turning back a page across a chapter boundary, land on the PREVIOUS
  // chapter's last page (not its first). Set before prevChapter(); consumed by
  // the pagination effect once the new chapter's pages are measured.
  const pendingReadJump = useRef<null | 'last'>(null);

  // Sync URL hash for AudioMiniPlayer to know when to hide itself
  useEffect(() => {
    if (mode === 'read') {
      window.location.hash = 'read';
    } else if (window.location.hash === '#read') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, [mode]);

  // auto-hide read toolbar
  const scheduleHideBar = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (mode !== 'read') return;
    hideTimerRef.current = setTimeout(() => {
      setShowReadBar(false);
    }, 3000);
  }, [mode]);

  const revealBar = useCallback(() => {
    setShowReadBar(true);
    scheduleHideBar();
  }, [scheduleHideBar]);

  // reading should be quiet
  useEffect(() => { if (mode === 'read') setPlaying(false); }, [mode, setPlaying]);

  // On entering Read mode, show the controls bar then start the auto-hide timer.
  // Without this the bar never hides, so its full-screen overlay keeps capturing
  // taps and the left/right page-turn zones (on the content beneath) never fire.
  useEffect(() => { if (mode === 'read') revealBar(); }, [mode, revealBar]);

  // fullscreen when reading
  useEffect(() => {
    if (mode === 'read') {
      const t = setTimeout(() => { document.documentElement.requestFullscreen?.().catch(() => {}); }, 100);
      return () => clearTimeout(t);
    } else {
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    }
  }, [mode]);

  // ensure fullscreen exits if the reader unmounts
  useEffect(() => {
    return () => { if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {}); };
  }, []);

  // ---- read-mode paging: render ONLY the current page (no horizontal scroll) ----
  // CSS columns + overflowX scroll bleeds the next page in and lets the off-screen
  // track pan on touch devices (the tablet bug). Instead: measure paragraph heights
  // off-screen, split into discrete pages, and mount only the current page.
  const [pageContents, setPageContents] = useState<{ left: string[]; right: string[] }[]>([]);
  const [totalPages, setTotalPages] = useState(1);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const landscape = viewport.w > viewport.h;

  // measure the real reading-pane box (never window.innerWidth)
  useEffect(() => {
    if (mode !== 'read') return;
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setViewport((v) =>
        Math.abs(v.w - r.width) < 0.5 && Math.abs(v.h - r.height) < 0.5
          ? v
          : { w: r.width, h: r.height }
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode]);

  // Re-paginate once the web font (Inter, loaded async by next/font) is ready.
  // Measuring with fallback metrics packs too many lines per page, so the bottom
  // lines overflow when the real font swaps in.
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    let alive = true;
    (document.fonts?.ready ?? Promise.resolve()).then(() => { if (alive) setFontsReady(true); });
    return () => { alive = false; };
  }, []);

  // split segments into explicit pages by measuring paragraph heights off-screen
  useEffect(() => {
    if (mode !== 'read' || !segments.length) return;
    const measurer = measureRef.current;
    if (!measurer || !viewport.w || !viewport.h) return;

    // Mirror the render's exact DOM structure so paragraph widths match perfectly.
    // The measurer creates the same flex + column layout as the rendered page,
    // guaranteeing measured paragraph heights = actual rendered heights.
    measurer.innerHTML = '';
    measurer.style.display = 'flex';
    measurer.style.flexDirection = landscape ? 'row' : 'column';
    measurer.style.gap = landscape ? '2.5rem' : '0';
    measurer.style.padding = landscape ? '2rem 3rem' : '2rem 1.5rem';
    measurer.style.width = `${viewport.w}px`;
    measurer.style.boxSizing = 'border-box';
    measurer.style.fontSize = `${fontSize}px`;
    measurer.style.lineHeight = '1.65';
    measurer.style.textAlign = 'justify';
    measurer.style.hyphens = 'auto';

    // Create column divs matching render layout exactly
    const leftCol = document.createElement('div');
    if (landscape) {
      leftCol.style.flex = '0 0 calc(50% - 1.25rem)';
      leftCol.style.paddingRight = '2.5rem';
    } else {
      leftCol.style.flex = '1';
    }
    leftCol.style.overflow = 'hidden';
    measurer.appendChild(leftCol);

    let rightCol: HTMLElement | null = null;
    if (landscape) {
      rightCol = document.createElement('div');
      rightCol.style.flex = '0 0 calc(50% - 1.25rem)';
      rightCol.style.overflow = 'hidden';
      measurer.appendChild(rightCol);
    }

    // Column height = pane height minus the page's vertical padding (2rem top +
    // 2rem bottom ≈ 64).
    const colH = viewport.h - 64;
    const pages: { left: string[]; right: string[] }[] = [];
    const segPage: number[] = [];
    let cur: { left: string[]; right: string[] } = { left: [], right: [] };
    let side: 'left' | 'right' = 'left';
    let curCol: HTMLElement = leftCol;
    let top = 0;

    for (let i = 0; i < segments.length; i++) {
      const p = document.createElement('p');
      p.textContent = segments[i];
      p.style.margin = '0 0 0.85rem';
      p.style.textIndent = '1.5em';
      curCol.appendChild(p);

      // offsetHeight excludes the paragraph's bottom margin — count it too, or
      // accumulated margins (≈0.85rem × paragraphs) overfill the page and the last
      // lines get clipped.
      const mb = parseFloat(getComputedStyle(p).marginBottom) || 0;
      const h = p.offsetHeight + mb;

      if (top + h > colH && top > 0) {
        // Remove the paragraph that didn't fit — it goes on the next page/column
        curCol.removeChild(p);

        if (landscape && side === 'left') {
          side = 'right';
          curCol = rightCol!;
          top = 0;
          // Re-add to the right column and measure
          const p2 = document.createElement('p');
          p2.textContent = segments[i];
          p2.style.margin = '0 0 0.85rem';
          p2.style.textIndent = '1.5em';
          curCol.appendChild(p2);
          const h2 = p2.offsetHeight + (parseFloat(getComputedStyle(p2).marginBottom) || 0);
          cur[side].push(segments[i]);
          segPage[i] = pages.length;
          top = h2;
        } else {
          pages.push(cur);
          cur = { left: [], right: [] };
          side = 'left';
          curCol = leftCol;
          top = 0;
          // Re-add to the new page's left column and measure
          const p2 = document.createElement('p');
          p2.textContent = segments[i];
          p2.style.margin = '0 0 0.85rem';
          p2.style.textIndent = '1.5em';
          curCol.appendChild(p2);
          const h2 = p2.offsetHeight + (parseFloat(getComputedStyle(p2).marginBottom) || 0);
          cur[side].push(segments[i]);
          segPage[i] = pages.length;
          top = h2;
        }
      } else {
        cur[side].push(segments[i]);
        segPage[i] = pages.length;
        top += h;
      }
    }
    if (cur.left.length || cur.right.length) pages.push(cur);
    if (!pages.length) pages.push({ left: [], right: [] });

    setPageContents(pages);
    setTotalPages(pages.length);
    if (pendingReadJump.current === 'last') {
      pendingReadJump.current = null;
      setReadPage(pages.length - 1);
    } else {
      setReadPage(segIdx > 0 ? Math.min(pages.length - 1, segPage[segIdx] ?? 0) : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segments, fontSize, viewport, mode, fontsReady]);

  const turnReadPage = useCallback((dir: 'prev' | 'next') => {
    // At a chapter boundary, turning the page flips to the adjacent chapter
    // (rather than dead-ending). New chapter resets to its first page.
    if (dir === 'next') {
      if (readPage < totalPages - 1) setReadPage(readPage + 1);
      else { nextChapter(); setReadPage(0); }
    } else {
      if (readPage > 0) setReadPage(readPage - 1);
      else if (chapterIdx > 0) { pendingReadJump.current = 'last'; prevChapter(); }
      else revealBar();
    }
  }, [readPage, totalPages, nextChapter, prevChapter, chapterIdx, revealBar]);

  const handleReadTap = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const w = rect.width;
    if (x < w * 0.3) turnReadPage('prev');
    else if (x > w * 0.7) turnReadPage('next');
    else revealBar();
  }, [turnReadPage, revealBar]);

  // keyboard navigation in read mode
  useEffect(() => {
    if (mode !== 'read') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); turnReadPage('prev'); }
      else if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); turnReadPage('next'); }
      else if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); turnReadPage('next'); }
      else if (e.key === 'Escape') { e.preventDefault(); revealBar(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, turnReadPage, revealBar]);

  // Center the active segment in the scrollable container.
  // Mirrors the desktop Audiobooks.tsx fix: scope the scroll to
  // the panel/segment-list, never touch the window. Works in
  // BOTH modes (listen + read) so the highlight follows along
  // during listening.
  useEffect(() => {
    const panel = segListRef.current;
    if (!panel) return;
    const el = panel.querySelector('[data-active="1"]') as HTMLElement | null;
    if (!el) return;
    if (showChapters) return;  // don't auto-scroll while chapter list is open

    const panelRect = panel.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const elementCenterInPanel = (elRect.top - panelRect.top) + elRect.height / 2
                                 + panel.scrollTop;
    const desiredScrollTop = elementCenterInPanel - panel.clientHeight / 2;
    const maxScroll = panel.scrollHeight - panel.clientHeight;
    const clamped = Math.max(0, Math.min(desiredScrollTop, maxScroll));
    if (Math.abs(panel.scrollTop - clamped) < 2) return;
    panel.scrollTop = clamped;
  }, [segIdx, showChapters, mode]);

  if (!book) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        {/* Back button */}
        <div style={{ padding: '8px 12px', flexShrink: 0 }}>
          <button onClick={onBack} style={{
            display: 'flex', alignItems: 'center', gap: 4,
            padding: '8px 12px', borderRadius: 8,
            border: 'none', background: 'var(--mc-bg-tertiary)',
            color: 'var(--mc-text-primary)', fontSize: '0.875rem',
            cursor: 'pointer', minHeight: 40,
          }}>
            <ArrowLeft size={18} /> Library
          </button>
        </div>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Loader2 className="animate-spin" size={32} />
        </div>
      </div>
    );
  }

  const curChapter = book.chapters.find((ch) => ch.idx === chapterIdx);
  const curChNum = book.chapters.findIndex((ch) => ch.idx === chapterIdx);
  const segProgress = segments.length > 0 ? (segIdx + 1) / segments.length : 0;
  const theme = READER_THEMES[readerTheme];

  // ---- READ MODE ----
  if (mode === 'read') {
    return (
      <div style={{
        // height: 100dvh (not inset:0 / 100vh) so the mobile browser's URL bar
        // doesn't hide the bottom of the page behind it.
        position: 'fixed', top: 0, left: 0, right: 0, height: '100dvh', zIndex: 9999,
        background: theme.bg,
        display: 'flex', flexDirection: 'column',
        overflow: 'hidden', userSelect: 'text',
      }}>
        <style>{`@keyframes mcPageIn { from { opacity: .25 } to { opacity: 1 } }`}</style>

        {/* Controls overlay */}
        <div style={{ position: 'absolute', inset: 0, zIndex: 10, pointerEvents: showReadBar ? 'auto' : 'none', display: 'flex', flexDirection: 'column' }}>
          {/* Top bar */}
          <div style={{
            padding: '0.75rem 1rem',
            display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap',
            background: theme.panel, color: theme.panelText,
            backdropFilter: 'blur(10px)',
            transition: 'opacity 0.25s ease, transform 0.25s ease',
            opacity: showReadBar ? 1 : 0,
            transform: showReadBar ? 'translateY(0)' : 'translateY(-100%)',
            pointerEvents: showReadBar ? 'auto' : 'none',
            borderBottom: `1px solid ${theme.border}`,
          }}>
            <button onClick={() => { setMode('listen'); onBack(); }} style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
              padding: '0.4rem 0.65rem', borderRadius: 8,
              border: `1px solid ${theme.border}`, background: theme.panel,
              color: theme.panelText, cursor: 'pointer', fontSize: 12, fontWeight: 500,
              backdropFilter: 'blur(4px)',
            }}>
              <ChevronLeft size={16} /> Library
            </button>
            <div style={{ flex: 1, minWidth: 0 }} />
            <span style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {book.title}
            </span>
            <div style={{ flex: 1, minWidth: 0 }} />
            <select
              value={readerTheme}
              onChange={(e) => setReaderTheme(e.target.value as 'dark' | 'sepia' | 'light')}
              style={{
                background: theme.panel, color: theme.panelText,
                border: `1px solid ${theme.border}`, borderRadius: 6,
                padding: '0.25rem 0.4rem', fontSize: 12, cursor: 'pointer',
              }}
            >
              <option value="dark">Dark</option>
              <option value="sepia">Sepia</option>
              <option value="light">Light</option>
            </select>
            <ModeToggle mode={mode} setMode={(m) => { setMode(m); }} />
          </div>

          {/* Center tap reveals the bars */}
          <div style={{ flex: 1 }} onClick={revealBar} />

          {/* Bottom toolbar */}
          <div style={{
            padding: '0.75rem 1rem',
            display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap',
            background: theme.panel, color: theme.panelText,
            backdropFilter: 'blur(10px)',
            transition: 'opacity 0.25s ease, transform 0.25s ease',
            opacity: showReadBar ? 1 : 0,
            transform: showReadBar ? 'translateY(0)' : 'translateY(100%)',
            pointerEvents: showReadBar ? 'auto' : 'none',
            borderTop: `1px solid ${theme.border}`,
          }}>
            <button onClick={() => { prevChapter(); setReadPage(0); }} title="Previous chapter" style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              padding: '0.4rem 0.65rem', borderRadius: 8,
              border: `1px solid ${theme.border}`, background: 'transparent',
              color: theme.panelText, cursor: 'pointer',
            }}>
              <ChevronLeft size={16} />
            </button>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.2 }}>{curChapter?.title || '—'}</div>
              <div style={{ fontSize: 11, opacity: 0.7 }}>Chapter {curChNum >= 0 ? curChNum + 1 : '?'} / {book.chapterCount}</div>
            </div>
            <button onClick={() => { nextChapter(); setReadPage(0); }} title="Next chapter" style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              padding: '0.4rem 0.65rem', borderRadius: 8,
              border: `1px solid ${theme.border}`, background: 'transparent',
              color: theme.panelText, cursor: 'pointer',
            }}>
              <ChevronRight size={16} />
            </button>
            <div style={{ width: 1, height: 24, background: theme.border }} />
            <button onClick={() => setFontSize((s) => Math.max(12, s - 1))} title="Smaller" style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              padding: '0.4rem 0.65rem', borderRadius: 8,
              border: `1px solid ${theme.border}`, background: 'transparent',
              color: theme.panelText, cursor: 'pointer', fontSize: 12,
            }}>A−</button>
            <span style={{ fontSize: 11, minWidth: 28, textAlign: 'center', opacity: 0.8 }}>{fontSize}</span>
            <button onClick={() => setFontSize((s) => Math.min(32, s + 1))} title="Larger" style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              padding: '0.4rem 0.65rem', borderRadius: 8,
              border: `1px solid ${theme.border}`, background: 'transparent',
              color: theme.panelText, cursor: 'pointer', fontSize: 12,
            }}>A+</button>
            <button onClick={() => setShowChapters((v) => !v)} title="Chapters" style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              padding: '0.4rem 0.65rem', borderRadius: 8,
              border: `1px solid ${theme.border}`, background: 'transparent',
              color: theme.panelText, cursor: 'pointer',
            }}>
              <List size={16} />
            </button>
          </div>

          {/* TOC overlay */}
          {showChapters && (
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                position: 'absolute', right: 12, bottom: 88, width: 280, maxHeight: '50vh',
                overflowY: 'auto', background: theme.panel, color: theme.panelText,
                border: `1px solid ${theme.border}`, borderRadius: 12, padding: '0.5rem', zIndex: 20,
                boxShadow: '0 8px 32px rgba(0,0,0,0.25)', backdropFilter: 'blur(10px)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.25rem 0.5rem 0.5rem' }}>
                <strong style={{ fontSize: 13 }}>Chapters</strong>
                <button onClick={() => setShowChapters(false)} style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  padding: 4, borderRadius: 6, border: 'none', background: 'transparent',
                  color: theme.panelText, cursor: 'pointer',
                }}><X size={14} /></button>
              </div>
              {book.chapters
                .filter((ch) => {
                  const t = (ch.title || '').trim().toLowerCase();
                  return !/^(copyright|title page|dedication|epigraph|contents|table of contents|about the|acknowledg|also by|cover|map|colophon|one more!)/.test(t);
                })
                .map((ch, displayIdx) => (
                <button key={ch.idx}
                  onClick={() => { setShowChapters(false); loadChapter(ch.idx, false, 0); }}
                  style={{
                    display: 'block', width: '100%', textAlign: 'left', padding: '0.4rem 0.6rem',
                    background: ch.idx === chapterIdx ? 'var(--mc-primary-600)' : 'transparent',
                    border: 'none', color: ch.idx === chapterIdx ? '#fff' : theme.panelText,
                    cursor: 'pointer', borderRadius: 8, fontSize: 13,
                  }}>
                  {displayIdx + 1}. {ch.title}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Single-page renderer: only the CURRENT page is mounted, so nothing can
            bleed in from the side and there is no off-screen track to pan/drag. */}
        <div ref={viewportRef} onClick={handleReadTap} style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
          {loadingChapter ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
              <Loader2 className="animate-spin" size={28} />
            </div>
          ) : segments.length === 0 ? (
            <div style={{ padding: '2rem 1.5rem', color: theme.muted, fontStyle: 'italic' }}>No readable text in this chapter.</div>
          ) : (() => {
            const curPage = pageContents[Math.min(readPage, pageContents.length - 1)] ?? { left: [], right: [] };
            return (
              <div key={readPage} style={{
                position: 'absolute', inset: 0,
                display: 'flex',
                flexDirection: landscape ? 'row' : 'column',
                gap: landscape ? '2.5rem' : 0,
                padding: landscape ? '2rem 3rem' : '2rem 1.5rem',
                fontSize,
                lineHeight: 1.65,
                color: theme.text,
                textAlign: 'justify',
                hyphens: 'auto',
                boxSizing: 'border-box',
                overflow: 'hidden',
                animation: 'mcPageIn 0.18s ease',
              }}>
                <div style={{
                  flex: landscape ? '0 0 calc(50% - 1.25rem)' : 1,
                  overflow: 'hidden',
                  borderRight: landscape ? `1px solid ${theme.border}` : 'none',
                  paddingRight: landscape ? '2.5rem' : 0,
                }}>
                  {curPage.left.map((seg, i) => (
                    <p key={i} style={{ margin: '0 0 0.85rem', textIndent: '1.5em', orphans: 2, widows: 2 }}>{seg}</p>
                  ))}
                </div>
                {landscape && (
                  <div style={{ flex: '0 0 calc(50% - 1.25rem)', overflow: 'hidden' }}>
                    {curPage.right.map((seg, i) => (
                      <p key={i} style={{ margin: '0 0 0.85rem', textIndent: '1.5em', orphans: 2, widows: 2 }}>{seg}</p>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Off-screen measurer used to split text into explicit pages */}
        <div ref={measureRef} aria-hidden style={{
          position: 'fixed', top: 0, left: 0,
          visibility: 'hidden', pointerEvents: 'none', zIndex: -1,
          boxSizing: 'border-box',
        }} />

        {/* Progress indicator — in-flow (flexShrink:0) so text never sits under it */}
        <div style={{ flexShrink: 0, zIndex: 6, pointerEvents: 'none', background: theme.bg }}>
          <div style={{ height: 2, background: theme.border }}>
            <div style={{
              height: '100%',
              width: `${totalPages > 0 ? ((readPage + 1) / totalPages) * 100 : 0}%`,
              background: 'var(--mc-primary-500)',
              transition: 'width 0.2s',
            }} />
          </div>
          <div style={{
            textAlign: 'center', padding: '0.35rem',
            color: theme.text, fontSize: 11, opacity: 0.7,
          }}>
            Page {readPage + 1} of {totalPages} &middot; {Math.round(((readPage + 1) / totalPages) * 100)}%
          </div>
        </div>
      </div>
    );
  }

  // ---- LISTEN MODE ----
  return (
    <div style={{
      display: 'flex', flexDirection: 'column',
      height: '100%', overflow: 'hidden',
      background: 'var(--mc-bg-primary)',
    }}>
      {/* TOP BAR: back + title + mode toggle */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 12px',
        flexShrink: 0,
        borderBottom: '1px solid var(--mc-border-default)',
      }}>
        <button onClick={onBack} style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          width: 40, height: 40, borderRadius: 10,
          border: 'none', background: 'var(--mc-bg-tertiary)',
          color: 'var(--mc-text-primary)', cursor: 'pointer',
        }}>
          <ChevronLeft size={22} />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{
            fontSize: '0.9375rem', fontWeight: 700, color: 'var(--mc-text-primary)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>
            {book.title}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--mc-text-tertiary)' }}>
            {book.author || 'Unknown'} · Ch. {curChNum >= 0 ? curChNum + 1 : '?'}/{book.chapterCount}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button onClick={() => setShowOptions(!showOptions)} style={{
            width: 36, height: 36, borderRadius: 10,
            border: 'none', background: showOptions ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
            color: showOptions ? '#fff' : 'var(--mc-text-primary)', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <MoreHorizontal size={18} />
          </button>
          <ModeToggle mode={mode} setMode={(m) => { setMode(m); }} />
        </div>
      </div>

      {/* OPTIONS PANEL (voice, speed) */}
      {showOptions && (
        <div style={{
          padding: '12px',
          borderBottom: '1px solid var(--mc-border-default)',
          background: 'var(--mc-bg-secondary)',
          display: 'flex', flexDirection: 'column', gap: 10,
          flexShrink: 0,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Mic2 size={16} style={{ color: 'var(--mc-text-tertiary)' }} />
            <span style={{ fontSize: '0.8125rem', color: 'var(--mc-text-secondary)', minWidth: 50 }}>Voice</span>
            <select
              value={voice}
              onChange={e => setVoice(e.target.value)}
              style={{ ...mobileSelect, flex: 1 }}
            >
              {(voices.length ? voices : [voice]).map(v => <option key={v} value={v}>{v}</option>)}
            </select>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Clock size={16} style={{ color: 'var(--mc-text-tertiary)' }} />
            <span style={{ fontSize: '0.8125rem', color: 'var(--mc-text-secondary)', minWidth: 50 }}>Speed</span>
            <div style={{ display: 'flex', gap: 4, flex: 1 }}>
              {SPEEDS.map(s => (
                <button
                  key={s}
                  onClick={() => setRate(s)}
                  style={{
                    flex: 1, padding: '6px 4px', borderRadius: 8,
                    border: rate === s ? '2px solid var(--mc-primary-500)' : '1px solid var(--mc-border-default)',
                    background: rate === s ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
                    color: rate === s ? '#fff' : 'var(--mc-text-secondary)',
                    fontSize: '0.75rem', fontWeight: rate === s ? 700 : 400,
                    cursor: 'pointer', minHeight: 36,
                  }}
                >
                  {s}×
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* MAIN CONTENT AREA */}
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {/* COVER ART + CHAPTER INFO — centered, prominent */}
        <div style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px 20px',
          minHeight: 0,
        }}>
          {/* Cover */}
          <div style={{
            width: 'min(70vw, 280px)',
            aspectRatio: '2/3',
            borderRadius: 12,
            overflow: 'hidden',
            background: 'var(--mc-bg-tertiary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
            marginBottom: 16,
          }}>
            {book.cover
              ? <img src={book.cover} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
              : <BookOpen size={48} color="var(--mc-text-tertiary)" />}
          </div>

          {/* Chapter title */}
          <div style={{
            fontSize: '0.9375rem', fontWeight: 600, color: 'var(--mc-text-primary)',
            textAlign: 'center', marginBottom: 4,
            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
            maxWidth: '90%',
          }}>
            {curChapter?.title || '—'}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--mc-text-tertiary)' }}>
            Chapter {curChNum >= 0 ? curChNum + 1 : '?'} of {book.chapterCount}
          </div>
        </div>

        {/* PROGRESS BAR */}
        <div style={{ padding: '0 20px' }}>
          <div style={{
            height: 4, borderRadius: 2, background: 'var(--mc-bg-tertiary)',
            overflow: 'hidden', marginBottom: 4,
          }}>
            <div style={{
              height: '100%',
              width: `${segProgress * 100}%`,
              background: 'var(--mc-primary-500)',
              borderRadius: 2,
              transition: 'width 0.3s ease',
            }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.6875rem', color: 'var(--mc-text-tertiary)' }}>
            <span>Seg {segIdx + 1}/{segments.length}</span>
            <span>{Math.round(segProgress * 100)}%</span>
          </div>
        </div>

        {/* TRANSPORT CONTROLS */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 16,
          padding: '16px 20px 20px',
        }}>
          {/* Prev chapter */}
          <button onClick={prevChapter} style={transportBtn}>
            <SkipBack size={22} />
          </button>

          {/* Rewind 15s (skip back a few segments) */}
          <button
            onClick={() => {
              const newIdx = Math.max(0, segIdx - Math.max(1, Math.round(segments.length * 0.05)));
              setSegIdx(newIdx);
              if (!playing) setPlaying(true);
            }}
            style={{ ...transportBtn, width: 44, height: 44 }}
            title="Rewind"
          >
            <RotateCcw size={18} />
          </button>

          {/* PLAY/PAUSE — large, prominent */}
          <button
            onClick={togglePlay}
            style={{
              width: 64, height: 64, borderRadius: '50%',
              border: 'none',
              background: 'var(--mc-primary-600)',
              color: '#fff',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: 'pointer',
              boxShadow: '0 4px 16px rgba(59,130,246,0.4)',
              transition: 'transform 0.15s ease',
            }}
          >
            {loadingChapter ? (
              <Loader2 className="animate-spin" size={28} />
            ) : playing ? (
              <Pause size={28} />
            ) : (
              <Play size={28} style={{ marginLeft: 3 }} />
            )}
          </button>

          {/* Fast-forward 30s */}
          <button
            onClick={() => {
              const newIdx = Math.min(segments.length - 1, segIdx + Math.max(1, Math.round(segments.length * 0.05)));
              setSegIdx(newIdx);
              if (!playing) setPlaying(true);
            }}
            style={{ ...transportBtn, width: 44, height: 44 }}
            title="Forward"
          >
            <RotateCw size={18} />
          </button>

          {/* Next chapter */}
          <button onClick={nextChapter} style={transportBtn}>
            <SkipForward size={22} />
          </button>
          <CastButton />
        </div>

        {/* CHAPTER LIST TOGGLE + SEGMENT LIST */}
        <div style={{
          flex: 1,
          overflow: 'hidden',
          display: 'flex', flexDirection: 'column',
          minHeight: 0,
          borderTop: '1px solid var(--mc-border-default)',
        }}>
          {/* Toggle: Chapters vs Segments */}
          <div style={{
            display: 'flex', gap: 4, padding: '8px 12px',
            flexShrink: 0,
          }}>
            <button
              onClick={() => setShowChapters(false)}
              style={{
                flex: 1, padding: '8px', borderRadius: 8,
                border: 'none',
                background: !showChapters ? 'var(--mc-bg-tertiary)' : 'transparent',
                color: !showChapters ? 'var(--mc-text-primary)' : 'var(--mc-text-tertiary)',
                fontSize: '0.8125rem', fontWeight: !showChapters ? 600 : 400,
                cursor: 'pointer', minHeight: 36,
              }}
            >
              Now Playing
            </button>
            <button
              onClick={() => setShowChapters(true)}
              style={{
                flex: 1, padding: '8px', borderRadius: 8,
                border: 'none',
                background: showChapters ? 'var(--mc-bg-tertiary)' : 'transparent',
                color: showChapters ? 'var(--mc-text-primary)' : 'var(--mc-text-tertiary)',
                fontSize: '0.8125rem', fontWeight: showChapters ? 600 : 400,
                cursor: 'pointer', minHeight: 36,
              }}
            >
              <List size={14} style={{ marginRight: 4, display: 'inline', verticalAlign: 'middle' }} />
              Chapters
            </button>
          </div>

          {/* Content */}
          <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
            {showChapters ? (
              /* CHAPTER LIST */
              <div style={{ padding: '0 12px 12px' }}>
                {book.chapters
                  .filter((ch) => {
                    const t = (ch.title || '').trim().toLowerCase();
                    return !/^(copyright|title page|dedication|epigraph|contents|table of contents|about the|acknowledg|also by|cover|map|colophon|one more!)/.test(t);
                  })
                  .map((ch, displayIdx) => {
                  const isCurrent = ch.idx === chapterIdx;
                  return (
                    <button
                      key={ch.idx}
                      onClick={() => { setShowChapters(false); loadChapter(ch.idx, true, 0); }}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 10,
                        width: '100%', padding: '12px 10px', borderRadius: 8,
                        border: 'none',
                        background: isCurrent ? 'var(--mc-primary-600)' : 'transparent',
                        color: isCurrent ? '#fff' : 'var(--mc-text-secondary)',
                        cursor: 'pointer', textAlign: 'left',
                        fontSize: '0.8125rem', minHeight: 44,
                      }}
                    >
                      <span style={{
                        width: 28, height: 28, borderRadius: '50%',
                        background: isCurrent ? 'rgba(255,255,255,0.2)' : 'var(--mc-bg-tertiary)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        fontSize: '0.75rem', fontWeight: 600, flexShrink: 0,
                      }}>
                        {isCurrent ? <Play size={14} /> : displayIdx + 1}
                      </span>
                      <span style={{ flex: 1, lineHeight: 1.3 }}>
                        {ch.title}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              /* SEGMENT LIST — current chapter text
                 Scrollable container so the auto-scroll effect can
                 center the active segment without touching the modal
                 scroll position. flex:1 + minHeight:0 lets the flex
                 parent allocate the remaining vertical space below
                 the transport controls; overflowY:auto makes it
                 scrollable independently of the modal. */
              <div ref={segListRef} style={{
                padding: '0 12px 12px',
                flex: 1,
                minHeight: 0,
                overflowY: 'auto',
              }}>
                {loadingChapter ? (
                  <div style={{ display: 'flex', justifyContent: 'center', padding: '2rem' }}>
                    <Loader2 className="animate-spin" size={24} />
                  </div>
                ) : segments.length === 0 ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--mc-text-tertiary)', fontSize: '0.875rem' }}>
                    No readable text in this chapter.
                  </div>
                ) : (
                  segments.map((seg, i) => {
                    const isActive = i === segIdx;
                    const isPast = i < segIdx;
                    return (
                      <button
                        key={i}
                        data-active={isActive ? '1' : '0'}
                        onClick={() => { setSegIdx(i); setPlaying(true); }}
                        style={{
                          display: 'block', width: '100%', textAlign: 'left',
                          padding: '10px 12px', marginBottom: 6, borderRadius: 8,
                          border: 'none',
                          background: isActive ? 'var(--mc-primary-600)' : 'var(--mc-bg-secondary)',
                          color: isActive ? '#fff' : isPast ? 'var(--mc-text-tertiary)' : 'var(--mc-text-secondary)',
                          cursor: 'pointer', fontSize: '0.8125rem',
                          lineHeight: 1.5, opacity: isPast ? 0.6 : 1,
                          minHeight: 44,
                        }}
                      >
                        {seg}
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================
// SHARED STYLES
// ============================================

const mobileSelect: React.CSSProperties = {
  flex: 1,
  padding: '8px 10px',
  borderRadius: 8,
  background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-primary)',
  border: '1px solid var(--mc-border-default)',
  fontSize: '0.8125rem',
  minHeight: 40,
};

const transportBtn: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 48,
  height: 48,
  borderRadius: '50%',
  border: 'none',
  background: 'transparent',
  color: 'var(--mc-text-primary)',
  cursor: 'pointer',
};
