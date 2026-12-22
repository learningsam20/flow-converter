import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Clock,
  Columns3,
  GitBranch,
  Globe,
  ListOrdered,
  PauseCircle,
  Play,
  RefreshCw,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  UserCheck,
  Workflow,
  Zap,
} from 'lucide-react';
import type { VisualNodeData } from '../api/client';

function KindIcon({ kind }: { kind: string }) {
  const props = { size: 15, strokeWidth: 2.1, 'aria-hidden': true as const };
  switch (kind) {
    case 'trigger':
      return <Play {...props} />;
    case 'agent':
      return <Bot {...props} />;
    case 'tool':
      return <Zap {...props} />;
    case 'http':
      return <Globe {...props} />;
    case 'condition':
    case 'switch':
      return <GitBranch {...props} />;
    case 'loop':
      return <Repeat {...props} />;
    case 'parallel':
      return <Columns3 {...props} />;
    case 'sequence':
      return <ListOrdered {...props} />;
    case 'try_catch':
      return <ShieldAlert {...props} />;
    case 'human_approval':
      return <UserCheck {...props} />;
    case 'subworkflow':
      return <Workflow {...props} />;
    case 'wait':
      return <PauseCircle {...props} />;
    case 'end':
      return <CheckCircle2 {...props} />;
    default:
      return <SlidersHorizontal {...props} />;
  }
}

export function WorkflowNodeCard({ data, selected }: NodeProps) {
  const nodeData = data as unknown as VisualNodeData;
  const providerClass = `provider-${nodeData.provider}`;
  const kindClass = `kind-${nodeData.kind}`;

  return (
    <div className={`wf-node ${providerClass} ${kindClass} ${selected ? 'is-selected' : ''}`}>
      <Handle type="target" position={Position.Top} className="wf-handle" />

      <div className="wf-node-header">
        <span className={`wf-node-icon icon-${nodeData.kind}`}>
          <KindIcon kind={nodeData.kind} />
        </span>
        <span className="wf-node-badge">{nodeData.badge}</span>
        <span className="wf-inspect-hint" aria-hidden="true">
          <ArrowUpRight size={13} />
        </span>
      </div>

      <div className="wf-node-title" title={nodeData.label}>
        {nodeData.label}
      </div>

      {nodeData.subtitle && (
        <div className="wf-node-subtitle" title={nodeData.subtitle}>
          {nodeData.subtitle}
        </div>
      )}

      {(nodeData.authBadge || nodeData.resilienceBadge) && (
        <div className="wf-pills-row">
          {nodeData.authBadge && (
            <span className="wf-auth-pill" title={`Auth / Identity: ${nodeData.authBadge}`}>
              <ShieldCheck size={10} aria-hidden="true" />
              <span>{nodeData.authBadge}</span>
            </span>
          )}
          {nodeData.resilienceBadge && (
            <span className="wf-resilience-pill" title={`Resilience: ${nodeData.resilienceBadge}`}>
              <RefreshCw size={10} aria-hidden="true" />
              <span>{nodeData.resilienceBadge}</span>
            </span>
          )}
        </div>
      )}

      <Handle type="source" position={Position.Bottom} className="wf-handle" />
    </div>
  );
}
