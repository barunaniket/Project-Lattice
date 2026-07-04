import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  useNodesState,
  useEdgesState,
  Node,
  Edge,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { AskPanel } from './AskPanel.js';

// The daemon's health server exposes the live graph at /graph. Override with VITE_LATTICE_API.
const API_BASE: string = (import.meta as any).env?.VITE_LATTICE_API || 'http://localhost:8088';
const POLL_MS = 3000;

const TYPE_COLORS: Record<string, string> = {
  Policy: '#eab308',    // Yellow
  Condition: '#ef4444', // Red
  Action: '#10b981',    // Green
  Person: '#3b82f6',    // Blue
  System: '#06b6d4',    // Cyan
  Process: '#8b5cf6',   // Purple
};

interface GraphNode { id: string; type: string; label: string; status: string; mergedInto: string | null; }
interface GraphEdge {
  source: string; target: string; type: string;
  description: string | null; documentDate: string | null; validTo: string | null; active: boolean;
}
interface GraphHeal { id: string; kind: string; ts: number; targetRef: string; reverted: boolean; }
interface Queue { pending: number; processing: number; done: number; failed: number; }
interface GraphView {
  nodes: GraphNode[];
  edges: GraphEdge[];
  heals: GraphHeal[];
  ingest: Queue;
  brainQueue?: Queue;
  totalNodes?: number;
  totalEdges?: number;
  truncated?: boolean;
  generatedAt: number;
}

const EMPTY: GraphView = {
  nodes: [], edges: [], heals: [],
  ingest: { pending: 0, processing: 0, done: 0, failed: 0 },
  brainQueue: { pending: 0, processing: 0, done: 0, failed: 0 },
  totalNodes: 0, totalEdges: 0, truncated: false, generatedAt: 0,
};

/** Stable grid position per node id: first time a node appears it claims the next slot. */
function usePositioner() {
  const slots = useRef<Map<string, { x: number; y: number }>>(new Map());
  const next = useRef(0);
  return (id: string) => {
    const existing = slots.current.get(id);
    if (existing) return existing;
    const index = next.current++;
    const pos = { x: 120 + (index % 4) * 260, y: 120 + Math.floor(index / 4) * 190 };
    slots.current.set(id, pos);
    return pos;
  };
}

function toFlowNode(node: GraphNode, position: { x: number; y: number }): Node {
  const tombstoned = node.status === 'tombstoned';
  const color = TYPE_COLORS[node.type] || '#64748b';
  return {
    id: node.id,
    position,
    data: {
      label: tombstoned
        ? `⤳ ${node.label}\n(merged → ${node.mergedInto ?? '?'})`
        : `${(node.type || '').toUpperCase()}: ${node.label}`,
    },
    style: {
      background: tombstoned ? '#0f172a' : '#1e293b',
      color: tombstoned ? '#64748b' : '#f8fafc',
      border: `2px ${tombstoned ? 'dashed' : 'solid'} ${tombstoned ? '#475569' : color}`,
      borderRadius: '8px',
      padding: '12px',
      fontSize: '12px',
      fontWeight: 'bold',
      width: 210,
      whiteSpace: 'pre-line',
      opacity: tombstoned ? 0.5 : 1,
      boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.5)',
    },
  };
}

function toFlowEdge(edge: GraphEdge): Edge {
  const retired = !edge.active;
  return {
    id: `${edge.source}->${edge.type}->${edge.target}`,
    source: edge.source,
    target: edge.target,
    label: retired ? `${edge.type} (retired)` : edge.type,
    animated: !retired && (edge.type === 'TRIGGERS' || edge.type === 'OVERRIDES'),
    style: {
      stroke: retired ? '#475569' : '#64748b',
      strokeWidth: 2,
      strokeDasharray: retired ? '6 4' : undefined,
      opacity: retired ? 0.45 : 1,
    },
    labelStyle: { fill: retired ? '#64748b' : '#94a3b8', fontSize: 10, fontWeight: 'bold' },
  };
}

function Stat({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) {
  return (
    <span style={{ marginLeft: 16, fontSize: 12, color: '#94a3b8' }}>
      {label}: <strong style={{ color: color || '#e2e8f0' }}>{value}</strong>
    </span>
  );
}

const HEAL_KIND_COLOR: Record<string, string> = {
  timeline: '#f59e0b',
  dedup: '#a78bfa',
  redundancy: '#10b981',
  integrity: '#06b6d4',
};

/** Floating panel that lists recent self-heal events so healing is visible as it happens. */
function HealFeed({ heals }: { heals: GraphHeal[] }) {
  return (
    <div style={{ position: 'absolute', bottom: 16, left: 16, width: 360, maxHeight: '45%', zIndex: 5, background: 'rgba(17,24,39,0.95)', border: '1px solid #1f2937', borderRadius: 10, display: 'flex', flexDirection: 'column', boxShadow: '0 8px 24px rgba(0,0,0,0.5)' }}>
      <div style={{ padding: '10px 14px', borderBottom: '1px solid #1f2937', fontSize: 13, fontWeight: 600, color: '#e2e8f0' }}>
        🩹 Self-Heal Activity <span style={{ color: '#a78bfa' }}>({heals.length})</span>
      </div>
      <div style={{ overflowY: 'auto', padding: '6px 0' }}>
        {heals.length === 0 ? (
          <div style={{ padding: '12px 14px', fontSize: 12, color: '#64748b' }}>No heals yet — the graph is clean, or the loop hasn't run.</div>
        ) : (
          heals.map((h) => (
            <div key={h.id} style={{ padding: '6px 14px', fontSize: 11, borderBottom: '1px solid #0f172a', display: 'flex', gap: 8, alignItems: 'baseline' }}>
              <span style={{ color: HEAL_KIND_COLOR[h.kind] || '#94a3b8', fontWeight: 700, minWidth: 70 }}>{h.kind}</span>
              <span style={{ color: '#cbd5e1', flex: 1, wordBreak: 'break-all' }}>{h.targetRef}</span>
              {h.reverted && <span style={{ color: '#ef4444', fontWeight: 600 }}>reverted</span>}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function LatticeCanvas() {
  const positionFor = usePositioner();
  const [view, setView] = useState<GraphView>(EMPTY);
  const [connected, setConnected] = useState<boolean>(false);
  const [showRetired, setShowRetired] = useState<boolean>(true);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch(`${API_BASE}/graph`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: GraphView = await res.json();
        if (!cancelled) {
          setView(data);
          setConnected(true);
        }
      } catch {
        if (!cancelled) setConnected(false);
      }
    };
    tick();
    const handle = setInterval(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(handle);
    };
  }, []);

  useEffect(() => {
    const visibleNodes = showRetired ? view.nodes : view.nodes.filter((n) => n.status === 'active');
    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    setNodes(visibleNodes.map((n) => toFlowNode(n, positionFor(n.id))));
    setEdges(
      view.edges
        .filter((e) => (showRetired ? true : e.active))
        .filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target))
        .map(toFlowEdge)
    );
  }, [view, showRetired]);

  const counts = useMemo(() => {
    const active = view.nodes.filter((n) => n.status === 'active').length;
    const tombstoned = view.nodes.length - active;
    const retiredEdges = view.edges.filter((e) => !e.active).length;
    return { active, tombstoned, activeEdges: view.edges.length - retiredEdges, retiredEdges };
  }, [view]);

  const lastHeal = view.heals[0];

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: '#0b0f19' }}>
      <div style={{ padding: '12px 24px', background: '#111827', borderBottom: '1px solid #1f2937', zIndex: 4, display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: '#fff' }}>
          Project Lattice
          <span style={{ color: connected ? '#10b981' : '#ef4444', fontSize: 12, marginLeft: 8, padding: '2px 8px', background: connected ? '#064e3b' : '#450a0a', borderRadius: 12 }}>
            {connected ? 'Live · Self-Healing' : 'Daemon offline'}
          </span>
        </h2>
        <Stat label="Nodes" value={view.truncated ? `${counts.active} / ${view.totalNodes}` : counts.active} color="#06b6d4" />
        <Stat label="Merged" value={counts.tombstoned} color="#64748b" />
        <Stat label="Edges" value={counts.activeEdges} color="#94a3b8" />
        <Stat label="Retired" value={counts.retiredEdges} color="#64748b" />
        <Stat label="Queue" value={`${view.ingest.pending}p / ${view.ingest.processing}r / ${view.ingest.done}d / ${view.ingest.failed}f`} />
        {view.brainQueue && (
          <Stat label="Brain Q" value={`${view.brainQueue.pending}p / ${view.brainQueue.processing}r / ${view.brainQueue.done}d`} color="#a78bfa" />
        )}
        <Stat label="Heals" value={view.heals.length} color="#a78bfa" />
        {lastHeal && <Stat label="Last" value={`${lastHeal.kind}${lastHeal.reverted ? ' (reverted)' : ''}`} color="#a78bfa" />}
        <label style={{ marginLeft: 'auto', fontSize: 12, color: '#94a3b8', cursor: 'pointer' }}>
          <input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} style={{ marginRight: 6 }} />
          show merged / retired
        </label>
      </div>
      <div style={{ flex: 1, position: 'relative' }}>
        {(connected || view.nodes.length > 0) && <HealFeed heals={view.heals} />}
        {connected && <AskPanel apiBase={API_BASE} />}
        {!connected && view.nodes.length === 0 ? (
          <div style={{ display: 'flex', height: '100%', alignItems: 'center', justifyContent: 'center', color: '#64748b', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 16 }}>Waiting for the Lattice daemon…</div>
            <div style={{ fontSize: 12 }}>Run <code style={{ color: '#94a3b8' }}>npm run daemon</code>, then <code style={{ color: '#94a3b8' }}>npm run demo</code>. Polling <code style={{ color: '#94a3b8' }}>{API_BASE}/graph</code></div>
          </div>
        ) : (
          <ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} fitView>
            <Background color="#334155" gap={16} size={1} />
            <Controls />
            <MiniMap nodeColor={() => '#1e293b'} style={{ background: '#111827' }} />
          </ReactFlow>
        )}
      </div>
    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById('root')!);
root.render(<LatticeCanvas />);
