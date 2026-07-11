'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Maximize2, Minimize2, PauseCircle, ImageOff, SkipBack, SkipForward, Play, Pause, List } from 'lucide-react';

// P4 — the in-reader panel "stage". Polls the render-ahead API for the current
// playback position, crossfades to the new scene's panel when it's ready, holds
// the last frame when the GPU arbiter defers, and offers a fullscreen cinema
// toggle with a scrollable text track.
// Renders nothing for books without a precomputed panel plan.

interface PanelResp {
  sceneIdx: number | null;
  status: 'ready' | 'rendering' | 'deferred';
  url: string | null;
  mood: string | null;
  chapterTitle: string | null;
}

const MOOD_COLOR: Record<string, string> = {
  grim: '#7a8aa0', tense: '#d4a04a', action: '#e06a4a', eerie: '#7ac07a',
  comedic: '#f0c040', tender: '#e0a0b0', wondrous: '#a080e0',
};

export default function PanelStage({
  bookId, chapterIdx, segIdx, segments, onSegClick, onImageClick,
}: {
  bookId: number; chapterIdx: number; segIdx: number;
  segments?: string[];
  onSegClick?: (idx: number) => void;
  onImageClick?: () => void;
}) {
  const [layers, setLayers] = useState<{ cur: string | null; prev: string | null }>({ cur: null, prev: null });
  const [status, setStatus] = useState<PanelResp['status']>('rendering');
  const [mood, setMood] = useState<string | null>(null);
  const [noPlan, setNoPlan] = useState(false);
  const [cinema, setCinema] = useState(false);
  const sceneRef = useRef<number | null>(null);
  const urlRef = useRef<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevChapterRef = useRef(chapterIdx);
  const planVersionRef = useRef<number>(0);
  const textPanelRef = useRef<HTMLDivElement | null>(null);

  const poll = useCallback(async () => {
    try {
      // Detect chapter skip / bookmark jump: if the chapter changed, signal
      // the server to discard stale queued renders from the old position.
      const jumped = chapterIdx !== prevChapterRef.current;
      prevChapterRef.current = chapterIdx;
      const clearParam = jumped ? '&clear=1' : '';

      const r = await fetch(`/api/books/${bookId}/panel?chapter=${chapterIdx}&seg=${segIdx}${clearParam}`);
      if (r.status === 404) { setNoPlan(true); return; }
      if (!r.ok) return;
      const d: PanelResp & { planVersion?: number } = await r.json();
      setStatus(d.status);
      if (d.mood) setMood(d.mood);

      // Detect panel-plan regeneration — if planVersion changed, the current
      // scene's image may have been replaced. Clear the current layer so the
      // same scene idx triggers a re-fetch with the new version URL.
      if (d.planVersion !== undefined && d.planVersion !== planVersionRef.current) {
        planVersionRef.current = d.planVersion;
        sceneRef.current = null;  // force re-detection of the same scene
      }

      // Swap when the image URL changes — not just the scene idx. The URL is
      // versioned by render mtime, so a re-render of the SAME scene (cache
      // clear, plan regen) also triggers a fresh fetch; comparing scene idx
      // alone left the stage stuck on a stale (or 404'd) image forever.
      if (d.url && d.url !== urlRef.current) {
        urlRef.current = d.url;
        sceneRef.current = d.sceneIdx;
        setLayers((L) => ({ prev: L.cur, cur: d.url! }));
      }
      // Keep polling on a low frequency (30s) to detect panel-plan regeneration
      // even when the current scene is already rendered, so a new precompute
      // triggers an automatic image refresh.
      if (pollRef.current) clearTimeout(pollRef.current);
      pollRef.current = setTimeout(poll, d.status !== 'ready' ? 3000 : 30000);
    } catch { /* ignore — hold last frame */ }
  }, [bookId, chapterIdx, segIdx]);

  // re-poll whenever the playback position moves to a new segment
  useEffect(() => {
    if (pollRef.current) clearTimeout(pollRef.current);
    poll();
    return () => { if (pollRef.current) clearTimeout(pollRef.current); };
  }, [poll]);

  // Auto-scroll the text track in cinema mode to keep the active segment visible
  useEffect(() => {
    if (!cinema) return;
    const panel = textPanelRef.current;
    if (!panel) return;
    const el = panel.querySelector('[data-cinema-seg="1"]') as HTMLElement | null;
    if (!el) return;
    const panelRect = panel.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    // If the active segment is already visible (within the panel's viewport), don't scroll
    if (elRect.top >= panelRect.top + 4 && elRect.bottom <= panelRect.bottom - 4) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [cinema, segIdx, segments]);

  // hand GPU1 VRAM back to the LLMs when the stage leaves the screen
  useEffect(() => {
    return () => {
      try {
        fetch(`/api/books/${bookId}/panel`, {
          method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'free' }),
        }).catch(() => {});
      } catch { /* ignore */ }
    };
  }, [bookId]);

  // Escape closes cinema
  useEffect(() => {
    if (!cinema) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCinema(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cinema]);

  if (noPlan) return null; // book has no precomputed panels — show nothing

  const moodColor = (mood && MOOD_COLOR[mood]) || 'var(--mc-primary-500)';
  const fill: React.CSSProperties = {
    position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover',
  };

  const imageStack = (contain: boolean) => (
    <>
      {layers.prev && (
        <img src={layers.prev} alt="" style={{ ...fill, objectFit: contain ? 'contain' : 'cover' }} />
      )}
      {layers.cur ? (
        <img key={layers.cur} src={layers.cur} alt="" style={{
          ...fill, objectFit: contain ? 'contain' : 'cover', animation: 'mcPanelFade 0.6s ease',
        }} />
      ) : (
        <div style={{
          position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--mc-text-tertiary)',
        }}>
          <Loader2 className="animate-spin" size={24} />
          <span style={{ fontSize: 'var(--mc-text-xs)' }}>rendering first panel…</span>
        </div>
      )}
    </>
  );

  // Segment text used in both the stage caption (edit-in-place) and
  // the cinema text track.
  const segmentText = (segments && segments.length > 0) ? segments[segIdx] : null;

  return (
    <>
      <style>{`@keyframes mcPanelFade{from{opacity:0}to{opacity:1}}`}</style>

      {/* ===== STAGE ===== */}
      <div onClick={onImageClick} style={{
        position: 'relative', width: '100%', aspectRatio: '1216 / 832',
        background: '#000', borderRadius: 'var(--mc-radius-lg)', overflow: 'hidden',
        border: '1px solid var(--mc-border-subtle)', cursor: onImageClick ? 'pointer' : undefined,
      }}>
        {imageStack(false)}

        {/* mood tag */}
        {mood && layers.cur && (
          <span style={{
            position: 'absolute', left: 10, top: 10, padding: '2px 10px', borderRadius: 999,
            fontSize: 11, fontWeight: 700, color: '#111', background: moodColor,
            textTransform: 'capitalize',
          }}>{mood}</span>
        )}

        {/* arbiter / render indicator */}
        {status !== 'ready' && (
          <span style={{
            position: 'absolute', right: 48, top: 10, display: 'inline-flex', alignItems: 'center',
            gap: 5, padding: '3px 9px', borderRadius: 999, fontSize: 11, fontWeight: 600,
            color: '#fff', background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)',
          }}>
            {status === 'deferred'
              ? <><PauseCircle size={12} /> GPU busy — holding</>
              : <><Loader2 className="animate-spin" size={12} /> rendering…</>}
          </span>
        )}

        {/* cinema toggle */}
        <button onClick={() => setCinema(true)} title="Fullscreen (cinema)" style={{
          position: 'absolute', right: 10, top: 10, width: 30, height: 30, borderRadius: 8,
          display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
          border: 'none', color: '#fff', background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)',
        }}><Maximize2 size={15} /></button>

        {/* refresh / regenerate button — click: re-render THIS scene only
            (fast recovery); shift+click: full clear-cache for the book */}
        <button onClick={async (e) => {
          e.stopPropagation();
          const full = e.shiftKey;
          const btn = e.currentTarget;
          btn.style.pointerEvents = 'none';
          btn.style.opacity = '0.5';
          try {
            await fetch(`/api/books/${bookId}/panel`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(full
                ? { action: 'refresh' }
                : { action: 'refresh', chapter: chapterIdx, seg: segIdx }),
            });
            // clear local layers so the crossfade shows the spinner
            setLayers({ cur: null, prev: null });
            setStatus('rendering');
            sceneRef.current = null;
            urlRef.current = null;
            // force a re-poll immediately
            if (pollRef.current) clearTimeout(pollRef.current);
            pollRef.current = setTimeout(poll, 100);
          } finally {
            btn.style.pointerEvents = '';
            btn.style.opacity = '';
          }
        }} title="Re-render this panel (Shift+click: clear ALL panels for this book)" style={{
          position: 'absolute', right: 46, top: 10, width: 30, height: 30, borderRadius: 8,
          display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
          border: 'none', color: '#fff', background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)',
          fontSize: 14, fontWeight: 700,
        }}>↻</button>

        {/* inline caption overlay (visible when segments are loaded) */}
        {segmentText && (
          <div style={{
            position: 'absolute', left: 0, right: 0, bottom: 0, padding: '14px 16px',
            background: 'linear-gradient(transparent, rgba(0,0,0,0.75))', color: '#eee',
            fontSize: 13, lineHeight: 1.5, zIndex: 2,
            maxHeight: '30%', overflowY: 'auto',
          }}>{segmentText}</div>
        )}
      </div>

      {/* ===== CINEMA (fullscreen) ===== */}
      {cinema && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 9999, background: '#000',
          display: 'flex', flexDirection: 'column',
        }}>
          {/* Image — top section, fills available space */}
          <div
            onClick={onImageClick}
            style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 0, position: 'relative' }}
          >
            {layers.cur ? imageStack(true) : <ImageOff size={40} color="#555" />}
          </div>

          {/* Controls */}
          <button onClick={(e) => { e.stopPropagation(); setCinema(false); }} title="Exit cinema (Esc)" style={{
            position: 'absolute', right: 16, top: 16, width: 40, height: 40, borderRadius: 10,
            display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
            border: '1px solid rgba(255,255,255,0.2)', color: '#fff', background: 'rgba(0,0,0,0.5)',
            backdropFilter: 'blur(4px)', zIndex: 2,
          }}><Minimize2 size={18} /></button>

          {/* Scrollable text track — bottom panel */}
          {segments && segments.length > 0 && (
            <div style={{
              background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(6px)',
              borderTop: '1px solid rgba(255,255,255,0.08)', zIndex: 2,
              maxHeight: '30vh', display: 'flex', flexDirection: 'column',
            }}>
              <div
                ref={textPanelRef}
                style={{
                  overflowY: 'auto', padding: '10px 18px',
                  scrollBehavior: 'smooth',
                }}
              >
                {segments.map((seg, i) => (
                  <p key={i}
                    data-cinema-seg={i === segIdx ? '1' : '0'}
                    onClick={(e) => { e.stopPropagation(); onSegClick?.(i); }}
                    style={{
                      margin: '0 0 6px', padding: '4px 8px', borderRadius: 6, cursor: 'pointer',
                      fontSize: 14, lineHeight: 1.6,
                      background: i === segIdx ? 'rgba(255,255,255,0.15)' : 'transparent',
                      color: i === segIdx ? '#fff' : 'rgba(255,255,255,0.65)',
                      transition: 'background 0.2s, color 0.2s',
                    }}
                  >{seg}</p>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
