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
  topologicalOrder,
} from '../ir/utils.js';
import { SECURITY_LIMITS } from '../security.js';

interface AslRetryRule {
  ErrorEquals: string[];
  IntervalSeconds?: number;
  MaxAttempts: number;
  BackoffRate?: number;
  MaxDelaySeconds?: number;
}

interface AslCatchRule {
  ErrorEquals: string[];
  ResultPath?: string;
  Next: string;
}

interface AslState {
  Type: string;
  Comment?: string;
  Resource?: string;
  Parameters?: Record<string, unknown>;
  Choices?: Array<Record<string, unknown>>;
  Default?: string;
  ItemsPath?: string;
  MaxConcurrency?: number;
  ItemProcessor?: {
    ProcessorConfig: { Mode: string };
    StartAt: string;
    States: Record<string, AslState>;
  };
  Branches?: Array<{
    StartAt: string;
    States: Record<string, AslState>;
  }>;
  Seconds?: number;
  TimeoutSeconds?: number;
  Retry?: AslRetryRule[];
  Catch?: AslCatchRule[];
  Result?: unknown;
  ResultPath?: string;
  Error?: string;
  Cause?: string;
  Next?: string;
  End?: boolean;
}

function buildChoiceRule(cfg: ConditionConfig, nextState: string): Record<string, unknown> {
  const variable = cfg.left
    ? cfg.left.startsWith('$')
      ? cfg.left
      : `$.${cfg.left}`
    : '$.conditionResult';
  const rhs = cfg.right ?? true;

  if (cfg.operator === 'gt' && typeof rhs === 'number') {
    return { Variable: variable, NumericGreaterThan: rhs, Next: nextState };
  }
  if (cfg.operator === 'gte' && typeof rhs === 'number') {
    return { Variable: variable, NumericGreaterThanEquals: rhs, Next: nextState };
  }
  if (cfg.operator === 'lt' && typeof rhs === 'number') {
    return { Variable: variable, NumericLessThan: rhs, Next: nextState };
  }
  if (cfg.operator === 'lte' && typeof rhs === 'number') {
    return { Variable: variable, NumericLessThanEquals: rhs, Next: nextState };
  }
  if (cfg.operator === 'neq') {
    return { Not: { Variable: variable, StringEquals: String(rhs) }, Next: nextState };
  }
  if (typeof rhs === 'boolean') {
    return { Variable: variable, BooleanEquals: rhs, Next: nextState };
  }
  if (typeof rhs === 'number') {
    return { Variable: variable, NumericEquals: rhs, Next: nextState };
  }
  return {
    Variable: variable,
    StringEquals: String(rhs),
    Next: nextState,
  };
}

function buildComment(base: string, metadata?: Record<string, unknown>): string {
  if (!metadata || Object.keys(metadata).length === 0) return base;
  return `${base} | metadata=${JSON.stringify(metadata)}`;
}

function buildAslRetry(policy?: ErrorPolicy): AslRetryRule[] | undefined {
  if (!policy?.retry) return undefined;
  const r = policy.retry;
  return [
    {
      ErrorEquals: r.retryOn?.length ? r.retryOn : ['States.Timeout', 'States.TaskFailed', 'States.ALL'],
      IntervalSeconds: Math.max(1, Math.round(r.intervalSeconds ?? 5)),
      MaxAttempts: r.maxAttempts,
      BackoffRate: r.backoffRate ?? 2.0,
      ...(r.maxIntervalSeconds ? { MaxDelaySeconds: Math.round(r.maxIntervalSeconds) } : {}),
    },
  ];
}

function buildAgentIdentityPreStep(
  stateName: string,
  auth: AuthConfig,
  nextState: string,
  cloud: CloudConfig,
): { identityStateName: string; identityState: AslState } {
  const identityStateName = `${stateName}_AgentCore_Identity`;
  const isObo = auth.mode === 'obo';

  if (isObo) {
    return {
      identityStateName,
      identityState: {
        Type: 'Task',
        Comment: 'Retrieve user-delegated OAuth2 token from Amazon Bedrock AgentCore Token Vault',
        Resource: 'arn:aws:states:::aws-sdk:bedrockagentcore:getResourceOauth2Token',
        Parameters: {
          'WorkloadIdentityToken.$': '$.workloadAccessToken',
          ResourceCredentialProviderName: auth.oauth2Provider ?? 'enterprise-oauth2-provider',
          Scopes: auth.scopes ?? ['openid', 'profile'],
          Oauth2Flow: 'USER_FEDERATION',
          'SessionUri.$': auth.userAssertionPath ?? '$.sessionId',
        },
        ResultPath: '$.agentIdentityToken',
        Next: nextState,
      },
    };
  }

  return {
    identityStateName,
    identityState: {
      Type: 'Task',
      Comment: 'Acquire scoped Workload Access Token via Amazon Bedrock AgentCore Identity',
      Resource: 'arn:aws:states:::aws-sdk:bedrockagentcore:getWorkloadAccessToken',
      Parameters: {
        WorkloadName: auth.workloadIdentityName ?? stateName,
        ...(auth.workloadIdentityArn ? { WorkloadIdentityArn: auth.workloadIdentityArn } : {}),
        ...(cloud.awsRegion ? { Region: cloud.awsRegion } : {}),
      },
      ResultPath: '$.agentIdentityToken',
      Next: nextState,
    },
  };
}

function emitSubgraph(
  rawNodes: IRNode[],
  rawEdges: IREdge[],
  cloud: CloudConfig,
  warnings: string[],
  collapseFanOut = true,
  depth = 0,
): { StartAt: string; States: Record<string, AslState> } {
  if (depth > SECURITY_LIMITS.MAX_NESTING_DEPTH) {
    throw new FlowEmitError(
      'NESTING_TOO_DEEP',
      `AWS Step Functions state nesting exceeds maximum depth of ${SECURITY_LIMITS.MAX_NESTING_DEPTH}.`,
    );
  }
  const collapsed = collapseFanOut ? collapseImplicitParallelFanOut(rawNodes, rawEdges) : { nodes: rawNodes, edges: rawEdges };
  const ordered = topologicalOrder(collapsed.nodes, collapsed.edges).filter((n) => n.kind !== 'trigger');

  if (ordered.length === 0) {
    return {
      StartAt: 'Complete',
      States: {
        Complete: { Type: 'Succeed' },
      },
    };
  }

  const nodeMap = new Map(ordered.map((n) => [n.id, n]));
  const outgoing = new Map<string, IREdge[]>();
  for (const n of ordered) outgoing.set(n.id, []);
  for (const e of collapsed.edges) {
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      outgoing.get(e.source)!.push(e);
    }
  }

  const nameMap = new Map<string, string>();
  const used = new Set<string>();
  for (const n of ordered) {
    let candidate = sanitizeId(n.label, n.id);
    let i = 2;
    while (used.has(candidate)) {
      candidate = `${sanitizeId(n.label, n.id)}_${i++}`;
    }
    used.add(candidate);
    nameMap.set(n.id, candidate);
  }

  const states: Record<string, AslState> = {};
  const entryStateByNode = new Map<string, string>();

  for (const node of ordered) {
    const baseName = nameMap.get(node.id)!;
    if (
      node.config.kind === 'agent' &&
      node.config.auth &&
      (node.config.auth.mode === 'agent_identity' || node.config.auth.mode === 'obo')
    ) {
      entryStateByNode.set(node.id, `${baseName}_AgentCore_Identity`);
    } else if (node.config.kind === 'try_catch') {
      entryStateByNode.set(node.id, `${baseName}_Try`);
    } else {
      entryStateByNode.set(node.id, baseName);
    }
  }

  for (let idx = 0; idx < ordered.length; idx++) {
    const node = ordered[idx];
    const stateName = nameMap.get(node.id)!;
    const allOut = outgoing.get(node.id) ?? [];
    const normalOut = allOut.filter((e) => !isErrorBranch(e.branch));
    const errorOut = allOut.filter((e) => isErrorBranch(e.branch));

    const fallbackNextNode = ordered[idx + 1];
    const defaultNextState =
      normalOut.length > 0
        ? entryStateByNode.get(normalOut[0].target)
        : fallbackNextNode && normalOut.length === 0 && node.kind !== 'end' && errorOut.length === 0
          ? entryStateByNode.get(fallbackNextNode.id)
          : undefined;

    const transitionFields = (nextState?: string): { Next?: string; End?: boolean } =>
      nextState ? { Next: nextState } : { End: true };

    const buildCatchRules = (nextFallback?: string): AslCatchRule[] | undefined => {
      const rules: AslCatchRule[] = [];
      for (const errEdge of errorOut) {
        const targetState = entryStateByNode.get(errEdge.target);
        if (targetState) {
          rules.push({
            ErrorEquals: errEdge.branch === 'timeout' ? ['States.Timeout'] : node.errorPolicy?.catchErrorEquals ?? ['States.ALL'],
            ResultPath: '$.errorInfo',
            Next: targetState,
          });
        }
      }
      if (node.errorPolicy?.continueOnError && nextFallback && rules.length === 0) {
        rules.push({
          ErrorEquals: ['States.ALL'],
          ResultPath: '$.errorInfo',
          Next: nextFallback,
        });
      }
      return rules.length > 0 ? rules : undefined;
    };

    const retry = buildAslRetry(node.errorPolicy);
    const catchRules = buildCatchRules(defaultNextState);

    switch (node.config.kind) {
      case 'agent': {
        const cfg = node.config;
        const region = cfg.region ?? cloud.awsRegion ?? 'us-east-1';
        const account = cloud.awsAccountId ?? '123456789012';
        const auth = cfg.auth;

        if (auth && (auth.mode === 'agent_identity' || auth.mode === 'obo')) {
          const { identityStateName, identityState } = buildAgentIdentityPreStep(stateName, auth, stateName, cloud);
          states[identityStateName] = identityState;
        }

        const isHarness = cfg.mode === 'harness' || Boolean(cfg.harnessArn);
        const resource = isHarness
          ? 'arn:aws:states:::bedrockagentcore:invokeHarness'
          : 'arn:aws:states:::aws-sdk:bedrockagentcore:invokeAgentRuntime';

        const parameters: Record<string, unknown> = isHarness
          ? {
              HarnessArn: cfg.harnessArn ?? `arn:aws:bedrock-agentcore:${region}:${account}:harness/${cfg.agentName}`,
              'RuntimeSessionId.$': cfg.sessionId ? undefined : '$.sessionId',
              ...(cfg.sessionId ? { RuntimeSessionId: cfg.sessionId } : {}),
              Messages: [
                {
                  Role: 'user',
                  Content: [{ Text: cfg.prompt ?? 'Process workflow context' }],
                },
              ],
            }
          : {
              AgentRuntimeArn: cfg.runtimeArn ?? `arn:aws:bedrock-agentcore:${region}:${account}:runtime/${cfg.agentName}`,
              'RuntimeSessionId.$': cfg.sessionId ? undefined : '$.sessionId',
              ...(cfg.sessionId ? { RuntimeSessionId: cfg.sessionId } : {}),
              Payload: {
                prompt: cfg.prompt ?? cfg.inputMapping ?? '$.input',
                ...(auth && (auth.mode === 'agent_identity' || auth.mode === 'obo')
                  ? { 'workloadAccessToken.$': '$.agentIdentityToken.WorkloadAccessToken' }
                  : {}),
              },
            };

        for (const k of Object.keys(parameters)) {
          if (parameters[k] === undefined) delete parameters[k];
        }

        states[stateName] = {
          Type: 'Task',
          Comment: buildComment(`Invoke Bedrock AgentCore Hosted Agent (${cfg.agentName})`, node.metadata),
          Resource: resource,
          Parameters: {
            ...parameters,
            ...(node.metadata && Object.keys(node.metadata).length > 0 ? { Metadata: node.metadata } : {}),
          },
          ...(node.errorPolicy?.timeoutSeconds ? { TimeoutSeconds: node.errorPolicy.timeoutSeconds } : {}),
          ...(retry ? { Retry: retry } : {}),
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${sanitizeId(cfg.outputVar ?? `${stateName}_result`)}`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'tool': {
        const cfg = node.config;
        const region = cfg.region ?? cloud.awsRegion ?? 'us-east-1';
        const account = cloud.awsAccountId ?? '123456789012';
        const fnIdentifier = cfg.functionArn ?? `arn:aws:lambda:${region}:${account}:function:${cfg.functionName}`;
        states[stateName] = {
          Type: 'Task',
          Comment: buildComment(`Invoke AWS Lambda function (${cfg.functionName})`, node.metadata),
          Resource: 'arn:aws:states:::lambda:invoke',
          Parameters: {
            FunctionName: fnIdentifier,
            Payload: cfg.payload ?? {
              'input.$': '$',
              ...(cfg.auth?.agentIdentityId ? { agentIdentity: cfg.auth.agentIdentityId } : {}),
              ...(node.metadata && Object.keys(node.metadata).length > 0 ? { metadata: node.metadata } : {}),
            },
          },
          ...(node.errorPolicy?.timeoutSeconds ? { TimeoutSeconds: node.errorPolicy.timeoutSeconds } : {}),
          ...(retry ? { Retry: retry } : {}),
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${sanitizeId(cfg.outputVar ?? `${stateName}_result`)}`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'http': {
        const cfg = node.config;
        const connArn =
          cfg.auth?.connectionArn ??
          cloud.awsConnectionArn ??
          `arn:aws:events:${cloud.awsRegion ?? 'us-east-1'}:${cloud.awsAccountId ?? '123456789012'}:connection/${stateName}-connection`;
        const timeout = node.errorPolicy?.timeoutSeconds ?? cfg.timeoutSeconds;

        states[stateName] = {
          Type: 'Task',
          Comment: buildComment(`HTTP ${cfg.method} ${cfg.url}`, node.metadata),
          Resource: 'arn:aws:states:::http:invoke',
          Parameters: {
            ApiEndpoint: cfg.url,
            Method: cfg.method,
            ...(cfg.headers ? { Headers: cfg.headers } : {}),
            ...(cfg.query ? { QueryParameters: cfg.query } : {}),
            ...(cfg.body !== undefined ? { RequestBody: cfg.body } : {}),
            ...(node.metadata && Object.keys(node.metadata).length > 0 ? { Metadata: node.metadata } : {}),
            Authentication: {
              ConnectionArn: connArn,
            },
          },
          ...(timeout ? { TimeoutSeconds: timeout } : {}),
          ...(retry ? { Retry: retry } : {}),
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${sanitizeId(cfg.outputVar ?? `${stateName}_response`)}`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'condition': {
        const cfg = node.config;
        const trueEdge = normalOut.find((e) => e.branch === 'true') ?? normalOut[0];
        const falseEdge = normalOut.find((e) => e.branch === 'false') ?? normalOut[1];
        const trueNext = trueEdge ? entryStateByNode.get(trueEdge.target) : undefined;
        const falseNext = falseEdge ? entryStateByNode.get(falseEdge.target) : undefined;

        const fallbackEndState = `${stateName}_NoMatch_End`;
        if (!falseNext) {
          states[fallbackEndState] = { Type: 'Succeed' };
        }

        const choices: Array<Record<string, unknown>> = [];
        if (trueNext) {
          choices.push(buildChoiceRule(cfg, trueNext));
        }

        if (choices.length === 0) {
          warnings.push(`Condition state "${stateName}" has no true branch target; falling back to Pass.`);
          states[stateName] = {
            Type: 'Pass',
            Comment: cfg.expression,
            ...transitionFields(falseNext),
          };
        } else {
          states[stateName] = {
            Type: 'Choice',
            Comment: cfg.expression,
            Choices: choices,
            Default: falseNext ?? fallbackEndState,
          };
        }
        break;
      }

      case 'switch': {
        const cfg = node.config;
        const variable = cfg.expression.startsWith('$') ? cfg.expression : `$.${cfg.expression}`;
        const choices: Array<Record<string, unknown>> = [];

        for (const c of cfg.cases) {
          const edge = normalOut.find((e) => e.branch === c.value);
          const next = edge ? entryStateByNode.get(edge.target) : undefined;
          if (next) {
            choices.push({
              Variable: variable,
              StringEquals: c.value,
              Next: next,
            });
          }
        }
        const defaultEdge = normalOut.find((e) => e.branch === 'default');
        const defaultNext = defaultEdge ? entryStateByNode.get(defaultEdge.target) : undefined;
        const fallbackEndState = `${stateName}_Default_End`;
        if (!defaultNext) {
          states[fallbackEndState] = { Type: 'Succeed' };
        }

        states[stateName] = {
          Type: 'Choice',
          Choices:
            choices.length > 0
              ? choices
              : [{ Variable: variable, IsPresent: true, Next: defaultNext ?? fallbackEndState }],
          Default: defaultNext ?? fallbackEndState,
        };
        break;
      }

      case 'loop': {
        const cfg = node.config;
        const inner = emitSubgraph(cfg.bodyNodes, cfg.bodyEdges, cloud, warnings, false, depth + 1);

        if (cfg.loopType === 'until' || cfg.loopType === 'while') {
          // Represent condition-controlled loop using Choice state looping back to body branch
          const bodyStateName = `${stateName}_Body`;
          const checkStateName = `${stateName}_Condition`;
          const varPath = cfg.conditionExpression?.startsWith('$')
            ? cfg.conditionExpression
            : `$.${(cfg.conditionExpression ?? 'loopDone').replace(/^@/, '')}`;
          const exitTarget = defaultNextState ?? `${stateName}_Complete`;
          if (!defaultNextState) {
            states[exitTarget] = { Type: 'Succeed' };
          }
          states[stateName] = {
            Type: 'Pass',
            Comment: `Initialize ${cfg.loopType} loop`,
            Next: bodyStateName,
          };
          states[bodyStateName] = {
            Type: 'Parallel',
            Branches: [inner],
            ResultPath: `$.${stateName}_iteration`,
            Next: checkStateName,
          };
          states[checkStateName] = {
            Type: 'Choice',
            Comment: cfg.conditionExpression ?? 'Loop condition check',
            Choices: [{ Variable: varPath, BooleanEquals: true, Next: exitTarget }],
            Default: bodyStateName,
          };
          break;
        }

        const itemsPath = cfg.itemsExpression.startsWith('$')
          ? cfg.itemsExpression
          : `$.${cfg.itemsExpression.replace(/^@/, '')}`;

        states[stateName] = {
          Type: 'Map',
          ItemsPath: itemsPath,
          ...(cfg.maxConcurrency ? { MaxConcurrency: cfg.maxConcurrency } : {}),
          ItemProcessor: {
            ProcessorConfig: { Mode: 'INLINE' },
            StartAt: inner.StartAt,
            States: inner.States,
          },
          ...(retry ? { Retry: retry } : {}),
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${stateName}_results`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'parallel': {
        const cfg = node.config;
        const branches = cfg.branches.map((b) => emitSubgraph(b.nodes, b.edges, cloud, warnings, false, depth + 1));
        states[stateName] = {
          Type: 'Parallel',
          Branches: branches,
          ...(retry ? { Retry: retry } : {}),
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${stateName}_results`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'sequence': {
        const inner = emitSubgraph(node.config.nodes, node.config.edges, cloud, warnings, false, depth + 1);
        states[stateName] = {
          Type: 'Parallel',
          Comment: `Sequential stage: ${node.label}`,
          Branches: [inner],
          ...(retry ? { Retry: retry } : {}),
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${stateName}_results`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'try_catch': {
        const cfg = node.config;
        const tryName = `${stateName}_Try`;
        const catchName = `${stateName}_Catch`;
        const finallyName = `${stateName}_Finally`;

        const hasFinally = Boolean(cfg.finallyNodes && cfg.finallyNodes.length > 0);
        const postTryCatchTarget = hasFinally ? finallyName : defaultNextState;

        const tryMachine = emitSubgraph(cfg.tryNodes, cfg.tryEdges, cloud, warnings, true, depth + 1);
        states[tryName] = {
          Type: 'Parallel',
          Comment: `Try block for ${node.label}`,
          Branches: [tryMachine],
          ...(retry ? { Retry: retry } : {}),
          Catch: [
            {
              ErrorEquals: cfg.errorEquals ?? ['States.ALL'],
              ResultPath: '$.errorInfo',
              Next: catchName,
            },
          ],
          ResultPath: `$.${stateName}_try_result`,
          ...transitionFields(postTryCatchTarget),
        };

        if (cfg.catchNodes.length > 0) {
          const catchMachine = emitSubgraph(cfg.catchNodes, cfg.catchEdges, cloud, warnings, false, depth + 1);
          states[catchName] = {
            Type: 'Parallel',
            Comment: `Catch handler for ${node.label}`,
            Branches: [catchMachine],
            ...(catchRules ? { Catch: catchRules } : {}),
            ResultPath: `$.${stateName}_catch_result`,
            ...transitionFields(postTryCatchTarget),
          };
        } else {
          states[catchName] = {
            Type: 'Pass',
            Comment: `Fallback error capture for ${node.label}`,
            ResultPath: '$.handledError',
            ...transitionFields(catchRules?.[0]?.Next ?? postTryCatchTarget),
          };
        }

        if (hasFinally && cfg.finallyNodes) {
          const finMachine = emitSubgraph(cfg.finallyNodes, cfg.finallyEdges ?? [], cloud, warnings, false, depth + 1);
          states[finallyName] = {
            Type: 'Parallel',
            Comment: `Finally cleanup for ${node.label}`,
            Branches: [finMachine],
            ...(catchRules ? { Catch: catchRules } : {}),
            ResultPath: `$.${stateName}_finally_result`,
            ...transitionFields(defaultNextState),
          };
        }
        break;
      }

      case 'human_approval': {
        const cfg = node.config;
        const region = cloud.awsRegion ?? 'us-east-1';
        const account = cloud.awsAccountId ?? '123456789012';
        states[stateName] = {
          Type: 'Task',
          Comment: buildComment(`Human-in-the-Loop approval (${cfg.channel ?? 'webhook'})`, node.metadata),
          Resource: 'arn:aws:states:::sqs:sendMessage.waitForTaskToken',
          Parameters: {
            QueueUrl: cfg.callbackUrl ?? `https://sqs.${region}.amazonaws.com/${account}/${stateName}-approvals`,
            MessageBody: {
              'TaskToken.$': '$$.Task.Token',
              prompt: cfg.prompt,
              approvers: cfg.approvers ?? ['oncall-approver@example.com'],
              channel: cfg.channel ?? 'webhook',
              'input.$': '$',
            },
          },
          TimeoutSeconds: cfg.timeoutSeconds ?? 86400,
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${sanitizeId(cfg.outputVar ?? `${stateName}_decision`)}`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'subworkflow': {
        const cfg = node.config;
        const region = cloud.awsRegion ?? 'us-east-1';
        const account = cloud.awsAccountId ?? '123456789012';
        states[stateName] = {
          Type: 'Task',
          Comment: buildComment(`Invoke child Step Function (${cfg.workflowName})`, node.metadata),
          Resource:
            cfg.waitForCompletion === false
              ? 'arn:aws:states:::states:startExecution'
              : 'arn:aws:states:::states:startExecution.sync:2',
          Parameters: {
            StateMachineArn: cfg.workflowId ?? `arn:aws:states:${region}:${account}:stateMachine:${cfg.workflowName}`,
            Input: cfg.inputMapping ?? { 'input.$': '$' },
          },
          ...(catchRules ? { Catch: catchRules } : {}),
          ResultPath: `$.${sanitizeId(cfg.outputVar ?? `${stateName}_result`)}`,
          ...transitionFields(defaultNextState),
        };
        break;
      }

      case 'wait':
        states[stateName] = {
          Type: 'Wait',
          Seconds: node.config.seconds,
          ...transitionFields(defaultNextState),
        };
        break;

      case 'transform':
        states[stateName] = {
          Type: 'Pass',
          ...(node.config.assignments ? { Parameters: node.config.assignments } : { Result: node.config.expression ?? {} }),
          ResultPath: `$.${sanitizeId(node.config.outputVar ?? stateName)}`,
          ...transitionFields(defaultNextState),
        };
        break;

      case 'end':
        states[stateName] =
          node.config.status === 'Failed'
            ? {
                Type: 'Fail',
                Error: node.config.error ?? 'WorkflowFailed',
                Cause: node.config.cause ?? 'Workflow terminated with failure',
              }
            : {
                Type: 'Succeed',
              };
        break;

      case 'trigger':
        break;
    }
  }

  return {
    StartAt: entryStateByNode.get(ordered[0].id)!,
    States: states,
  };
}

/**
 * Emits an AWS Step Functions Amazon States Language (ASL) state machine definition
 * supporting Bedrock AgentCore hosted agents & Identity, AWS Lambda, HTTP invoke,
 * sequential & parallel execution, Retry/Timeout policies, and Catch/Try-Catch-Finally error handling.
 */
export function emitAwsStepFunction(ir: WorkflowIR): {
  definition: Record<string, unknown>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const cloud = ir.cloudConfig ?? {};
  const machine = emitSubgraph(ir.nodes, ir.edges, cloud, warnings, true);

  const definition: Record<string, unknown> = {
    Comment: ir.description ?? `${ir.name} (converted from ${ir.sourceFormat} by FlowConverter)`,
    StartAt: machine.StartAt,
    States: machine.States,
  };

  return { definition, warnings };
}
