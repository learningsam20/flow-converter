import dagre from '@dagrejs/dagre';
import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { VisualGraph, VisualNodeData } from '../api/client';

const NODE_WIDTH = 256;
const NODE_HEIGHT = 96;

/**
 * Applies Dagre top-to-bottom layout to parsed cloud-native / Argo graphs,
 * while preserving explicit React Flow node positions when meaningful.
 */
export function layoutVisualGraph(graph: VisualGraph): {
  nodes: Node<VisualNodeData & Record<string, unknown>>[];
  edges: Edge[];
} {
  const usePreservedPositions =
    graph.provider === 'reactflow' &&
    graph.nodes.some((n) => n.position && (n.position.x !== 0 || n.position.y !== 0));

  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: 'TB', nodesep: 48, ranksep: 68, marginx: 24, marginy: 24 });

  for (const node of graph.nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of graph.edges) {
    if (g.hasNode(edge.source) && g.hasNode(edge.target)) {
      g.setEdge(edge.source, edge.target);
    }
  }

  if (!usePreservedPositions) {
    dagre.layout(g);
  }

  const nodes: Node<VisualNodeData & Record<string, unknown>>[] = graph.nodes.map((node) => {
    const dagrePos = g.node(node.id);
    const position = usePreservedPositions
      ? node.position
      : {
          x: (dagrePos?.x ?? 0) - NODE_WIDTH / 2,
          y: (dagrePos?.y ?? 0) - NODE_HEIGHT / 2,
        };

    return {
      id: node.id,
      type: 'workflowNode',
      position,
      data: {
        ...node.data,
      },
    };
  });

  const strokeByProvider: Record<VisualGraph['provider'], string> = {
    reactflow: '#6366f1',
    argo: '#f97316',
    azure: '#0078d4',
    aws: '#ff9900',
    gcp: '#1a73e8',
  };
  const stroke = strokeByProvider[graph.provider] ?? '#64748b';

  const edges: Edge[] = graph.edges.map((edge) => {
    const isError = Boolean(edge.data?.isError);
    const edgeStroke = isError ? '#f43f5e' : stroke;
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: edge.label,
      animated: Boolean(edge.animated),
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed, color: edgeStroke, width: 16, height: 16 },
      style: {
        stroke: edgeStroke,
        strokeWidth: 1.8,
        ...(isError ? { strokeDasharray: '6 4' } : {}),
      },
      labelStyle: { fill: isError ? '#fda4af' : '#e2e8f0', fontSize: 11, fontWeight: 600 },
      labelBgStyle: { fill: isError ? '#4c0519' : '#1e293b', fillOpacity: 0.92 },
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 4,
    };
  });

  return { nodes, edges };
}
