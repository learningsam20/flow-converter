import { FlowParseError } from '../errors.js';
import type {
  AuthConfig,
  CloudConfig,
  IREdge,
  IRNode,
  NodeConfig,
  NodeKind,
  VisualEdge,
  VisualGraph,
  VisualNode,
  WorkflowIR,
} from '../ir/types.js';
import {
  buildUniqueIdMap,
  formatAuthBadge,
  formatResilienceBadge,
  isErrorBranch,
  normalizeAuthConfig,
  normalizeErrorPolicy,
  sanitizeId,
} from '../ir/utils.js';
import { assertSafeUrl, sanitizeHeaders, SECURITY_LIMITS } from '../security.js';

interface RawRFNode {
  id: string;
  type?: string;
  parentId?: string;
  parentNode?: string;
  position?: { x?: number; y?: number };
  data?: Record<string, unknown>;
}

interface RawRFEdge {
  id?: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
  data?: Record<string, unknown>;
}

const KIND_ALIASES: Record<string, NodeKind> = {
  trigger: 'trigger',
  start: 'trigger',
  input: 'trigger',
  webhook: 'trigger',
  agent: 'agent',
  'ai-agent': 'agent',
  ai_agent: 'agent',
  'llm-agent': 'agent',
  'foundry-agent': 'agent',
  agentcore: 'agent',
  'gemini-agent': 'agent',
  tool: 'tool',
  function: 'tool',
  lambda: 'tool',
  'azure-function': 'tool',
  'cloud-function': 'tool',
  'cloud-run': 'tool',
  http: 'http',
  'http-request': 'http',
  http_request: 'http',
  api: 'http',
  rest: 'http',
  condition: 'condition',
  if: 'condition',
  switch: 'switch',
  router: 'switch',
  choice: 'switch',
  loop: 'loop',
  foreach: 'loop',
  'for-each': 'loop',
  map: 'loop',
  iterate: 'loop',
  parallel: 'parallel',
  fanout: 'parallel',
  fork: 'parallel',
  sequence: 'sequence',
  sequential: 'sequence',
  steps: 'sequence',
  try_catch: 'try_catch',
  'try-catch': 'try_catch',
  try: 'try_catch',
  exception_handler: 'try_catch',
  wait: 'wait',
  pause: 'wait',
  delay: 'wait',
  sleep: 'wait',
  human_approval: 'human_approval',
  'human-in-the-loop': 'human_approval',
  human_in_the_loop: 'human_approval',
  hitl: 'human_approval',
  approval: 'human_approval',
  manual_approval: 'human_approval',
  subworkflow: 'subworkflow',
  'sub-workflow': 'subworkflow',
  child_workflow: 'subworkflow',
  call_workflow: 'subworkflow',
  transform: 'transform',
  compose: 'transform',
  assign: 'transform',
  pass: 'transform',
  code: 'transform',
  end: 'end',
  output: 'end',
  succeed: 'end',
  fail: 'end',
  return: 'end',
  terminate: 'end',
};

function resolveNodeKind(node: RawRFNode): NodeKind {
  const data = node.data ?? {};
  const candidates = [data.kind, data.nodeType, data.stepType, node.type, data.label];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const key = raw.trim().toLowerCase();
    if (KIND_ALIASES[key]) return KIND_ALIASES[key];
  }
  if (data.agentName || data.reasoningEngineId || data.runtimeArn || data.harnessArn) return 'agent';
  if (data.functionName || data.functionArn || data.resourceId) return 'tool';
  if (data.url || data.uri) return 'http';
  return 'transform';
}

function extractAuth(data: Record<string, unknown>, workflowAuth?: AuthConfig): AuthConfig | undefined {
  const rawAuth = data.auth ?? data.identity ?? data.security;
  const parsed = normalizeAuthConfig(rawAuth);
  if (parsed) return parsed;
  if (data.agentIdentityId || data.blueprintId || data.workloadIdentityArn || data.spiffeId) {
    return normalizeAuthConfig({ mode: 'agent_identity', ...data });
  }
  return workflowAuth;
}

function buildNodeConfig(
  kind: NodeKind,
  label: string,
  data: Record<string, unknown>,
  childNodes: IRNode[],
  childEdges: IREdge[],
  workflowAuth: AuthConfig | undefined,
  depth: number,
): NodeConfig {
  const auth = extractAuth(data, workflowAuth);

  switch (kind) {
    case 'trigger':
      return {
        kind: 'trigger',
        triggerType: (data.triggerType as 'http' | 'manual' | 'schedule' | 'event') ?? 'http',
        method: (data.method as string) ?? 'POST',
        path: data.path as string | undefined,
        scheduleCron: data.scheduleCron as string | undefined,
        intervalCount: typeof data.intervalCount === 'number' ? data.intervalCount : undefined,
        intervalUnit: data.intervalUnit as 'Second' | 'Minute' | 'Hour' | 'Day' | undefined,
        inputSchema: data.inputSchema as Record<string, unknown> | undefined,
        auth,
      };
    case 'agent':
      return {
        kind: 'agent',
        agentName: String(data.agentName ?? data.agent ?? sanitizeId(label, 'agent')),
        prompt: data.prompt as string | undefined,
        inputMapping: data.inputMapping ?? data.input,
        outputVar: (data.outputVar as string) ?? sanitizeId(label, 'agent') + '_result',
        endpoint: data.endpoint ? assertSafeUrl(String(data.endpoint), 'Agent endpoint') : undefined,
        account: data.account as string | undefined,
        project: data.project as string | undefined,
        region: data.region as string | undefined,
        mode: (data.mode as 'runtime' | 'harness') ?? 'runtime',
        runtimeArn: data.runtimeArn as string | undefined,
        harnessArn: data.harnessArn as string | undefined,
        reasoningEngineId: data.reasoningEngineId as string | undefined,
        sessionId: data.sessionId as string | undefined,
        auth: auth ?? { mode: 'agent_identity', identityType: 'agent_identity' },
      };
    case 'tool':
      return {
        kind: 'tool',
        functionName: String(data.functionName ?? data.toolName ?? sanitizeId(label, 'tool')),
        method: (String(data.method ?? 'POST').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'),
        payload: data.payload ?? data.body,
        outputVar: (data.outputVar as string) ?? sanitizeId(label, 'tool') + '_result',
        resourceId: data.resourceId as string | undefined,
        functionApp: data.functionApp as string | undefined,
        resourceGroup: data.resourceGroup as string | undefined,
        subscriptionId: data.subscriptionId as string | undefined,
        functionArn: data.functionArn as string | undefined,
        url: data.url ? assertSafeUrl(String(data.url), 'Tool URL') : undefined,
        region: data.region as string | undefined,
        project: data.project as string | undefined,
        auth: auth ?? { mode: 'managed_identity' },
      };
    case 'http':
      return {
        kind: 'http',
        method: (String(data.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'),
        url: assertSafeUrl(String(data.url ?? data.uri ?? 'https://api.example.com/v1/resource'), 'HTTP URL'),
        headers: sanitizeHeaders(data.headers),
        query: data.query as Record<string, string> | undefined,
        body: data.body,
        timeoutSeconds: typeof data.timeoutSeconds === 'number' ? data.timeoutSeconds : undefined,
        outputVar: (data.outputVar as string) ?? sanitizeId(label, 'http') + '_response',
        auth,
      };
    case 'condition':
      return {
        kind: 'condition',
        expression: String(data.expression ?? data.condition ?? '$.status == "approved"'),
        left: data.left as string | undefined,
        operator: data.operator as 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'exists' | undefined,
        right: data.right,
      };
    case 'switch':
      return {
        kind: 'switch',
        expression: String(data.expression ?? '$.category'),
        cases: Array.isArray(data.cases)
          ? data.cases.map((c) =>
              typeof c === 'string'
                ? { value: c }
                : { value: String((c as Record<string, unknown>).value ?? ''), label: (c as Record<string, unknown>).label as string | undefined },
            )
          : [],
      };
    case 'loop': {
      const inlineNodes = Array.isArray(data.nodes) ? (data.nodes as RawRFNode[]) : [];
      const inlineEdges = Array.isArray(data.edges) ? (data.edges as RawRFEdge[]) : [];
      const nested = inlineNodes.length > 0 ? convertNodesAndEdges(inlineNodes, inlineEdges, workflowAuth, depth + 1) : { nodes: childNodes, edges: childEdges };
      return {
        kind: 'loop',
        loopType: (data.loopType as 'foreach' | 'until' | 'while') ?? (data.conditionExpression ? 'until' : 'foreach'),
        itemsExpression: String(data.itemsExpression ?? data.items ?? '$.items'),
        conditionExpression: data.conditionExpression as string | undefined,
        itemVar: String(data.itemVar ?? 'item'),
        maxConcurrency: typeof data.maxConcurrency === 'number' ? data.maxConcurrency : undefined,
        maxIterations: typeof data.maxIterations === 'number' ? data.maxIterations : undefined,
        bodyNodes: nested.nodes,
        bodyEdges: nested.edges,
      };
    }
    case 'parallel': {
      const rawBranches = Array.isArray(data.branches) ? (data.branches as Array<Record<string, unknown>>) : [];
      const branches =
        rawBranches.length > 0
          ? rawBranches.map((b, idx) => {
              const converted = convertNodesAndEdges(
                (b.nodes as RawRFNode[]) ?? [],
                (b.edges as RawRFEdge[]) ?? [],
                workflowAuth,
                depth + 1,
              );
              return {
                name: String(b.name ?? `branch_${idx + 1}`),
                nodes: converted.nodes,
                edges: converted.edges,
              };
            })
          : childNodes.map((n, idx) => ({
              name: sanitizeId(n.label, `branch_${idx + 1}`),
              nodes: [n],
              edges: [],
            }));
      return {
        kind: 'parallel',
        branches,
        maxConcurrency: typeof data.maxConcurrency === 'number' ? data.maxConcurrency : undefined,
      };
    }
    case 'sequence': {
      const inlineNodes = Array.isArray(data.nodes) ? (data.nodes as RawRFNode[]) : [];
      const inlineEdges = Array.isArray(data.edges) ? (data.edges as RawRFEdge[]) : [];
      const nested = inlineNodes.length > 0 ? convertNodesAndEdges(inlineNodes, inlineEdges, workflowAuth, depth + 1) : { nodes: childNodes, edges: childEdges };
      return {
        kind: 'sequence',
        nodes: nested.nodes,
        edges: nested.edges,
      };
    }
    case 'try_catch': {
      const tryRaw = (data.try as { nodes?: RawRFNode[]; edges?: RawRFEdge[] }) ?? {};
      const catchRaw = (data.catch as { nodes?: RawRFNode[]; edges?: RawRFEdge[] }) ?? {};
      const finallyRaw = (data.finally as { nodes?: RawRFNode[]; edges?: RawRFEdge[] }) ?? {};

      const tryConv = Array.isArray(tryRaw.nodes)
        ? convertNodesAndEdges(tryRaw.nodes, tryRaw.edges ?? [], workflowAuth, depth + 1)
        : { nodes: childNodes, edges: childEdges };
      const catchConv = Array.isArray(catchRaw.nodes)
        ? convertNodesAndEdges(catchRaw.nodes, catchRaw.edges ?? [], workflowAuth, depth + 1)
        : { nodes: [], edges: [] };
      const finallyConv = Array.isArray(finallyRaw.nodes)
        ? convertNodesAndEdges(finallyRaw.nodes, finallyRaw.edges ?? [], workflowAuth, depth + 1)
        : undefined;

      return {
        kind: 'try_catch',
        tryNodes: tryConv.nodes,
        tryEdges: tryConv.edges,
        catchNodes: catchConv.nodes,
        catchEdges: catchConv.edges,
        finallyNodes: finallyConv?.nodes,
        finallyEdges: finallyConv?.edges,
        errorEquals: Array.isArray(data.errorEquals) ? data.errorEquals.map(String) : ['States.ALL'],
        errorVar: typeof data.errorVar === 'string' ? data.errorVar : 'err',
      };
    }
    case 'human_approval':
      return {
        kind: 'human_approval',
        prompt: String(data.prompt ?? 'Human approval required before continuing workflow.'),
        approvers: Array.isArray(data.approvers)
          ? data.approvers.map(String)
          : typeof data.approvers === 'string'
            ? data.approvers.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined,
        channel: (data.channel as 'email' | 'slack' | 'teams' | 'webhook') ?? 'webhook',
        callbackUrl: data.callbackUrl ? assertSafeUrl(String(data.callbackUrl), 'HITL callback URL') : undefined,
        timeoutSeconds: typeof data.timeoutSeconds === 'number' ? data.timeoutSeconds : 86400,
        outputVar: (data.outputVar as string) ?? sanitizeId(label, 'approval') + '_decision',
        auth,
      };
    case 'subworkflow':
      return {
        kind: 'subworkflow',
        workflowName: String(data.workflowName ?? data.targetWorkflow ?? sanitizeId(label, 'child_workflow')),
        workflowId: data.workflowId as string | undefined,
        inputMapping: data.inputMapping ?? data.input,
        waitForCompletion: data.waitForCompletion !== false,
        outputVar: (data.outputVar as string) ?? sanitizeId(label, 'subworkflow') + '_result',
        auth,
      };
    case 'wait':
      return {
        kind: 'wait',
        seconds: Number(data.seconds ?? data.delaySeconds ?? 10),
        reason: data.reason as string | undefined,
      };
    case 'transform':
      return {
        kind: 'transform',
        assignments: (data.assignments as Record<string, unknown>) ?? undefined,
        expression: data.expression ?? data.template ?? data.mapping,
        outputVar: (data.outputVar as string) ?? sanitizeId(label, 'transformed'),
      };
    case 'end':
      return {
        kind: 'end',
        status: String(data.status ?? '').toLowerCase() === 'failed' || String(data.nodeType ?? data.kind ?? label).toLowerCase() === 'fail' ? 'Failed' : 'Succeeded',
        error: data.error as string | undefined,
        cause: data.cause as string | undefined,
        returnValue: data.returnValue ?? data.output,
      };
  }
}

function extractCustomMetadata(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const reserved = new Set([
    'label',
    'kind',
    'nodeType',
    'stepType',
    'nodes',
    'edges',
    'branches',
    'try',
    'catch',
    'finally',
    'auth',
    'identity',
    'security',
    'retry',
    'retryPolicy',
    'timeoutSeconds',
    'errorPolicy',
  ]);
  const explicitMeta =
    data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? { ...(data.metadata as Record<string, unknown>) }
      : {};
  for (const [k, v] of Object.entries(data)) {
    if (!reserved.has(k) && k !== 'metadata' && v !== undefined) {
      explicitMeta[k] = v;
    }
  }
  return Object.keys(explicitMeta).length > 0 ? explicitMeta : undefined;
}

function convertNodesAndEdges(
  rawNodes: RawRFNode[],
  rawEdges: RawRFEdge[],
  workflowAuth?: AuthConfig,
  depth = 0,
): { nodes: IRNode[]; edges: IREdge[] } {
  if (depth > SECURITY_LIMITS.MAX_NESTING_DEPTH) {
    throw new FlowParseError(
      'NESTING_TOO_DEEP',
      `Subflow nesting exceeds maximum depth of ${SECURITY_LIMITS.MAX_NESTING_DEPTH}.`,
    );
  }
  if (rawNodes.length > SECURITY_LIMITS.MAX_NODES) {
    throw new FlowParseError(
      'LIMIT_EXCEEDED',
      `Node count (${rawNodes.length}) exceeds maximum of ${SECURITY_LIMITS.MAX_NODES}.`,
    );
  }
  if (rawEdges.length > SECURITY_LIMITS.MAX_EDGES) {
    throw new FlowParseError(
      'LIMIT_EXCEEDED',
      `Edge count (${rawEdges.length}) exceeds maximum of ${SECURITY_LIMITS.MAX_EDGES}.`,
    );
  }
  const childrenByParent = new Map<string, RawRFNode[]>();
  const topLevelNodes: RawRFNode[] = [];

  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) {
      throw new FlowParseError('INVALID_WORKFLOW', 'Every React Flow node must have a non-empty string "id".');
    }
    const parent = node.parentId ?? node.parentNode;
    if (parent) {
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
      childrenByParent.get(parent)!.push(node);
    } else {
      topLevelNodes.push(node);
    }
  }

  const idMap = buildUniqueIdMap(topLevelNodes.map((n) => n.id));
  const topIds = new Set(topLevelNodes.map((n) => n.id));

  const irNodes: IRNode[] = topLevelNodes.map((raw) => {
    const data = raw.data ?? {};
    const kind = resolveNodeKind(raw);
    const label = String(data.label ?? raw.id);
    const childRawNodes = childrenByParent.get(raw.id) ?? [];
    const childIds = new Set(childRawNodes.map((c) => c.id));
    const childRawEdges = rawEdges.filter((e) => childIds.has(e.source) && childIds.has(e.target));
    const nested =
      childRawNodes.length > 0
        ? convertNodesAndEdges(childRawNodes, childRawEdges, workflowAuth, depth + 1)
        : { nodes: [], edges: [] };

    return {
      id: idMap.get(raw.id)!,
      label,
      kind,
      config: buildNodeConfig(kind, label, data, nested.nodes, nested.edges, workflowAuth, depth),
      errorPolicy: normalizeErrorPolicy(data),
      position: raw.position ? { x: Number(raw.position.x ?? 0), y: Number(raw.position.y ?? 0) } : undefined,
      metadata: extractCustomMetadata(data),
    };
  });

  const irEdges: IREdge[] = rawEdges
    .filter((e) => topIds.has(e.source) && topIds.has(e.target))
    .map((e, idx) => {
      const branch =
        (e.data?.branch as string | undefined) ??
        e.sourceHandle ??
        (typeof e.label === 'string' &&
        ['true', 'false', 'yes', 'no', 'default', 'error', 'catch', 'timeout'].includes(e.label.toLowerCase())
          ? e.label.toLowerCase()
          : undefined);
      const normalizedBranch =
        branch === 'yes' ? 'true' : branch === 'no' ? 'false' : branch;

      return {
        id: e.id ? sanitizeId(e.id) : `edge_${idx + 1}`,
        source: idMap.get(e.source)!,
        target: idMap.get(e.target)!,
        branch: normalizedBranch,
        label: e.label ?? normalizedBranch,
      };
    });

  return { nodes: irNodes, edges: irEdges };
}

/**
 * Parses a React Flow workflow (JSON or YAML parsed object) into WorkflowIR and VisualGraph.
 */
export function parseReactFlow(raw: Record<string, unknown>, fallbackName = 'ReactFlow_Workflow'): {
  ir: WorkflowIR;
  visualGraph: VisualGraph;
} {
  if (!Array.isArray(raw.nodes)) {
    throw new FlowParseError('INVALID_WORKFLOW', 'React Flow input must contain a "nodes" array.');
  }

  const rawNodes = raw.nodes as RawRFNode[];
  const rawEdges = Array.isArray(raw.edges) ? (raw.edges as RawRFEdge[]) : [];
  const workflowAuth = normalizeAuthConfig(raw.auth ?? raw.identity);
  const name = String(raw.name ?? (raw.metadata as Record<string, unknown> | undefined)?.name ?? fallbackName);

  const { nodes, edges } = convertNodesAndEdges(rawNodes, rawEdges, workflowAuth);

  const ir: WorkflowIR = {
    id: sanitizeId(name, 'workflow'),
    name,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    sourceFormat: 'reactflow',
    cloudConfig: raw.cloudConfig as CloudConfig | undefined,
    auth: workflowAuth,
    nodes,
    edges,
    metadata: raw.metadata as Record<string, unknown> | undefined,
  };

  const visualNodes: VisualNode[] = nodes.map((node, index) => {
    const auth = 'auth' in node.config ? node.config.auth : undefined;
    return {
      id: node.id,
      type: 'workflowNode',
      position: node.position ?? { x: 80 + (index % 3) * 280, y: 60 + Math.floor(index / 3) * 160 },
      data: {
        label: node.label,
        kind: node.kind,
        provider: 'reactflow',
        badge: node.kind.toUpperCase(),
        subtitle: summarizeNode(node),
        authBadge: formatAuthBadge(auth),
        resilienceBadge: formatResilienceBadge(node.errorPolicy),
        details: {
          id: node.id,
          kind: node.kind,
          values: node.config,
          metadata: node.metadata ?? {},
          errorPolicy: node.errorPolicy,
        },
      },
    };
  });

  const visualEdges: VisualEdge[] = edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.branch,
    label: e.label,
    animated: e.branch === 'true' || isErrorBranch(e.branch),
    data: isErrorBranch(e.branch) ? { isError: true } : undefined,
  }));

  return {
    ir,
    visualGraph: {
      provider: 'reactflow',
      title: name,
      nodes: visualNodes,
      edges: visualEdges,
    },
  };
}

function summarizeNode(node: IRNode): string {
  switch (node.config.kind) {
    case 'agent':
      return `Agent: ${node.config.agentName}`;
    case 'tool':
      return `Function: ${node.config.functionName}`;
    case 'http':
      return `${node.config.method} ${node.config.url}`;
    case 'condition':
      return node.config.expression;
    case 'switch':
      return `${node.config.expression} (${node.config.cases.length} cases)`;
    case 'loop':
      return node.config.loopType === 'until' || node.config.loopType === 'while'
        ? `${node.config.loopType}: ${node.config.conditionExpression ?? 'condition'}`
        : `For each in ${node.config.itemsExpression}`;
    case 'parallel':
      return `${node.config.branches.length} parallel branches`;
    case 'sequence':
      return `${node.config.nodes.length} sequential steps`;
    case 'try_catch':
      return `Try (${node.config.tryNodes.length}) / Catch (${node.config.catchNodes.length})`;
    case 'human_approval':
      return `HITL (${node.config.channel ?? 'webhook'}): ${node.config.approvers?.join(', ') || 'manual review'}`;
    case 'subworkflow':
      return `Sub-workflow: ${node.config.workflowName}`;
    case 'wait':
      return `Pause ${node.config.seconds}s`;
    case 'transform':
      return node.config.outputVar ? `-> ${node.config.outputVar}` : 'Transform payload';
    case 'trigger':
      return `${node.config.method ?? 'POST'} trigger`;
    case 'end':
      return node.config.status;
  }
}
