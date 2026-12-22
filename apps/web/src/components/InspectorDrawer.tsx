import { useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Tag,
  X,
} from 'lucide-react';
import type { VisualNodeData } from '../api/client';

interface InspectorDrawerProps {
  node: VisualNodeData | null;
  onClose: () => void;
}

type KVList = Array<[string, string]>;

function toKV(obj: unknown): KVList {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.entries(obj as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)]);
}

function buildConstructSections(node: VisualNodeData): {
  attributes: KVList;
  inputs: KVList;
  outputs: KVList;
  metadata: KVList;
} {
  const details = node.details ?? {};
  const rawValues = (details.values ?? details.config ?? details) as Record<string, unknown>;
  const rawDef = (details.definition ?? rawValues) as Record<string, unknown>;
  const rawMeta = details.metadata;

  // Handle cloud-native output shapes (Azure / AWS / GCP) as well as normalized IR shapes
  const attributes: KVList = [];
  const inputs: KVList = [];
  const outputs: KVList = [];

  const kind = node.kind;
  const provider = node.provider;

  if (provider === 'reactflow' || provider === 'argo') {
    switch (kind) {
      case 'trigger':
        attributes.push(['Construct', 'Start / Trigger']);
        if (rawValues.triggerType) attributes.push(['Trigger Type', String(rawValues.triggerType)]);
        if (rawValues.method) attributes.push(['HTTP Method', String(rawValues.method)]);
        if (rawValues.path) attributes.push(['Path', String(rawValues.path)]);
        if (rawValues.scheduleCron) attributes.push(['Schedule', String(rawValues.scheduleCron)]);
        if (rawValues.intervalCount) attributes.push(['Interval', `${rawValues.intervalCount} ${rawValues.intervalUnit ?? 'Minute'}`]);
        if (rawValues.inputSchema) inputs.push(['Trigger Schema', JSON.stringify(rawValues.inputSchema, null, 2)]);
        else inputs.push(['Trigger Payload', 'Incoming request body / event payload']);
        outputs.push(['Trigger Output', '@triggerBody() / $.input / input']);
        break;

      case 'agent':
        attributes.push(['Construct', 'AI Agent Call']);
        attributes.push(['Agent Name', String(rawValues.agentName ?? '')]);
        if (rawValues.mode) attributes.push(['Runtime Mode', String(rawValues.mode)]);
        if (rawValues.endpoint || rawValues.runtimeArn || rawValues.harnessArn || rawValues.reasoningEngineId) {
          attributes.push([
            'Target Resource',
            String(rawValues.endpoint ?? rawValues.runtimeArn ?? rawValues.harnessArn ?? rawValues.reasoningEngineId),
          ]);
        }
        if (rawValues.prompt) inputs.push(['Prompt', String(rawValues.prompt)]);
        if (rawValues.inputMapping) inputs.push(['Input Mapping', JSON.stringify(rawValues.inputMapping, null, 2)]);
        if (rawValues.sessionId) inputs.push(['Session ID', String(rawValues.sessionId)]);
        outputs.push(['Output Variable', String(rawValues.outputVar ?? 'agent_result')]);
        break;

      case 'tool':
        attributes.push(['Construct', 'Serverless Tool / Function Call']);
        attributes.push(['Function Name', String(rawValues.functionName ?? '')]);
        attributes.push(['Method', String(rawValues.method ?? 'POST')]);
        if (rawValues.resourceId || rawValues.functionArn || rawValues.url) {
          attributes.push(['Resource', String(rawValues.resourceId ?? rawValues.functionArn ?? rawValues.url)]);
        }
        inputs.push(['Payload', rawValues.payload ? JSON.stringify(rawValues.payload, null, 2) : 'Workflow payload']);
        outputs.push(['Output Variable', String(rawValues.outputVar ?? 'tool_result')]);
        break;

      case 'http':
        attributes.push(['Construct', 'API / HTTP Call']);
        attributes.push(['Method', String(rawValues.method ?? 'GET')]);
        attributes.push(['URL', String(rawValues.url ?? '')]);
        if (rawValues.timeoutSeconds) attributes.push(['Timeout', `${rawValues.timeoutSeconds}s`]);
        if (rawValues.headers) inputs.push(['Headers', JSON.stringify(rawValues.headers, null, 2)]);
        if (rawValues.query) inputs.push(['Query Params', JSON.stringify(rawValues.query, null, 2)]);
        if (rawValues.body !== undefined) inputs.push(['Request Body', JSON.stringify(rawValues.body, null, 2)]);
        outputs.push(['Response Variable', String(rawValues.outputVar ?? 'http_response')]);
        break;

      case 'condition':
        attributes.push(['Construct', 'If / Else Branch']);
        attributes.push(['Expression', String(rawValues.expression ?? '')]);
        if (rawValues.left) inputs.push(['Left Operand', String(rawValues.left)]);
        if (rawValues.operator) inputs.push(['Operator', String(rawValues.operator)]);
        if (rawValues.right !== undefined) inputs.push(['Right Operand', JSON.stringify(rawValues.right)]);
        outputs.push(['Branches', 'true branch | false branch']);
        break;

      case 'switch':
        attributes.push(['Construct', 'Switch Router']);
        attributes.push(['Expression', String(rawValues.expression ?? '')]);
        inputs.push(['Cases', JSON.stringify(rawValues.cases ?? [], null, 2)]);
        outputs.push(['Branches', 'Matching case branch | default']);
        break;

      case 'loop':
        attributes.push(['Construct', rawValues.loopType === 'until' || rawValues.loopType === 'while' ? 'Until / While Loop' : 'For-Each Loop']);
        if (rawValues.loopType) attributes.push(['Loop Mode', String(rawValues.loopType)]);
        if (rawValues.maxConcurrency) attributes.push(['Max Concurrency', String(rawValues.maxConcurrency)]);
        if (rawValues.maxIterations) attributes.push(['Max Iterations', String(rawValues.maxIterations)]);
        inputs.push([
          rawValues.conditionExpression ? 'Loop Condition' : 'Items Expression',
          String(rawValues.conditionExpression ?? rawValues.itemsExpression ?? ''),
        ]);
        if (rawValues.itemVar) inputs.push(['Item Variable', String(rawValues.itemVar)]);
        outputs.push(['Body Steps', `${Array.isArray(rawValues.bodyNodes) ? rawValues.bodyNodes.length : 0} step(s)`]);
        break;

      case 'parallel':
        attributes.push(['Construct', 'Parallel Execution']);
        if (rawValues.maxConcurrency) attributes.push(['Concurrency Limit', String(rawValues.maxConcurrency)]);
        inputs.push([
          'Branches',
          Array.isArray(rawValues.branches)
            ? rawValues.branches.map((b: { name?: string }) => b.name).join(', ')
            : 'concurrent branches',
        ]);
        outputs.push(['Merged Results', 'Fan-in array of branch results']);
        break;

      case 'sequence':
        attributes.push(['Construct', 'Sequential Stage']);
        inputs.push([
          'Ordered Steps',
          Array.isArray(rawValues.nodes) ? rawValues.nodes.map((n: { label?: string }) => n.label).join(' -> ') : '0 steps',
        ]);
        outputs.push(['Stage Output', 'Output of final step in sequence']);
        break;

      case 'try_catch':
        attributes.push(['Construct', 'Try / Catch / Finally']);
        if (rawValues.errorEquals) attributes.push(['Catch ErrorEquals', JSON.stringify(rawValues.errorEquals)]);
        inputs.push(['Try Steps', `${Array.isArray(rawValues.tryNodes) ? rawValues.tryNodes.length : 0} step(s)`]);
        inputs.push(['Catch Steps', `${Array.isArray(rawValues.catchNodes) ? rawValues.catchNodes.length : 0} handler(s)`]);
        if (Array.isArray(rawValues.finallyNodes) && rawValues.finallyNodes.length > 0) {
          inputs.push(['Finally Steps', `${rawValues.finallyNodes.length} cleanup step(s)`]);
        }
        outputs.push(['Error Variable', String(rawValues.errorVar ?? 'err / $.errorInfo')]);
        break;

      case 'human_approval':
        attributes.push(['Construct', 'Human in the Loop (HITL)']);
        attributes.push(['Channel', String(rawValues.channel ?? 'webhook')]);
        if (rawValues.timeoutSeconds) attributes.push(['Approval Timeout', `${rawValues.timeoutSeconds}s`]);
        inputs.push(['Approval Prompt', String(rawValues.prompt ?? '')]);
        if (rawValues.approvers) inputs.push(['Approvers', JSON.stringify(rawValues.approvers)]);
        if (rawValues.callbackUrl) inputs.push(['Notification Endpoint', String(rawValues.callbackUrl)]);
        outputs.push(['Decision Output', String(rawValues.outputVar ?? 'approval_decision')]);
        break;

      case 'subworkflow':
        attributes.push(['Construct', 'Sub-Workflow Call']);
        attributes.push(['Target Workflow', String(rawValues.workflowName ?? '')]);
        attributes.push(['Wait For Completion', String(rawValues.waitForCompletion !== false)]);
        if (rawValues.inputMapping) inputs.push(['Input Mapping', JSON.stringify(rawValues.inputMapping, null, 2)]);
        outputs.push(['Output Variable', String(rawValues.outputVar ?? 'subworkflow_result')]);
        break;

      case 'wait':
        attributes.push(['Construct', 'Pause / Wait']);
        attributes.push(['Duration', `${String(rawValues.seconds ?? 10)}s`]);
        if (rawValues.reason) inputs.push(['Reason', String(rawValues.reason)]);
        outputs.push(['Resume Signal', 'Continues execution after delay']);
        break;

      case 'transform':
        attributes.push(['Construct', 'Transform / Compose']);
        if (rawValues.assignments) inputs.push(['Assignments', JSON.stringify(rawValues.assignments, null, 2)]);
        if (rawValues.expression) inputs.push(['Expression', JSON.stringify(rawValues.expression, null, 2)]);
        outputs.push(['Output Variable', String(rawValues.outputVar ?? 'transformed')]);
        break;

      case 'end':
        attributes.push(['Construct', 'Stop / Terminate']);
        attributes.push(['Status', String(rawValues.status ?? 'Succeeded')]);
        if (rawValues.error) inputs.push(['Error Code', String(rawValues.error)]);
        if (rawValues.cause) inputs.push(['Cause', String(rawValues.cause)]);
        outputs.push(['Return Value', rawValues.returnValue ? JSON.stringify(rawValues.returnValue) : 'Final workflow status']);
        break;

      default:
        attributes.push(...toKV(rawValues));
    }
  } else {
    // Cloud-Native Output Inspector (Azure Logic Apps / AWS Step Functions / GCP Cloud Workflows)
    attributes.push(['Cloud Target', provider.toUpperCase()]);
    attributes.push(['Cloud Construct', node.badge]);
    if (rawDef.Type) attributes.push(['ASL State Type', String(rawDef.Type)]);
    if (rawDef.type) attributes.push(['WDL Action Type', String(rawDef.type)]);
    if (rawDef.Resource) attributes.push(['Resource ARN', String(rawDef.Resource)]);
    if (rawDef.call) attributes.push(['Workflow Call', String(rawDef.call)]);
    if (rawDef.runAfter) attributes.push(['runAfter', JSON.stringify(rawDef.runAfter)]);
    if (rawDef.Next) attributes.push(['Next State', String(rawDef.Next)]);
    if (rawDef.End) attributes.push(['Terminal', 'End: true']);

    // Cloud Inputs
    if (rawDef.inputs) {
      for (const [k, v] of toKV(rawDef.inputs)) inputs.push([k, v]);
    } else if (rawDef.Parameters) {
      for (const [k, v] of toKV(rawDef.Parameters)) inputs.push([k, v]);
    } else if (rawDef.args) {
      for (const [k, v] of toKV(rawDef.args)) inputs.push([k, v]);
    } else if (rawDef.Choices || rawDef.expression || rawDef.switch || rawDef.for || rawDef.try || rawDef.assign) {
      const cfgSource = rawDef.Choices ?? rawDef.expression ?? rawDef.switch ?? rawDef.for ?? rawDef.try ?? rawDef.assign;
      inputs.push(['Control Config', JSON.stringify(cfgSource, null, 2)]);
    }

    // Cloud Outputs
    if (rawDef.ResultPath) outputs.push(['ResultPath', String(rawDef.ResultPath)]);
    if (rawDef.result) outputs.push(['Result Variable', String(rawDef.result)]);
    if ('return' in rawDef) outputs.push(['Return Expression', JSON.stringify(rawDef.return)]);
    if ('raise' in rawDef) outputs.push(['Raised Exception', JSON.stringify(rawDef.raise)]);
    if (rawDef.type === 'Response') outputs.push(['HTTP Response', JSON.stringify(rawDef.inputs)]);
    if (rawDef.type === 'Http' || rawDef.type === 'Function') {
      outputs.push(['Action Output', `@body('${node.label}')`]);
    }
    if (rawDef.type === 'HttpWebhook') {
      outputs.push(['Callback Output', `@body('${node.label}') (resumed via listCallbackUrl)`]);
    }
    if (outputs.length === 0) {
      outputs.push(['State Output', 'Passed to downstream step(s)']);
    }
  }

  return {
    attributes,
    inputs,
    outputs,
    metadata: toKV(rawMeta),
  };
}

export function InspectorDrawer({ node, onClose }: InspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'json'>('overview');
  const [copied, setCopied] = useState(false);

  if (!node) return null;

  const details = node.details ?? {};
  const { attributes, inputs, outputs, metadata } = buildConstructSections(node);
  const rawJson = JSON.stringify(details, null, 2);

  const copyJson = async () => {
    try {
      await navigator.clipboard.writeText(rawJson);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <aside className="inspector-drawer" aria-label="Node properties panel">
      <div className="inspector-header">
        <div className="inspector-header-meta">
          <span className={`tech-pill tech-${node.provider}`}>{node.badge}</span>
          <h3 className="inspector-title">{node.label}</h3>
          {node.subtitle && <p className="inspector-subtitle">{node.subtitle}</p>}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close properties panel">
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="inspector-tabs" role="tablist" aria-label="Properties panel views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={`inspector-tab ${activeTab === 'overview' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          Properties
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'json'}
          className={`inspector-tab ${activeTab === 'json' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('json')}
        >
          Raw JSON
        </button>
        <button
          type="button"
          className="inspector-copy-btn"
          onClick={() => void copyJson()}
          title="Copy node definition JSON"
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>

      {activeTab === 'overview' ? (
        <div className="inspector-scroll">
          {node.authBadge && (
            <div className="inspector-auth-card">
              <ShieldCheck size={16} aria-hidden="true" />
              <div>
                <div className="inspector-auth-title">Identity &amp; Authentication</div>
                <div className="inspector-auth-mode">{node.authBadge}</div>
              </div>
            </div>
          )}

          {node.resilienceBadge && (
            <div className="inspector-resilience-card">
              <RefreshCw size={16} aria-hidden="true" />
              <div>
                <div className="inspector-auth-title">Retry &amp; Timeout Policy</div>
                <div className="inspector-auth-mode">{node.resilienceBadge}</div>
              </div>
            </div>
          )}

          {attributes.length > 0 && (
            <div className="inspector-section">
              <div className="inspector-section-label">
                <Settings2 size={12} aria-hidden="true" /> Construct Attributes
              </div>
              <dl className="inspector-kv-list">
                {attributes.map(([k, v]) => (
                  <div key={k} className="inspector-kv-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {inputs.length > 0 && (
            <div className="inspector-section">
              <div className="inspector-section-label">
                <ArrowDownToLine size={12} aria-hidden="true" /> Inputs
              </div>
              <dl className="inspector-kv-list">
                {inputs.map(([k, v]) => (
                  <div key={k} className="inspector-kv-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {outputs.length > 0 && (
            <div className="inspector-section">
              <div className="inspector-section-label">
                <ArrowUpFromLine size={12} aria-hidden="true" /> Outputs
              </div>
              <dl className="inspector-kv-list">
                {outputs.map(([k, v]) => (
                  <div key={k} className="inspector-kv-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {metadata.length > 0 && (
            <div className="inspector-section">
              <div className="inspector-section-label">
                <Tag size={12} aria-hidden="true" /> Metadata
              </div>
              <dl className="inspector-kv-list">
                {metadata.map(([k, v]) => (
                  <div key={k} className="inspector-kv-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      ) : (
        <pre className="inspector-code" role="region" aria-label="Selected node JSON definition" tabIndex={0}>
          <code>{rawJson}</code>
        </pre>
      )}
    </aside>
  );
}
