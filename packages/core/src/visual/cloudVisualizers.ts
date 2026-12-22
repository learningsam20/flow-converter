import type { TargetCloud, VisualEdge, VisualGraph, VisualNode } from '../ir/types.js';
import { detectOutputCloud, parseStructuredText } from '../ir/utils.js';

/**
 * Parses an Azure Logic Apps Workflow Definition Language object into a VisualGraph
 * matching Azure Logic Apps Designer semantics (triggers, runAfter edges, If/Else, Foreach,
 * Parallel/Try-Catch Scopes, retryPolicy, and Failed/TimedOut error edges).
 */
export function parseLogicAppToVisualGraph(data: Record<string, unknown>, title = 'Azure Logic App'): VisualGraph {
  const nodes: VisualNode[] = [];
  const edges: VisualEdge[] = [];
  let edgeSeq = 1;

  const triggers = (data.triggers as Record<string, Record<string, unknown>>) ?? {};
  const triggerIds: string[] = [];

  for (const [name, trig] of Object.entries(triggers)) {
    const id = `trigger_${name}`;
    triggerIds.push(id);
    nodes.push({
      id,
      type: 'workflowNode',
      position: { x: 0, y: 0 },
      data: {
        label: name,
        kind: 'trigger',
        provider: 'azure',
        badge: `Logic App · ${String(trig.type ?? 'Request')}`,
        subtitle: `${String((trig.inputs as Record<string, unknown> | undefined)?.method ?? 'HTTP')} Trigger`,
        details: trig,
      },
    });
  }

  const walkActions = (
    actions: Record<string, Record<string, unknown>>,
    parentEntryIds: string[],
    prefix = '',
  ): string[] => {
    const idMap = new Map<string, string>();
    for (const name of Object.keys(actions)) {
      idMap.set(name, prefix ? `${prefix}_${name}` : name);
    }

    const hasDependent = new Set<string>();

    for (const [name, action] of Object.entries(actions)) {
      const nodeId = idMap.get(name)!;
      const actionType = String(action.type ?? 'Action');
      const inputs = (action.inputs as Record<string, unknown>) ?? {};
      const limit = (action.limit as Record<string, unknown>) ?? {};
      const metadata = (action.metadata as Record<string, unknown>) ?? {};
      const runAfter = (action.runAfter as Record<string, string[]>) ?? {};

      let kind = 'http';
      let badge = `Logic App · ${actionType}`;
      let subtitle = actionType;
      let authBadge: string | undefined;

      const retryPolicy = inputs.retryPolicy as Record<string, unknown> | undefined;
      const resParts: string[] = [];
      if (retryPolicy?.count) resParts.push(`Retry ×${String(retryPolicy.count)}`);
      if (limit.timeout) resParts.push(`${String(limit.timeout)} timeout`);
      const resilienceBadge = resParts.length > 0 ? resParts.join(' · ') : undefined;

      if (actionType === 'Function') {
        kind = 'tool';
        badge = 'Azure Function';
        const fnId = String(((inputs.function as Record<string, unknown>)?.id) ?? '');
        subtitle = fnId.split('/').pop() || 'Azure Function';
        authBadge = 'ARM Auth';
      } else if (actionType === 'HttpWebhook') {
        kind = 'human_approval';
        badge = 'HITL · HttpWebhook';
        const sub = (inputs.subscribe as Record<string, unknown>) ?? {};
        subtitle = String((sub.body as Record<string, unknown> | undefined)?.prompt ?? sub.uri ?? 'Await approval callback');
      } else if (actionType === 'Workflow') {
        kind = 'subworkflow';
        badge = 'Sub-Workflow';
        const wfId = String((((inputs.host as Record<string, unknown>)?.workflow as Record<string, unknown>)?.id) ?? '');
        subtitle = wfId.split('/').pop() || 'Child Logic App';
      } else if (actionType === 'Until') {
        kind = 'loop';
        badge = 'Until Loop';
        subtitle = String(action.expression ?? 'Condition loop');
      } else if (actionType === 'Http') {
        const uri = String(inputs.uri ?? '');
        const auth = inputs.authentication as Record<string, unknown> | undefined;
        if (metadata.identityPattern) {
          kind = 'agent';
          badge = 'Entra Agent ID';
          subtitle = String(metadata.identityPattern);
          authBadge = 'fmi_path / OBO';
        } else if (uri.includes('services.ai.azure.com') || metadata.cloudTarget === 'Microsoft Foundry Hosted Agent') {
          kind = 'agent';
          badge = 'Foundry Hosted Agent';
          const agentMatch = uri.match(/agents\/([^/]+)/);
          subtitle = agentMatch ? `Agent: ${agentMatch[1]}` : 'Microsoft Foundry';
          authBadge =
            auth?.type === 'ManagedServiceIdentity' ? 'Managed Identity' : String(metadata.identityMode ?? 'Entra Agent ID');
        } else {
          kind = 'http';
          badge = 'Call HTTP API';
          subtitle = `${String(inputs.method ?? 'GET')} ${uri}`;
          if (auth?.type) authBadge = String(auth.type);
        }
      } else if (actionType === 'If') {
        kind = 'condition';
        badge = 'Condition (If)';
        subtitle = 'Branch on expression';
      } else if (actionType === 'Switch') {
        kind = 'switch';
        badge = 'Switch';
        subtitle = String(action.expression ?? 'Switch');
      } else if (actionType === 'Foreach') {
        kind = 'loop';
        badge = 'For each';
        subtitle = String(action.foreach ?? '@items');
      } else if (actionType === 'Scope') {
        const role = String(metadata.scopeRole ?? '');
        if (role === 'Try' || role === 'Catch' || role === 'Finally') {
          kind = 'try_catch';
          badge = `Scope · ${role}`;
          subtitle = `${Object.keys((action.actions as object) ?? {}).length} actions`;
        } else if (metadata.executionMode === 'Sequential') {
          kind = 'sequence';
          badge = 'Sequence Scope';
          subtitle = `${Object.keys((action.actions as object) ?? {}).length} sequential actions`;
        } else {
          kind = 'parallel';
          badge = 'Scope / Parallel';
          subtitle = `${Object.keys((action.actions as object) ?? {}).length} inner actions`;
        }
      } else if (actionType === 'Wait') {
        kind = 'wait';
        badge = 'Delay';
        const iv = (inputs.interval as Record<string, unknown>) ?? {};
        subtitle = `${iv.count ?? 10} ${iv.unit ?? 'Second'}`;
      } else if (actionType === 'Compose') {
        kind = 'transform';
        badge = 'Compose';
        subtitle = metadata.scopeRole ? String(metadata.scopeRole) : 'Transform data';
      } else if (actionType === 'Response' || actionType === 'Terminate') {
        kind = 'end';
        badge = actionType;
        subtitle = actionType === 'Terminate' ? String(inputs.runStatus ?? 'Failed') : `HTTP ${inputs.statusCode ?? 200}`;
      }

      nodes.push({
        id: nodeId,
        type: 'workflowNode',
        position: { x: 0, y: 0 },
        data: {
          label: name,
          kind,
          provider: 'azure',
          badge,
          subtitle,
          authBadge,
          resilienceBadge,
          details: {
          values: action.inputs ?? action,
          metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
          definition: action,
        },
        },
      });

      const deps = Object.keys(runAfter);
      if (deps.length === 0) {
        for (const p of parentEntryIds) {
          edges.push({ id: `az_e_${edgeSeq++}`, source: p, target: nodeId });
        }
      } else {
        for (const depName of deps) {
          const depId = idMap.get(depName);
          if (depId) {
            hasDependent.add(depId);
            const statuses = runAfter[depName] ?? [];
            const isError = statuses.includes('Failed') && !statuses.includes('Succeeded');
            edges.push({
              id: `az_e_${edgeSeq++}`,
              source: depId,
              target: nodeId,
              label: statuses.join(','),
              animated: isError,
              data: isError ? { isError: true } : undefined,
            });
          }
        }
      }

      if (actionType === 'If') {
        const trueActions = (action.actions as Record<string, Record<string, unknown>>) ?? {};
        const elseActions =
          ((action.else as Record<string, unknown> | undefined)?.actions as Record<string, Record<string, unknown>>) ?? {};
        if (Object.keys(trueActions).length > 0) {
          walkActions(trueActions, [nodeId], `${nodeId}_true`);
        }
        if (Object.keys(elseActions).length > 0) {
          walkActions(elseActions, [nodeId], `${nodeId}_false`);
        }
      } else if (actionType === 'Foreach' || actionType === 'Until' || actionType === 'Scope') {
        const inner = (action.actions as Record<string, Record<string, unknown>>) ?? {};
        if (Object.keys(inner).length > 0) {
          walkActions(inner, [nodeId], `${nodeId}_inner`);
        }
      } else if (actionType === 'Switch') {
        const cases = (action.cases as Record<string, { actions: Record<string, Record<string, unknown>> }>) ?? {};
        for (const [caseName, caseBody] of Object.entries(cases)) {
          if (caseBody.actions && Object.keys(caseBody.actions).length > 0) {
            walkActions(caseBody.actions, [nodeId], `${nodeId}_${caseName}`);
          }
        }
        const defActions =
          ((action.default as Record<string, unknown> | undefined)?.actions as Record<string, Record<string, unknown>>) ?? {};
        if (Object.keys(defActions).length > 0) {
          walkActions(defActions, [nodeId], `${nodeId}_default`);
        }
      }
    }

    return Array.from(idMap.values()).filter((id) => !hasDependent.has(id));
  };

  const rootActions = (data.actions as Record<string, Record<string, unknown>>) ?? {};
  walkActions(rootActions, triggerIds);

  return {
    provider: 'azure',
    title,
    nodes,
    edges,
  };
}

/**
 * Parses an AWS Step Functions ASL definition into a VisualGraph
 * matching AWS Step Functions Workflow Studio semantics (including Retry/Timeout badges and Catch edges).
 */
export function parseStepFunctionToVisualGraph(data: Record<string, unknown>, title = 'AWS Step Function'): VisualGraph {
  const nodes: VisualNode[] = [];
  const edges: VisualEdge[] = [];
  let edgeSeq = 1;

  const startId = 'sfn_start';
  nodes.push({
    id: startId,
    type: 'workflowNode',
    position: { x: 0, y: 0 },
    data: {
      label: 'Start',
      kind: 'trigger',
      provider: 'aws',
      badge: 'Step Functions · Start',
      subtitle: `StartAt: ${String(data.StartAt ?? '')}`,
      details: { StartAt: data.StartAt, Comment: data.Comment },
    },
  });

  const walkStates = (
    states: Record<string, Record<string, unknown>>,
    startAt: string,
    entryParentId: string,
    prefix = '',
  ) => {
    const idOf = (name: string) => (prefix ? `${prefix}_${name}` : name);

    if (startAt && states[startAt]) {
      edges.push({ id: `aws_e_${edgeSeq++}`, source: entryParentId, target: idOf(startAt) });
    }

    for (const [name, state] of Object.entries(states)) {
      const nodeId = idOf(name);
      const type = String(state.Type ?? 'Task');
      const resource = String(state.Resource ?? '');
      const params = (state.Parameters as Record<string, unknown>) ?? {};

      let kind = 'transform';
      let badge = `ASL · ${type}`;
      let subtitle = type;
      let authBadge: string | undefined;

      const retryArr = Array.isArray(state.Retry) ? (state.Retry as Array<Record<string, unknown>>) : [];
      const resParts: string[] = [];
      if (retryArr.length > 0 && retryArr[0].MaxAttempts) {
        resParts.push(`Retry ×${String(retryArr[0].MaxAttempts)}`);
      }
      if (typeof state.TimeoutSeconds === 'number') {
        resParts.push(`${state.TimeoutSeconds}s timeout`);
      }
      const resilienceBadge = resParts.length > 0 ? resParts.join(' · ') : undefined;

      if (type === 'Task') {
        if (resource.includes('bedrockagentcore:getWorkloadAccessToken') || resource.includes('bedrockagentcore:getResourceOauth2Token')) {
          kind = 'agent';
          badge = 'AgentCore Identity';
          subtitle = resource.includes('Oauth2') ? 'Token Vault OBO' : 'Workload Access Token';
          authBadge = 'AgentCore Auth';
        } else if (resource.includes('bedrockagentcore')) {
          kind = 'agent';
          badge = 'Bedrock AgentCore';
          const arn = String(params.AgentRuntimeArn ?? params.HarnessArn ?? '');
          subtitle = arn.split('/').pop() || 'AgentCore Hosted Agent';
          authBadge = (params.Payload as Record<string, unknown> | undefined)?.['workloadAccessToken.$']
            ? 'Workload Identity'
            : 'IAM Role';
        } else if (resource.includes('waitForTaskToken')) {
          kind = 'human_approval';
          badge = 'HITL · waitForTaskToken';
          const body = (params.MessageBody as Record<string, unknown>) ?? {};
          subtitle = String(body.prompt ?? 'Await human task token');
          authBadge = 'IAM + Task Token';
        } else if (resource.includes('states:startExecution')) {
          kind = 'subworkflow';
          badge = 'Sub-Workflow';
          const smArn = String(params.StateMachineArn ?? '');
          subtitle = smArn.split(':').pop() || 'Child State Machine';
          authBadge = 'IAM Role';
        } else if (resource.includes('lambda:invoke')) {
          kind = 'tool';
          badge = 'AWS Lambda';
          const fn = String(params.FunctionName ?? '');
          subtitle = fn.split(':').pop() || 'Lambda Function';
          authBadge = 'IAM Role';
        } else if (resource.includes('http:invoke')) {
          kind = 'http';
          badge = 'HTTP Invoke';
          subtitle = `${String(params.Method ?? 'GET')} ${String(params.ApiEndpoint ?? '')}`;
          if ((params.Authentication as Record<string, unknown> | undefined)?.ConnectionArn) {
            authBadge = 'EventBridge Conn';
          }
        } else {
          kind = 'tool';
          subtitle = resource || 'Task';
        }
      } else if (type === 'Choice') {
        kind = 'condition';
        badge = 'Choice State';
        subtitle = `${((state.Choices as unknown[]) ?? []).length} rules`;
      } else if (type === 'Map') {
        kind = 'loop';
        badge = 'Map (For-Each)';
        subtitle = String(state.ItemsPath ?? '$');
      } else if (type === 'Parallel') {
        kind = name.endsWith('_Try') || name.endsWith('_Catch') || name.endsWith('_Finally') ? 'try_catch' : 'parallel';
        badge = kind === 'try_catch' ? 'Try / Catch Scope' : 'Parallel State';
        subtitle = `${((state.Branches as unknown[]) ?? []).length} branch(es)`;
      } else if (type === 'Wait') {
        kind = 'wait';
        badge = 'Wait State';
        subtitle = `${state.Seconds ?? 10}s`;
      } else if (type === 'Pass') {
        kind = 'transform';
        badge = 'Pass State';
        subtitle = 'Transform / Assign';
      } else if (type === 'Succeed' || type === 'Fail') {
        kind = 'end';
        badge = type;
        subtitle = type === 'Fail' ? String(state.Error ?? 'Failed') : 'Succeeded';
      }

      nodes.push({
        id: nodeId,
        type: 'workflowNode',
        position: { x: 0, y: 0 },
        data: {
          label: name,
          kind,
          provider: 'aws',
          badge,
          subtitle,
          authBadge,
          resilienceBadge,
          details: {
          values: params,
          metadata: params.Metadata ?? (typeof state.Comment === 'string' && state.Comment.includes('metadata=') ? state.Comment : undefined),
          definition: state,
        },
        },
      });

      if (typeof state.Next === 'string' && states[state.Next]) {
        edges.push({ id: `aws_e_${edgeSeq++}`, source: nodeId, target: idOf(state.Next) });
      }

      if (Array.isArray(state.Catch)) {
        for (const catchRule of state.Catch as Array<Record<string, unknown>>) {
          if (typeof catchRule.Next === 'string' && states[catchRule.Next]) {
            const errList = Array.isArray(catchRule.ErrorEquals) ? catchRule.ErrorEquals.join(',') : 'States.ALL';
            edges.push({
              id: `aws_e_${edgeSeq++}`,
              source: nodeId,
              target: idOf(catchRule.Next),
              label: `Catch: ${errList}`,
              animated: true,
              data: { isError: true },
            });
          }
        }
      }

      if (type === 'Choice') {
        for (const rule of (state.Choices as Array<Record<string, unknown>>) ?? []) {
          if (typeof rule.Next === 'string' && states[rule.Next]) {
            edges.push({
              id: `aws_e_${edgeSeq++}`,
              source: nodeId,
              target: idOf(rule.Next),
              label: String(rule.StringEquals ?? rule.BooleanEquals ?? rule.NumericEquals ?? 'match'),
            });
          }
        }
        if (typeof state.Default === 'string' && states[state.Default]) {
          edges.push({
            id: `aws_e_${edgeSeq++}`,
            source: nodeId,
            target: idOf(state.Default),
            label: 'default',
          });
        }
      }

      if (type === 'Map' && state.ItemProcessor) {
        const proc = state.ItemProcessor as { StartAt: string; States: Record<string, Record<string, unknown>> };
        walkStates(proc.States ?? {}, proc.StartAt, nodeId, `${nodeId}_map`);
      }

      if (type === 'Parallel' && Array.isArray(state.Branches)) {
        (state.Branches as Array<{ StartAt: string; States: Record<string, Record<string, unknown>> }>).forEach((b, idx) => {
          walkStates(b.States ?? {}, b.StartAt, nodeId, `${nodeId}_b${idx + 1}`);
        });
      }
    }
  };

  walkStates((data.States as Record<string, Record<string, unknown>>) ?? {}, String(data.StartAt ?? ''), startId);

  return {
    provider: 'aws',
    title,
    nodes,
    edges,
  };
}

/**
 * Parses a GCP Cloud Workflows definition into a VisualGraph (including try/except/retry blocks).
 */
export function parseGcpWorkflowToVisualGraph(data: Record<string, unknown>, title = 'GCP Cloud Workflow'): VisualGraph {
  const nodes: VisualNode[] = [];
  const edges: VisualEdge[] = [];
  let edgeSeq = 1;

  const main = (data.main as Record<string, unknown>) ?? data;
  const startId = 'gcp_main';
  nodes.push({
    id: startId,
    type: 'workflowNode',
    position: { x: 0, y: 0 },
    data: {
      label: 'main',
      kind: 'trigger',
      provider: 'gcp',
      badge: 'Cloud Workflows · main',
      subtitle: `params: ${JSON.stringify(main.params ?? ['input'])}`,
      details: { params: main.params },
    },
  });

  const walkSteps = (steps: Array<Record<string, Record<string, unknown>>>, prevIds: string[], prefix = ''): string[] => {
    let currentPrev = prevIds;

    for (const stepEntry of steps) {
      const [name, body] = Object.entries(stepEntry)[0] ?? [];
      if (!name || !body) continue;
      const nodeId = prefix ? `${prefix}_${name}` : name;

      let kind = 'transform';
      let badge = 'Cloud Workflows · Step';
      let subtitle = name;
      let authBadge: string | undefined;
      let resilienceBadge: string | undefined;

      if (body.try) {
        kind = 'try_catch';
        badge = 'try / except';
        const retryObj = body.retry as Record<string, unknown> | undefined;
        if (retryObj?.max_retries) {
          resilienceBadge = `Retry ×${String(retryObj.max_retries)}`;
        }
        subtitle = body.except ? 'Protected with except handler' : 'Retry block';
      } else if (typeof body.call === 'string') {
        const args = (body.args as Record<string, unknown>) ?? {};
        const url = String(args.url ?? '');
        const auth = args.auth as Record<string, unknown> | undefined;
        if (typeof args.timeout === 'number') {
          resilienceBadge = `${args.timeout}s timeout`;
        }

        if (body.call === 'sys.sleep') {
          kind = 'wait';
          badge = 'sys.sleep';
          subtitle = `${args.seconds ?? 10}s`;
        } else if (body.call === 'events.create_callback_endpoint' || body.call === 'events.await_callback') {
          kind = 'human_approval';
          badge = body.call === 'events.await_callback' ? 'HITL · await_callback' : 'HITL · create_callback';
          subtitle = body.call === 'events.await_callback' ? `Timeout: ${args.timeout ?? 86400}s` : 'Generate callback URL';
        } else if (url.includes('workflowexecutions.googleapis.com')) {
          kind = 'subworkflow';
          badge = 'Sub-Workflow';
          const m = url.match(/workflows\/([^/]+)/);
          subtitle = m ? `Workflow: ${m[1]}` : 'Child Cloud Workflow';
          authBadge = 'OAuth2';
        } else if (url.includes('aiplatform.googleapis.com') || url.includes('reasoningEngines')) {
          kind = 'agent';
          badge = 'Gemini Agent Runtime';
          const m = url.match(/reasoningEngines\/([^:]+)/);
          subtitle = m ? `Agent: ${m[1]}` : 'Vertex AI Agent Engine';
          authBadge = auth?.type ? String(auth.type) : 'OAuth2';
        } else if (url.includes('cloudfunctions.net') || url.includes('.run.app')) {
          kind = 'tool';
          badge = 'Cloud Run Function';
          subtitle = url.split('/').pop() || 'Cloud Run Function';
          authBadge = auth?.type ? String(auth.type) : 'OIDC';
        } else {
          kind = 'http';
          badge = body.call;
          subtitle = `${String(args.method ?? body.call.replace('http.', '').toUpperCase())} ${url}`;
          if (auth?.type) authBadge = String(auth.type);
        }
      } else if (Array.isArray(body.switch)) {
        kind = 'condition';
        badge = 'switch';
        subtitle = `${body.switch.length} conditions`;
      } else if (body.for) {
        kind = 'loop';
        badge = 'for loop';
        subtitle = String((body.for as Record<string, unknown>).in ?? '');
      } else if (body.parallel) {
        kind = 'parallel';
        badge = 'parallel';
        const branches = ((body.parallel as Record<string, unknown>).branches as unknown[]) ?? [];
        subtitle = `${branches.length} branches`;
      } else if (body.assign) {
        if (name.endsWith('_identity_context')) {
          kind = 'agent';
          badge = 'SPIFFE Agent Identity';
          subtitle = 'Agent Identity Context';
          authBadge = 'SPIFFE / IAM';
        } else {
          kind = 'transform';
          badge = 'assign';
          subtitle = 'Assign variables';
        }
      } else if ('return' in body || 'raise' in body) {
        kind = 'end';
        badge = 'raise' in body ? 'raise' : 'return';
        subtitle = 'raise' in body ? 'Raise Error' : 'Return Output';
      }

      nodes.push({
        id: nodeId,
        type: 'workflowNode',
        position: { x: 0, y: 0 },
        data: {
          label: name,
          kind,
          provider: 'gcp',
          badge,
          subtitle,
          authBadge,
          resilienceBadge,
          details: {
          values: body.args ?? body,
          metadata: ((body.args as Record<string, unknown> | undefined)?.body as Record<string, unknown> | undefined)?.metadata,
          definition: body,
        },
        },
      });

      for (const p of currentPrev) {
        edges.push({ id: `gcp_e_${edgeSeq++}`, source: p, target: nodeId });
      }

      const branchExits: string[] = [];

      if (body.try && Array.isArray((body.try as Record<string, unknown>).steps)) {
        const tryExits = walkSteps(
          (body.try as Record<string, unknown>).steps as Array<Record<string, Record<string, unknown>>>,
          [nodeId],
          `${nodeId}_try`,
        );
        branchExits.push(...tryExits);
        if (body.except && Array.isArray((body.except as Record<string, unknown>).steps)) {
          const exceptSteps = (body.except as Record<string, unknown>).steps as Array<Record<string, Record<string, unknown>>>;
          const exceptExits = walkSteps(exceptSteps, [], `${nodeId}_except`);
          if (exceptSteps.length > 0) {
            const firstExceptName = Object.keys(exceptSteps[0])[0];
            if (firstExceptName) {
              edges.push({
                id: `gcp_e_${edgeSeq++}`,
                source: nodeId,
                target: `${nodeId}_except_${firstExceptName}`,
                label: `except (${String((body.except as Record<string, unknown>).as ?? 'err')})`,
                animated: true,
                data: { isError: true },
              });
            }
          }
          branchExits.push(...exceptExits);
        }
      } else if (Array.isArray(body.switch)) {
        for (const [idx, br] of (body.switch as Array<Record<string, unknown>>).entries()) {
          if (Array.isArray(br.steps)) {
            const exits = walkSteps(
              br.steps as Array<Record<string, Record<string, unknown>>>,
              [nodeId],
              `${nodeId}_sw${idx + 1}`,
            );
            branchExits.push(...exits);
          }
        }
      } else if (body.for && Array.isArray((body.for as Record<string, unknown>).steps)) {
        walkSteps(
          (body.for as Record<string, unknown>).steps as Array<Record<string, Record<string, unknown>>>,
          [nodeId],
          `${nodeId}_for`,
        );
      } else if (body.parallel && Array.isArray((body.parallel as Record<string, unknown>).branches)) {
        const branches = (body.parallel as Record<string, unknown>).branches as Array<
          Record<string, { steps: Array<Record<string, Record<string, unknown>>> }>
        >;
        for (const brObj of branches) {
          for (const [brName, brBody] of Object.entries(brObj)) {
            if (Array.isArray(brBody.steps)) {
              const exits = walkSteps(brBody.steps, [nodeId], `${nodeId}_${brName}`);
              branchExits.push(...exits);
            }
          }
        }
      }

      currentPrev = branchExits.length > 0 ? branchExits : [nodeId];
    }

    return currentPrev;
  };

  const steps = Array.isArray(main.steps) ? (main.steps as Array<Record<string, Record<string, unknown>>>) : [];
  walkSteps(steps, [startId]);

  return {
    provider: 'gcp',
    title,
    nodes,
    edges,
  };
}

/**
 * Parses a raw cloud-native workflow output string (JSON or YAML) into a provider-specific VisualGraph.
 */
export function parseCloudOutputToVisualGraph(
  rawText: string,
  cloudHint?: TargetCloud,
  title?: string,
): { cloud: TargetCloud; visualGraph: VisualGraph } {
  const { data } = parseStructuredText(rawText, 'auto');
  const cloud = cloudHint ?? detectOutputCloud(data);

  switch (cloud) {
    case 'azure':
      return { cloud, visualGraph: parseLogicAppToVisualGraph(data, title ?? 'Azure Logic Apps') };
    case 'aws':
      return { cloud, visualGraph: parseStepFunctionToVisualGraph(data, title ?? 'AWS Step Functions') };
    case 'gcp':
      return { cloud, visualGraph: parseGcpWorkflowToVisualGraph(data, title ?? 'GCP Cloud Workflows') };
  }
}
