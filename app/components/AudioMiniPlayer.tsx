'use client';

import React from 'react';
import { Play, Pause, SkipBack, SkipForward, Mic2, BookOpen, X } from 'lucide-react';
import { useAudioPlayer } from './AudioPlayerContext';
import CastButton from './CastButton';

interface MiniPlayerProps {
  /** Called when user clicks the mini-player (to navigate to the books tab + open reader) */
  onNavigateToBook: (bookId: number) => void;
}

export default function AudioMiniPlayer({ onNavigateToBook }: MiniPlayerProps) {
  const {
    bookId, book, playing, togglePlay, prevChapter, nextChapter,
    chapterIdx, voice, segments, segIdx, loadingChapter, voice: currentVoice,
    voices, setVoice, rate, setRate, clearPlayer, setOpenBookId,
  } = useAudioPlayer();

  if (!bookId || !book) return null;
  // Hide mini-player when the user is actively in the Reader's Read mode
  if (typeof window !== 'undefined' && window.location.hash === '#read') return null;

  const curChapter = book.chapters.find((ch) => ch.idx === chapterIdx);
  const curChNum = book.chapters.findIndex((ch) => ch.idx === chapterIdx);

  const handleOpen = () => {
    setOpenBookId(book.id);
    onNavigateToBook(book.id);
  };

  return (
    <div
      style={{
        position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 9998,
        background: 'var(--mc-bg-elevated)',
        borderTop: '1px solid var(--mc-border-default)',
        boxShadow: '0 -4px 24px rgba(0,0,0,0.25)',
        display: 'flex', alignItems: 'center', gap: '0.5rem',
        padding: '0.5rem 0.75rem',
        backdropFilter: 'blur(8px)',
        cursor: 'default',
        fontSize: 'var(--mc-text-sm)',
      }}
    >
      {/* Cover thumbnail — click opens book */}
      <div
        onClick={handleOpen}
        style={{
          width: 40, height: 40, borderRadius: 6, overflow: 'hidden',
          flexShrink: 0, background: 'var(--mc-bg-tertiary)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          cursor: 'pointer',
        }}
      >
        {book.cover
          ? <img src={book.cover} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          : <BookOpen size={16} color="var(--mc-text-tertiary)" />}
      </div>

      {/* Title + chapter info — click opens book */}
      <div
        onClick={handleOpen}
        style={{ flex: 1, minWidth: 120, cursor: 'pointer' }}
      >
        <div style={{ color: 'var(--mc-text-primary)', fontWeight: 600, fontSize: 'var(--mc-text-xs)', lineHeight: 1.2, display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {book.title}
        </div>
        <div style={{ color: 'var(--mc-text-tertiary)', fontSize: '0.65rem' }}>
          {curChapter?.title || '—'} · Ch.{curChNum >= 0 ? curChNum + 1 : '?'}/{book.chapterCount}
        </div>
      </div>

      {/* Chapter skip buttons */}
      <button onClick={prevChapter} title="Previous chapter" style={miniBtn}>
        <SkipBack size={14} />
      </button>

      {/* Play / Pause */}
      <button
        onClick={togglePlay}
        title={playing ? 'Pause' : 'Play'}
        style={{
          ...miniBtn,
          width: 36, height: 36,
          background: 'var(--mc-primary-600)', border: 'none', color: '#fff',
          borderRadius: '50%',
        }}
      >
        {loadingChapter ? (
          <div className="animate-spin" style={{ width: 14, height: 14, border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', borderRadius: '50%' }} />
        ) : playing ? (
          <Pause size={16} />
        ) : (
          <Play size={16} />
        )}
      </button>

      <button onClick={nextChapter} title="Next chapter" style={miniBtn}>
        <SkipForward size={14} />
      </button>

      {/* Segment position */}
      <span style={{ color: 'var(--mc-text-tertiary)', fontSize: '0.65rem', whiteSpace: 'nowrap', minWidth: 60, textAlign: 'center' }}>
        {segments.length ? `${segIdx + 1}/${segments.length}` : '0/0'}
      </span>

      {/* Voice selector (compact) */}
      <label style={{
        display: 'inline-flex', alignItems: 'center', gap: 3,
        color: 'var(--mc-text-tertiary)', fontSize: '0.65rem',
      }}>
        <Mic2 size={12} />
        <select
          value={currentVoice}
          onChange={(e) => setVoice(e.target.value)}
          style={{
            background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
            border: '1px solid var(--mc-border-default)', borderRadius: 4,
            padding: '0.15rem 0.25rem', fontSize: '0.65rem', maxWidth: 90,
          }}
        >
          {(voices.length ? voices : [currentVoice]).map((v) => (
            <option key={v} value={v}>{v}</option>
          ))}
        </select>
      </label>

      {/* Speed selector */}
      <select
        value={rate}
        onChange={(e) => setRate(parseFloat(e.target.value))}
        style={{
          background: 'var(--mc-bg-tertiary)', color: 'var(--mc-text-primary)',
          border: '1px solid var(--mc-border-default)', borderRadius: 4,
          padding: '0.15rem 0.25rem', fontSize: '0.65rem', maxWidth: 50,
        }}
      >
        {[0.75, 1, 1.25, 1.5, 1.75, 2].map((s) => (
          <option key={s} value={s}>{s}×</option>
        ))}
      </select>

      <CastButton />

      {/* Close button */}
      <button
        onClick={() => clearPlayer()}
        title="Close"
        style={{
          ...miniBtn, color: 'var(--mc-text-tertiary)',
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}

const miniBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 30, height: 30, borderRadius: 6,
  border: '1px solid var(--mc-border-default)', background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-primary)', cursor: 'pointer', flexShrink: 0,
};