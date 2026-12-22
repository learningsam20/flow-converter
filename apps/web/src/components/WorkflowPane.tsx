import { useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Node,
} from '@xyflow/react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Expand,
  Maximize,
  Minimize2,
  Network,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { DataFormat, ValidationReport, VisualGraph, VisualNodeData, WorkflowFileMeta } from '../api/client';
import { layoutVisualGraph } from '../utils/layout';
import { CodeViewer } from './CodeViewer';
import { WorkflowNodeCard } from './WorkflowNodeCard';

const nodeTypes = {
  workflowNode: WorkflowNodeCard,
};

interface WorkflowPaneProps {
  side: 'input' | 'output';
  title: string;
  files: WorkflowFileMeta[];
  selectedFilename: string;
  onSelectFilename: (filename: string) => void;
  graph: VisualGraph | null;
  rawContent: string;
  validation?: ValidationReport | null;
  onOpenValidation?: () => void;
  isLoading: boolean;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onSelectNode: (nodeData: VisualNodeData) => void;
}

function GraphCanvas({
  graph,
  isExpanded,
  zoomSignal,
  onZoomChange,
  onSelectNode,
}: {
  graph: VisualGraph;
  isExpanded: boolean;
  zoomSignal: { seq: number; action: 'in' | 'out' | 'fit' } | null;
  onZoomChange: (zoomPct: number) => void;
  onSelectNode: (data: VisualNodeData) => void;
}) {
  const { fitView, zoomIn, zoomOut, getZoom } = useReactFlow();
  const { nodes, edges } = useMemo(() => layoutVisualGraph(graph), [graph]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fitView({ padding: 0.18, duration: 220 }).then(() => {
        onZoomChange(Math.round(getZoom() * 100));
      });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [graph, isExpanded, fitView, getZoom, onZoomChange]);

  useEffect(() => {
    if (!zoomSignal) return;
    if (zoomSignal.action === 'in') {
      void zoomIn({ duration: 150 }).then(() => onZoomChange(Math.round(getZoom() * 100)));
    } else if (zoomSignal.action === 'out') {
      void zoomOut({ duration: 150 }).then(() => onZoomChange(Math.round(getZoom() * 100)));
    } else {
      void fitView({ padding: 0.18, duration: 200 }).then(() => onZoomChange(Math.round(getZoom() * 100)));
    }
  }, [zoomSignal, zoomIn, zoomOut, fitView, getZoom, onZoomChange]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={{ padding: 0.18 }}
      minZoom={0.15}
      maxZoom={2.5}
      zoomOnScroll
      zoomOnPinch
      panOnDrag
      nodesDraggable={false}
      nodesConnectable={false}
      onMoveEnd={(_evt, viewport) => onZoomChange(Math.round(viewport.zoom * 100))}
      onNodeClick={(_evt, node: Node) => {
        onSelectNode(node.data as unknown as VisualNodeData);
      }}
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="rgba(148, 163, 184, 0.18)" />
      <Controls showInteractive={false} showZoom showFitView />
      <MiniMap
        pannable
        zoomable
        nodeColor={(n) => {
          const d = n.data as unknown as VisualNodeData;
          if (d?.provider === 'azure') return '#0078d4';
          if (d?.provider === 'aws') return '#ff9900';
          if (d?.provider === 'gcp') return '#1a73e8';
          if (d?.provider === 'argo') return '#f97316';
          return '#6366f1';
        }}
        maskColor="rgba(10, 15, 28, 0.72)"
      />
    </ReactFlow>
  );
}

const PROVIDER_LABELS: Record<string, string> = {
  reactflow: 'React Flow',
  argo: 'Argo Workflows',
  azure: 'Azure Logic Apps',
  aws: 'AWS Step Functions',
  gcp: 'GCP Cloud Workflows',
};

export function WorkflowPane({
  side,
  title,
  files,
  selectedFilename,
  onSelectFilename,
  graph,
  rawContent,
  validation,
  onOpenValidation,
  isLoading,
  isExpanded,
  onToggleExpand,
  onSelectNode,
}: WorkflowPaneProps) {
  const [viewMode, setViewMode] = useState<'graph' | 'code'>('graph');
  const [graphZoomPct, setGraphZoomPct] = useState(100);
  const [codeFontSize, setCodeFontSize] = useState(13);
  const [zoomSignal, setZoomSignal] = useState<{ seq: number; action: 'in' | 'out' | 'fit' } | null>(null);

  const selectId = `select-${side}-workflow`;
  const provider = graph?.provider;
  const activeMeta = files.find((f) => f.name === selectedFilename);
  const codeLanguage: DataFormat =
    activeMeta?.format ?? (/\.ya?ml$/i.test(selectedFilename) || !rawContent.trim().startsWith('{') ? 'yaml' : 'json');

  const triggerZoom = (action: 'in' | 'out' | 'fit') => {
    if (viewMode === 'code') {
      if (action === 'in') setCodeFontSize((s) => Math.min(22, s + 2));
      else if (action === 'out') setCodeFontSize((s) => Math.max(10, s - 2));
      else setCodeFontSize(13);
      return;
    }
    setZoomSignal((prev) => ({ seq: (prev?.seq ?? 0) + 1, action }));
  };

  const hasErrorEdges = Boolean(graph?.edges.some((e) => e.data?.isError));

  return (
    <section
      className={`studio-pane pane-${side} ${isExpanded ? 'is-expanded' : ''}`}
      aria-label={`${title} panel`}
    >
      <div className="pane-header">
        <div className="pane-header-top">
          <div className="pane-title-group">
            <span className={`pane-dot ${side === 'input' ? 'dot-input' : 'dot-output'}`} aria-hidden="true" />
            <h2 className="pane-heading">{title}</h2>
            {provider && (
              <span className={`tech-pill tech-${provider}`}>
                {PROVIDER_LABELS[provider] ?? provider}
              </span>
            )}
            {graph && (
              <span className="stat-chip">
                {graph.nodes.length} nodes · {graph.edges.length} edges
              </span>
            )}
            {side === 'output' && validation && (
              <button
                type="button"
                className={`validation-pill ${validation.valid ? 'is-valid' : 'is-invalid'}`}
                onClick={onOpenValidation}
                title="Click to inspect cloud-native verification checks"
              >
                {validation.valid ? (
                  <CheckCircle2 size={12} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={12} aria-hidden="true" />
                )}
                <span>
                  {validation.valid
                    ? `Verified (${validation.passedCount}/${validation.totalCount})`
                    : `${validation.errors.length} Error(s)`}
                </span>
              </button>
            )}
          </div>

          <div className="pane-actions-right">
            <div className="zoom-group" role="group" aria-label={`${title} zoom controls`}>
              <button
                type="button"
                className="icon-btn"
                onClick={() => triggerZoom('out')}
                title="Zoom out"
                aria-label="Zoom out"
              >
                <ZoomOut size={13} aria-hidden="true" />
              </button>
              <span className="zoom-readout">
                {viewMode === 'graph' ? `${graphZoomPct}%` : `${codeFontSize}px`}
              </span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => triggerZoom('in')}
                title="Zoom in"
                aria-label="Zoom in"
              >
                <ZoomIn size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => triggerZoom('fit')}
                title="Fit to screen / Reset zoom"
                aria-label="Fit to screen"
              >
                <Maximize size={13} aria-hidden="true" />
              </button>
            </div>

            <div className="segmented-control" role="group" aria-label={`${title} view mode`}>
              <button
                type="button"
                className={`seg-btn ${viewMode === 'graph' ? 'is-active' : ''}`}
                onClick={() => setViewMode('graph')}
                title="Visual Flow Graph"
              >
                <Network size={13} aria-hidden="true" />
                <span>Visual</span>
              </button>
              <button
                type="button"
                className={`seg-btn ${viewMode === 'code' ? 'is-active' : ''}`}
                onClick={() => setViewMode('code')}
                title="Syntax-Highlighted Code"
              >
                <Code2 size={13} aria-hidden="true" />
                <span>Code</span>
              </button>
            </div>

            <button
              type="button"
              className="icon-btn"
              onClick={onToggleExpand}
              aria-label={isExpanded ? `Collapse ${title} to side-by-side` : `Expand ${title} full screen`}
              title={isExpanded ? 'Restore side-by-side view (Esc)' : 'Expand full screen'}
            >
              {isExpanded ? <Minimize2 size={14} aria-hidden="true" /> : <Expand size={14} aria-hidden="true" />}
            </button>
          </div>
        </div>

        <div className="pane-file-bar">
          <label htmlFor={selectId} className="pane-file-label">
            {side === 'input' ? 'input/' : 'output/'}
          </label>
          <select
            id={selectId}
            className="pane-select"
            value={selectedFilename}
            onChange={(e) => onSelectFilename(e.target.value)}
            disabled={files.length === 0}
          >
            {files.length === 0 && <option value="">No files in {side}/</option>}
            {files.map((f) => (
              <option key={f.name} value={f.name}>
                {f.name} — {f.detectedType} ({f.format.toUpperCase()})
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="pane-body">
        <div className="pane-canvas-host">
          {isLoading ? (
            <div className="pane-empty">
              <div className="empty-spinner" aria-hidden="true" />
              <span>Loading workflow definition...</span>
            </div>
          ) : viewMode === 'code' ? (
            rawContent ? (
              <CodeViewer
                content={rawContent}
                language={codeLanguage}
                fontSize={codeFontSize}
                ariaLabel={`${title} raw definition`}
              />
            ) : (
              <div className="pane-empty">No workflow code loaded yet.</div>
            )
          ) : !graph ? (
            <div className="pane-empty">
              {side === 'input'
                ? 'Select or upload an input workflow (React Flow or Argo YAML/JSON).'
                : 'Select a converted output workflow or click Transform to generate one.'}
            </div>
          ) : (
            <>
              <ReactFlowProvider>
                <GraphCanvas
                  graph={graph}
                  isExpanded={isExpanded}
                  zoomSignal={zoomSignal}
                  onZoomChange={setGraphZoomPct}
                  onSelectNode={onSelectNode}
                />
              </ReactFlowProvider>
              <div className="canvas-legend" aria-hidden="true">
                <span className="legend-item">
                  <span className={`legend-line line-${graph.provider}`} /> Flow
                </span>
                {hasErrorEdges && (
                  <span className="legend-item">
                    <span className="legend-line line-error" /> Error / Catch
                  </span>
                )}
                <span className="legend-tip">Click any node to inspect values &amp; metadata</span>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
