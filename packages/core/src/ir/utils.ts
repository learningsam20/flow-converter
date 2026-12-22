import yaml from 'js-yaml';
import { FlowParseError } from '../errors.js';
import type {
  AuthConfig,
  DataFormat,
  ErrorPolicy,
  IREdge,
  IRNode,
  RetryPolicy,
  SourceFormat,
  TargetCloud,
} from '../ir/types.js';
import { sanitizeParsedObject, SECURITY_LIMITS } from '../security.js';

/**
 * Sanitizes an arbitrary label or identifier into a safe cloud step/state ID
 * compatible with Azure Logic Apps, AWS Step Functions, and GCP Cloud Workflows.
 */
export function sanitizeId(raw: string, fallback = 'step'): string {
  const bounded = (raw || '').slice(0, 128);
  const cleaned = bounded
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  const base = cleaned || fallback;
  return /^[0-9]/.test(base) ? `s_${base}` : base;
}

/**
 * Sanitizes an identifier into a valid variable name (alphanumeric + underscore only),
 * required for GCP Cloud Workflows `assign`/`result` variables and JSONPath keys.
 */
export function sanitizeVarName(raw: string, fallback = 'var'): string {
  return sanitizeId(raw, fallback).replace(/-/g, '_');
}

/**
 * Generates unique sanitized IDs across a collection of nodes while keeping a lookup map.
 */
export function buildUniqueIdMap(ids: string[]): Map<string, string> {
  const used = new Set<string>();
  const map = new Map<string, string>();
  for (const id of ids) {
    let candidate = sanitizeId(id);
    let counter = 2;
    while (used.has(candidate)) {
      candidate = `${sanitizeId(id)}_${counter++}`;
    }
    used.add(candidate);
    map.set(id, candidate);
  }
  return map;
}

/**
 * Parses a JSON or YAML string into a prototype-safe plain JS object and reports detected format.
 * Enforces input byte limits and recursive nesting depth bounds.
 */
export function parseStructuredText(
  text: string,
  hint: DataFormat | 'auto' = 'auto',
  maxBytes = SECURITY_LIMITS.MAX_INPUT_BYTES,
): { data: Record<string, unknown>; format: DataFormat } {
  if (typeof text !== 'string') {
    throw new FlowParseError('EMPTY_INPUT', 'Workflow input must be a string.');
  }
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > maxBytes) {
    throw new FlowParseError(
      'INPUT_TOO_LARGE',
      `Workflow input (${byteLength} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`,
    );
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new FlowParseError('EMPTY_INPUT', 'Workflow input is empty.');
  }

  if (hint === 'json' || (hint === 'auto' && (trimmed.startsWith('{') || trimmed.startsWith('[')))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new FlowParseError('INVALID_JSON', 'Workflow root must be a JSON object.');
      }
      return { data: sanitizeParsedObject(parsed as Record<string, unknown>), format: 'json' };
    } catch (err) {
      if (err instanceof FlowParseError) throw err;
      if (hint === 'json') {
        throw new FlowParseError('INVALID_JSON', `Invalid JSON workflow: ${(err as Error).message}`, undefined, err);
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(trimmed, { schema: yaml.CORE_SCHEMA });
  } catch (err) {
    throw new FlowParseError('INVALID_YAML', `Invalid YAML workflow: ${(err as Error).message}`, undefined, err);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FlowParseError('INVALID_YAML', 'Invalid YAML/JSON workflow: root value must be an object.');
  }
  return { data: sanitizeParsedObject(parsed as Record<string, unknown>), format: 'yaml' };
}

/**
 * Serializes a workflow object cleanly to JSON or YAML.
 */
export function serializeStructuredObject(obj: Record<string, unknown>, format: DataFormat): string {
  if (format === 'yaml') {
    return yaml.dump(obj, {
      indent: 2,
      lineWidth: 120,
      noRefs: true,
      sortKeys: false,
    });
  }
  return JSON.stringify(obj, null, 2) + '\n';
}

/**
 * Detects whether a parsed object represents an Argo Workflow or a React Flow graph.
 */
export function detectSourceFormat(data: Record<string, unknown>): SourceFormat {
  const apiVersion = typeof data.apiVersion === 'string' ? data.apiVersion : '';
  const kind = typeof data.kind === 'string' ? data.kind : '';
  if (
    apiVersion.includes('argoproj.io') ||
    ['Workflow', 'WorkflowTemplate', 'CronWorkflow', 'ClusterWorkflowTemplate'].includes(kind) ||
    (data.spec && typeof data.spec === 'object' && ('templates' in (data.spec as object) || 'entrypoint' in (data.spec as object)))
  ) {
    return 'argo';
  }

  if (Array.isArray(data.nodes)) {
    return 'reactflow';
  }

  throw new FlowParseError(
    'UNSUPPORTED_FORMAT',
    'Unable to detect input format. Expected a React Flow object (with "nodes" array) or an Argo Workflow manifest (apiVersion: argoproj.io/v1alpha1).',
  );
}

/**
 * Detects which cloud technology a generated output object belongs to.
 */
export function detectOutputCloud(data: Record<string, unknown>): TargetCloud {
  if (typeof data.$schema === 'string' && data.$schema.includes('Microsoft.Logic')) {
    return 'azure';
  }
  if ('triggers' in data && 'actions' in data) {
    return 'azure';
  }
  if ('StartAt' in data && 'States' in data) {
    return 'aws';
  }
  if ('main' in data && typeof data.main === 'object') {
    return 'gcp';
  }
  throw new FlowParseError('UNSUPPORTED_FORMAT', 'Unable to detect target cloud from output workflow definition.');
}

/**
 * O(V + E) topological sort of IR nodes preserving original order for tie-breaking.
 * Cycles are gracefully broken by appending remaining nodes in insertion order.
 */
export function topologicalOrder(nodes: IRNode[], edges: IREdge[]): IRNode[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  const adj = new Map<string, string[]>(nodes.map((n) => [n.id, []]));

  for (const edge of edges) {
    if (nodeMap.has(edge.source) && nodeMap.has(edge.target) && edge.source !== edge.target) {
      adj.get(edge.source)!.push(edge.target);
      inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
    }
  }

  const ordered: IRNode[] = [];
  const visited = new Set<string>();
  let head = 0;

  while (head < queue.length) {
    const id = queue[head++];
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodeMap.get(id);
    if (node) ordered.push(node);

    for (const nextId of adj.get(id) ?? []) {
      const deg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, deg);
      if (deg <= 0 && !visited.has(nextId)) {
        queue.push(nextId);
      }
    }
  }

  for (const node of nodes) {
    if (!visited.has(node.id)) {
      ordered.push(node);
    }
  }

  return ordered;
}

export function isErrorBranch(branch?: string): boolean {
  if (!branch) return false;
  const b = branch.toLowerCase();
  return b === 'error' || b === 'catch' || b === 'timeout' || b === 'failed';
}

/**
 * Normalizes loosely structured retry/timeout/error-handling metadata from React Flow or Argo.
 */
export function normalizeErrorPolicy(raw: Record<string, unknown> | undefined): ErrorPolicy | undefined {
  if (!raw) return undefined;
  const policyObj = (raw.errorPolicy as Record<string, unknown>) ?? raw;
  const retryRaw = (policyObj.retry ?? policyObj.retryPolicy) as Record<string, unknown> | undefined;

  let retry: RetryPolicy | undefined;
  if (retryRaw && typeof retryRaw === 'object') {
    const maxAttempts = Number(retryRaw.maxAttempts ?? retryRaw.count ?? retryRaw.limit ?? 3);
    if (Number.isFinite(maxAttempts) && maxAttempts > 0) {
      retry = {
        maxAttempts: Math.min(100, Math.round(maxAttempts)),
        intervalSeconds:
          retryRaw.intervalSeconds !== undefined
            ? Math.max(0, Number(retryRaw.intervalSeconds) || 0)
            : retryRaw.interval !== undefined
              ? parseDurationToSeconds(String(retryRaw.interval))
              : 5,
        backoffRate: retryRaw.backoffRate !== undefined ? Math.max(1, Number(retryRaw.backoffRate) || 1) : 2,
        maxIntervalSeconds:
          retryRaw.maxIntervalSeconds !== undefined ? Math.max(1, Number(retryRaw.maxIntervalSeconds) || 1) : undefined,
        retryOn: Array.isArray(retryRaw.retryOn) ? retryRaw.retryOn.map(String) : undefined,
      };
    }
  }

  const timeoutRaw = policyObj.timeoutSeconds ?? policyObj.timeout;
  const timeoutSeconds =
    typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? timeoutRaw
      : typeof timeoutRaw === 'string'
        ? parseDurationToSeconds(timeoutRaw)
        : undefined;

  const continueOnError = Boolean(policyObj.continueOnError);
  const catchErrorEquals = Array.isArray(policyObj.catchErrorEquals)
    ? policyObj.catchErrorEquals.map(String)
    : undefined;

  if (!retry && !timeoutSeconds && !continueOnError && !catchErrorEquals) {
    return undefined;
  }

  return {
    retry,
    timeoutSeconds,
    continueOnError: continueOnError || undefined,
    catchErrorEquals,
  };
}

export function parseDurationToSeconds(duration: string): number {
  const trimmed = duration.trim();
  const iso = trimmed.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (iso) {
    return Number(iso[1] ?? 0) * 3600 + Number(iso[2] ?? 0) * 60 + Number(iso[3] ?? 0);
  }
  const simple = trimmed.match(/^(\d+)(s|m|h)?$/i);
  if (!simple) return 10;
  const val = Number(simple[1]);
  const unit = (simple[2] ?? 's').toLowerCase();
  if (unit === 'm') return val * 60;
  if (unit === 'h') return val * 3600;
  return val;
}

export function formatResilienceBadge(policy?: ErrorPolicy): string | undefined {
  if (!policy) return undefined;
  const parts: string[] = [];
  if (policy.retry) parts.push(`Retry ×${policy.retry.maxAttempts}`);
  if (policy.timeoutSeconds) parts.push(`${policy.timeoutSeconds}s timeout`);
  if (policy.continueOnError) parts.push('Continue on err');
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/**
 * O(V + E) normalization of implicit unconditional fan-out/fan-in subgraphs into explicit `parallel` nodes
 * so sequential cloud targets (AWS Step Functions, GCP Cloud Workflows) execute branches concurrently.
 */
export function collapseImplicitParallelFanOut(
  nodes: IRNode[],
  edges: IREdge[],
): { nodes: IRNode[]; edges: IREdge[] } {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const outgoing = new Map<string, IREdge[]>();
  for (const n of nodes) outgoing.set(n.id, []);
  for (const e of edges) {
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      outgoing.get(e.source)!.push(e);
    }
  }

  const removedIds = new Set<string>();
  const newNodes: IRNode[] = [];
  const addedEdges: IREdge[] = [];
  const droppedEdges = new Set<IREdge>();
  let seq = 1;

  for (const node of nodes) {
    if (removedIds.has(node.id)) continue;
    if (node.kind === 'condition' || node.kind === 'switch' || node.kind === 'end') continue;

    const normalOut = (outgoing.get(node.id) ?? []).filter((e) => !e.branch || e.branch === 'next');
    if (normalOut.length < 2) continue;

    // Count how many branches can reach each node ID in O(V + E)
    const reachCounts = new Map<string, number>();
    for (const edge of normalOut) {
      const seen = new Set<string>();
      const queue = [edge.target];
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        if (seen.has(cur)) continue;
        seen.add(cur);
        reachCounts.set(cur, (reachCounts.get(cur) ?? 0) + 1);
        for (const nextEdge of outgoing.get(cur) ?? []) {
          if (!isErrorBranch(nextEdge.branch) && !seen.has(nextEdge.target)) {
            queue.push(nextEdge.target);
          }
        }
      }
    }

    const joinCandidates = new Set<string>();
    for (const [id, count] of reachCounts) {
      if (count > 1) joinCandidates.add(id);
    }

    const branches = normalOut.map((edge, idx) => {
      const branchNodeIds: string[] = [];
      const seen = new Set<string>();
      const queue = [edge.target];
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        if (seen.has(cur) || joinCandidates.has(cur)) continue;
        seen.add(cur);
        branchNodeIds.push(cur);
        for (const nextEdge of outgoing.get(cur) ?? []) {
          if (!isErrorBranch(nextEdge.branch) && !seen.has(nextEdge.target)) {
            queue.push(nextEdge.target);
          }
        }
      }
      const idSet = new Set(branchNodeIds);
      return {
        name: sanitizeId(nodeMap.get(edge.target)?.label ?? `branch_${idx + 1}`),
        nodes: branchNodeIds.map((id) => nodeMap.get(id)!).filter(Boolean),
        edges: edges.filter((e) => idSet.has(e.source) && idSet.has(e.target)),
      };
    });

    if (branches.every((b) => b.nodes.length > 0)) {
      const parallelId = `${node.id}_parallel_${seq++}`;
      const branchMemberIds = new Set(branches.flatMap((b) => b.nodes.map((n) => n.id)));
      for (const id of branchMemberIds) removedIds.add(id);

      const joinTargets = new Set<string>();
      for (const id of branchMemberIds) {
        for (const e of outgoing.get(id) ?? []) {
          if (!branchMemberIds.has(e.target) && !isErrorBranch(e.branch)) {
            joinTargets.add(e.target);
          }
        }
      }

      newNodes.push({
        id: parallelId,
        label: `Parallel (${branches.map((b) => b.name).join(' + ')})`,
        kind: 'parallel',
        config: {
          kind: 'parallel',
          branches,
        },
      });

      for (const e of edges) {
        if (
          (e.source === node.id && branchMemberIds.has(e.target)) ||
          branchMemberIds.has(e.source) ||
          branchMemberIds.has(e.target)
        ) {
          droppedEdges.add(e);
        }
      }
      addedEdges.push({ id: `fanout_${parallelId}`, source: node.id, target: parallelId });
      for (const jt of joinTargets) {
        addedEdges.push({ id: `fanin_${parallelId}_${jt}`, source: parallelId, target: jt });
      }
    }
  }

  const finalNodes = [...nodes.filter((n) => !removedIds.has(n.id)), ...newNodes];
  const finalEdges = [...edges.filter((e) => !droppedEdges.has(e)), ...addedEdges];
  return { nodes: finalNodes, edges: finalEdges };
}

/**
 * Formats a concise human-readable auth badge for UI nodes and inspection.
 */
export function formatAuthBadge(auth?: AuthConfig): string | undefined {
  if (!auth || auth.mode === 'none') return undefined;
  switch (auth.mode) {
    case 'agent_identity':
      return 'Agent Identity';
    case 'obo':
      return 'OBO Delegated';
    case 'managed_identity':
      return 'Managed Identity';
    case 'oidc':
      return 'OIDC';
    case 'oauth2':
      return 'OAuth2';
    case 'connection':
      return 'Connection';
    case 'api_key':
      return 'API Key';
    default:
      return auth.mode;
  }
}

/**
 * Normalizes loosely structured auth/identity metadata from React Flow or Argo annotations.
 */
export function normalizeAuthConfig(raw: unknown): AuthConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const modeRaw = String(obj.mode ?? obj.type ?? obj.authType ?? '').toLowerCase().trim();
  const modeMap: Record<string, AuthConfig['mode']> = {
    managed_identity: 'managed_identity',
    managedidentity: 'managed_identity',
    msi: 'managed_identity',
    agent_identity: 'agent_identity',
    agentidentity: 'agent_identity',
    entra_agent_id: 'agent_identity',
    workload_identity: 'agent_identity',
    spiffe: 'agent_identity',
    oidc: 'oidc',
    oauth2: 'oauth2',
    oauth: 'oauth2',
    obo: 'obo',
    delegated: 'obo',
    user_delegated: 'obo',
    api_key: 'api_key',
    apikey: 'api_key',
    bearer: 'api_key',
    connection: 'connection',
    eventbridge_connection: 'connection',
    none: 'none',
  };

  const mode = modeMap[modeRaw];
  if (!mode) return undefined;

  const scopes = Array.isArray(obj.scopes)
    ? obj.scopes.map(String)
    : typeof obj.scopes === 'string'
      ? obj.scopes.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

  return {
    mode,
    identityType:
      (obj.identityType as AuthConfig['identityType']) ??
      (mode === 'agent_identity' ? 'agent_identity' : mode === 'obo' ? 'user_delegated_obo' : undefined),
    blueprintId: str(obj.blueprintId),
    agentIdentityId: str(obj.agentIdentityId),
    fmiPath: str(obj.fmiPath),
    tenantId: str(obj.tenantId),
    identityResourceId: str(obj.identityResourceId),
    workloadIdentityArn: str(obj.workloadIdentityArn),
    workloadIdentityName: str(obj.workloadIdentityName),
    oauth2Provider: str(obj.oauth2Provider),
    connectionArn: str(obj.connectionArn),
    serviceAccount: str(obj.serviceAccount),
    spiffeId: str(obj.spiffeId),
    audience: str(obj.audience),
    scopes,
    userAssertionPath: str(obj.userAssertionPath),
    headerName: str(obj.headerName),
    secretRef: str(obj.secretRef),
  };
}

function str(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}
