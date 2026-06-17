import React, { useMemo } from 'react';
import ReactDOM from 'react-dom/client';
import { ReactFlow, Background, Controls, MiniMap, useNodesState, useEdgesState } from '@xyflow/react';
import '@xyflow/react/dist/style.css';

// Import our dynamically updated backend graph file directly!
import dynamicGraphData from './lattice-state.json';

const TYPE_COLORS: Record<string, string> = {
  Policy: '#eab308',    // Yellow
  Condition: '#ef4444', // Red
  Action: '#10b981',    // Green
  Person: '#3b82f6',    // Blue
  System: '#06b6d4',    // Cyan
  Process: '#8b5cf6',   // Purple
};

function LatticeCanvas() {
  const initialNodes = useMemo(() => {
    return dynamicGraphData.nodes.map((node, index) => ({
      id: node.id,
      data: { label: `${node.type.toUpperCase()}: ${node.label}` },
      // Automatically arranges nodes in a neat grid pattern
      position: { x: 150 + (index % 3) * 250, y: 150 + Math.floor(index / 3) * 200 },
      style: {
        background: '#1e293b',
        color: '#f8fafc',
        border: `2px solid ${TYPE_COLORS[node.type] || '#64748b'}`,
        borderRadius: '8px',
        padding: '12px',
        fontSize: '12px',
        fontWeight: 'bold',
        boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.5)',
        width: 200
      }
    }));
  }, []);

  const initialEdges = useMemo(() => {
    return dynamicGraphData.edges.map((edge, index) => ({
      id: `e-${index}`,
      source: edge.source,
      target: edge.target,
      label: edge.type,
      animated: edge.type === 'TRIGGERS' || edge.type === 'OVERRIDES',
      style: { stroke: '#64748b', strokeWidth: 2 },
      labelStyle: { fill: '#94a3b8', fontSize: 10, fontWeight: 'bold', fillOpacity: 0.8 }
    }));
  }, []);

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: '#0b0f19' }}>
      <div style={{ padding: '16px 24px', background: '#111827', borderBottom: '1px solid #1f2937', zIndex: 4 }}>
        <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 600, color: '#fff' }}>
          Project Lattice <span style={{ color: '#10b981', fontSize: '12px', marginLeft: '8px', padding: '2px 8px', background: '#064e3b', borderRadius: '12px' }}>Live State Grid</span>
        </h2>
      </div>
      <div style={{ flex: 1 }}>
        <ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} fitView>
          <Background color="#334155" gap={16} size={1} />
          <Controls />
          <MiniMap nodeColor={() => '#1e293b'} style={{ background: '#111827' }} />
        </ReactFlow>
      </div>
    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById('root')!);
root.render(<LatticeCanvas />);