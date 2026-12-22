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
import {
  collapseImplicitParallelFanOut,
  isErrorBranch,
  sanitizeId,
  sanitizeVarName,
  topologicalOrder,
} from '../ir/utils.js';
import { SECURITY_LIMITS } from '../security.js';

type GcpStep = Record<string, Record<string, unknown>>;

function buildGcpConditionExpr(cfg: ConditionConfig): string {
  if (cfg.left && cfg.operator) {
    const varRef = cfg.left.startsWith('${') ? cfg.left.slice(2, -1) : `input.${cfg.left.replace(/^\$\.?/, '')}`;
    const rhs = typeof cfg.right === 'string' ? `"${cfg.right}"` : JSON.stringify(cfg.right ?? true);
    const opMap: Record<string, string> = {
      eq: '==',
      neq: '!=',
      gt: '>',
      gte: '>=',
      lt: '<',
      lte: '<=',
    };
    if (cfg.operator === 'contains') {
      return `\${text.match_regex(${varRef}, ${rhs})}`;
    }
    if (cfg.operator === 'exists') {
      return `\${${varRef} != null}`;
    }
    return `\${${varRef} ${opMap[cfg.operator] ?? '=='} ${rhs}}`;
  }
  let clean = cfg.expression.replace(/^\$\{/, '').replace(/\}$/, '').trim();
  clean = clean.replace(/\{\{\s*tasks\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, task, field) => {
    return `${sanitizeVarName(task)}_result.body.${field}`;
  });
  clean = clean.replace(/==\s*([A-Za-z][A-Za-z0-9_-]*)\b/g, (_m, val) => {
    if (val === 'true' || val === 'false' || val === 'null') return `== ${val}`;
    return `== "${val}"`;
  });
  return `\${${clean.startsWith('$.') ? clean.replace(/^\$\./, 'input.') : clean}}`;
}

function buildGcpAuthBlock(auth: AuthConfig | undefined, defaultType: 'OIDC' | 'OAuth2'): Record<string, unknown> | undefined {
  if (!auth || auth.mode === 'none') return undefined;
  if (auth.mode === 'oidc' || (auth.mode === 'managed_identity' && defaultType === 'OIDC')) {
    return {
      type: 'OIDC',
      ...(auth.audience ? { audience: auth.audience } : {}),
    };
  }
  if (auth.mode === 'oauth2' || auth.mode === 'agent_identity' || auth.mode === 'obo' || defaultType === 'OAuth2') {
    return {
      type: 'OAuth2',
      ...(auth.scopes?.length ? { scopes: auth.scopes } : { scopes: ['https://www.googleapis.com/auth/cloud-platform'] }),
    };
  }
  return undefined;
}

function buildGcpRetryBlock(policy?: ErrorPolicy): Record<string, unknown> | undefined {
  if (!policy?.retry) return undefined;
  const r = policy.retry;
  return {
    predicate: '${http.default_retry_predicate}',
    max_retries: r.maxAttempts,
    backoff: {
      initial_delay: Math.max(1, Math.round(r.intervalSeconds ?? 5)),
      max_delay: Math.round(r.maxIntervalSeconds ?? 60),
      multiplier: r.backoffRate ?? 2,
    },
  };
}

function emitStepsList(
  rawNodes: IRNode[],
  rawEdges: IREdge[],
  cloud: CloudConfig,
  warnings: string[],
  collapseFanOut = true,
  depth = 0,
): GcpStep[] {
  if (depth > SECURITY_LIMITS.MAX_NESTING_DEPTH) {
    throw new FlowEmitError(
      'NESTING_TOO_DEEP',
      `GCP Cloud Workflows step nesting exceeds maximum depth of ${SECURITY_LIMITS.MAX_NESTING_DEPTH}.`,
    );
  }
  const collapsed = collapseFanOut ? collapseImplicitParallelFanOut(rawNodes, rawEdges) : { nodes: rawNodes, edges: rawEdges };
  const ordered = topologicalOrder(collapsed.nodes, collapsed.edges).filter((n) => n.kind !== 'trigger');
  const nodeMap = new Map(ordered.map((n) => [n.id, n]));
  const outgoing = new Map<string, IREdge[]>();
  for (const n of ordered) outgoing.set(n.id, []);
  for (const e of collapsed.edges) {
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      outgoing.get(e.source)!.push(e);
    }
  }

  const consumed = new Set<string>();
  const steps: GcpStep[] = [];

  const collectBranch = (startId: string, stopIds: Set<string>): IRNode[] => {
    const queue = [startId];
    const seen = new Set<string>();
    const list: IRNode[] = [];
    let head = 0;
    while (head < queue.length) {
      const id = queue[head++];
      if (seen.has(id) || stopIds.has(id)) continue;
      seen.add(id);
      const n = nodeMap.get(id);
      if (n) list.push(n);
      for (const e of outgoing.get(id) ?? []) {
        if (!stopIds.has(e.target) && !seen.has(e.target) && !isErrorBranch(e.branch)) queue.push(e.target);
      }
    }
    return list;
  };

  for (const node of ordered) {
    if (consumed.has(node.id)) continue;
    const stepName = sanitizeId(node.label, node.id);
    const out = outgoing.get(node.id) ?? [];
    const normalOut = out.filter((e) => !isErrorBranch(e.branch));
    const errorOut = out.filter((e) => isErrorBranch(e.branch));
    const retryBlock = buildGcpRetryBlock(node.errorPolicy);

    const wrapWithResilienceIfNeeded = (producedSteps: GcpStep[], stepPrefix: string): GcpStep[] => {
      if (!retryBlock && errorOut.length === 0 && !node.errorPolicy?.continueOnError) {
        return producedSteps;
      }

      let exceptSteps: GcpStep[] = [];
      if (errorOut.length > 0) {
        const errNodes = collectBranch(errorOut[0].target, new Set());
        for (const en of errNodes) consumed.add(en.id);
        exceptSteps = emitStepsList(errNodes, collapsed.edges, cloud, warnings, false, depth + 1);
      } else if (node.errorPolicy?.continueOnError) {
        exceptSteps = [
          {
            [`${sanitizeVarName(stepPrefix)}_ignore_error`]: {
              assign: [{ [`${sanitizeVarName(stepPrefix)}_error`]: '${err}' }],
            },
          },
        ];
      }

      const tryWrapper: Record<string, unknown> = {
        try: {
          steps: producedSteps,
        },
        ...(retryBlock ? { retry: retryBlock } : {}),
        ...(exceptSteps.length > 0
          ? {
              except: {
                as: 'err',
                steps: exceptSteps,
              },
            }
          : {}),
      };
      return [{ [`${stepPrefix}_try`]: tryWrapper }];
    };

    switch (node.config.kind) {
      case 'agent': {
        const cfg = node.config;
        const project = cfg.project ?? cloud.gcpProjectId ?? 'my-gcp-project';
        const region = cfg.region ?? cloud.gcpRegion ?? 'us-central1';
        const engineId = cfg.reasoningEngineId ?? cfg.agentName;
        const url =
          cfg.endpoint ??
          `https://${region}-aiplatform.googleapis.com/v1/projects/${project}/locations/${region}/reasoningEngines/${engineId}:query`;
        const auth = cfg.auth;
        const varBase = sanitizeVarName(stepName, 'agent');
        const localSteps: GcpStep[] = [];

        if (auth && (auth.mode === 'agent_identity' || auth.mode === 'obo')) {
          const identityStepName = `${varBase}_identity_context`;
          localSteps.push({
            [identityStepName]: {
              assign: [
                {
                  [`${varBase}_identity`]: {
                    identity_type: auth.mode === 'obo' ? 'USER_DELEGATED_OBO' : 'AGENT_IDENTITY',
                    spiffe_id:
                      auth.spiffeId ??
                      `spiffe://${project}.svc.id.goog/ns/agents/sa/${sanitizeId(cfg.agentName)}`,
                    service_account:
                      auth.serviceAccount ??
                      cloud.gcpServiceAccount ??
                      `agent-${sanitizeId(cfg.agentName)}@${project}.iam.gserviceaccount.com`,
                    ...(auth.scopes ? { scopes: auth.scopes } : {}),
                    ...(auth.userAssertionPath ? { delegated_token: `\${${auth.userAssertionPath}}` } : {}),
                  },
                },
              ],
            },
          });
        }

        const headers: Record<string, unknown> = {
          'Content-Type': 'application/json',
        };
        if (auth && (auth.mode === 'agent_identity' || auth.mode === 'obo')) {
          headers['X-Goog-Agent-Identity'] = `\${${varBase}_identity.spiffe_id}`;
        }

        localSteps.push({
          [stepName]: {
            call: 'http.post',
            args: {
              url,
              auth: buildGcpAuthBlock(auth, 'OAuth2'),
              headers,
              ...(node.errorPolicy?.timeoutSeconds ? { timeout: node.errorPolicy.timeoutSeconds } : {}),
              body: {
                input: {
                  prompt: cfg.prompt ?? cfg.inputMapping ?? '${input}',
                  ...(auth && (auth.mode === 'agent_identity' || auth.mode === 'obo')
                    ? { identity_context: `\${${varBase}_identity}` }
                    : {}),
                  ...(node.metadata && Object.keys(node.metadata).length > 0 ? { metadata: node.metadata } : {}),
                },
              },
            },
            result: sanitizeVarName(cfg.outputVar ?? `${varBase}_result`),
          },
        });

        steps.push(...wrapWithResilienceIfNeeded(localSteps, stepName));
        break;
      }

      case 'tool': {
        const cfg = node.config;
        const project = cfg.project ?? cloud.gcpProjectId ?? 'my-gcp-project';
        const region = cfg.region ?? cloud.gcpRegion ?? 'us-central1';
        const url = cfg.url ?? `https://${region}-${project}.cloudfunctions.net/${cfg.functionName}`;
        const auth = buildGcpAuthBlock(cfg.auth, 'OIDC') ?? { type: 'OIDC' };

        const toolBody =
          cfg.payload && typeof cfg.payload === 'object' && !Array.isArray(cfg.payload)
            ? {
                ...(cfg.payload as Record<string, unknown>),
                ...(node.metadata && Object.keys(node.metadata).length > 0 ? { metadata: node.metadata } : {}),
              }
            : cfg.payload ??
              (node.metadata && Object.keys(node.metadata).length > 0
                ? { input: '${input}', metadata: node.metadata }
                : '${input}');

        const localSteps: GcpStep[] = [
          {
            [stepName]: {
              call: `http.${(cfg.method ?? 'POST').toLowerCase()}`,
              args: {
                url,
                auth,
                ...(node.errorPolicy?.timeoutSeconds ? { timeout: node.errorPolicy.timeoutSeconds } : {}),
                body: toolBody,
              },
              result: sanitizeVarName(cfg.outputVar ?? `${stepName}_result`),
            },
          },
        ];
        steps.push(...wrapWithResilienceIfNeeded(localSteps, stepName));
        break;
      }

      case 'http': {
        const cfg = node.config;
        const auth = buildGcpAuthBlock(cfg.auth, 'OIDC');
        const headers: Record<string, unknown> = { ...(cfg.headers ?? {}) };
        if (cfg.auth?.mode === 'api_key') {
          headers[cfg.auth.headerName ?? 'Authorization'] = `\${sys.get_env("${cfg.auth.secretRef ?? 'API_KEY'}")}`;
        }
        const timeout = node.errorPolicy?.timeoutSeconds ?? cfg.timeoutSeconds;

        const localSteps: GcpStep[] = [
          {
            [stepName]: {
              call: 'http.request',
              args: {
                url: cfg.url,
                method: cfg.method,
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
                ...(cfg.query ? { query: cfg.query } : {}),
                ...(cfg.body !== undefined ? { body: cfg.body } : {}),
                ...(auth ? { auth } : {}),
                ...(timeout ? { timeout } : {}),
              },
              result: sanitizeVarName(cfg.outputVar ?? `${stepName}_response`),
            },
          },
        ];
        steps.push(...wrapWithResilienceIfNeeded(localSteps, stepName));
        break;
      }

      case 'condition': {
        const cfg = node.config;
        const trueEdge = normalOut.find((e) => e.branch === 'true') ?? normalOut[0];
        const falseEdge = normalOut.find((e) => e.branch === 'false') ?? normalOut[1];

        const trueSet = new Set(trueEdge ? collectBranch(trueEdge.target, new Set()).map((n) => n.id) : []);
        const falseSet = new Set(falseEdge ? collectBranch(falseEdge.target, new Set()).map((n) => n.id) : []);
        const convergence = new Set<string>();
        for (const id of trueSet) {
          if (falseSet.has(id)) convergence.add(id);
        }

        const trueNodes = trueEdge ? collectBranch(trueEdge.target, convergence) : [];
        const falseNodes = falseEdge ? collectBranch(falseEdge.target, convergence) : [];
        for (const n of [...trueNodes, ...falseNodes]) consumed.add(n.id);

        const switchBranches: Array<Record<string, unknown>> = [];
        if (trueNodes.length > 0) {
          switchBranches.push({
            condition: buildGcpConditionExpr(cfg),
            steps: emitStepsList(trueNodes, collapsed.edges, cloud, warnings, false, depth + 1),
          });
        }
        if (falseNodes.length > 0) {
          switchBranches.push({
            condition: '${true}',
            steps: emitStepsList(falseNodes, collapsed.edges, cloud, warnings, false, depth + 1),
          });
        }

        if (switchBranches.length > 0) {
          steps.push({
            [stepName]: {
              switch: switchBranches,
            },
          });
        }
        break;
      }

      case 'switch': {
        const cfg = node.config;
        const varRef = cfg.expression.replace(/^\$\.?/, 'input.');
        const switchBranches: Array<Record<string, unknown>> = [];

        for (const c of cfg.cases) {
          const edge = normalOut.find((e) => e.branch === c.value);
          if (!edge) continue;
          const branchNodes = collectBranch(edge.target, new Set());
          for (const n of branchNodes) consumed.add(n.id);
          switchBranches.push({
            condition: `\${${varRef} == "${c.value}"}`,
            steps: emitStepsList(branchNodes, collapsed.edges, cloud, warnings, false, depth + 1),
          });
        }

        const defaultEdge = normalOut.find((e) => e.branch === 'default');
        if (defaultEdge) {
          const branchNodes = collectBranch(defaultEdge.target, new Set());
          for (const n of branchNodes) consumed.add(n.id);
          switchBranches.push({
            condition: '${true}',
            steps: emitStepsList(branchNodes, collapsed.edges, cloud, warnings, false, depth + 1),
          });
        }

        steps.push({
          [stepName]: {
            switch: switchBranches,
          },
        });
        break;
      }

      case 'loop': {
        const cfg = node.config;
        const rawItems = cfg.itemsExpression.replace(/^@/, '').replace(/^\$\.?/, 'input.');
        const innerSteps = emitStepsList(cfg.bodyNodes, cfg.bodyEdges, cloud, warnings, false, depth + 1);
        steps.push({
          [stepName]: {
            for: {
              value: cfg.itemVar ?? 'item',
              in: `\${${rawItems}}`,
              steps: innerSteps.length > 0 ? innerSteps : [{ noop: { assign: [{ processed: '${item}' }] } }],
            },
          },
        });
        break;
      }

      case 'parallel': {
        const cfg = node.config;
        const branches = cfg.branches.map((b) => ({
          [sanitizeId(b.name, 'branch')]: {
            steps: emitStepsList(b.nodes, b.edges, cloud, warnings, false, depth + 1),
          },
        }));
        steps.push({
          [stepName]: {
            parallel: {
              ...(cfg.maxConcurrency ? { concurrency_limit: cfg.maxConcurrency } : {}),
              branches,
            },
          },
        });
        break;
      }

      case 'sequence': {
        const seqSteps = emitStepsList(node.config.nodes, node.config.edges, cloud, warnings, false, depth + 1);
        steps.push(...seqSteps);
        break;
      }

      case 'try_catch': {
        const cfg = node.config;
        const trySteps = emitStepsList(cfg.tryNodes, cfg.tryEdges, cloud, warnings, true, depth + 1);
        const catchSteps =
          cfg.catchNodes.length > 0
            ? emitStepsList(cfg.catchNodes, cfg.catchEdges, cloud, warnings, false, depth + 1)
            : [{ log_exception: { assign: [{ handled_error: `\${${cfg.errorVar ?? 'err'}}` }] } }];

        steps.push({
          [stepName]: {
            try: {
              steps: trySteps,
            },
            ...(retryBlock ? { retry: retryBlock } : {}),
            except: {
              as: cfg.errorVar ?? 'err',
              steps: catchSteps,
            },
          },
        });

        if (cfg.finallyNodes && cfg.finallyNodes.length > 0) {
          const finallySteps = emitStepsList(cfg.finallyNodes, cfg.finallyEdges ?? [], cloud, warnings, false, depth + 1);
          steps.push(...finallySteps);
        }
        break;
      }

      case 'human_approval': {
        const cfg = node.config;
        const varBase = sanitizeVarName(stepName, 'approval');
        const cbVar = `${varBase}_callback`;
        const notifyUrl = cfg.callbackUrl ?? 'https://approvals.internal.example.com/api/requests';

        steps.push({
          [`${stepName}_create_callback`]: {
            call: 'events.create_callback_endpoint',
            args: {
              http_callback_method: 'POST',
            },
            result: cbVar,
          },
        });
        steps.push({
          [`${stepName}_notify_approvers`]: {
            call: 'http.post',
            args: {
              url: notifyUrl,
              auth: { type: 'OIDC' },
              body: {
                callbackUrl: `\${${cbVar}.url}`,
                prompt: cfg.prompt,
                approvers: cfg.approvers ?? ['oncall-approver@example.com'],
                channel: cfg.channel ?? 'webhook',
                input: '${input}',
              },
            },
          },
        });
        steps.push({
          [stepName]: {
            call: 'events.await_callback',
            args: {
              callback: `\${${cbVar}}`,
              timeout: cfg.timeoutSeconds ?? 86400,
            },
            result: sanitizeVarName(cfg.outputVar ?? `${varBase}_decision`),
          },
        });
        break;
      }

      case 'subworkflow': {
        const cfg = node.config;
        const project = cloud.gcpProjectId ?? 'my-gcp-project';
        const region = cloud.gcpRegion ?? 'us-central1';
        steps.push({
          [stepName]: {
            call: 'http.post',
            args: {
              url: `https://workflowexecutions.googleapis.com/v1/projects/${project}/locations/${region}/workflows/${cfg.workflowName}/executions`,
              auth: { type: 'OAuth2' },
              body: {
                argument: cfg.inputMapping ? JSON.stringify(cfg.inputMapping) : '${json.encode_to_string(input)}',
              },
            },
            result: sanitizeVarName(cfg.outputVar ?? `${stepName}_result`),
          },
        });
        break;
      }

      case 'wait':
        steps.push({
          [stepName]: {
            call: 'sys.sleep',
            args: {
              seconds: node.config.seconds,
            },
          },
        });
        break;

      case 'transform': {
        const assignList: Array<Record<string, unknown>> = [];
        if (node.config.assignments) {
          for (const [k, v] of Object.entries(node.config.assignments)) {
            assignList.push({ [k]: v });
          }
        } else {
          assignList.push({
            [sanitizeVarName(node.config.outputVar ?? stepName)]: node.config.expression ?? '${input}',
          });
        }
        steps.push({
          [stepName]: {
            assign: assignList,
          },
        });
        break;
      }

      case 'end':
        if (node.config.status === 'Failed') {
          steps.push({
            [stepName]: {
              raise: {
                message: node.config.cause ?? node.config.error ?? 'Workflow failed',
              },
            },
          });
        } else {
          steps.push({
            [stepName]: {
              return: node.config.returnValue ?? '${input}',
            },
          });
        }
        break;

      case 'trigger':
        break;
    }
  }

  return steps;
}

/**
 * Emits a Google Cloud Workflows definition (`main.steps`) supporting Gemini Agent Runtime /
 * Vertex AI Agent Engine with SPIFFE Agent Identity, Cloud Run Functions (OIDC),
 * sequential & parallel execution, retry/timeout policies, and try/except/raise exception handling.
 */
export function emitGcpCloudWorkflow(ir: WorkflowIR): {
  definition: Record<string, unknown>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const cloud = ir.cloudConfig ?? {};
  const steps = emitStepsList(ir.nodes, ir.edges, cloud, warnings, true);

  if (steps.length === 0) {
    warnings.push('No workflow steps were generated; emitting default return step.');
    steps.push({ complete: { return: '${input}' } });
  }

  const definition: Record<string, unknown> = {
    main: {
      params: ['input'],
      steps,
    },
  };

  return { definition, warnings };
}
