import { FlowEmitError } from '../errors.js';
import type {
  AuthConfig,
  CloudConfig,
  ConditionConfig,
  ErrorPolicy,
  IREdge,
  IRNode,
  WorkflowIR,
} from '../ir/types.js';
import { isErrorBranch, sanitizeId, topologicalOrder } from '../ir/utils.js';
import { SECURITY_LIMITS } from '../security.js';

interface LogicAppAction {
  type: string;
  inputs?: unknown;
  expression?: unknown;
  actions?: Record<string, LogicAppAction>;
  else?: { actions: Record<string, LogicAppAction> };
  cases?: Record<string, { case: unknown; actions: Record<string, LogicAppAction> }>;
  default?: { actions: Record<string, LogicAppAction> };
  foreach?: string;
  limit?: Record<string, unknown>;
  runtimeConfiguration?: Record<string, unknown>;
  runAfter: Record<string, string[]>;
  metadata?: Record<string, unknown>;
}

function buildConditionExpression(cfg: ConditionConfig): Record<string, unknown> {
  const opMap: Record<string, string> = {
    eq: 'equals',
    neq: 'notEquals',
    gt: 'greater',
    gte: 'greaterOrEquals',
    lt: 'less',
    lte: 'lessOrEquals',
    contains: 'contains',
  };
  if (cfg.left && cfg.operator && cfg.operator !== 'exists' && opMap[cfg.operator]) {
    const leftExpr = cfg.left.startsWith('@') ? cfg.left : `@triggerBody()?['${cfg.left.replace(/^\$\.?/, '')}']`;
    if (cfg.operator === 'neq') {
      return { not: { equals: [leftExpr, cfg.right] } };
    }
    return { [opMap[cfg.operator]]: [leftExpr, cfg.right] };
  }
  return {
    equals: [`@bool('${cfg.expression}')`, true],
  };
}

function buildLogicAppRetryPolicy(policy?: ErrorPolicy): Record<string, unknown> | undefined {
  if (!policy?.retry) return undefined;
  const r = policy.retry;
  const interval = `PT${Math.max(1, Math.round(r.intervalSeconds ?? 5))}S`;
  const maxInt = r.maxIntervalSeconds ? `PT${Math.round(r.maxIntervalSeconds)}S` : undefined;
  return {
    type: (r.backoffRate ?? 2) > 1 ? 'exponential' : 'fixed',
    count: r.maxAttempts,
    interval,
    ...(maxInt ? { maximumInterval: maxInt } : {}),
  };
}

function buildLogicAppLimit(policy?: ErrorPolicy): Record<string, unknown> | undefined {
  if (!policy?.timeoutSeconds) return undefined;
  return {
    timeout: `PT${Math.max(1, Math.round(policy.timeoutSeconds))}S`,
  };
}

function buildHttpAuthentication(auth: AuthConfig | undefined, defaultAudience?: string): Record<string, unknown> | undefined {
  if (!auth || auth.mode === 'none') return undefined;
  switch (auth.mode) {
    case 'managed_identity':
      return {
        type: 'ManagedServiceIdentity',
        ...(auth.identityResourceId ? { identity: auth.identityResourceId } : {}),
        ...(auth.audience || defaultAudience ? { audience: auth.audience ?? defaultAudience } : {}),
      };
    case 'oidc':
    case 'oauth2':
      return {
        type: 'ActiveDirectoryOAuth',
        tenant: auth.tenantId ?? "@parameters('azureTenantId')",
        audience: auth.audience ?? defaultAudience ?? 'https://ai.azure.com',
        clientId: auth.blueprintId ?? "@parameters('agentBlueprintClientId')",
        credentialType: 'ManagedServiceIdentity',
      };
    case 'agent_identity':
    case 'obo':
      return undefined;
    case 'api_key':
      return {
        type: 'Raw',
        value: `@parameters('${sanitizeId(auth.secretRef ?? 'apiAuthHeader')}')`,
      };
    default:
      return undefined;
  }
}

function emitTokenExchangeAction(
  agentActionName: string,
  auth: AuthConfig,
  runAfter: Record<string, string[]>,
  cloud: CloudConfig,
): { tokenActionName: string; tokenAction: LogicAppAction } {
  const tokenActionName = `${agentActionName}_Acquire_Entra_Agent_ID_Token`;
  const isObo = auth.mode === 'obo';
  const tenantExpr = auth.tenantId ?? cloud.azureTenantId ?? "@{parameters('azureTenantId')}";

  const bodyParams = isObo
    ? {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        requested_token_use: 'on_behalf_of',
        client_id: auth.blueprintId ?? "@{parameters('agentBlueprintClientId')}",
        fmi_path: auth.fmiPath ?? auth.agentIdentityId ?? agentActionName,
        scope: auth.scopes?.length ? auth.scopes.join(' ') : 'https://ai.azure.com/.default',
        assertion: auth.userAssertionPath
          ? `@{triggerOutputs()?['headers']?['Authorization']}`
          : "@{replace(coalesce(triggerOutputs()?['headers']?['Authorization'], ''), 'Bearer ', '')}",
      }
    : {
        grant_type: 'client_credentials',
        client_id: auth.blueprintId ?? "@{parameters('agentBlueprintClientId')}",
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        fmi_path: auth.fmiPath ?? auth.agentIdentityId ?? agentActionName,
        scope: auth.scopes?.length ? auth.scopes.join(' ') : 'https://ai.azure.com/.default',
      };

  const tokenAction: LogicAppAction = {
    type: 'Http',
    inputs: {
      method: 'POST',
      uri: `https://login.microsoftonline.com/${tenantExpr}/oauth2/v2.0/token`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: Object.entries(bodyParams)
        .map(([k, v]) => `${k}=${v}`)
        .join('&'),
      authentication: {
        type: 'ManagedServiceIdentity',
        audience: 'api://AzureADTokenExchange',
      },
    },
    runAfter,
    metadata: {
      identityPattern: isObo ? 'Microsoft Entra Agent ID OBO' : 'Microsoft Entra Agent ID fmi_path',
      blueprintId: auth.blueprintId ?? 'configured-via-parameter',
      agentIdentityId: auth.agentIdentityId ?? agentActionName,
    },
  };

  return { tokenActionName, tokenAction };
}

function collectBranchNodes(
  startIds: string[],
  adj: Map<string, IREdge[]>,
  stopIds: Set<string>,
): string[] {
  const visited = new Set<string>();
  const queue = [...startIds];
  const result: string[] = [];
  let head = 0;

  while (head < queue.length) {
    const id = queue[head++];
    if (visited.has(id) || stopIds.has(id)) continue;
    visited.add(id);
    result.push(id);
    for (const edge of adj.get(id) ?? []) {
      if (!stopIds.has(edge.target) && !visited.has(edge.target)) {
        queue.push(edge.target);
      }
    }
  }
  return result;
}

/**
 * Emits an Azure Logic Apps Workflow Definition Language (2016-06-01) JSON object
 * supporting Foundry Hosted Agents + Entra Agent ID, Azure Functions, HTTP calls,
 * sequential chains, parallel Scopes/branches, retryPolicy, timeout limits, and
 * Failed/TimedOut exception handling / Try-Catch-Finally Scopes.
 */
export function emitAzureLogicApp(ir: WorkflowIR): {
  definition: Record<string, unknown>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const cloud: CloudConfig = ir.cloudConfig ?? {};
  const ordered = topologicalOrder(ir.nodes, ir.edges);
  const nodeMap = new Map(ir.nodes.map((n) => [n.id, n]));

  const triggerNode = ordered.find((n) => n.kind === 'trigger');
  const triggerName = triggerNode
    ? sanitizeId(triggerNode.label, 'When_a_HTTP_request_is_received')
    : 'When_a_HTTP_request_is_received';

  const triggerCfg = triggerNode?.config.kind === 'trigger' ? triggerNode.config : undefined;
  const triggers: Record<string, unknown> =
    triggerCfg?.triggerType === 'schedule'
      ? {
          [triggerName]: {
            type: 'Recurrence',
            recurrence: {
              frequency: triggerCfg.intervalUnit ?? 'Minute',
              interval: triggerCfg.intervalCount ?? 5,
            },
          },
        }
      : {
          [triggerName]: {
            type: 'Request',
            kind: 'Http',
            inputs: {
              method: triggerCfg?.method ?? 'POST',
              schema: triggerCfg?.inputSchema ?? {
                type: 'object',
                properties: {
                  input: { type: 'object' },
                  items: { type: 'array' },
                },
              },
            },
          },
        };

  const parameters: Record<string, unknown> = {
    $connections: { defaultValue: {}, type: 'Object' },
  };
  let usesEntraAgentId = false;

  const outgoing = new Map<string, IREdge[]>();
  const incoming = new Map<string, IREdge[]>();
  for (const n of ir.nodes) {
    outgoing.set(n.id, []);
    incoming.set(n.id, []);
  }
  for (const e of ir.edges) {
    outgoing.get(e.source)?.push(e);
    incoming.get(e.target)?.push(e);
  }

  const consumed = new Set<string>();
  if (triggerNode) consumed.add(triggerNode.id);

  const emittedActionName = new Map<string, string>();

  const emitInnerSequence = (
    subNodes: IRNode[],
    subEdges: IREdge[],
    targetMap: Record<string, LogicAppAction>,
    depth: number,
  ) => {
    if (depth > SECURITY_LIMITS.MAX_NESTING_DEPTH) {
      throw new FlowEmitError(
        'NESTING_TOO_DEEP',
        `Azure Logic Apps action nesting exceeds maximum depth of ${SECURITY_LIMITS.MAX_NESTING_DEPTH}.`,
      );
    }
    const subOrdered = topologicalOrder(subNodes, subEdges).filter((n) => n.kind !== 'trigger');
    const subMap = new Map<string, string>();
    for (let i = 0; i < subOrdered.length; i++) {
      const child = subOrdered[i];
      const childIncoming = subEdges.filter((e) => e.target === child.id);
      let childRunAfter: Record<string, string[]>;
      if (childIncoming.length > 0) {
        childRunAfter = resolveRunAfterFromEdges(childIncoming, subMap, new Map(subOrdered.map((n) => [n.id, n])));
      } else if (i > 0 && subEdges.length === 0) {
        const prev = subOrdered[i - 1];
        const prevName = subMap.get(prev.id);
        childRunAfter = prevName ? { [prevName]: ['Succeeded'] } : {};
      } else {
        childRunAfter = {};
      }
      const childName = buildSingleAction(child, childRunAfter, targetMap, depth);
      subMap.set(child.id, childName);
    }
  };

  const buildSingleAction = (
    node: IRNode,
    runAfter: Record<string, string[]>,
    targetActionsMap: Record<string, LogicAppAction>,
    depth = 0,
  ): string => {
    if (depth > SECURITY_LIMITS.MAX_NESTING_DEPTH) {
      throw new FlowEmitError(
        'NESTING_TOO_DEEP',
        `Azure Logic Apps action nesting exceeds maximum depth of ${SECURITY_LIMITS.MAX_NESTING_DEPTH}.`,
      );
    }
    const actionName = sanitizeId(node.label, node.id);
    const retryPolicy = buildLogicAppRetryPolicy(node.errorPolicy);
    const limit = buildLogicAppLimit(node.errorPolicy);
    const attachMeta = (key: string) => {
      if (node.metadata && Object.keys(node.metadata).length > 0 && targetActionsMap[key]) {
        targetActionsMap[key].metadata = {
          ...node.metadata,
          ...(targetActionsMap[key].metadata ?? {}),
        };
      }
      return key;
    };

    switch (node.config.kind) {
      case 'agent': {
        const cfg = node.config;
        const account = cfg.account ?? cloud.azureFoundryAccount ?? 'my-foundry-account';
        const project = cfg.project ?? cloud.azureFoundryProject ?? 'my-foundry-project';
        const uri =
          cfg.endpoint ??
          `https://${account}.services.ai.azure.com/api/projects/${project}/agents/${cfg.agentName}/endpoint/protocols/openai/responses?api-version=v1`;

        const auth = cfg.auth;
        let effectiveRunAfter = runAfter;
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        let authentication: Record<string, unknown> | undefined = buildHttpAuthentication(auth, 'https://ai.azure.com');

        if (auth && (auth.mode === 'agent_identity' || auth.mode === 'obo')) {
          usesEntraAgentId = true;
          const { tokenActionName, tokenAction } = emitTokenExchangeAction(actionName, auth, runAfter, cloud);
          targetActionsMap[tokenActionName] = tokenAction;
          effectiveRunAfter = { [tokenActionName]: ['Succeeded'] };
          headers['Authorization'] = `Bearer @{body('${tokenActionName}')?['access_token']}`;
          headers['x-ms-agent-identity'] = auth.agentIdentityId ?? cfg.agentName;
          if (auth.blueprintId) {
            headers['x-ms-agent-blueprint-id'] = auth.blueprintId;
          }
          authentication = undefined;
        }

        targetActionsMap[actionName] = {
          type: 'Http',
          inputs: {
            method: 'POST',
            uri,
            headers,
            body: {
              input: cfg.prompt ?? cfg.inputMapping ?? '@triggerBody()',
              ...(cfg.sessionId ? { conversation: cfg.sessionId } : {}),
            },
            ...(authentication ? { authentication } : {}),
            ...(retryPolicy ? { retryPolicy } : {}),
          },
          ...(limit ? { limit } : {}),
          runAfter: effectiveRunAfter,
          metadata: {
            cloudTarget: 'Microsoft Foundry Hosted Agent',
            identityMode: auth?.mode ?? 'managed_identity',
          },
        };
        return attachMeta(actionName);
      }

      case 'tool': {
        const cfg = node.config;
        const sub = cfg.subscriptionId ?? cloud.azureSubscriptionId ?? '00000000-0000-0000-0000-000000000000';
        const rg = cfg.resourceGroup ?? cloud.azureResourceGroup ?? 'my-resource-group';
        const app = cfg.functionApp ?? cloud.azureFunctionApp ?? 'my-function-app';
        const resourceId =
          cfg.resourceId ??
          `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Web/sites/${app}/functions/${cfg.functionName}`;

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (cfg.auth?.agentIdentityId) {
          headers['x-ms-agent-identity'] = cfg.auth.agentIdentityId;
        }

        targetActionsMap[actionName] = {
          type: 'Function',
          inputs: {
            function: { id: resourceId },
            method: cfg.method ?? 'POST',
            headers,
            body: cfg.payload ?? '@triggerBody()',
            ...(retryPolicy ? { retryPolicy } : {}),
          },
          ...(limit ? { limit } : {}),
          runAfter,
        };
        return attachMeta(actionName);
      }

      case 'http': {
        const cfg = node.config;
        const authentication = buildHttpAuthentication(cfg.auth);
        if (cfg.auth?.mode === 'api_key') {
          const paramName = sanitizeId(cfg.auth.secretRef ?? 'apiAuthHeader');
          parameters[paramName] = { type: 'SecureString', defaultValue: '' };
        }
        const httpTimeout = limit ?? (cfg.timeoutSeconds ? { timeout: `PT${Math.round(cfg.timeoutSeconds)}S` } : undefined);
        targetActionsMap[actionName] = {
          type: 'Http',
          inputs: {
            method: cfg.method,
            uri: cfg.url,
            ...(cfg.headers ? { headers: cfg.headers } : {}),
            ...(cfg.query ? { queries: cfg.query } : {}),
            ...(cfg.body !== undefined ? { body: cfg.body } : {}),
            ...(authentication ? { authentication } : {}),
            ...(retryPolicy ? { retryPolicy } : {}),
          },
          ...(httpTimeout ? { limit: httpTimeout } : {}),
          runAfter,
        };
        return attachMeta(actionName);
      }

      case 'condition': {
        const cfg = node.config;
        const outEdges = outgoing.get(node.id) ?? [];
        const trueStarts = outEdges.filter((e) => e.branch === 'true').map((e) => e.target);
        const falseStarts = outEdges.filter((e) => e.branch === 'false').map((e) => e.target);

        const trueReach = new Set(collectBranchNodes(trueStarts, outgoing, new Set()));
        const falseReach = new Set(collectBranchNodes(falseStarts, outgoing, new Set()));
        const convergence = new Set<string>();
        for (const id of trueReach) {
          if (falseReach.has(id)) convergence.add(id);
        }

        const trueIds = topologicalOrder(
          collectBranchNodes(trueStarts, outgoing, convergence).map((id) => nodeMap.get(id)!).filter(Boolean),
          ir.edges,
        ).map((n) => n.id);
        const falseIds = topologicalOrder(
          collectBranchNodes(falseStarts, outgoing, convergence).map((id) => nodeMap.get(id)!).filter(Boolean),
          ir.edges,
        ).map((n) => n.id);

        const trueIdSet = new Set(trueIds);
        const falseIdSet = new Set(falseIds);
        const trueActions: Record<string, LogicAppAction> = {};
        const falseActions: Record<string, LogicAppAction> = {};

        for (const id of trueIds) {
          consumed.add(id);
          const child = nodeMap.get(id);
          if (!child) continue;
          const childRunAfter = resolveRunAfterFromEdges(
            (incoming.get(id) ?? []).filter((e) => trueIdSet.has(e.source)),
            emittedActionName,
            nodeMap,
          );
          const childName = buildSingleAction(child, childRunAfter, trueActions, depth + 1);
          emittedActionName.set(id, childName);
        }

        for (const id of falseIds) {
          consumed.add(id);
          const child = nodeMap.get(id);
          if (!child) continue;
          const childRunAfter = resolveRunAfterFromEdges(
            (incoming.get(id) ?? []).filter((e) => falseIdSet.has(e.source)),
            emittedActionName,
            nodeMap,
          );
          const childName = buildSingleAction(child, childRunAfter, falseActions, depth + 1);
          emittedActionName.set(id, childName);
        }

        for (const branchLeaf of [...trueIds, ...falseIds]) {
          emittedActionName.set(branchLeaf, actionName);
        }

        targetActionsMap[actionName] = {
          type: 'If',
          expression: buildConditionExpression(cfg),
          actions: trueActions,
          ...(Object.keys(falseActions).length > 0 ? { else: { actions: falseActions } } : {}),
          runAfter,
        };
        return attachMeta(actionName);
      }

      case 'switch': {
        const cfg = node.config;
        const outEdges = outgoing.get(node.id) ?? [];
        const cases: Record<string, { case: unknown; actions: Record<string, LogicAppAction> }> = {};
        const defaultActions: Record<string, LogicAppAction> = {};

        for (const c of cfg.cases) {
          const edge = outEdges.find((e) => e.branch === c.value);
          const caseActions: Record<string, LogicAppAction> = {};
          if (edge) {
            const branchIds = collectBranchNodes([edge.target], outgoing, new Set());
            for (const id of branchIds) {
              consumed.add(id);
              const child = nodeMap.get(id);
              if (!child) continue;
              const childName = buildSingleAction(child, {}, caseActions, depth + 1);
              emittedActionName.set(id, childName);
            }
          }
          cases[sanitizeId(`Case_${c.value}`)] = {
            case: c.value,
            actions: caseActions,
          };
        }

        const defaultEdge = outEdges.find((e) => e.branch === 'default');
        if (defaultEdge) {
          const branchIds = collectBranchNodes([defaultEdge.target], outgoing, new Set());
          for (const id of branchIds) {
            consumed.add(id);
            const child = nodeMap.get(id);
            if (!child) continue;
            const childName = buildSingleAction(child, {}, defaultActions, depth + 1);
            emittedActionName.set(id, childName);
          }
        }

        targetActionsMap[actionName] = {
          type: 'Switch',
          expression: cfg.expression.startsWith('@')
            ? cfg.expression
            : `@triggerBody()?['${cfg.expression.replace(/^\$\.?/, '')}']`,
          cases,
          default: { actions: defaultActions },
          runAfter,
        };
        return attachMeta(actionName);
      }

      case 'loop': {
        const cfg = node.config;
        const loopActions: Record<string, LogicAppAction> = {};
        emitInnerSequence(cfg.bodyNodes, cfg.bodyEdges, loopActions, depth + 1);

        if (cfg.loopType === 'until' || cfg.loopType === 'while') {
          const expr = cfg.conditionExpression ?? "@equals(variables('done'), true)";
          targetActionsMap[actionName] = {
            type: 'Until',
            expression: expr.startsWith('@') ? expr : `@equals(triggerBody()?['${expr.replace(/^\$\.?/, '')}'], true)`,
            limit: {
              count: cfg.maxIterations ?? 60,
              timeout: 'PT1H',
            },
            actions: loopActions,
            runAfter,
          };
          return attachMeta(actionName);
        }

        const rawItems = cfg.itemsExpression;
        const foreachExpr = rawItems.startsWith('@')
          ? rawItems
          : `@triggerBody()?['${rawItems.replace(/^\$\.?/, '')}']`;

        targetActionsMap[actionName] = {
          type: 'Foreach',
          foreach: foreachExpr,
          actions: loopActions,
          ...(cfg.maxConcurrency
            ? { runtimeConfiguration: { concurrency: { repetitions: cfg.maxConcurrency } } }
            : {}),
          runAfter,
        };
        return attachMeta(actionName);
      }

      case 'parallel': {
        const cfg = node.config;
        const scopeActions: Record<string, LogicAppAction> = {};
        for (const branch of cfg.branches) {
          const branchName = sanitizeId(branch.name, 'branch');
          const innerActions: Record<string, LogicAppAction> = {};
          emitInnerSequence(branch.nodes, branch.edges, innerActions, depth + 1);

          scopeActions[branchName] = {
            type: 'Scope',
            actions: innerActions,
            runAfter: {},
          };
        }

        targetActionsMap[actionName] = {
          type: 'Scope',
          actions: scopeActions,
          runAfter,
          metadata: { executionMode: 'Parallel' },
        };
        return attachMeta(actionName);
      }

      case 'sequence': {
        const cfg = node.config;
        const innerActions: Record<string, LogicAppAction> = {};
        emitInnerSequence(cfg.nodes, cfg.edges, innerActions, depth + 1);

        targetActionsMap[actionName] = {
          type: 'Scope',
          actions: innerActions,
          runAfter,
          metadata: { executionMode: 'Sequential' },
        };
        return attachMeta(actionName);
      }

      case 'try_catch': {
        const cfg = node.config;
        const tryName = `${actionName}_Try`;
        const catchName = `${actionName}_Catch`;
        const finallyName = `${actionName}_Finally`;

        const tryActions: Record<string, LogicAppAction> = {};
        emitInnerSequence(cfg.tryNodes, cfg.tryEdges, tryActions, depth + 1);
        targetActionsMap[tryName] = {
          type: 'Scope',
          actions: tryActions,
          runAfter,
          metadata: { scopeRole: 'Try' },
        };

        const catchActions: Record<string, LogicAppAction> = {};
        if (cfg.catchNodes.length > 0) {
          emitInnerSequence(cfg.catchNodes, cfg.catchEdges, catchActions, depth + 1);
        } else {
          catchActions[`${actionName}_Log_Error`] = {
            type: 'Compose',
            inputs: { error: "@result('" + tryName + "')" },
            runAfter: {},
          };
        }
        targetActionsMap[catchName] = {
          type: 'Scope',
          actions: catchActions,
          runAfter: { [tryName]: ['Failed', 'TimedOut'] },
          metadata: { scopeRole: 'Catch' },
        };

        if (cfg.finallyNodes && cfg.finallyNodes.length > 0) {
          const finallyActions: Record<string, LogicAppAction> = {};
          emitInnerSequence(cfg.finallyNodes, cfg.finallyEdges ?? [], finallyActions, depth + 1);
          targetActionsMap[finallyName] = {
            type: 'Scope',
            actions: finallyActions,
            runAfter: {
              [tryName]: ['Succeeded', 'Failed', 'Skipped', 'TimedOut'],
              [catchName]: ['Succeeded', 'Skipped'],
            },
            metadata: { scopeRole: 'Finally' },
          };
          return finallyName;
        }

        // Downstream actions run if Try succeeded OR Catch handled the exception
        targetActionsMap[`${actionName}_Continue`] = {
          type: 'Compose',
          inputs: { status: 'TryCatchCompleted' },
          runAfter: {
            [tryName]: ['Succeeded'],
            [catchName]: ['Succeeded'],
          },
          metadata: { scopeRole: 'TryCatchJoin' },
        };
        return `${actionName}_Continue`;
      }

      case 'human_approval': {
        const cfg = node.config;
        const approvalUri = cfg.callbackUrl ?? 'https://approvals.internal.example.com/api/requests';
        targetActionsMap[actionName] = {
          type: 'HttpWebhook',
          inputs: {
            subscribe: {
              method: 'POST',
              uri: approvalUri,
              body: {
                callbackUrl: '@{listCallbackUrl()}',
                prompt: cfg.prompt,
                approvers: cfg.approvers ?? ['oncall-approver@example.com'],
                channel: cfg.channel ?? 'webhook',
                payload: '@triggerBody()',
              },
            },
            unsubscribe: {
              method: 'DELETE',
              uri: `${approvalUri}/cancel`,
            },
          },
          limit: {
            timeout: `PT${Math.max(60, Math.round(cfg.timeoutSeconds ?? 86400))}S`,
          },
          runAfter,
          metadata: {
            constructType: 'HumanInTheLoop',
            channel: cfg.channel ?? 'webhook',
          },
        };
        return attachMeta(actionName);
      }

      case 'subworkflow': {
        const cfg = node.config;
        const sub = cloud.azureSubscriptionId ?? '00000000-0000-0000-0000-000000000000';
        const rg = cloud.azureResourceGroup ?? 'my-resource-group';
        targetActionsMap[actionName] = {
          type: 'Workflow',
          inputs: {
            host: {
              workflow: {
                id:
                  cfg.workflowId ??
                  `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Logic/workflows/${cfg.workflowName}`,
              },
            },
            body: cfg.inputMapping ?? '@triggerBody()',
          },
          runAfter,
        };
        return attachMeta(actionName);
      }

      case 'wait':
        targetActionsMap[actionName] = {
          type: 'Wait',
          inputs: {
            interval: {
              count: node.config.seconds,
              unit: 'Second',
            },
          },
          runAfter,
        };
        return attachMeta(actionName);

      case 'transform':
        targetActionsMap[actionName] = {
          type: 'Compose',
          inputs: node.config.assignments ?? node.config.expression ?? '@triggerBody()',
          runAfter,
        };
        return attachMeta(actionName);

      case 'end':
        if (node.config.status === 'Failed') {
          targetActionsMap[actionName] = {
            type: 'Terminate',
            inputs: {
              runStatus: 'Failed',
              runError: {
                code: node.config.error ?? 'WorkflowFailed',
                message: node.config.cause ?? 'Workflow terminated with failure',
              },
            },
            runAfter,
          };
        } else {
          targetActionsMap[actionName] = {
            type: 'Response',
            inputs: {
              statusCode: 200,
              body: node.config.returnValue ?? '@{body()}',
            },
            runAfter,
          };
        }
        return attachMeta(actionName);

      case 'trigger':
        return triggerName;
    }
  };

  const actions: Record<string, LogicAppAction> = {};

  for (const node of ordered) {
    if (consumed.has(node.id) || node.kind === 'trigger') continue;
    const prevEdges = (incoming.get(node.id) ?? []).filter((e) => {
      const srcNode = nodeMap.get(e.source);
      return srcNode && srcNode.kind !== 'trigger';
    });
    const runAfter = resolveRunAfterFromEdges(prevEdges, emittedActionName, nodeMap);
    const actionName = buildSingleAction(node, runAfter, actions);
    emittedActionName.set(node.id, actionName);
  }

  if (usesEntraAgentId) {
    parameters.azureTenantId = {
      type: 'String',
      defaultValue: cloud.azureTenantId ?? '<YOUR_AZURE_TENANT_ID>',
    };
    parameters.agentBlueprintClientId = {
      type: 'String',
      defaultValue: '<YOUR_AGENT_IDENTITY_BLUEPRINT_APP_ID>',
    };
  }

  if (Object.keys(actions).length === 0) {
    warnings.push('No workflow actions were generated; emitting default Response action.');
    actions.Return_Success = {
      type: 'Response',
      inputs: { statusCode: 200, body: '@triggerBody()' },
      runAfter: {},
    };
  }

  const definition: Record<string, unknown> = {
    $schema: 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#',
    contentVersion: '1.0.0.0',
    parameters,
    triggers,
    actions,
    outputs: {},
  };

  return { definition, warnings };
}

function resolveRunAfterFromEdges(
  inEdges: IREdge[],
  emittedActionName: Map<string, string>,
  nodeMap: Map<string, IRNode>,
): Record<string, string[]> {
  const runAfter: Record<string, string[]> = {};
  for (const edge of inEdges) {
    const name = emittedActionName.get(edge.source);
    if (!name) continue;
    const srcNode = nodeMap.get(edge.source);
    if (isErrorBranch(edge.branch)) {
      runAfter[name] = edge.branch === 'timeout' ? ['TimedOut'] : ['Failed', 'TimedOut'];
    } else if (srcNode?.errorPolicy?.continueOnError) {
      runAfter[name] = ['Succeeded', 'Failed', 'TimedOut'];
    } else {
      runAfter[name] = ['Succeeded'];
    }
  }
  return runAfter;
}
