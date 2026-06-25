'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, FileWarning, HardDrive,
  Loader2, RefreshCw, Trash2, X,
} from 'lucide-react';

// ---- types (mirror the API) ----
interface DedupeMember {
  id: number; title: string; author: string | null;
  epub_path: string; dir_path: string;
  sha256: string | null; file_size: number | null;
  source: string | null; pubdate: string | null; indexed_at: string | null;
}
interface DedupeGroup {
  key: string[];
  kind: 'real' | 'ambiguous' | 'false_pos';
  n: number;
  n_distinct_sha: number;
  recommended_action: 'dedupe' | 'keep_all';
  default_keep: number[];
  default_discard: number[];
  members: DedupeMember[];
}
interface DedupeAnalysis {
  schema_version: number; generated_at: string;
  totals: {
    books: number; dupe_groups: number;
    real_dupes: number; ambiguous: number; false_positives: number;
    default_discards: number;
  };
  groups: DedupeGroup[];
}
interface GroupDecision {
  keep: number[];
  discard: number[];
  delete_files: boolean;
}

const KIND_LABEL: Record<DedupeGroup['kind'], { label: string; color: string; tip: string }> = {
  real:      { label: 'Real duplicate',  color: 'var(--mc-error-500)',
               tip: 'Two or more rows have the same SHA-256. Safe to dedupe.' },
  ambiguous: { label: 'Possibly unique', color: 'var(--mc-warning-500, #f59e0b)',
               tip: 'Same title/author but each copy has a different SHA-256. Could be the same book from different sources, or different books in a series.' },
  false_pos: { label: 'Likely different books', color: 'var(--mc-text-tertiary)',
               tip: 'Same title/author, different content, AND filenames suggest different books in a series (e.g. Book 01 vs Book 02).' },
};

function fmtBytes(n: number | null | undefined): string {
  if (n == null || n < 0) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function shortPath(p: string): string {
  // show the last 2 path segments, full width otherwise
  const parts = p.split('/');
  if (parts.length <= 4) return p;
  return '…/' + parts.slice(-3).join('/');
}

function shortSha(s: string | null): string {
  if (!s) return '—';
  return s.slice(0, 7);
}

export default function Duplicates() {
  const [analysis, setAnalysis] = useState<DedupeAnalysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // decisions: keyed by JSON.stringify(group.key)
  const [decisions, setDecisions] = useState<Record<string, GroupDecision>>({});
  // groups explicitly queued for apply (keyed by JSON.stringify(group.key))
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<'all' | 'real' | 'ambiguous' | 'false_pos'>('real');
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<unknown>(null);
  const [removeFiles, setRemoveFiles] = useState(false);

  const fetchAnalysis = useCallback(async (useCache = false) => {
    setLoading(true); setError(null);
    try {
      const r = await fetch(`/api/books/duplicates/analyze?useCache=${useCache ? '1' : '0'}`,
        { signal: AbortSignal.timeout(590_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
      const d: DedupeAnalysis = await r.json();
      setAnalysis(d);
      setDecisions({});  // reset on re-analyze
      setSelected(new Set());
      setApplyResult(null);
    } catch (e) {
      setError((e as Error).message);
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { fetchAnalysis(true); }, [fetchAnalysis]);

  const visibleGroups = useMemo(() => {
    if (!analysis) return [];
    if (filter === 'all') return analysis.groups;
    return analysis.groups.filter((g) => g.kind === filter);
  }, [analysis, filter]);

  const summary = useMemo(() => {
    if (!analysis) return null;
    let groupsActive = 0, groupsCustom = 0, rowsToDiscard = 0, filesToDelete = 0;
    for (const g of analysis.groups) {
      const dec = decisions[JSON.stringify(g.key)];
      const custom = !!dec && (dec.discard.length !== g.default_discard.length || dec.delete_files);
      const active = selected.has(JSON.stringify(g.key)) || custom;
      if (!active) continue;
      const eff = dec ?? { keep: g.default_keep, discard: g.default_discard, delete_files: false };
      groupsActive++;
      if (custom) groupsCustom++;
      rowsToDiscard += eff.discard.length;
      if (eff.delete_files) filesToDelete += eff.discard.length;
    }
    return { groupsActive, groupsCustom, rowsToDiscard, filesToDelete };
  }, [analysis, decisions, selected]);

  const decisionFor = useCallback((g: DedupeGroup): GroupDecision => {
    const k = JSON.stringify(g.key);
    return decisions[k] ?? {
      keep: g.default_keep,
      discard: g.default_discard,
      delete_files: false,
    };
  }, [decisions]);

  const setDecision = useCallback((g: DedupeGroup, d: GroupDecision) => {
    const k = JSON.stringify(g.key);
    setDecisions((cur) => ({ ...cur, [k]: d }));
    setSelected((cur) => cur.has(k) ? cur : new Set(cur).add(k));  // editing queues the group
  }, []);

  const resetGroup = useCallback((g: DedupeGroup) => {
    const k = JSON.stringify(g.key);
    setDecisions((cur) => {
      const c = { ...cur };
      delete c[k];
      return c;
    });
    setSelected((cur) => {
      const n = new Set(cur);
      n.delete(k);
      return n;
    });
  }, []);

  const toggleSelected = useCallback((g: DedupeGroup) => {
    setSelected((cur) => {
      const n = new Set(cur);
      const k = JSON.stringify(g.key);
      if (n.has(k)) n.delete(k); else n.add(k);
      return n;
    });
  }, []);

  const allVisibleSelected = visibleGroups.length > 0 &&
    visibleGroups.every((g) => selected.has(JSON.stringify(g.key)));

  const toggleSelectAll = useCallback(() => {
    setSelected((cur) => {
      const n = new Set(cur);
      const keys = visibleGroups.map((g) => JSON.stringify(g.key));
      const allOn = keys.length > 0 && keys.every((k) => n.has(k));
      if (allOn) keys.forEach((k) => n.delete(k));
      else keys.forEach((k) => n.add(k));
      return n;
    });
  }, [visibleGroups]);

  const toggleExpanded = useCallback((k: string) => {
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k); else next.add(k);
      return next;
    });
  }, []);

  const toggleKeep = useCallback((g: DedupeGroup, id: number) => {
    const cur = decisionFor(g);
    const isKept = cur.keep.includes(id);
    let nextKeep: number[], nextDiscard: number[];
    if (isKept) {
      // can't unkeep the last one if there are no others kept
      if (cur.keep.length === 1) return;
      nextKeep = cur.keep.filter((x) => x !== id);
      nextDiscard = [...cur.discard, id].sort((a, b) => a - b);
    } else {
      nextKeep = [...cur.keep, id].sort((a, b) => a - b);
      nextDiscard = cur.discard.filter((x) => x !== id);
    }
    setDecision(g, { keep: nextKeep, discard: nextDiscard, delete_files: cur.delete_files });
  }, [decisionFor, setDecision]);

  const applyAll = useCallback(async () => {
    if (!analysis || !summary) return;
    const dirty = analysis.groups
      .map((g) => {
        const k = JSON.stringify(g.key);
        const dec = decisions[k] ?? {
          keep: g.default_keep, discard: g.default_discard, delete_files: false,
        };
        const custom = dec.discard.length !== g.default_discard.length || dec.delete_files;
        const active = selected.has(k) || custom;
        if (!active) return null;
        return { group_key: g.key, ...dec };
      })
      .filter((d): d is NonNullable<typeof d> => d !== null && d.discard.length > 0);

    if (dirty.length === 0) {
      alert('Nothing to apply — select at least one duplicate group first.');
      return;
    }

    const fileMsg = removeFiles
      ? `\n\n${dirty.reduce((n, d) => n + d.discard.length, 0)} .epub file(s) will be DELETED from disk.`
      : '\n\n.epub files on disk will be kept.';
    if (!confirm(
      `Apply ${dirty.length} decision(s)?\n` +
      `${summary.rowsToDiscard} book row(s) will be deleted from the database.` +
      fileMsg
    )) return;

    setApplying(true); setError(null);
    try {
      const r = await fetch('/api/books/duplicates/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decisions: dirty, remove_files: removeFiles }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setApplyResult(d);
      // Re-analyze with cache to show the new state
      await fetchAnalysis(true);
    } catch (e) {
      setError((e as Error).message);
    } finally { setApplying(false); }
  }, [analysis, summary, decisions, selected, removeFiles, fetchAnalysis]);

  if (loading && !analysis) {
    return <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
      <Loader2 className="animate-spin" size={28} />
    </div>;
  }

  if (error && !analysis) {
    return <div style={{ padding: '1rem', color: 'var(--mc-error-500)' }}>
      Error: {error} <button onClick={() => fetchAnalysis(false)}>Retry</button>
    </div>;
  }

  if (!analysis) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        <FileWarning size={22} />
        <h2 style={{ margin: 0, fontSize: 'var(--mc-text-xl)', color: 'var(--mc-text-primary)' }}>
          Duplicate cleanup
        </h2>
        <span style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-sm)' }}>
          {analysis.totals.books.toLocaleString()} books ·{' '}
          {analysis.totals.dupe_groups.toLocaleString()} dupe groups
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: '0.5rem' }}>
          <button onClick={() => fetchAnalysis(true)} disabled={loading}
            style={toolbarBtn} title="Use cached hashes; fast">
            <RefreshCw size={14} /> Refresh (cache)
          </button>
          <button onClick={() => fetchAnalysis(false)} disabled={loading}
            style={toolbarBtn} title="Re-hash all files; slow (2-4 min)">
            <RefreshCw size={14} /> Re-hash
          </button>
        </div>
      </div>

      {/* Summary cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem' }}>
        <SummaryCard label="Real duplicates"
          value={analysis.totals.real_dupes.toLocaleString()}
          hint="Safe to dedupe (same SHA-256)" />
        <SummaryCard label="Possibly unique"
          value={analysis.totals.ambiguous.toLocaleString()}
          hint="Same title+author, different bytes" />
        <SummaryCard label="Likely different books"
          value={analysis.totals.false_positives.toLocaleString()}
          hint="Series-mismatch signal" />
        <SummaryCard label="Rows to discard (auto)"
          value={analysis.totals.default_discards.toLocaleString()}
          hint="If you apply the default decisions" highlight />
      </div>

      {error ? (
        <div style={{ ...card, padding: '0.6rem 0.85rem', color: 'var(--mc-error-500)', fontSize: 'var(--mc-text-sm)' }}>
          {error}
        </div>
      ) : null}

      {applyResult ? <ApplyResultBanner result={applyResult as Record<string, unknown>} /> : null}

      {/* Filter pills */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
        {(['real', 'ambiguous', 'false_pos', 'all'] as const).map((f) => {
          const on = filter === f;
          const counts: Record<string, number> = {
            real: analysis.totals.real_dupes,
            ambiguous: analysis.totals.ambiguous,
            false_pos: analysis.totals.false_positives,
            all: analysis.totals.dupe_groups,
          };
          return (
            <button key={f} onClick={() => setFilter(f)} style={{
              padding: '0.3rem 0.7rem', borderRadius: 999, fontSize: 'var(--mc-text-xs)',
              border: '1px solid ' + (on ? 'var(--mc-primary-500)' : 'var(--mc-border-default)'),
              background: on ? 'var(--mc-primary-600)' : 'var(--mc-bg-tertiary)',
              color: on ? '#fff' : 'var(--mc-text-secondary)',
              cursor: 'pointer', fontWeight: on ? 600 : 500,
            }}>
              {f === 'all' ? 'All' : KIND_LABEL[f].label} ({counts[f]})
            </button>
          );
        })}
        <button onClick={toggleSelectAll} disabled={visibleGroups.length === 0}
          style={{ ...toolbarBtn, marginLeft: 'auto',
            opacity: visibleGroups.length === 0 ? 0.4 : 1 }}
          title={allVisibleSelected
            ? 'Deselect the groups shown by this filter'
            : 'Queue every group shown by this filter for deletion (uses each group’s recommended keep/discard)'}>
          {allVisibleSelected ? <X size={13} /> : <Check size={13} />}
          {allVisibleSelected ? 'Deselect all' : `Select all (${visibleGroups.length})`}
        </button>
      </div>

      {/* Group list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
        {visibleGroups.length === 0 && (
          <div style={{ ...card, padding: '1.5rem', textAlign: 'center',
            color: 'var(--mc-text-tertiary)' }}>
            No groups match this filter.
          </div>
        )}
        {visibleGroups.map((g) => (
          <GroupRow key={JSON.stringify(g.key)}
            group={g}
            decision={decisionFor(g)}
            selected={selected.has(JSON.stringify(g.key))}
            onToggleSelected={() => toggleSelected(g)}
            expanded={expanded.has(JSON.stringify(g.key))}
            onToggleExpand={() => toggleExpanded(JSON.stringify(g.key))}
            onToggleKeep={(id) => toggleKeep(g, id)}
            onToggleDeleteFiles={() => {
              const cur = decisionFor(g);
              setDecision(g, { ...cur, delete_files: !cur.delete_files });
            }}
            onReset={() => resetGroup(g)}
          />
        ))}
      </div>

      {/* Sticky apply bar */}
      {summary && summary.rowsToDiscard > 0 && (
        <div style={{
          ...card, padding: '0.75rem 1rem', position: 'sticky', bottom: 8,
          display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap',
          background: 'var(--mc-bg-elevated)', zIndex: 5,
        }}>
          <div style={{ color: 'var(--mc-text-primary)', fontWeight: 600 }}>
            {summary.rowsToDiscard.toLocaleString()} row(s) queued for deletion
          </div>
          <div style={{ color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-sm)' }}>
            · {summary.groupsActive.toLocaleString()} group(s) selected
            {summary.groupsCustom > 0 && ` (${summary.groupsCustom.toLocaleString()} custom)`}
            {summary.filesToDelete > 0 && ` · ${summary.filesToDelete} file(s) will be deleted from disk`}
          </div>
          <label style={{
            display: 'inline-flex', alignItems: 'center', gap: 6,
            color: 'var(--mc-text-secondary)', fontSize: 'var(--mc-text-sm)',
            marginLeft: 'auto', cursor: 'pointer',
          }}>
            <input type="checkbox" checked={removeFiles}
              onChange={(e) => setRemoveFiles(e.target.checked)} />
            <HardDrive size={14} /> Also delete .epub files from disk
          </label>
          <button onClick={applyAll} disabled={applying} style={applyBtn}>
            {applying ? <Loader2 className="animate-spin" size={14} />
                      : <Trash2 size={14} />}
            Apply
          </button>
        </div>
      )}
    </div>
  );
}

// --- subcomponents ---

const card: React.CSSProperties = {
  background: 'var(--mc-bg-secondary)',
  border: '1px solid var(--mc-border-subtle)',
  borderRadius: 'var(--mc-radius-lg)',
};
const toolbarBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4,
  padding: '0.35rem 0.7rem', borderRadius: 'var(--mc-radius-md)',
  border: '1px solid var(--mc-border-default)', background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-primary)', cursor: 'pointer', fontSize: 'var(--mc-text-xs)',
};
const applyBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4,
  padding: '0.45rem 0.95rem', borderRadius: 'var(--mc-radius-md)',
  border: 'none', background: 'var(--mc-primary-600)', color: '#fff',
  cursor: 'pointer', fontWeight: 600, fontSize: 'var(--mc-text-sm)',
};

function SummaryCard({ label, value, hint, highlight }: {
  label: string; value: string; hint: string; highlight?: boolean;
}) {
  return (
    <div style={{ ...card, padding: '0.6rem 0.85rem',
      borderColor: highlight ? 'var(--mc-primary-500)' : 'var(--mc-border-subtle)' }}>
      <div style={{ fontSize: 'var(--mc-text-xs)', color: 'var(--mc-text-tertiary)',
        textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
      <div style={{ fontSize: 'var(--mc-text-2xl)', fontWeight: 700,
        color: highlight ? 'var(--mc-primary-500)' : 'var(--mc-text-primary)',
        lineHeight: 1.1, margin: '2px 0' }}>{value}</div>
      <div style={{ fontSize: '0.65rem', color: 'var(--mc-text-tertiary)' }}>{hint}</div>
    </div>
  );
}

function GroupRow({ group, decision, selected, onToggleSelected, expanded, onToggleExpand,
  onToggleKeep, onToggleDeleteFiles, onReset }: {
  group: DedupeGroup;
  decision: GroupDecision;
  selected: boolean;
  onToggleSelected: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleKeep: (id: number) => void;
  onToggleDeleteFiles: () => void;
  onReset: () => void;
}) {
  const kindInfo = KIND_LABEL[group.kind];
  const isCustom =
    JSON.stringify(decision.keep.sort((a, b) => a - b)) !== JSON.stringify([...group.default_keep].sort((a, b) => a - b)) ||
    JSON.stringify(decision.discard.sort((a, b) => a - b)) !== JSON.stringify([...group.default_discard].sort((a, b) => a - b)) ||
    decision.delete_files;
  const nKeep = decision.keep.length;
  const nDiscard = decision.discard.length;

  return (
    <div style={{ ...card, padding: '0.55rem 0.7rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
        <input type="checkbox" checked={selected} onChange={onToggleSelected}
          style={{ cursor: 'pointer', width: 15, height: 15 }}
          title={selected ? 'Remove this group from the deletion queue' : 'Queue this group for deletion'} />
        <button onClick={onToggleExpand} style={iconBtn} title={expanded ? 'Collapse' : 'Expand'}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <div style={{ flex: 1, minWidth: 200 }}>
          <div style={{ color: 'var(--mc-text-primary)', fontWeight: 600, fontSize: 'var(--mc-text-sm)' }}>
            {group.members[0].title} {group.members[0].author && <span style={{ color: 'var(--mc-text-tertiary)', fontWeight: 400 }}>— {group.members[0].author}</span>}
          </div>
          <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center',
            color: 'var(--mc-text-tertiary)', fontSize: 'var(--mc-text-xs)' }}>
            <span style={{ color: kindInfo.color, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <AlertTriangle size={11} /> {kindInfo.label}
            </span>
            <span>·</span>
            <span>{group.n} rows · {group.n_distinct_sha} distinct SHA</span>
            <span>·</span>
            <span>keep {nKeep} · discard {nDiscard}</span>
            {isCustom && <span style={{ color: 'var(--mc-primary-500)', fontWeight: 600 }}>· modified</span>}
          </div>
        </div>
        {isCustom && (
          <button onClick={onReset} style={toolbarBtn} title="Reset to default">
            <X size={12} /> Reset
          </button>
        )}
        <label style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          color: decision.delete_files ? 'var(--mc-error-500)' : 'var(--mc-text-tertiary)',
          fontSize: 'var(--mc-text-xs)', cursor: nDiscard > 0 ? 'pointer' : 'not-allowed',
          opacity: nDiscard > 0 ? 1 : 0.4,
        }} title={nDiscard > 0 ? 'Also delete the .epub files on disk' : 'No rows marked for discard'}>
          <input type="checkbox" checked={decision.delete_files}
            disabled={nDiscard === 0}
            onChange={onToggleDeleteFiles} />
          <HardDrive size={11} /> delete files
        </label>
      </div>

      {expanded && (
        <div style={{ marginTop: '0.6rem', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {group.members.map((m) => {
            const kept = decision.keep.includes(m.id);
            return (
              <div key={m.id} style={{
                display: 'flex', alignItems: 'center', gap: '0.55rem',
                padding: '0.4rem 0.55rem', borderRadius: 'var(--mc-radius-md)',
                background: kept ? 'rgba(0, 200, 100, 0.06)' : 'var(--mc-bg-tertiary)',
                border: '1px solid ' + (kept ? 'var(--mc-primary-500)' : 'var(--mc-border-subtle)'),
                fontSize: 'var(--mc-text-xs)',
              }}>
                <input type="checkbox" checked={kept} onChange={() => onToggleKeep(m.id)}
                  style={{ cursor: 'pointer' }} />
                <span style={{
                  display: 'inline-block', padding: '0.1rem 0.45rem', borderRadius: 999,
                  background: kept ? 'var(--mc-primary-600)' : 'var(--mc-bg-secondary)',
                  color: kept ? '#fff' : 'var(--mc-text-secondary)',
                  fontWeight: 600, minWidth: 70, textAlign: 'center',
                }}>{kept ? 'KEEP' : 'discard'}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ color: 'var(--mc-text-primary)', fontWeight: 500 }}>
                    id {m.id}{m.pubdate ? ` · ${m.pubdate.slice(0, 4)}` : ''} · {fmtBytes(m.file_size)} · SHA {shortSha(m.sha256)}
                  </div>
                  <div style={{ color: 'var(--mc-text-tertiary)', fontSize: '0.65rem',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={m.epub_path}>
                    {shortPath(m.epub_path)}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ApplyResultBanner({ result }: { result: Record<string, unknown> }) {
  const rows = result.rows_deleted as number;
  const files = result.files_deleted as number;
  const migrated = result.progress_migrated as number;
  const lost = result.progress_lost as number;
  const backup = result.backup as string;
  const errors = (result.errors as unknown[]) || [];
  return (
    <div style={{ ...card, padding: '0.65rem 0.85rem', borderColor: 'var(--mc-primary-500)',
      display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap',
      color: 'var(--mc-text-primary)', fontSize: 'var(--mc-text-sm)' }}>
      <Check size={16} color="var(--mc-primary-500)" />
      <span><strong>Applied.</strong> {rows} row(s) deleted</span>
      {files > 0 && <span>· {files} file(s) deleted from disk</span>}
      {migrated > 0 && <span>· {migrated} progress row(s) migrated</span>}
      {lost > 0 && <span style={{ color: 'var(--mc-warning-500, #f59e0b)' }}>· {lost} progress row(s) lost (newer kept)</span>}
      <span style={{ color: 'var(--mc-text-tertiary)' }}>· backup: {backup.split('/').pop()}</span>
      {errors.length > 0 && (
        <span style={{ color: 'var(--mc-error-500)' }}>· {errors.length} error(s)</span>
      )}
    </div>
  );
}

const iconBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 26, height: 26, borderRadius: 'var(--mc-radius-sm)',
  border: '1px solid var(--mc-border-default)', background: 'var(--mc-bg-tertiary)',
  color: 'var(--mc-text-primary)', cursor: 'pointer',
};
