import { FlowParseError } from '../errors.js';
import type {
  AuthConfig,
  CloudConfig,
  ErrorPolicy,
  IREdge,
  IRNode,
  NodeKind,
  ParallelBranch,
  VisualEdge,
  VisualGraph,
  VisualNode,
  WorkflowIR,
} from '../ir/types.js';
import {
  formatAuthBadge,
  formatResilienceBadge,
  normalizeAuthConfig,
  parseDurationToSeconds,
  sanitizeId,
} from '../ir/utils.js';
import { assertSafeUrl, sanitizeHeaders, SECURITY_LIMITS } from '../security.js';

interface ArgoRetryStrategy {
  limit?: number | string;
  retryPolicy?: string;
  backoff?: {
    duration?: string;
    factor?: number | string;
    maxDuration?: string;
  };
}

interface ArgoHook {
  expression?: string;
  template?: string;
}

interface ArgoTemplate {
  name: string;
  metadata?: {
    annotations?: Record<string, string>;
    labels?: Record<string, string>;
  };
  retryStrategy?: ArgoRetryStrategy;
  activeDeadlineSeconds?: number;
  inputs?: {
    parameters?: Array<{ name: string; value?: unknown }>;
  };
  container?: {
    image?: string;
    command?: string[];
    args?: string[];
    env?: Array<{ name: string; value?: string }>;
  };
  script?: {
    image?: string;
    source?: string;
  };
  http?: {
    method?: string;
    url?: string;
    headers?: Array<{ name: string; value: string }>;
    body?: string;
  };
  suspend?: {
    duration?: string;
  };
  dag?: {
    tasks?: ArgoDagTask[];
  };
  steps?: ArgoStepItem[][];
}

interface ArgoDagTask {
  name: string;
  template: string;
  dependencies?: string[];
  depends?: string;
  when?: string;
  continueOn?: { failed?: boolean; error?: boolean };
  hooks?: Record<string, ArgoHook>;
  withItems?: unknown[];
  withParam?: string;
  withSequence?: Record<string, unknown>;
  arguments?: {
    parameters?: Array<{ name: string; value?: unknown }>;
  };
}

interface ArgoStepItem {
  name: string;
  template: string;
  when?: string;
  continueOn?: { failed?: boolean; error?: boolean };
  hooks?: Record<string, ArgoHook>;
  withItems?: unknown[];
  withParam?: string;
  withSequence?: Record<string, unknown>;
  arguments?: {
    parameters?: Array<{ name: string; value?: unknown }>;
  };
}

function parseDependsList(depends?: string): string[] {
  if (!depends) return [];
  const tokens = depends
    .split(/&&|\|\||[()!]/)
    .map((t) => t.trim().split('.')[0].trim())
    .filter(Boolean);
  return Array.from(new Set(tokens));
}

function extractArgoErrorPolicy(
  template: ArgoTemplate,
  continueOn?: { failed?: boolean; error?: boolean },
): ErrorPolicy | undefined {
  const retry = template.retryStrategy
    ? {
        maxAttempts: Number(template.retryStrategy.limit ?? 3),
        intervalSeconds: template.retryStrategy.backoff?.duration
          ? parseDurationToSeconds(template.retryStrategy.backoff.duration)
          : 5,
        backoffRate: template.retryStrategy.backoff?.factor
          ? Number(template.retryStrategy.backoff.factor)
          : 2,
        maxIntervalSeconds: template.retryStrategy.backoff?.maxDuration
          ? parseDurationToSeconds(template.retryStrategy.backoff.maxDuration)
          : undefined,
      }
    : undefined;

  const timeoutSeconds =
    typeof template.activeDeadlineSeconds === 'number' ? template.activeDeadlineSeconds : undefined;
  const continueOnError = Boolean(continueOn?.failed || continueOn?.error);

  if (!retry && !timeoutSeconds && !continueOnError) return undefined;
  return {
    retry,
    timeoutSeconds,
    continueOnError: continueOnError || undefined,
  };
}

function extractArgoAuth(
  template: ArgoTemplate,
  manifestAnnotations: Record<string, string>,
  serviceAccountName?: string,
): AuthConfig | undefined {
  const ann = { ...manifestAnnotations, ...(template.metadata?.annotations ?? {}) };
  const mode = ann['flowconverter.io/auth-mode'] ?? ann['flowconverter.io/auth'];
  const envMap = new Map((template.container?.env ?? []).map((e) => [e.name, e.value ?? '']));

  const raw: Record<string, unknown> = {
    mode:
      mode ??
      (ann['flowconverter.io/agent-identity-id'] ||
      ann['flowconverter.io/spiffe-id'] ||
      ann['flowconverter.io/workload-identity-arn']
        ? 'agent_identity'
        : undefined),
    blueprintId: ann['flowconverter.io/blueprint-id'] ?? envMap.get('AZURE_AGENT_BLUEPRINT_ID'),
    agentIdentityId: ann['flowconverter.io/agent-identity-id'] ?? envMap.get('AZURE_AGENT_IDENTITY_ID'),
    fmiPath: ann['flowconverter.io/fmi-path'] ?? envMap.get('AZURE_FMI_PATH'),
    tenantId: ann['flowconverter.io/tenant-id'] ?? envMap.get('AZURE_TENANT_ID'),
    workloadIdentityArn: ann['flowconverter.io/workload-identity-arn'] ?? envMap.get('AWS_WORKLOAD_IDENTITY_ARN'),
    oauth2Provider: ann['flowconverter.io/oauth2-provider'],
    connectionArn: ann['flowconverter.io/connection-arn'],
    serviceAccount: ann['flowconverter.io/service-account'] ?? serviceAccountName,
    spiffeId: ann['flowconverter.io/spiffe-id'],
    audience: ann['flowconverter.io/audience'],
    scopes: ann['flowconverter.io/scopes'],
    userAssertionPath: ann['flowconverter.io/user-assertion-path'],
    secretRef: ann['flowconverter.io/secret-ref'],
  };

  return normalizeAuthConfig(raw);
}

function classifyLeafTemplate(template: ArgoTemplate): NodeKind {
  if (template.http) return 'http';

  const ann = template.metadata?.annotations ?? {};
  const lbl = template.metadata?.labels ?? {};
  const explicit = (ann['flowconverter.io/kind'] ?? lbl['flowconverter.io/kind'] ?? '').toLowerCase();
  if (
    explicit === 'agent' ||
    explicit === 'tool' ||
    explicit === 'http' ||
    explicit === 'transform' ||
    explicit === 'wait' ||
    explicit === 'human_approval' ||
    explicit === 'subworkflow'
  ) {
    return explicit;
  }

  if (template.suspend) {
    // Argo suspend without duration is a manual human approval gate!
    return !template.suspend.duration ? 'human_approval' : 'wait';
  }

  const nameLower = template.name.toLowerCase();
  const imageLower = (template.container?.image ?? template.script?.image ?? '').toLowerCase();
  if (
    nameLower.includes('agent') ||
    nameLower.includes('foundry') ||
    nameLower.includes('agentcore') ||
    nameLower.includes('gemini') ||
    imageLower.includes('agent')
  ) {
    return 'agent';
  }
  if (nameLower.includes('transform') || nameLower.includes('compose') || nameLower.includes('map')) {
    return 'transform';
  }
  return 'tool';
}

function buildLeafNode(
  id: string,
  label: string,
  template: ArgoTemplate,
  params: Array<{ name: string; value?: unknown }>,
  manifestAnnotations: Record<string, string>,
  serviceAccountName?: string,
  continueOn?: { failed?: boolean; error?: boolean },
): IRNode {
  const kind = classifyLeafTemplate(template);
  const ann = { ...manifestAnnotations, ...(template.metadata?.annotations ?? {}) };
  const paramObj: Record<string, unknown> = {};
  for (const p of params) {
    paramObj[p.name] = p.value ?? `{{inputs.parameters.${p.name}}}`;
  }
  const auth = extractArgoAuth(template, manifestAnnotations, serviceAccountName);
  const errorPolicy = extractArgoErrorPolicy(template, continueOn);
  const nodeMeta: Record<string, unknown> = {
    template: template.name,
    ...(template.metadata?.annotations ? { annotations: template.metadata.annotations } : {}),
    ...(template.metadata?.labels ? { labels: template.metadata.labels } : {}),
    ...(Object.keys(paramObj).length > 0 ? { parameters: paramObj } : {}),
    ...(template.container?.image ? { image: template.container.image } : {}),
  };

  if (kind === 'http' && template.http) {
    const headers: Record<string, string> = {};
    for (const h of template.http.headers ?? []) {
      headers[h.name] = h.value;
    }
    let body: unknown = template.http.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // Keep string body
      }
    }
    return {
      id,
      label,
      kind: 'http',
      errorPolicy,
      metadata: nodeMeta,
      config: {
        kind: 'http',
        method: ((template.http.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'),
        url: assertSafeUrl(template.http.url ?? 'https://api.example.com/v1/resource', 'Argo HTTP URL'),
        headers: sanitizeHeaders(Object.keys(headers).length ? headers : undefined),
        body,
        timeoutSeconds: errorPolicy?.timeoutSeconds,
        outputVar: `${id}_response`,
        auth,
      },
    };
  }

  if (kind === 'human_approval') {
    const approversRaw = ann['flowconverter.io/approvers'];
    return {
      id,
      label,
      kind: 'human_approval',
      errorPolicy,
      metadata: nodeMeta,
      config: {
        kind: 'human_approval',
        prompt: ann['flowconverter.io/prompt'] ?? String(paramObj.prompt ?? `Approve step "${label}"`),
        approvers: approversRaw ? approversRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        channel: (ann['flowconverter.io/channel'] as 'email' | 'slack' | 'teams' | 'webhook') ?? 'webhook',
        timeoutSeconds: errorPolicy?.timeoutSeconds ?? 86400,
        outputVar: `${id}_decision`,
        auth,
      },
    };
  }

  if (kind === 'subworkflow') {
    return {
      id,
      label,
      kind: 'subworkflow',
      errorPolicy,
      metadata: nodeMeta,
      config: {
        kind: 'subworkflow',
        workflowName: ann['flowconverter.io/subworkflow'] ?? template.name,
        inputMapping: Object.keys(paramObj).length ? paramObj : undefined,
        waitForCompletion: true,
        outputVar: `${id}_result`,
        auth,
      },
    };
  }

  if (kind === 'wait') {
    return {
      id,
      label,
      kind: 'wait',
      errorPolicy,
      metadata: nodeMeta,
      config: {
        kind: 'wait',
        seconds: parseDurationToSeconds(template.suspend?.duration ?? '10s'),
      },
    };
  }

  if (kind === 'agent') {
    const promptParam = paramObj.prompt ?? paramObj.input ?? paramObj.message ?? template.container?.args?.join(' ');
    return {
      id,
      label,
      kind: 'agent',
      errorPolicy,
      metadata: nodeMeta,
      config: {
        kind: 'agent',
        agentName: ann['flowconverter.io/agent-name'] ?? sanitizeId(template.name, 'agent'),
        prompt: typeof promptParam === 'string' ? promptParam : undefined,
        inputMapping: Object.keys(paramObj).length ? paramObj : undefined,
        outputVar: `${id}_result`,
        endpoint: ann['flowconverter.io/agent-endpoint']
          ? assertSafeUrl(ann['flowconverter.io/agent-endpoint'], 'Argo agent endpoint')
          : undefined,
        account: ann['flowconverter.io/foundry-account'],
        project: ann['flowconverter.io/project'],
        region: ann['flowconverter.io/region'],
        runtimeArn: ann['flowconverter.io/runtime-arn'],
        harnessArn: ann['flowconverter.io/harness-arn'],
        reasoningEngineId: ann['flowconverter.io/reasoning-engine-id'],
        auth: auth ?? { mode: 'agent_identity', identityType: 'agent_identity' },
      },
    };
  }

  if (kind === 'transform') {
    return {
      id,
      label,
      kind: 'transform',
      errorPolicy,
      metadata: nodeMeta,
      config: {
        kind: 'transform',
        assignments: Object.keys(paramObj).length ? paramObj : { source: template.script?.source ?? template.name },
        outputVar: `${id}_output`,
      },
    };
  }

  return {
    id,
    label,
    kind: 'tool',
    errorPolicy,
    metadata: nodeMeta,
    config: {
      kind: 'tool',
      functionName: ann['flowconverter.io/function-name'] ?? sanitizeId(template.name, 'function'),
      method: 'POST',
      payload: Object.keys(paramObj).length ? paramObj : { args: template.container?.args ?? [] },
      outputVar: `${id}_result`,
      resourceId: ann['flowconverter.io/resource-id'],
      functionArn: ann['flowconverter.io/function-arn'],
      url: ann['flowconverter.io/function-url']
        ? assertSafeUrl(ann['flowconverter.io/function-url'], 'Argo function URL')
        : undefined,
      auth: auth ?? { mode: 'managed_identity' },
    },
  };
}

/**
 * Parses an Argo Workflow manifest (JSON or YAML object) supporting `dag` and `steps`
 * templates, `when` conditions, `withItems`/`withParam` loops, `retryStrategy`,
 * `activeDeadlineSeconds`, `onExit`/lifecycle hooks, `http`, `suspend`, and agent/tool annotations.
 */
export function parseArgoWorkflow(raw: Record<string, unknown>, fallbackName = 'Argo_Workflow'): {
  ir: WorkflowIR;
  visualGraph: VisualGraph;
} {
  const metadata = (raw.metadata as Record<string, unknown>) ?? {};
  const manifestAnnotations = (metadata.annotations as Record<string, string>) ?? {};
  const spec = (raw.spec as Record<string, unknown>) ?? {};
  const templates = Array.isArray(spec.templates) ? (spec.templates as ArgoTemplate[]) : [];

  if (templates.length === 0) {
    throw new FlowParseError('INVALID_WORKFLOW', 'Argo Workflow must define "spec.templates" with at least one template.');
  }
  if (templates.length > SECURITY_LIMITS.MAX_NODES) {
    throw new FlowParseError(
      'LIMIT_EXCEEDED',
      `Argo template count (${templates.length}) exceeds maximum of ${SECURITY_LIMITS.MAX_NODES}.`,
    );
  }

  const name = String(metadata.name ?? metadata.generateName ?? fallbackName).replace(/-$/, '');
  const serviceAccountName = typeof spec.serviceAccountName === 'string' ? spec.serviceAccountName : undefined;
  const templateMap = new Map(templates.map((t) => [t.name, t]));
  const entrypointName = String(spec.entrypoint ?? templates[0].name);
  const entryTemplate = templateMap.get(entrypointName) ?? templates[0];

  const nodes: IRNode[] = [];
  const edges: IREdge[] = [];
  let edgeCounter = 1;
  const addEdge = (source: string, target: string, branch?: string) => {
    edges.push({
      id: `edge_${edgeCounter++}`,
      source,
      target,
      branch,
      label: branch,
    });
  };

  const triggerId = 'trigger_start';
  nodes.push({
    id: triggerId,
    label: `Trigger (${entrypointName})`,
    kind: 'trigger',
    config: {
      kind: 'trigger',
      triggerType: 'http',
      method: 'POST',
      auth: normalizeAuthConfig({
        mode: manifestAnnotations['flowconverter.io/auth-mode'] ?? 'managed_identity',
        serviceAccount: serviceAccountName,
      }),
    },
  });

  const expandItemToNode = (
    rawStepName: string,
    templateName: string,
    params: Array<{ name: string; value?: unknown }>,
    whenExpr?: string,
    loopItems?: unknown[] | string,
    continueOn?: { failed?: boolean; error?: boolean },
    hooks?: Record<string, ArgoHook>,
  ): { entryId: string; exitId: string; condId?: string } => {
    const tpl = templateMap.get(templateName) ?? { name: templateName };
    const baseId = sanitizeId(rawStepName);
    const innerNode = buildLeafNode(
      baseId,
      rawStepName,
      tpl,
      params,
      manifestAnnotations,
      serviceAccountName,
      continueOn,
    );

    let coreNode: IRNode = innerNode;
    if (loopItems !== undefined) {
      const loopId = `${baseId}_loop`;
      const bodyNode: IRNode = { ...innerNode, id: `${baseId}_item` };
      coreNode = {
        id: loopId,
        label: `ForEach (${rawStepName})`,
        kind: 'loop',
        config: {
          kind: 'loop',
          itemsExpression: typeof loopItems === 'string' ? loopItems : JSON.stringify(loopItems),
          itemVar: 'item',
          bodyNodes: [bodyNode],
          bodyEdges: [],
        },
      };
    }

    // Wrap in try_catch if Argo exit/error hook is attached on the step/task
    const errorHook = hooks?.exit ?? hooks?.failed ?? hooks?.error;
    if (errorHook?.template) {
      const hookTpl = templateMap.get(errorHook.template) ?? { name: errorHook.template };
      const catchNode = buildLeafNode(
        `${baseId}_catch`,
        `${rawStepName} Error Hook`,
        hookTpl,
        [],
        manifestAnnotations,
        serviceAccountName,
      );
      coreNode = {
        id: `${baseId}_try_catch`,
        label: `Try/Catch (${rawStepName})`,
        kind: 'try_catch',
        config: {
          kind: 'try_catch',
          tryNodes: [coreNode],
          tryEdges: [],
          catchNodes: [catchNode],
          catchEdges: [],
          errorEquals: ['States.ALL'],
        },
      };
    }

    if (whenExpr) {
      const condId = `${baseId}_when`;
      nodes.push({
        id: condId,
        label: `When (${rawStepName})`,
        kind: 'condition',
        config: {
          kind: 'condition',
          expression: whenExpr,
        },
      });
      nodes.push(coreNode);
      addEdge(condId, coreNode.id, 'true');
      return { entryId: condId, exitId: coreNode.id, condId };
    }

    nodes.push(coreNode);
    return { entryId: coreNode.id, exitId: coreNode.id };
  };

  if (entryTemplate.dag?.tasks) {
    const tasks = entryTemplate.dag.tasks;
    const taskHandles = new Map<string, { entryId: string; exitId: string; condId?: string }>();

    for (const task of tasks) {
      const loopSpec = task.withItems ?? task.withParam ?? (task.withSequence ? '{{withSequence}}' : undefined);
      const handles = expandItemToNode(
        task.name,
        task.template,
        task.arguments?.parameters ?? [],
        task.when,
        loopSpec,
        task.continueOn,
        task.hooks,
      );
      taskHandles.set(task.name, handles);
    }

    const hasOutgoing = new Set<string>();
    for (const task of tasks) {
      const deps = [...(task.dependencies ?? []), ...parseDependsList(task.depends)];
      const current = taskHandles.get(task.name)!;
      if (deps.length === 0) {
        addEdge(triggerId, current.entryId);
      } else {
        for (const dep of deps) {
          const parent = taskHandles.get(dep);
          if (parent) {
            const isFailureDep = task.depends?.includes(`${dep}.Failed`) || task.depends?.includes(`${dep}.Errored`);
            addEdge(parent.exitId, current.entryId, isFailureDep ? 'error' : undefined);
            if (parent.condId) {
              addEdge(parent.condId, current.entryId, 'false');
            }
            hasOutgoing.add(parent.exitId);
          }
        }
      }
    }

    const endId = 'workflow_end';
    nodes.push({
      id: endId,
      label: 'Workflow Complete',
      kind: 'end',
      config: { kind: 'end', status: 'Succeeded' },
    });
    for (const [, handle] of taskHandles) {
      if (!hasOutgoing.has(handle.exitId)) {
        addEdge(handle.exitId, endId);
        if (handle.condId) {
          addEdge(handle.condId, endId, 'false');
        }
      }
    }
  } else if (entryTemplate.steps) {
    let prevExitIds: string[] = [triggerId];

    entryTemplate.steps.forEach((stepGroup, groupIdx) => {
      if (stepGroup.length === 1) {
        const s = stepGroup[0];
        const loopSpec = s.withItems ?? s.withParam ?? (s.withSequence ? '{{withSequence}}' : undefined);
        const handle = expandItemToNode(
          s.name,
          s.template,
          s.arguments?.parameters ?? [],
          s.when,
          loopSpec,
          s.continueOn,
          s.hooks,
        );
        for (const prev of prevExitIds) {
          addEdge(prev, handle.entryId);
        }
        prevExitIds = [handle.exitId];
      } else if (stepGroup.length > 1) {
        const parallelId = `parallel_stage_${groupIdx + 1}`;
        const branches: ParallelBranch[] = stepGroup.map((s) => {
          const tpl = templateMap.get(s.template) ?? { name: s.template };
          const branchNode = buildLeafNode(
            sanitizeId(s.name),
            s.name,
            tpl,
            s.arguments?.parameters ?? [],
            manifestAnnotations,
            serviceAccountName,
            s.continueOn,
          );
          return {
            name: sanitizeId(s.name),
            nodes: [branchNode],
            edges: [],
          };
        });
        nodes.push({
          id: parallelId,
          label: `Parallel Stage ${groupIdx + 1}`,
          kind: 'parallel',
          config: {
            kind: 'parallel',
            branches,
          },
        });
        for (const prev of prevExitIds) {
          addEdge(prev, parallelId);
        }
        prevExitIds = [parallelId];
      }
    });

    const endId = 'workflow_end';
    nodes.push({
      id: endId,
      label: 'Workflow Complete',
      kind: 'end',
      config: { kind: 'end', status: 'Succeeded' },
    });
    for (const prev of prevExitIds) {
      addEdge(prev, endId);
    }
  } else {
    const handle = expandItemToNode(entryTemplate.name, entryTemplate.name, []);
    addEdge(triggerId, handle.entryId);
    const endId = 'workflow_end';
    nodes.push({
      id: endId,
      label: 'Workflow Complete',
      kind: 'end',
      config: { kind: 'end', status: 'Succeeded' },
    });
    addEdge(handle.exitId, endId);
  }

  // Handle workflow-level spec.onExit handler as a Try/Catch/Finally wrap if present
  if (typeof spec.onExit === 'string' && templateMap.has(spec.onExit)) {
    const exitTpl = templateMap.get(spec.onExit)!;
    const exitNode = buildLeafNode(
      'on_exit_handler',
      `OnExit (${spec.onExit})`,
      exitTpl,
      [],
      manifestAnnotations,
      serviceAccountName,
    );
    const innerNodes = nodes.filter((n) => n.kind !== 'trigger' && n.kind !== 'end');
    const innerIds = new Set(innerNodes.map((n) => n.id));
    const innerEdges = edges.filter((e) => innerIds.has(e.source) && innerIds.has(e.target));
    const triggerNode = nodes.find((n) => n.kind === 'trigger')!;
    const endNode = nodes.find((n) => n.kind === 'end')!;

    const tryCatchNode: IRNode = {
      id: 'workflow_try_catch',
      label: `Workflow Body + OnExit (${spec.onExit})`,
      kind: 'try_catch',
      config: {
        kind: 'try_catch',
        tryNodes: innerNodes,
        tryEdges: innerEdges,
        catchNodes: [exitNode],
        catchEdges: [],
        finallyNodes: [],
        finallyEdges: [],
        errorEquals: ['States.ALL'],
      },
    };
    nodes.splice(0, nodes.length, triggerNode, tryCatchNode, endNode);
    edges.splice(
      0,
      edges.length,
      { id: 'edge_try_1', source: triggerNode.id, target: tryCatchNode.id },
      { id: 'edge_try_2', source: tryCatchNode.id, target: endNode.id },
    );
  }

  const cloudConfig: CloudConfig = {
    azureSubscriptionId: manifestAnnotations['flowconverter.io/azure-subscription-id'],
    azureResourceGroup: manifestAnnotations['flowconverter.io/azure-resource-group'],
    azureFunctionApp: manifestAnnotations['flowconverter.io/azure-function-app'],
    azureFoundryAccount: manifestAnnotations['flowconverter.io/azure-foundry-account'],
    azureFoundryProject: manifestAnnotations['flowconverter.io/azure-foundry-project'],
    azureTenantId: manifestAnnotations['flowconverter.io/tenant-id'],
    awsAccountId: manifestAnnotations['flowconverter.io/aws-account-id'],
    awsRegion: manifestAnnotations['flowconverter.io/aws-region'],
    awsConnectionArn: manifestAnnotations['flowconverter.io/connection-arn'],
    gcpProjectId: manifestAnnotations['flowconverter.io/gcp-project-id'],
    gcpRegion: manifestAnnotations['flowconverter.io/gcp-region'],
    gcpServiceAccount: serviceAccountName,
  };

  const ir: WorkflowIR = {
    id: sanitizeId(name, 'argo_workflow'),
    name,
    description: manifestAnnotations['workflows.argoproj.io/description'],
    sourceFormat: 'argo',
    cloudConfig,
    nodes,
    edges,
    metadata: {
      apiVersion: raw.apiVersion,
      kind: raw.kind,
      entrypoint: entrypointName,
      serviceAccountName,
      onExit: spec.onExit,
    },
  };

  const visualNodes: VisualNode[] = nodes.map((node, index) => {
    const auth = 'auth' in node.config ? node.config.auth : undefined;
    return {
      id: node.id,
      type: 'workflowNode',
      position: { x: 100, y: 60 + index * 130 },
      data: {
        label: node.label,
        kind: node.kind,
        provider: 'argo',
        badge: `Argo · ${node.kind}`,
        subtitle: argoSubtitle(node),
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
    animated: e.branch === 'true' || e.branch === 'error',
    data: e.branch === 'error' ? { isError: true } : undefined,
  }));

  return {
    ir,
    visualGraph: {
      provider: 'argo',
      title: name,
      nodes: visualNodes,
      edges: visualEdges,
    },
  };
}

function argoSubtitle(node: IRNode): string {
  switch (node.config.kind) {
    case 'agent':
      return `Agent template: ${node.config.agentName}`;
    case 'tool':
      return `Container/Script: ${node.config.functionName}`;
    case 'http':
      return `${node.config.method} ${node.config.url}`;
    case 'condition':
      return `when: ${node.config.expression}`;
    case 'loop':
      return `withItems/Param: ${node.config.itemsExpression}`;
    case 'parallel':
      return `${node.config.branches.length} concurrent steps`;
    case 'sequence':
      return `${node.config.nodes.length} sequential steps`;
    case 'try_catch':
      return `Try (${node.config.tryNodes.length}) / Catch (${node.config.catchNodes.length})`;
    case 'human_approval':
      return `HITL approval (${node.config.channel ?? 'webhook'})`;
    case 'subworkflow':
      return `Sub-workflow: ${node.config.workflowName}`;
    case 'wait':
      return `Pause (${node.config.seconds}s)`;
    case 'trigger':
      return `Entrypoint trigger`;
    case 'end':
      return `Workflow ${node.config.status}`;
    default:
      return node.kind;
  }
}
