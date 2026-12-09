'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Search, Play, Pause, SkipBack, SkipForward, ChevronLeft,
  ChevronRight, BookOpen, Book, Loader2, Mic2, List, X, Filter, Calendar, Tag, Files, ChevronDown,
  Bookmark as BookmarkIcon, BookmarkPlus, Trash2, Pencil, Image,
  ListPlus, ListX,
} from 'lucide-react';
import Duplicates from './Duplicates';
import PanelStage from './PanelStage';
import PanelPrecomputeButton from './PanelPrecomputeButton';
import CastButton from './CastButton';
import { useAudioPlayer, type Bookmark } from './AudioPlayerContext';

// ---- types ----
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

// "Added" presets: each value is a sentinel for the indexed_at lower bound.
const ADDED_PRESETS: { label: string; value: string }[] = [
  { label: 'All time', value: 'all' },
  { label: 'Last 7 days', value: '-7d' },
  { label: 'Last 30 days', value: '-30d' },
  { label: 'Last 90 days', value: '-90d' },
  { label: 'Last year', value: '-365d' },
];

// "Published" presets compare against the leading 4-char year prefix of pubdate.
const PUB_PRESETS: { label: string; from: string; to: string }[] = [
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

const card: React.CSSProperties = {
  background: 'var(--mc-bg-secondary)',
  border: '1px solid var(--mc-border-subtle)',
  borderRadius: 'var(--mc-radius-lg)',
};

export default function Audiobooks() {
  const { openBookId, setOpenBookId, loadBook } = useAudioPlayer();
  const [sub, setSub] = useState<'library' | 'duplicates'>('library');

  // ---- library ----
  const [query, setQuery] = useState('');
  const [selectedGenres, setSelectedGenres] = useState<string[]>([]);
  const [addedPreset, setAddedPreset] = useState<string>('all');
  const [pubPreset, setPubPreset] = useState<number>(0);
  const [hideDupes, setHideDupes] = useState(true);
  const [sort, setSort] = useState<'author' | 'added' | 'title' | 'file_date'>('added');
  const [listing, setListing] = useState<Listing | null>(null);
  const [page, setPage] = useState(1);
  const [loadingList, setLoadingList] = useState(false);
  const [continueItems, setContinueItems] = useState<ContinueItem[]>([]);
  const [readNextItems, setReadNextItems] = useState<ReadNextItem[]>([]);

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
    setSelectedGenres([]);
    setAddedPreset('all');
    setPubPreset(0);
  }, []);
  const toggleGenre = useCallback((g: string) => {
    setSelectedGenres((cur) =>
      cur.includes(g) ? cur.filter((x) => x !== g) : [...cur, g]);
  }, []);

  const handleOpen = useCallback((id: number) => {
    setOpenBookId(id);
    loadBook(id);
  }, [setOpenBookId, loadBook]);

  const handleRemoveContinue = useCallback(async (id: number) => {
    try {
      await fetch(`/api/books/${id}/progress`, { method: 'DELETE' });
      setContinueItems((cur) => cur.filter((b) => b.id !== id));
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
      setReadNextItems((cur) => cur.filter((b) => b.id !== id));
    } catch { /* ignore */ }
  }, []);

  if (openBookId !== null) {
    return <Reader bookId={openBookId} onBack={() => setOpenBookId(null)} />;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
        <button onClick={() => setSub('library')}
          style={subTabBtn(sub === 'library')}>
          <BookOpen size={14} /> Library
        </button>
        <button onClick={() => setSub('duplicates')}
          style={subTabBtn(sub === 'duplicates')}>
          <Files size={14} /> Duplicates
        </button>
      </div>
      {sub === 'duplicates' ? <Duplicates /> : (
        <Library
          query={query} setQuery={setQuery}
          listing={listing} loading={loadingList}
          page={page} setPage={setPage}
          continueItems={continueItems}
          onRemoveContinue={handleRemoveContinue}
          readNextItems={readNextItems}
          onAddReadNext={handleAddReadNext}
          onRemoveReadNext={handleRemoveReadNext}
          selectedGenres={selectedGenres} onToggleGenre={toggleGenre}
          addedPreset={addedPreset} setAddedPreset={setAddedPreset}
          pubPreset={pubPreset} setPubPreset={setPubPreset}
          hideDupes={hideDupes} setHideDupes={setHideDupes}
          sort={sort} setSort={setSort}
          filtersActive={filtersActive} onClearFilters={clearFilters}
          onOpen={handleOpen}
        />
      )}
    </div>
  );
}

const subTabBtn = (on: boolean): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 4,
  padding: '0.4rem 0.85rem', borderRadius: 'var(--mc-radius-md)',
  border: '1px solid ' + (on ? 'var(--mc-primary-500)' : 'var(--mc-border-default)'),
  background: on ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
  color: on ? '#fff' : 'var(--mc-text-secondary)',
  cursor: 'pointer', fontSize: 'var(--mc-text-sm)', fontWeight: on ? 600 : 500,
});

// ============================ Library ============================
function Library({
  query, setQuery, listing, loading, page, setPage, continueItems, onOpen,
  onRemoveContinue,
  readNextItems, onAddReadNext, onRemoveReadNext,
  selectedGenres, onToggleGenre,
  addedPreset, setAddedPreset, pubPreset, setPubPreset,
  hideDupes, setHideDupes,
  sort, setSort,
  filtersActive, onClearFilters,
}: {
  query: string; setQuery: (s: string) => void;
  listing: Listing | null; loading: boolean;
  page: number; setPage: (n: number) => void;
  continueItems: ContinueItem[];
  onRemoveContinue: (id: number) => void;
  readNextItems: ReadNextItem[];
  onAddReadNext: (id: number) => void;
  onRemoveReadNext: (id: number) => void;
  selectedGenres: string[]; onToggleGenre: (g: string) => void;
  addedPreset: string; setAddedPreset: (v: string) => void;
  pubPreset: number; setPubPreset: (n: number) => void;
  hideDupes: boolean; setHideDupes: (v: boolean) => void;
  sort: 'author' | 'added' | 'title' | 'file_date'; setSort: (v: 'author' | 'added' | 'title' | 'file_date') => void;
  filtersActive: boolean; onClearFilters: () => void;
  onOpen: (id: number) => void;
}) {
  const showContinue = !query.trim() && !filtersActive && continueItems.length > 0;
  const showReadNext = !query.trim() && !filtersActive && readNextItems.length > 0;
  const readNextIds = useMemo(() => new Set(readNextItems.map((b) => b.id)), [readNextItems]);
  const totalPages = listing ? Math.max(1, Math.ceil(listing.total / listing.pageSize)) : 1;

  // Right-click context menu on library cards: add/remove "To read next".
  const [menu, setMenu] = useState<{ x: number; y: number; book: BookListItem } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    // Close on outside interaction only — checked via ref.contains, NOT
    // stopPropagation: React delegates events at document in the App Router,
    // so a same-node document listener still fires and would unmount the menu
    // on mousedown, before the button's click can complete.
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const closeScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('mousedown', close);
    document.addEventListener('scroll', closeScroll, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('scroll', closeScroll, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);
  const openMenu = useCallback((e: React.MouseEvent, book: BookListItem) => {
    e.preventDefault();
    // Keep the menu on-screen near the right/bottom edges.
    const x = Math.min(e.clientX, window.innerWidth - 240);
    const y = Math.min(e.clientY, window.innerHeight - 120);
    setMenu({ x, y, book });
  }, []);

  const facetGenres = listing?.facets.genres ?? [];
  const visibleGenres = useMemo(() => {
    const fromFacet = facetGenres.map((f) => f.name);
    const extras = selectedGenres.filter((g) => !fromFacet.includes(g));
    return fromFacet.concat(extras);
  }, [facetGenres, selectedGenres]);
  const facetCountByName = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of facetGenres) m.set(f.name, f.count);
    return m;
  }, [facetGenres]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        <BookOpen size={22} />
        <h2 style={{ margin: 0, fontSize: 'var(--mc-text-xl)', color: 'var(--mc-text-primary)' }}>AuDDiobooks</h2>
        <span style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-sm)' }}>
          {listing ? `${listing.total.toLocaleString()} books` : ''}
        </span>
        <a
          href="/panels/gallery.html"
          target="_blank"
          rel="noopener noreferrer"
          title="AI comic-panel preview"
          style={{
            marginLeft: 'auto',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '0.4rem',
            padding: '0.4rem 0.75rem',
            borderRadius: 'var(--mc-radius-md)',
            background: 'var(--mc-bg-tertiary)',
            color: 'var(--mc-text-primary)',
            fontSize: 'var(--mc-text-sm)',
            fontWeight: 600,
            textDecoration: 'none',
            border: '1px solid var(--mc-border-default)',
            cursor: 'pointer',
          }}
        >
          <span>🎨 Comic Panels</span>
        </a>
        {process.env.NEXT_PUBLIC_BOOKBOT_URL && (
          <a
            href={process.env.NEXT_PUBLIC_BOOKBOT_URL}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.4rem',
              padding: '0.4rem 0.75rem',
              borderRadius: 'var(--mc-radius-md)',
              background: 'var(--mc-primary-600)',
              color: '#fff',
              fontSize: 'var(--mc-text-sm)',
              fontWeight: 600,
              textDecoration: 'none',
              border: '1px solid var(--mc-primary-500)',
              cursor: 'pointer',
            }}
          >
            <span>🔗 Open BookBot</span>
          </a>
        )}
        <div style={{ position: 'relative', minWidth: 260 }}>
          <Search size={16} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--mc-text-tertiary)' }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search title, author, series…"
            style={{
              width: '100%', padding: '0.55rem 0.75rem 0.55rem 2rem',
              background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
              border: '1px solid var(--mc-border-default)', borderRadius: 'var(--mc-radius-md)',
              outline: 'none', fontSize: 'var(--mc-text-sm)',
            }}
          />
        </div>
      </div>

      {/* Filter bar: dropdowns for genre, added, published, sort */}
      <div style={{ ...card, padding: '0.65rem 0.75rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
          <GenreDropdown
            options={visibleGenres}
            selected={selectedGenres}
            onToggle={onToggleGenre}
            facetCountByName={facetCountByName}
          />

          <label style={filterLabel}>
            <Calendar size={12} /> Added
            <select value={addedPreset} onChange={(e) => setAddedPreset(e.target.value)} style={filterSelect}>
              {ADDED_PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </label>

          <label style={filterLabel}>
            <Filter size={12} /> Published
            <select value={String(pubPreset)} onChange={(e) => setPubPreset(parseInt(e.target.value, 10))} style={filterSelect}>
              {PUB_PRESETS.map((p, i) => <option key={i} value={String(i)}>{p.label}</option>)}
            </select>
          </label>

          <label style={filterLabel}>
            <List size={12} /> Sort
            <select value={sort} onChange={(e) => setSort(e.target.value as 'author' | 'added' | 'title' | 'file_date')} style={filterSelect}>
              <option value="author">Author</option>
              <option value="added">Recently Added</option>
              <option value="title">Title</option>
              <option value="file_date">File Date</option>
            </select>
          </label>

          {filtersActive && (
            <button onClick={onClearFilters} style={clearBtn}>
              <X size={12} /> Clear
            </button>
          )}

          <div style={{ flex: 1 }} />

          <button onClick={() => setHideDupes(!hideDupes)} style={{
            display: 'inline-flex', alignItems: 'center', gap: 4,
            padding: '0.3rem 0.7rem', borderRadius: 999,
            fontSize: 'var(--mc-text-xs)', cursor: 'pointer',
            border: '1px solid ' + (hideDupes ? 'var(--mc-primary-500)' : 'var(--mc-border-default)'),
            background: hideDupes ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
            color: hideDupes ? '#fff' : 'var(--mc-text-secondary)',
            fontWeight: hideDupes ? 600 : 500,
          }}>
            <Files size={12} /> {hideDupes ? 'Duplicates hidden' : 'Showing all copies'}
          </button>
        </div>
      </div>

      {showContinue && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Play size={16} color="var(--mc-text-secondary)" />
            <h3 style={{ margin: 0, fontSize: 'var(--mc-text-base)', color: 'var(--mc-text-secondary)', fontWeight: 600 }}>Continue reading</h3>
          </div>
          <div style={{ display: 'flex', gap: '0.85rem', overflowX: 'auto', paddingBottom: '0.5rem' }}>
            {continueItems.map((b) => (
              <div key={b.id} style={{ position: 'relative', width: 120, flexShrink: 0 }}>
                <button
                  onClick={() => onOpen(b.id)}
                  onContextMenu={(e) => openMenu(e, b)}
                  title={`${b.title} — ch. ${b.chapter_idx + 1}`}
                  style={{ ...card, padding: 0, overflow: 'hidden', cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column', width: '100%' }}
                >
                  <div style={{ aspectRatio: '2/3', background: 'var(--mc-bg-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {b.cover
                      ? <img src={b.cover} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      : <BookOpen size={24} color="var(--mc-text-tertiary)" />}
                  </div>
                  <div style={{ padding: '0.4rem 0.5rem' }}>
                    <div style={{ fontSize: 'var(--mc-text-xs)', color: 'var(--mc-text-primary)', fontWeight: 600, lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{b.title}</div>
                    <div style={{ fontSize: '0.65rem', color: 'var(--mc-text-tertiary)', marginTop: 2 }}>Chapter {b.chapter_idx + 1}</div>
                    {b.series && (
                      <div style={{ fontSize: '0.6rem', color: 'var(--mc-accent-400, #fbbf24)', marginTop: 1, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        📚 {b.series}{b.series !== 'Stand-Alone' && b.series_index != null ? ` #${b.series_index}` : ''}
                      </div>
                    )}
                    {b.listening_time_secs != null && b.listening_time_secs > 0 && (
                      <div style={{ fontSize: '0.6rem', color: 'var(--mc-accent-400)', marginTop: 1 }}>🎧 {formatListeningTime(b.listening_time_secs)}</div>
                    )}
                  </div>
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); onRemoveContinue(b.id); }}
                  title="Remove from Continue reading"
                  style={{
                    position: 'absolute', top: 4, right: 4, width: 22, height: 22,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    borderRadius: '50%', border: 'none',
                    background: 'rgba(0,0,0,0.55)', color: '#fff',
                    cursor: 'pointer', fontSize: 12, lineHeight: 1,
                    opacity: 0.7, zIndex: 2,
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.opacity = '1')}
                  onMouseLeave={(e) => (e.currentTarget.style.opacity = '0.7')}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {showReadNext && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <ListPlus size={16} color="var(--mc-text-secondary)" />
            <h3 style={{ margin: 0, fontSize: 'var(--mc-text-base)', color: 'var(--mc-text-secondary)', fontWeight: 600 }}>To read next</h3>
            <span style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)' }}>
              right-click any book to add
            </span>
          </div>
          <div style={{ display: 'flex', gap: '0.85rem', overflowX: 'auto', paddingBottom: '0.5rem' }}>
            {readNextItems.map((b) => (
              <div key={b.id} style={{ position: 'relative', width: 120, flexShrink: 0 }}>
                <button
                  onClick={() => onOpen(b.id)}
                  onContextMenu={(e) => openMenu(e, b)}
                  title={b.title}
                  style={{ ...card, padding: 0, overflow: 'hidden', cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column', width: '100%' }}
                >
                  <div style={{ aspectRatio: '2/3', background: 'var(--mc-bg-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {b.cover
                      ? <img src={b.cover} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      : <BookOpen size={24} color="var(--mc-text-tertiary)" />}
                  </div>
                  <div style={{ padding: '0.4rem 0.5rem' }}>
                    <div style={{ fontSize: 'var(--mc-text-xs)', color: 'var(--mc-text-primary)', fontWeight: 600, lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{b.title}</div>
                    <div style={{ fontSize: '0.65rem', color: 'var(--mc-text-tertiary)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{b.author || 'Unknown'}</div>
                    {b.series && (
                      <div style={{ fontSize: '0.6rem', color: 'var(--mc-accent-400, #fbbf24)', marginTop: 1, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        📚 {b.series}{b.series !== 'Stand-Alone' && b.series_index != null ? ` #${b.series_index}` : ''}
                      </div>
                    )}
                  </div>
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); onRemoveReadNext(b.id); }}
                  title="Remove from To read next"
                  style={{
                    position: 'absolute', top: 4, right: 4, width: 22, height: 22,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    borderRadius: '50%', border: 'none',
                    background: 'rgba(0,0,0,0.55)', color: '#fff',
                    cursor: 'pointer', fontSize: 12, lineHeight: 1,
                    opacity: 0.7, zIndex: 2,
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.opacity = '1')}
                  onMouseLeave={(e) => (e.currentTarget.style.opacity = '0.7')}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {loading && !listing && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
          <Loader2 className="animate-spin" size={28} />
        </div>
      )}

      <div style={{
        display: 'grid', gap: '1rem',
        gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
      }}>
        {listing?.books.map((b) => (
          <button
            key={b.id}
            onClick={() => onOpen(b.id)}
            onContextMenu={(e) => openMenu(e, b)}
            style={{ ...card, padding: 0, overflow: 'hidden', cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column', position: 'relative' }}
          >
            <div style={{ aspectRatio: '2/3', background: 'var(--mc-bg-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {b.cover
                ? <img src={b.cover} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                : <BookOpen size={28} color="var(--mc-text-tertiary)" />}
            </div>
            <div style={{ padding: '0.5rem 0.6rem' }}>
              <div style={{ fontSize: 'var(--mc-text-sm)', color: 'var(--mc-text-primary)', fontWeight: 600, lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{b.title}</div>
              <div style={{ fontSize: 'var(--mc-text-xs)', color: 'var(--mc-text-tertiary)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{b.author || 'Unknown'}</div>
              {b.series && (
                <div style={{
                  fontSize: '0.65rem', marginTop: 3, fontWeight: 600,
                  color: 'var(--mc-accent-400, #fbbf24)',
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }} title={`${b.series}${b.series_index != null ? ` #${b.series_index}` : ''}`}>
                  📚 {b.series}{b.series !== 'Stand-Alone' && b.series_index != null ? ` #${b.series_index}` : ''}
                </div>
              )}
              {b.pubdate && (
                <div style={{ fontSize: '0.65rem', color: 'var(--mc-text-tertiary)', marginTop: 2 }}>
                  {b.pubdate.slice(0, 4)}
                </div>
              )}
              {b.listening_time_secs != null && b.listening_time_secs > 0 && (
                <div style={{ fontSize: '0.65rem', color: 'var(--mc-accent-400)', marginTop: 2, fontWeight: 600 }}>
                  🎧 {formatListeningTime(b.listening_time_secs)}
                </div>
              )}
            </div>
          </button>
        ))}
      </div>

      {listing && !loading && listing.total === 0 && (
        <div style={{ ...card, padding: '2rem', textAlign: 'center', color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-sm)' }}>
          No books match the current filters.
        </div>
      )}

      {listing && listing.total > listing.pageSize && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '1rem', padding: '0.5rem' }}>
          <button onClick={() => setPage(Math.max(1, page - 1))} disabled={page <= 1} style={pagerBtn(page <= 1)}>
            <ChevronLeft size={16} /> Prev
          </button>
          <span style={{ color: 'var(--mc-text-secondary)', fontSize: 'var(--mc-text-sm)' }}>Page {page} / {totalPages}</span>
          <button onClick={() => setPage(Math.min(totalPages, page + 1))} disabled={page >= totalPages} style={pagerBtn(page >= totalPages)}>
            Next <ChevronRight size={16} />
          </button>
        </div>
      )}

      {/* Card context menu */}
      {menu && (
        <div
          ref={menuRef}
          style={{
            ...card,
            position: 'fixed', left: menu.x, top: menu.y, zIndex: 1000,
            minWidth: 220, padding: '0.3rem',
            boxShadow: '0 8px 32px rgba(0,0,0,0.35)',
            background: 'var(--mc-bg-elevated, var(--mc-bg-secondary))',
          }}
        >
          <div style={{
            padding: '0.35rem 0.6rem', fontSize: 'var(--mc-text-xs)',
            color: 'var(--mc-text-tertiary)', fontWeight: 600,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 260,
          }}>
            {menu.book.title}
          </div>
          <button
            onClick={() => { onOpen(menu.book.id); setMenu(null); }}
            style={menuItemStyle}
          >
            <BookOpen size={14} /> Open
          </button>
          {readNextIds.has(menu.book.id) ? (
            <button
              onClick={() => { onRemoveReadNext(menu.book.id); setMenu(null); }}
              style={menuItemStyle}
            >
              <ListX size={14} /> Remove from To read next
            </button>
          ) : (
            <button
              onClick={() => { onAddReadNext(menu.book.id); setMenu(null); }}
              style={menuItemStyle}
            >
              <ListPlus size={14} /> Add to To read next
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const menuItemStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 8, width: '100%',
  padding: '0.45rem 0.6rem', borderRadius: 'var(--mc-radius-sm)',
  border: 'none', background: 'transparent', textAlign: 'left',
  color: 'var(--mc-text-primary)', cursor: 'pointer', fontSize: 'var(--mc-text-sm)',
};

function GenreDropdown({
  options, selected, onToggle, facetCountByName,
}: {
  options: string[];
  selected: string[];
  onToggle: (g: string) => void;
  facetCountByName: Map<string, number>;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const label = selected.length === 0 ? 'All genres'
    : selected.length === 1 ? selected[0]
    : `${selected.length} genres`;

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button onClick={() => setOpen(!open)} style={dropBtn}>
        <Tag size={12} /> {label} <ChevronDown size={12} />
      </button>
      {open && (
        <div style={{
          ...card,
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 50,
          minWidth: 240, maxHeight: 320, overflowY: 'auto', padding: '0.35rem',
        }}>
          {options.length === 0 && (
            <div style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)', padding: '0.4rem' }}>
              No genre metadata in the library yet.
            </div>
          )}
          {options.map((g) => {
            const on = selected.includes(g);
            const count = facetCountByName.get(g);
            return (
              <label key={g} style={{
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '0.35rem 0.5rem', borderRadius: 'var(--mc-radius-sm)',
                cursor: 'pointer', background: on ? 'var(--mc-bg-tertiary)' : 'transparent',
              }}>
                <input type="checkbox" checked={on} onChange={() => onToggle(g)} style={{ cursor: 'pointer' }} />
                <span style={{ flex: 1, fontSize: 'var(--mc-text-sm)', color: 'var(--mc-text-primary)' }}>{g}</span>
                {count != null && <span style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)' }}>{count}</span>}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

const filterLabel: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6,
  color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)',
  fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em',
};

const clearBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4,
  padding: '0.3rem 0.65rem', borderRadius: 'var(--mc-radius-md)',
  border: '1px solid var(--mc-border-default)', background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-secondary)', cursor: 'pointer', fontSize: 'var(--mc-text-xs)',
};

const filterSelect: React.CSSProperties = {
  background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-primary)',
  border: '1px solid var(--mc-border-default)',
  borderRadius: 'var(--mc-radius-md)',
  padding: '0.35rem 0.55rem',
  fontSize: 'var(--mc-text-sm)',
  cursor: 'pointer',
  textTransform: 'none',
  letterSpacing: 'normal',
  fontWeight: 500,
};

const dropBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6,
  background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
  border: '1px solid var(--mc-border-default)', borderRadius: 'var(--mc-radius-md)',
  padding: '0.35rem 0.65rem', fontSize: 'var(--mc-text-sm)', cursor: 'pointer',
  fontWeight: 500,
};

function pagerBtn(disabled: boolean): React.CSSProperties {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 4,
    padding: '0.45rem 0.8rem', borderRadius: 'var(--mc-radius-md)',
    border: '1px solid var(--mc-border-default)', background: 'var(--mc-bg-tertiary)',
    color: 'var(--mc-text-primary)', cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.4 : 1, fontSize: 'var(--mc-text-sm)',
  };
}

function formatListeningTime(secs: number | null | undefined): string {
  if (secs == null || secs <= 0) return '';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

// ============================ Reader / Player ============================
function Reader({ bookId, onBack }: { bookId: number; onBack: () => void }) {
  const ap = useAudioPlayer();
  const {
    book, voices, voice, rate, chapterIdx, segments, segIdx,
    playing, loadingChapter,
    setVoice, setRate, setPlaying, setSegIdx, togglePlay, prevChapter, nextChapter,
    loadChapter, addBookmark,
  } = ap;

  // listen-mode local state
  const [showToc, setShowToc] = useState(false);
  const segRef = useRef<HTMLDivElement | null>(null);
  const [showPanels, setShowPanels] = useState(true);

  // ---- bookmarks (manual, many-per-book) ----
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [showBookmarks, setShowBookmarks] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  // First segment index on each read-mode page, so a bookmark dropped while
  // reading records where the page actually starts (segIdx isn't advanced by
  // page turns). Filled by the pagination effect below.
  const [pageFirstSeg, setPageFirstSeg] = useState<number[]>([]);

  const chapterTitle = useCallback(
    (ci: number) => book?.chapters[ci]?.title || `Chapter ${ci + 1}`,
    [book],
  );

  useEffect(() => {
    let alive = true;
    fetch(`/api/books/${bookId}/bookmarks`)
      .then((r) => r.json())
      .then((d) => { if (alive) setBookmarks(d.bookmarks || []); })
      .catch(() => { /* ignore */ });
    return () => { alive = false; };
  }, [bookId]);

  // read-mode local state
  const [mode, setMode] = useState<'listen' | 'read' | 'book'>('listen');
  // Sync URL hash for AudioMiniPlayer to know when to hide itself (same
  // hash for Read and Book — both are full-viewport reading views).
  useEffect(() => {
    if (mode !== 'listen') {
      window.location.hash = 'read';
    } else if (window.location.hash === '#read') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, [mode]);
  const [fontSize, setFontSize] = useState(16);
  const [showReadBar, setShowReadBar] = useState(true);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [readerTheme, setReaderTheme] = useState<'dark' | 'sepia' | 'light'>('dark');
  const [readPage, setReadPage] = useState(0);
  const [readTotalPages, setReadTotalPages] = useState(1);
  // When turning back a page across a chapter boundary, land on the PREVIOUS
  // chapter's last page (not its first). Set before prevChapter(); consumed by
  // the pagination effect once the new chapter's pages are measured.
  const pendingReadJump = useRef<null | 'last'>(null);
  // Explicit page splitting (see react-ereader-component-patterns skill):
  // measure paragraph heights off-screen and split into discrete pages, then
  // slide with translateX. Do NOT swap this for CSS multi-column + horizontal
  // scroll — scroll width is never an exact multiple of the viewport, so page
  // counts come out fractional and turns land mid-column.
  const [pageContents, setPageContents] = useState<{ left: string[]; right: string[] }[]>([]);
  const measureRef = useRef<HTMLDivElement | null>(null);

  // The real on-screen size of the reading pane, measured from the actual DOM
  // box rather than window.innerWidth. Page width AND the translateX step are
  // both derived from this single source, so they can never drift out of sync.
  // window.innerWidth is wrong here: it includes the scrollbar gutter, and the
  // pane goes fullscreen ~100ms after pagination runs, so the captured value
  // doesn't match what's rendered — and that constant per-page error accumulates
  // every page, which is what made later pages bleed off-center.
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const landscape = viewport.w > viewport.h;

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

  // ---- Book mode: fetch the chapter's real (lightly cleaned) HTML ----
  // Unlike Read mode's paginated plain-text segments, Book mode renders the
  // chapter's actual markup (italics, headings, scene breaks, images) via
  // dangerouslySetInnerHTML — see app/api/books/_lib/epub.ts:chapterHtml().
  const [bookHtml, setBookHtml] = useState('');
  const [bookHtmlLoading, setBookHtmlLoading] = useState(false);
  useEffect(() => {
    if (mode !== 'book') return;
    let alive = true;
    setBookHtmlLoading(true);
    fetch(`/api/books/${bookId}/chapter/${chapterIdx}/html`)
      .then((r) => r.json())
      .then((d) => { if (alive) setBookHtml(d.html || ''); })
      .catch(() => { if (alive) setBookHtml(''); })
      .finally(() => { if (alive) setBookHtmlLoading(false); });
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
    return () => { alive = false; };
  }, [mode, chapterIdx, bookId]);

  // auto-hide read toolbar
  const scheduleHideBar = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (mode !== 'read') return;
    hideTimerRef.current = setTimeout(() => {
      if (!showToc && !showBookmarks) setShowReadBar(false);
    }, 3000);
  }, [mode, showToc, showBookmarks]);

  const revealBar = useCallback(() => {
    setShowReadBar(true);
    scheduleHideBar();
  }, [scheduleHideBar]);

  // reading should be quiet
  useEffect(() => { if (mode !== 'listen') setPlaying(false); }, [mode, setPlaying]);

  // Center the active segment in the text panel's visible viewport.
  // The panel has overflow:auto and we manipulate its scrollTop
  // directly — scoped to the panel ONLY, never touches the window.
  //
  // We use getBoundingClientRect deltas (which are viewport-relative
  // and unaffected by box-sizing or padding quirks) to compute the
  // scroll offset. The active segment's center is positioned at the
  // panel's vertical midpoint.
  useEffect(() => {
    const panel = segRef.current;
    if (!panel) return;
    const el = panel.querySelector('[data-active="1"]') as HTMLElement | null;
    if (!el) return;

    const panelRect = panel.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();

    // Current center of the element relative to the panel's top
    const elementCenterInPanel = (elRect.top - panelRect.top) + elRect.height / 2
                                 + panel.scrollTop;
    // Target: element's center at panel's vertical midpoint
    const desiredScrollTop = elementCenterInPanel - panel.clientHeight / 2;

    // Clamp to valid range (don't try to scroll past 0 or beyond max)
    const maxScroll = panel.scrollHeight - panel.clientHeight;
    const clamped = Math.max(0, Math.min(desiredScrollTop, maxScroll));

    // Only scroll if we're meaningfully off (avoids jitter)
    if (Math.abs(panel.scrollTop - clamped) < 2) return;
    panel.scrollTop = clamped;
  }, [segIdx, mode]);

  // Re-paginate once the web font (Inter, loaded async by next/font) is ready;
  // fallback metrics under-measure and the bottom lines overflow after the swap.
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    let alive = true;
    (document.fonts?.ready ?? Promise.resolve()).then(() => { if (alive) setFontsReady(true); });
    return () => { alive = false; };
  }, []);

  // ---- paged read helpers ----
  // Split segments into explicit pages by measuring paragraph heights off-screen.
  // Re-runs when the text, font size, or orientation changes. segIdx is read for
  // initial resume only (intentionally excluded from deps so changing the active
  // segment doesn't force a full re-paginate).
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
    // 2rem bottom ≈ 64). The progress footer is now an in-flow sibling that takes
    // its own space, so the pane height already excludes it — no extra reserve.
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
      // accumulated margins overfill the page and the last lines get clipped.
      const mb = parseFloat(getComputedStyle(p).marginBottom) || 0;
      const h = p.offsetHeight + mb;

      if (top + h > colH && top > 0) {
        // Remove the paragraph that didn't fit — it goes on the next page/column
        curCol.removeChild(p);

        if (landscape && side === 'left') {
          side = 'right';
          curCol = rightCol!;
          top = 0;
          // Re-add to the right column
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
          // Re-add to the new page's left column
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

    // First segment index landing on each page (segPage inverted), so a
    // read-mode bookmark records the page's true start.
    const firstSeg: number[] = [];
    for (let i = 0; i < segPage.length; i++) {
      if (firstSeg[segPage[i]] === undefined) firstSeg[segPage[i]] = i;
    }
    setPageFirstSeg(firstSeg);

    setPageContents(pages);
    setReadTotalPages(pages.length);
    if (pendingReadJump.current === 'last') {
      // arrived here by turning back across a chapter boundary -> last page
      pendingReadJump.current = null;
      setReadPage(pages.length - 1);
    } else {
      // resume on the page holding the saved segment, else the first page
      setReadPage(segIdx > 0 ? Math.min(pages.length - 1, segPage[segIdx] ?? 0) : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segments, fontSize, viewport, mode, fontsReady]);

  const turnReadPage = useCallback((dir: 'prev' | 'next') => {
    // At a chapter boundary, turning the page flips to the adjacent chapter
    // (rather than dead-ending). New chapter resets to its first page.
    if (dir === 'next') {
      if (readPage < readTotalPages - 1) setReadPage(readPage + 1);
      else { nextChapter(); setReadPage(0); }
    } else {
      if (readPage > 0) setReadPage(readPage - 1);
      else if (chapterIdx > 0) { pendingReadJump.current = 'last'; prevChapter(); }
      else revealBar();
    }
  }, [readPage, readTotalPages, nextChapter, prevChapter, chapterIdx, revealBar]);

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

  // Pages are recalculated by the pagination effect above, which depends on
  // `landscape` (driven by the resize listener) and `fontSize`.

  // fullscreen when reading (Read or Book)
  useEffect(() => {
    if (mode === 'read' || mode === 'book') {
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

  // ---- bookmark actions ----
  const handleAddBookmark = useCallback(async () => {
    // In read mode the live segIdx isn't advanced by page turns, so anchor the
    // bookmark to the first segment of the page currently on screen.
    const seg = mode === 'read' ? (pageFirstSeg[readPage] ?? segIdx) : segIdx;
    const bm = await addBookmark(mode === 'read' ? { seg_idx: seg } : undefined);
    if (bm) {
      setBookmarks((cur) => [...cur, bm].sort(
        (a, b) => a.chapter_idx - b.chapter_idx || a.seg_idx - b.seg_idx || a.id - b.id,
      ));
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1400);
    }
  }, [mode, pageFirstSeg, readPage, segIdx, addBookmark]);

  const jumpToBookmark = useCallback((bm: Bookmark) => {
    setShowBookmarks(false);
    // loadChapter resumes at startSeg; the read-mode pagination effect then lands
    // on the page holding that segment, so this works in both modes.
    loadChapter(bm.chapter_idx, mode === 'listen', bm.seg_idx);
  }, [loadChapter, mode]);

  const handleDeleteBookmark = useCallback(async (bm: Bookmark) => {
    setBookmarks((cur) => cur.filter((b) => b.id !== bm.id));
    try {
      await fetch(`/api/books/${bookId}/bookmarks/${bm.id}`, { method: 'DELETE' });
    } catch { /* ignore */ }
  }, [bookId]);

  const handleRenameBookmark = useCallback(async (bm: Bookmark) => {
    const label = window.prompt('Bookmark label', bm.label || '')?.trim();
    if (label == null) return;
    setBookmarks((cur) => cur.map((b) => (b.id === bm.id ? { ...b, label } : b)));
    try {
      await fetch(`/api/books/${bookId}/bookmarks/${bm.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      });
    } catch { /* ignore */ }
  }, [bookId]);

  if (!book) {
    return <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}><Loader2 className="animate-spin" size={28} /></div>;
  }

  const curChapter = book.chapters.find((ch) => ch.idx === chapterIdx);
  const curChNum = book.chapters.findIndex((ch) => ch.idx === chapterIdx);
  const theme = READER_THEMES[readerTheme];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {/* Top bar: back + mode toggle + theme toggle */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
        <button onClick={onBack} style={{ ...pagerBtn(false), alignSelf: 'flex-start' }}>
          <ChevronLeft size={16} /> Library
        </button>
        <div style={{ flex: 1 }} />
        <ThemeToggle />
        <ModeToggle mode={mode} setMode={(m) => { setMode(m); if (m === 'read' || m === 'book') revealBar(); }} />
      </div>

      {/* cover + meta (shown in both modes) */}
      <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap' }}>
        <div style={{ width: 180, flexShrink: 0 }}>
          <div style={{ ...card, aspectRatio: '2/3', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--mc-bg-tertiary)' }}>
            {book.cover ? <img src={book.cover} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <BookOpen size={40} color="var(--mc-text-tertiary)" />}
          </div>
        </div>
        <div style={{ flex: 1, minWidth: 240 }}>
          <h2 style={{ margin: '0 0 0.25rem', color: 'var(--mc-text-primary)', fontSize: 'var(--mc-text-2xl)' }}>{book.title}</h2>
          <div style={{ color: 'var(--mc-text-secondary)', marginBottom: 6 }}>{book.author || 'Unknown author'}</div>
          {book.series && <div style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-sm)' }}>Series: {book.series}{book.series_index ? ` #${book.series_index}` : ''}</div>}
          {book.chapterError && <div style={{ color: 'var(--mc-error-500)', fontSize: 'var(--mc-text-sm)', marginTop: 6 }}>Could not read EPUB: {book.chapterError}</div>}
          {book.description && (
            <p style={{ color: 'var(--mc-text-secondary)', fontSize: 'var(--mc-text-sm)', lineHeight: 1.5, marginTop: 10, maxHeight: 150, overflow: 'auto' }}>{book.description}</p>
          )}
          {/* Precompute panels button */}
          <PanelPrecomputeButton bookId={book.id} />
        </div>
      </div>

      {/* ========== LISTEN MODE ========== */}
      {mode === 'listen' && (
        <>
          {/* VISUAL PANEL STAGE — shows the current scene's AI panel, crossfading
              as playback advances; renders nothing for books without a plan.
              Toggle with the Image button in the player bar. */}
          {showPanels && (
            <PanelStage bookId={bookId} chapterIdx={chapterIdx} segIdx={segIdx} segments={segments} onSegClick={(i) => { setSegIdx(i); setPlaying(true); }} onImageClick={togglePlay} />
          )}

          {/* PLAYER BAR */}
          <div style={{ ...card, padding: '0.9rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', position: 'sticky', top: 8, zIndex: 5, background: 'var(--mc-bg-elevated)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button onClick={prevChapter} title="Previous chapter" style={iconBtn}><SkipBack size={18} /></button>
              <button onClick={togglePlay} style={{ ...iconBtn, width: 48, height: 48, background: 'var(--mc-primary-600)', color: '#fff', border: 'none' }}>
                {loadingChapter ? <Loader2 className="animate-spin" size={20} /> : playing ? <Pause size={22} /> : <Play size={22} />}
              </button>
              <button onClick={nextChapter} title="Next chapter" style={iconBtn}><SkipForward size={18} /></button>

              <div style={{ flex: 1, minWidth: 160 }}>
                <div style={{ color: 'var(--mc-text-primary)', fontSize: 'var(--mc-text-sm)', fontWeight: 600 }}>
                  {curChapter ? curChapter.title : '—'}
                </div>
                <div style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)' }}>
                  Chapter {curChNum >= 0 ? curChNum + 1 : '?'} / {book.chapterCount} &middot; segment {segments.length ? segIdx + 1 : 0}/{segments.length}
                </div>
              </div>

              <label style={ctrlLabel}><Mic2 size={14} />
                <select value={voice} onChange={(e) => setVoice(e.target.value)} style={select}>
                  {(voices.length ? voices : [voice]).map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </label>
              <label style={ctrlLabel}>Speed
                <select value={rate} onChange={(e) => setRate(parseFloat(e.target.value))} style={select}>
                  {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
                </select>
              </label>
              <button onClick={handleAddBookmark} title="Bookmark this spot"
                style={{ ...iconBtn, ...(savedFlash ? { background: 'var(--mc-primary-600)', color: '#fff', border: 'none' } : {}) }}>
                <BookmarkPlus size={18} />
              </button>
              <button onClick={() => setShowBookmarks((v) => !v)} title="Bookmarks"
                style={{ ...iconBtn, position: 'relative' }}>
                <BookmarkIcon size={18} />
                {bookmarks.length > 0 && (
                  <span style={bookmarkBadge}>{bookmarks.length}</span>
                )}
              </button>
              <button onClick={() => setShowPanels((v) => !v)} title={showPanels ? 'Hide AI panels' : 'Show AI panels'}
                style={{ ...iconBtn, ...(showPanels ? {} : { background: 'var(--mc-bg-tertiary)', opacity: 0.5 }) }}>
                <Image size={18} />
              </button>
              <button onClick={() => setShowToc((v) => !v)} title="Chapters" style={iconBtn}><List size={18} /></button>
              <CastButton />
            </div>
          </div>

          {/* Bookmarks drawer */}
          {showBookmarks && (
            <BookmarksPanel
              bookmarks={bookmarks}
              currentChapter={chapterIdx} currentSeg={segIdx}
              chapterTitle={chapterTitle}
              onJump={jumpToBookmark}
              onRename={handleRenameBookmark}
              onDelete={handleDeleteBookmark}
              onClose={() => setShowBookmarks(false)}
            />
          )}

          {/* TOC drawer */}
          {showToc && (
            <div style={{ ...card, padding: '0.5rem', maxHeight: 300, overflow: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.25rem 0.5rem' }}>
                <strong style={{ color: 'var(--mc-text-primary)', fontSize: 'var(--mc-text-sm)' }}>Chapters</strong>
                <button onClick={() => setShowToc(false)} style={iconBtn}><X size={14} /></button>
              </div>
              {book.chapters.map((ch, displayIdx) => (
                <button key={ch.idx}
                  onClick={() => { setShowToc(false); loadChapter(ch.idx, true, 0); }}
                  style={{ display: 'block', width: '100%', textAlign: 'left', padding: '0.4rem 0.6rem', background: ch.idx === chapterIdx ? 'var(--mc-bg-tertiary)' : 'transparent', border: 'none', color: 'var(--mc-text-secondary)', cursor: 'pointer', borderRadius: 'var(--mc-radius-sm)', fontSize: 'var(--mc-text-sm)' }}>
                  {displayIdx + 1}. {ch.title}
                </button>
              ))}
            </div>
          )}

          {/* reading pane with current-segment highlight
              - Normal flow (not sticky): the panel sits where it falls
                in the page. As the user scrolls the window, the panel
                moves in/out of view naturally.
              - Inner overflow:auto: the auto-scroll effect scrolls the
                panel itself to keep the active segment visible WITHOUT
                moving the window. The user can scroll the window freely
                to look at the image while the text keeps highlighting. */}
          <div ref={segRef} style={{
            ...card,
            padding: '1.25rem 1.5rem',
            lineHeight: 1.7,
            color: 'var(--mc-text-secondary)',
            maxHeight: '50vh',
            overflowY: 'auto',
            fontSize: 'var(--mc-text-base)',
          }}>
            {segments.map((seg, i) => (
              <p key={i} data-active={i === segIdx ? '1' : '0'}
                onClick={() => { setSegIdx(i); setPlaying(true); }}
                style={{
                  margin: '0 0 0.85rem', cursor: 'pointer',
                  background: i === segIdx ? 'var(--mc-primary-500)' : 'transparent',
                  color: i === segIdx ? '#fff' : 'var(--mc-text-secondary)',
                  padding: '0.35rem 0.6rem',
                  borderRadius: 'var(--mc-radius-sm)',
                  opacity: i < segIdx ? 0.55 : 1,
                }}>
                {seg}
              </p>
            ))}
            {!loadingChapter && segments.length === 0 && (
              <div style={{ color: 'var(--mc-text-tertiary)' }}>No readable text in this chapter.</div>
            )}
          </div>
        </>
      )}

      {/* ========== READ / BOOK MODE — full-viewport ereader shell ==========
          Read mode: paginated plain-text flip-view. Book mode: continuous-
          scroll view of the chapter's actual HTML. They share this chrome
          (top/bottom bars, TOC, bookmarks, theme, font size). */}
      {(mode === 'read' || mode === 'book') && (
        <div style={{
          // height: 100dvh (not inset:0) so mobile browser chrome can't clip the bottom.
          position: 'fixed', top: 0, left: 0, right: 0, height: '100dvh', zIndex: 9999,
          background: theme.bg,
          display: 'flex', flexDirection: 'column',
          overflow: 'hidden', userSelect: 'text',
        }}>
          {/* Controls overlay. In Book mode the bar never auto-hides (showReadBar
              stays true), so this wrapper must only grab pointer events while a
              drawer (TOC/bookmarks) is actually open — otherwise its own box
              (position:absolute, inset:0, pointer-events:auto) sits on top of
              the whole viewport and intercepts every click/wheel/scroll before
              they ever reach the scrollable content underneath, even though the
              wrapper's transparent middle child was set to pointer-events:none
              (that only excludes the CHILD from hit-testing — the hit-test then
              falls back to the wrapper's own box, not through to what's behind
              it). The top/bottom bars re-enable pointer-events:auto on
              themselves explicitly below, so they stay clickable regardless of
              this wrapper's value. */}
          <div style={{
            position: 'absolute', inset: 0, zIndex: 10,
            pointerEvents: mode === 'book'
              ? (showBookmarks || showToc ? 'auto' : 'none')
              : (showReadBar || showBookmarks || showToc) ? 'auto' : 'none',
            display: 'flex', flexDirection: 'column',
          }}>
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
              <button onClick={onBack} style={floatBtn(readerTheme)}>
                <ChevronLeft size={16} /> Back
              </button>
              <div style={{ flex: 1, minWidth: 0 }} />
              <span style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {book.title}
              </span>
              <div style={{ flex: 1, minWidth: 0 }} />
              <select
                value={readerTheme}
                onChange={(e) => setReaderTheme(e.target.value as 'dark' | 'sepia' | 'light')}
                style={{ ...filterSelect, background: theme.panel, color: theme.panelText, borderColor: theme.border, fontSize: 12 }}
              >
                <option value="dark">Dark</option>
                <option value="sepia">Sepia</option>
                <option value="light">Light</option>
              </select>
              <ModeToggle mode={mode} setMode={(m) => { setMode(m); }} />
            </div>

            {/* Center tap reveals the bars (Read mode only) */}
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
              <button onClick={prevChapter} title="Previous chapter" style={floatBtn(readerTheme)}><ChevronLeft size={16} /></button>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.2 }}>{curChapter?.title || '—'}</div>
                <div style={{ fontSize: 11, opacity: 0.7 }}>Chapter {curChNum >= 0 ? curChNum + 1 : '?'} / {book.chapterCount}</div>
              </div>
              <button onClick={nextChapter} title="Next chapter" style={floatBtn(readerTheme)}><ChevronRight size={16} /></button>
              <div style={{ width: 1, height: 24, background: theme.border }} />
              <button onClick={() => setFontSize((s) => Math.max(12, s - 1))} title="Smaller" style={floatBtn(readerTheme)}>A−</button>
              <span style={{ fontSize: 11, minWidth: 28, textAlign: 'center', opacity: 0.8 }}>{fontSize}</span>
              <button onClick={() => setFontSize((s) => Math.min(32, s + 1))} title="Larger" style={floatBtn(readerTheme)}>A+</button>
              <div style={{ width: 1, height: 24, background: theme.border }} />
              <button onClick={handleAddBookmark} title="Bookmark this page"
                style={{ ...floatBtn(readerTheme), ...(savedFlash ? { background: 'var(--mc-primary-600)', color: '#fff' } : {}) }}>
                <BookmarkPlus size={16} />
              </button>
              <button onClick={() => { setShowBookmarks((v) => !v); setShowToc(false); }} title="Bookmarks"
                style={{ ...floatBtn(readerTheme), position: 'relative' }}>
                <BookmarkIcon size={16} />
                {bookmarks.length > 0 && <span style={bookmarkBadge}>{bookmarks.length}</span>}
              </button>
              <button onClick={() => { setShowToc((v) => !v); setShowBookmarks(false); }} title="Chapters" style={floatBtn(readerTheme)}><List size={16} /></button>
            </div>

            {/* TOC overlay */}
            {showToc && (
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
                  <button onClick={() => setShowToc(false)} style={{ ...floatBtn(readerTheme), background: 'transparent' }}><X size={14} /></button>
                </div>
                {book.chapters.map((ch, displayIdx) => (
                  <button key={ch.idx}
                    onClick={() => { setShowToc(false); loadChapter(ch.idx, false, 0); }}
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

            {/* Bookmarks overlay (read mode) */}
            {showBookmarks && (
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  position: 'absolute', right: 12, bottom: 88, width: 300, maxHeight: '55vh',
                  overflowY: 'auto', background: theme.panel, color: theme.panelText,
                  border: `1px solid ${theme.border}`, borderRadius: 12, padding: '0.5rem', zIndex: 20,
                  boxShadow: '0 8px 32px rgba(0,0,0,0.25)', backdropFilter: 'blur(10px)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.25rem 0.5rem 0.5rem' }}>
                  <strong style={{ fontSize: 13 }}>Bookmarks</strong>
                  <button onClick={() => setShowBookmarks(false)} style={{ ...floatBtn(readerTheme), background: 'transparent' }}><X size={14} /></button>
                </div>
                {bookmarks.length === 0 && (
                  <div style={{ fontSize: 12, opacity: 0.7, padding: '0.5rem' }}>
                    No bookmarks yet. Tap the bookmark+ button to save this page.
                  </div>
                )}
                {bookmarks.map((bm) => (
                  <div key={bm.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 4, padding: '0.3rem 0.4rem', borderRadius: 8 }}>
                    <button onClick={() => jumpToBookmark(bm)} style={{
                      flex: 1, textAlign: 'left', background: 'transparent', border: 'none',
                      color: theme.panelText, cursor: 'pointer', padding: 0, minWidth: 0,
                    }}>
                      <div style={{ fontSize: 12, fontWeight: 600, lineHeight: 1.25 }}>
                        {bm.label || chapterTitle(bm.chapter_idx)}
                      </div>
                      <div style={{ fontSize: 10.5, opacity: 0.65 }}>{chapterTitle(bm.chapter_idx)}</div>
                      {bm.excerpt && (
                        <div style={{ fontSize: 11, opacity: 0.8, fontStyle: 'italic', marginTop: 2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                          “{bm.excerpt}”
                        </div>
                      )}
                    </button>
                    <button onClick={() => handleRenameBookmark(bm)} title="Rename" style={{ ...floatBtn(readerTheme), background: 'transparent', padding: '0.2rem' }}><Pencil size={12} /></button>
                    <button onClick={() => handleDeleteBookmark(bm)} title="Delete" style={{ ...floatBtn(readerTheme), background: 'transparent', padding: '0.2rem' }}><Trash2 size={12} /></button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {mode === 'read' ? (
            <>
              {/* Single-page renderer: only the CURRENT page is mounted. There is no
                  adjacent page in the DOM, so nothing can bleed in from the side and
                  there is no off-screen track to accidentally pan/drag (the failure
                  seen on tablets). Turning a page swaps the content in place with a
                  short fade — nothing slides, so no transform/measurement can drift. */}
              <style>{`@keyframes mcPageIn { from { opacity: .25 } to { opacity: 1 } }`}</style>
              <div ref={viewportRef} onClick={handleReadTap} style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                {loadingChapter ? (
                  <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
                    <Loader2 className="animate-spin" size={28} />
                  </div>
                ) : segments.length === 0 ? (
                  <div style={{ padding: '2rem 1.5rem', color: theme.muted, fontStyle: 'italic' }}>No readable text in this chapter.</div>
                ) : (() => {
                  const cur = pageContents[Math.min(readPage, pageContents.length - 1)] ?? { left: [], right: [] };
                  return (
                    // key={readPage} remounts on every turn, retriggering the fade.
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
                      {/* Left column (or the only column in portrait) */}
                      <div style={{
                        flex: landscape ? '0 0 calc(50% - 1.25rem)' : 1,
                        overflow: 'hidden',
                        borderRight: landscape ? `1px solid ${theme.border}` : 'none',
                        paddingRight: landscape ? '2.5rem' : 0,
                      }}>
                        {cur.left.map((seg, i) => (
                          <p key={i} style={{ margin: '0 0 0.85rem', textIndent: '1.5em', orphans: 2, widows: 2 }}>{seg}</p>
                        ))}
                      </div>
                      {/* Right column (landscape only) */}
                      {landscape && (
                        <div style={{ flex: '0 0 calc(50% - 1.25rem)', overflow: 'hidden' }}>
                          {cur.right.map((seg, i) => (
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
                    width: `${readTotalPages > 0 ? ((readPage + 1) / readTotalPages) * 100 : 0}%`,
                    background: 'var(--mc-primary-500)',
                    transition: 'width 0.2s',
                  }} />
                </div>
                <div style={{
                  textAlign: 'center', padding: '0.35rem',
                  color: theme.text, fontSize: 11, opacity: 0.7,
                }}>
                  Page {readPage + 1} of {readTotalPages} &middot; {Math.round(((readPage + 1) / readTotalPages) * 100)}%
                </div>
              </div>
            </>
          ) : (
            /* ========== BOOK MODE — continuous-scroll authentic HTML ========== */
            <>
              <style>{`
                .mc-book-prose { color: ${theme.text}; }
                .mc-book-prose p { margin: 0 0 1em; text-indent: 1.5em; }
                .mc-book-prose p:first-of-type, .mc-book-prose h1 + p, .mc-book-prose h2 + p,
                .mc-book-prose h3 + p, .mc-book-prose hr + p { text-indent: 0; }
                .mc-book-prose h1, .mc-book-prose h2, .mc-book-prose h3 {
                  margin: 1.5em 0 0.75em; line-height: 1.25; font-weight: 700; text-indent: 0;
                }
                .mc-book-prose em, .mc-book-prose i { font-style: italic; }
                .mc-book-prose strong, .mc-book-prose b { font-weight: 700; }
                .mc-book-prose blockquote { margin: 1em 2em; opacity: 0.85; font-style: italic; }
                .mc-book-prose hr { border: none; text-align: center; margin: 2em auto; height: 1em; }
                .mc-book-prose hr::before { content: '· · ·'; letter-spacing: 0.5em; color: ${theme.muted}; }
                .mc-book-prose img, .mc-book-prose svg { max-width: 100%; height: auto; display: block; margin: 1.5em auto; border-radius: 6px; }
              `}</style>
              <div ref={viewportRef} style={{ flex: 1, overflow: 'auto', position: 'relative' }}>
                {loadingChapter || bookHtmlLoading ? (
                  <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
                    <Loader2 className="animate-spin" size={28} />
                  </div>
                ) : !bookHtml ? (
                  <div style={{ padding: '2rem 1.5rem', color: theme.muted, fontStyle: 'italic' }}>No readable content in this chapter.</div>
                ) : (
                  <div
                    className="mc-book-prose"
                    style={{ maxWidth: 720, margin: '0 auto', padding: '2rem 1.5rem', fontSize, lineHeight: 1.65 }}
                    dangerouslySetInnerHTML={{ __html: bookHtml }}
                  />
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}


// Listen-mode bookmarks drawer. Lists saved spots, newest position first by
// chapter/segment; click to jump, rename or delete inline. The currently-playing
// position is highlighted so the user can see where "here" is in the list.
function BookmarksPanel({
  bookmarks, currentChapter, currentSeg, chapterTitle,
  onJump, onRename, onDelete, onClose,
}: {
  bookmarks: Bookmark[];
  currentChapter: number; currentSeg: number;
  chapterTitle: (ci: number) => string;
  onJump: (bm: Bookmark) => void;
  onRename: (bm: Bookmark) => void;
  onDelete: (bm: Bookmark) => void;
  onClose: () => void;
}) {
  return (
    <div style={{ ...card, padding: '0.5rem', maxHeight: 320, overflow: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.25rem 0.5rem' }}>
        <strong style={{ color: 'var(--mc-text-primary)', fontSize: 'var(--mc-text-sm)' }}>
          Bookmarks {bookmarks.length > 0 && <span style={{ color: 'var(--mc-text-tertiary)', fontWeight: 400 }}>({bookmarks.length})</span>}
        </strong>
        <button onClick={onClose} style={iconBtn}><X size={14} /></button>
      </div>
      {bookmarks.length === 0 && (
        <div style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-sm)', padding: '0.6rem 0.5rem' }}>
          No bookmarks yet. Click a passage to set your place, then tap the
          bookmark+ button to save it here.
        </div>
      )}
      {bookmarks.map((bm) => {
        const isHere = bm.chapter_idx === currentChapter && bm.seg_idx === currentSeg;
        return (
          <div key={bm.id} style={{
            display: 'flex', alignItems: 'flex-start', gap: 6,
            padding: '0.4rem 0.5rem', borderRadius: 'var(--mc-radius-sm)',
            background: isHere ? 'var(--mc-bg-tertiary)' : 'transparent',
          }}>
            <BookmarkIcon size={14} style={{ marginTop: 3, flexShrink: 0, color: 'var(--mc-primary-500)' }} />
            <button onClick={() => onJump(bm)} style={{
              flex: 1, textAlign: 'left', background: 'transparent', border: 'none',
              color: 'var(--mc-text-primary)', cursor: 'pointer', padding: 0, minWidth: 0,
            }}>
              <div style={{ fontSize: 'var(--mc-text-sm)', fontWeight: 600, lineHeight: 1.25 }}>
                {bm.label || chapterTitle(bm.chapter_idx)}
              </div>
              <div style={{ fontSize: '0.7rem', color: 'var(--mc-text-tertiary)' }}>
                {chapterTitle(bm.chapter_idx)} · segment {bm.seg_idx + 1}
              </div>
              {bm.excerpt && (
                <div style={{
                  fontSize: '0.72rem', color: 'var(--mc-text-secondary)', fontStyle: 'italic',
                  marginTop: 2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                }}>
                  “{bm.excerpt}”
                </div>
              )}
            </button>
            <button onClick={() => onRename(bm)} title="Rename" style={{ ...iconBtn, width: 28, height: 28 }}><Pencil size={13} /></button>
            <button onClick={() => onDelete(bm)} title="Delete" style={{ ...iconBtn, width: 28, height: 28 }}><Trash2 size={13} /></button>
          </div>
        );
      })}
    </div>
  );
}

const bookmarkBadge: React.CSSProperties = {
  position: 'absolute', top: -4, right: -4,
  minWidth: 16, height: 16, padding: '0 4px',
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  borderRadius: 999, background: 'var(--mc-primary-600)', color: '#fff',
  fontSize: 10, fontWeight: 700, lineHeight: 1,
};

function ThemeToggle() {
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>('system');

  useEffect(() => {
    const stored = localStorage.getItem('mc-theme') || 'system';
    setTheme(stored as 'light' | 'dark' | 'system');
  }, []);

  const cycle = useCallback(() => {
    const next = theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light';
    setTheme(next);
    localStorage.setItem('mc-theme', next);
    const r = document.documentElement;
    if (next === 'system') {
      const sys = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      r.setAttribute('data-theme', sys);
    } else {
      r.setAttribute('data-theme', next);
    }
  }, [theme]);

  const icon = theme === 'dark' ? '☾' : theme === 'light' ? '☀' : '◐';
  const label = theme === 'dark' ? 'Dark' : theme === 'light' ? 'Light' : 'System';

  return (
    <button onClick={cycle} title={`Theme: ${label}`} style={{
      display: 'inline-flex', alignItems: 'center', gap: 4,
      padding: '0.32rem 0.75rem', borderRadius: 999,
      border: '1px solid var(--mc-border-subtle)', cursor: 'pointer',
      fontSize: 'var(--mc-text-xs)', fontWeight: 500,
      background: 'transparent', color: 'var(--mc-text-secondary)',
      transition: 'background 0.15s, color 0.15s',
    }}>
      <span style={{ fontSize: 14 }}>{icon}</span> {label}
    </button>
  );
}

function ModeToggle({ mode, setMode }: { mode: 'listen' | 'read' | 'book'; setMode: (m: 'listen' | 'read' | 'book') => void }) {
  return (
    <div style={{
      display: 'inline-flex', gap: 2, padding: 2,
      borderRadius: 999, background: 'var(--mc-bg-tertiary)',
      border: '1px solid var(--mc-border-subtle)',
    }}>
      <button onClick={() => setMode('listen')} style={modeToggleBtn(mode === 'listen')}>
        <Mic2 size={14} /> Listen
      </button>
      <button onClick={() => setMode('read')} style={modeToggleBtn(mode === 'read')}>
        <BookOpen size={14} /> Read
      </button>
      <button onClick={() => setMode('book')} style={modeToggleBtn(mode === 'book')}>
        <Book size={14} /> Book
      </button>
    </div>
  );
}
function modeToggleBtn(on: boolean): React.CSSProperties {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 4,
    padding: '0.32rem 0.75rem', borderRadius: 999,
    border: 'none', cursor: 'pointer', fontSize: 'var(--mc-text-xs)',
    background: on ? 'var(--mc-primary-600)' : 'transparent',
    color: on ? '#fff' : 'var(--mc-text-secondary)',
    fontWeight: on ? 600 : 500,
    transition: 'background 0.15s, color 0.15s',
  };
}

const iconBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 38, height: 38, borderRadius: 'var(--mc-radius-md)',
  border: '1px solid var(--mc-border-default)', background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-primary)', cursor: 'pointer',
};
function floatBtn(themeKey: 'dark' | 'sepia' | 'light'): React.CSSProperties {
  const t = READER_THEMES[themeKey];
  return {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
    padding: '0.4rem 0.65rem', borderRadius: 8,
    border: `1px solid ${t.border}`, background: t.panel,
    color: t.panelText, cursor: 'pointer', fontSize: 12, fontWeight: 500,
    backdropFilter: 'blur(4px)',
  };
}
const ctrlLabel: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4,
  color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)',
};
const select: React.CSSProperties = {
  background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
  border: '1px solid var(--mc-border-default)', borderRadius: 'var(--mc-radius-sm)',
  padding: '0.3rem 0.4rem', fontSize: 'var(--mc-text-xs)',
};

const READER_THEMES = {
  dark: { bg: 'var(--mc-bg-tertiary)', text: 'var(--mc-text-primary)', muted: 'var(--mc-text-tertiary)', panel: 'rgba(0,0,0,0.72)', panelText: '#fff', border: 'rgba(255,255,255,0.12)' },
  sepia: { bg: '#f4ecd8', text: '#5b4636', muted: '#8c7b66', panel: 'rgba(244,236,216,0.92)', panelText: '#5b4636', border: 'rgba(91,70,54,0.15)' },
  light: { bg: '#ffffff', text: '#111111', muted: '#666666', panel: 'rgba(255,255,255,0.92)', panelText: '#111111', border: 'rgba(0,0,0,0.12)' },
};
