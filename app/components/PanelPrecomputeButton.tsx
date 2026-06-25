'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Sparkles, ImageOff } from 'lucide-react';

interface PrecomputeStatus {
  hasBible: boolean;
  hasPlan: boolean;
  planVersion: number;
  panelCount: number;
  running: boolean;
  elapsed: number;
  fromChapter: number | null;
}

export default function PanelPrecomputeButton({ bookId }: { bookId: number }) {
  const [status, setStatus] = useState<PrecomputeStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const r = await fetch(`/api/books/${bookId}/precompute`);
      if (r.ok) setStatus(await r.json());
    } catch { /* ignore */ }
  }, [bookId]);

  useEffect(() => { fetchStatus(); }, [fetchStatus]);

  // Poll while running
  useEffect(() => {
    if (!status?.running) return;
    const id = setInterval(fetchStatus, 5000);
    return () => clearInterval(id);
  }, [status?.running, fetchStatus]);

  const startPrecompute = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(`/api/books/${bookId}/precompute`, { method: 'POST' });
      if (!r.ok) {
        const d = await r.json();
        setError(d.error || 'failed to start');
      } else {
        await fetchStatus();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [bookId, fetchStatus]);

  if (!status) return null;

  const needsUpdate = !status.hasPlan || status.planVersion < 5;

  return (
    <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
      {status.running ? (
        <div style={{
          display: 'inline-flex', alignItems: 'center', gap: 8,
          padding: '6px 12px', borderRadius: 8,
          background: 'var(--mc-primary-600)', color: '#fff',
          fontSize: 'var(--mc-text-sm)', fontWeight: 600,
        }}>
          <Loader2 className="animate-spin" size={14} />
          Generating panels... {Math.floor(status.elapsed / 60)}m elapsed
        </div>
      ) : needsUpdate ? (
        <button onClick={startPrecompute} disabled={loading} style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '6px 12px', borderRadius: 8, border: '1px solid var(--mc-border-subtle)',
          background: 'var(--mc-bg-elevated)', color: 'var(--mc-text-primary)',
          cursor: 'pointer', fontSize: 'var(--mc-text-sm)', fontWeight: 600,
        }}>
          {loading ? <Loader2 className="animate-spin" size={14} /> : <Sparkles size={14} />}
          {status.hasPlan ? `Regenerate panels (v${status.planVersion} → v5)` : 'Generate visual panels'}
        </button>
      ) : (
        <div style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '6px 12px', borderRadius: 8,
          background: 'rgba(34,197,94,0.15)', color: 'var(--mc-success-500)',
          fontSize: 'var(--mc-text-sm)', fontWeight: 600,
        }}>
          <Sparkles size={14} />
          {status.panelCount} panels ready (v{status.planVersion})
        </div>
      )}
      {error && <div style={{ color: 'var(--mc-error-500)', fontSize: 'var(--mc-text-xs)' }}>{error}</div>}
    </div>
  );
}
