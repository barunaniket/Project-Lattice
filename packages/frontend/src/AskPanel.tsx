/**
 * Ask the brain (T3) — the employee-facing query surface, as an overlay panel on the canvas.
 * Wraps GET /ask: grounded answer + confidence badge + citations back to the sources. Collapsible so
 * the canvas stays a canvas; Enter submits; errors and "don't know" refusals render honestly.
 */

import React, { useState } from 'react';

interface Citation {
  n: number;
  kind: 'passage' | 'community';
  sourceClass?: string;
  sourceRef?: string;
  docId?: string;
  confidence?: number;
  snippet: string;
}

interface Answer {
  question: string;
  mode: string;
  answer: string;
  confidence: number;
  confidenceLabel: string;
  citations: Citation[];
  usedGraph: boolean;
}

const CONFIDENCE_COLORS: Record<string, string> = {
  high: '#10b981',
  medium: '#eab308',
  low: '#ef4444',
};

export function AskPanel({ apiBase }: { apiBase: string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);

  const ask = async () => {
    const question = q.trim();
    if (!question || busy) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      const res = await fetch(`${apiBase}/ask?q=${encodeURIComponent(question)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setAnswer((await res.json()) as Answer);
    } catch (e) {
      setError((e as Error).message || 'request failed');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        style={{
          position: 'absolute', bottom: 16, right: 16, zIndex: 6,
          background: '#1d4ed8', color: '#fff', border: 'none', borderRadius: 20,
          padding: '10px 18px', fontSize: 14, fontWeight: 600, cursor: 'pointer',
          boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
        }}
      >
        💬 Ask the brain
      </button>
    );
  }

  const confColor = answer ? (CONFIDENCE_COLORS[answer.confidenceLabel] ?? '#94a3b8') : '#94a3b8';

  return (
    <div
      style={{
        position: 'absolute', bottom: 16, right: 16, width: 420, maxHeight: '70%', zIndex: 6,
        background: 'rgba(17,24,39,0.97)', border: '1px solid #1f2937', borderRadius: 10,
        display: 'flex', flexDirection: 'column', boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
        color: '#e2e8f0', fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', padding: '10px 12px', borderBottom: '1px solid #1f2937' }}>
        <strong style={{ fontSize: 14 }}>Ask the brain</strong>
        <button
          onClick={() => setOpen(false)}
          style={{ marginLeft: 'auto', background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 16 }}
          aria-label="close"
        >
          ×
        </button>
      </div>

      <div style={{ display: 'flex', gap: 8, padding: 12 }}>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && ask()}
          placeholder="Who owns the billing service?"
          style={{
            flex: 1, background: '#0b0f19', border: '1px solid #334155', borderRadius: 8,
            padding: '8px 10px', color: '#f8fafc', fontSize: 13, outline: 'none',
          }}
        />
        <button
          onClick={ask}
          disabled={busy || !q.trim()}
          style={{
            background: busy ? '#334155' : '#1d4ed8', color: '#fff', border: 'none', borderRadius: 8,
            padding: '8px 14px', fontWeight: 600, cursor: busy ? 'wait' : 'pointer',
          }}
        >
          {busy ? '…' : 'Ask'}
        </button>
      </div>

      <div style={{ overflowY: 'auto', padding: '0 12px 12px' }}>
        {error && (
          <div style={{ color: '#fca5a5', padding: '8px 10px', background: '#450a0a', borderRadius: 8 }}>
            {error} — is the daemon running?
          </div>
        )}
        {answer && (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 11, color: confColor, border: `1px solid ${confColor}`, borderRadius: 10, padding: '1px 8px' }}>
                {answer.confidenceLabel} confidence · {(answer.confidence * 100).toFixed(0)}%
              </span>
              <span style={{ fontSize: 11, color: '#94a3b8', border: '1px solid #334155', borderRadius: 10, padding: '1px 8px' }}>
                {answer.mode}
              </span>
              {answer.usedGraph && (
                <span style={{ fontSize: 11, color: '#a78bfa', border: '1px solid #4c1d95', borderRadius: 10, padding: '1px 8px' }}>
                  graph-grounded
                </span>
              )}
            </div>
            <div style={{ lineHeight: 1.5, whiteSpace: 'pre-wrap', marginBottom: 10 }}>{answer.answer}</div>
            {answer.citations.length > 0 && (
              <div>
                <div style={{ fontSize: 11, color: '#64748b', textTransform: 'uppercase', marginBottom: 4 }}>Sources</div>
                {answer.citations.map((c) => (
                  <div key={c.n} style={{ padding: '6px 8px', background: '#0b0f19', borderRadius: 8, marginBottom: 6, border: '1px solid #1f2937' }}>
                    <div style={{ color: '#94a3b8', fontSize: 11, marginBottom: 2 }}>
                      [{c.n}] {c.kind === 'community' ? 'theme' : c.sourceClass ?? 'source'}
                      {c.sourceRef ? ` · ${c.sourceRef}` : c.docId ? ` · ${c.docId}` : ''}
                      {typeof c.confidence === 'number' ? ` · ${(c.confidence * 100).toFixed(0)}%` : ''}
                    </div>
                    <div style={{ color: '#cbd5e1' }}>{c.snippet}…</div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {!answer && !error && !busy && (
          <div style={{ color: '#64748b', padding: '4px 2px' }}>
            Grounded answers with citations, straight from the company brain. Facts marked retired are never used.
          </div>
        )}
      </div>
    </div>
  );
}
