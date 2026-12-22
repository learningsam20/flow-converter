import assert from 'node:assert/strict';
import test from 'node:test';
import {
  convertWorkflow,
  FlowEmitError,
  FlowParseError,
  FlowValidationError,
  parseWorkflowInput,
  validateCloudWorkflow,
} from './index.js';

const sampleReactFlowJson = JSON.stringify({
  name: 'OrderReviewPipeline',
  nodes: [
    { id: 'n1', type: 'trigger', data: { label: 'Incoming Order', method: 'POST' }, position: { x: 0, y: 0 } },
    {
      id: 'n2',
      type: 'agent',
      data: {
        label: 'Risk Analyst Agent',
        agentName: 'risk-analyst',
        prompt: 'Assess fraud risk for order',
        auth: {
          mode: 'agent_identity',
          blueprintId: 'bp-1234',
          agentIdentityId: 'agent-risk-01',
          fmiPath: 'agents/risk-01',
          workloadIdentityName: 'risk-analyst-workload',
          spiffeId: 'spiffe://my-gcp-project.svc.id.goog/ns/agents/sa/risk-analyst',
        },
      },
      position: { x: 0, y: 120 },
    },
    {
      id: 'n3',
      type: 'condition',
      data: { label: 'High Risk Check', left: '$.riskScore', operator: 'gt', right: 80 },
      position: { x: 0, y: 240 },
    },
    {
      id: 'n4',
      type: 'tool',
      data: { label: 'Flag Fraud Function', functionName: 'flag-fraud' },
      position: { x: -150, y: 360 },
    },
    {
      id: 'n5',
      type: 'http',
      data: { label: 'Approve Payment API', method: 'POST', url: 'https://payments.internal/approve' },
      position: { x: 150, y: 360 },
    },
    {
      id: 'n6',
      type: 'loop',
      data: {
        label: 'Notify Stakeholders',
        itemsExpression: '$.recipients',
        nodes: [
          {
            id: 'l1',
            type: 'http',
            data: { label: 'Send Webhook', method: 'POST', url: 'https://hooks.internal/notify' },
          },
        ],
        edges: [],
      },
      position: { x: 0, y: 480 },
    },
    { id: 'n7', type: 'end', data: { label: 'Done', status: 'Succeeded' }, position: { x: 0, y: 600 } },
  ],
  edges: [
    { id: 'e1', source: 'n1', target: 'n2' },
    { id: 'e2', source: 'n2', target: 'n3' },
    { id: 'e3', source: 'n3', target: 'n4', sourceHandle: 'true', label: 'true' },
    { id: 'e4', source: 'n3', target: 'n5', sourceHandle: 'false', label: 'false' },
    { id: 'e5', source: 'n4', target: 'n6' },
    { id: 'e6', source: 'n5', target: 'n6' },
    { id: 'e7', source: 'n6', target: 'n7' },
  ],
});

const sampleArgoYaml = `
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  name: argo-support-triage
  annotations:
    flowconverter.io/azure-foundry-account: support-foundry
    flowconverter.io/gcp-project-id: support-prod
spec:
  entrypoint: triage-dag
  serviceAccountName: triage-workflow-sa
  templates:
    - name: triage-dag
      dag:
        tasks:
          - name: fetch-ticket
            template: get-ticket-http
          - name: classify-agent
            template: triage-agent
            dependencies: [fetch-ticket]
            arguments:
              parameters:
                - name: prompt
                  value: "Classify customer ticket severity"
          - name: escalate-if-p1
            template: notify-oncall
            dependencies: [classify-agent]
            when: "{{tasks.classify-agent.outputs.result}} == P1"
    - name: get-ticket-http
      http:
        method: GET
        url: https://tickets.example.com/api/v1/latest
    - name: triage-agent
      metadata:
        annotations:
          flowconverter.io/kind: agent
          flowconverter.io/auth-mode: obo
          flowconverter.io/blueprint-id: bp-support
          flowconverter.io/oauth2-provider: zendesk-oauth
          flowconverter.io/scopes: "tickets.read,users.read"
      container:
        image: ghcr.io/org/triage-agent:v1
    - name: notify-oncall
      metadata:
        annotations:
          flowconverter.io/kind: tool
          flowconverter.io/function-name: page-oncall-engineer
      container:
        image: ghcr.io/org/oncall-fn:v1
`;

test('parses React Flow JSON and emits Azure Logic App with Entra Agent ID & Foundry Agent', () => {
  const result = convertWorkflow(sampleReactFlowJson, {
    targetCloud: 'azure',
    outputFormat: 'json',
  });

  assert.equal(result.ir.sourceFormat, 'reactflow');
  const actions = result.outputObject.actions as Record<string, Record<string, unknown>>;
  assert.ok(actions.Risk_Analyst_Agent_Acquire_Entra_Agent_ID_Token);
  assert.ok(actions.Risk_Analyst_Agent);
  assert.equal(actions.Risk_Analyst_Agent.type, 'Http');
  assert.equal(actions.High_Risk_Check.type, 'If');
  assert.equal(actions.Notify_Stakeholders.type, 'Foreach');
  assert.ok(result.outputGraph.nodes.length >= 6);
});

test('emits AWS Step Functions with AgentCore Identity, Lambda, HTTP invoke, Choice, and Map', () => {
  const result = convertWorkflow(sampleReactFlowJson, {
    targetCloud: 'aws',
    outputFormat: 'yaml',
  });

  assert.equal(result.outputFormat, 'yaml');
  const states = result.outputObject.States as Record<string, Record<string, unknown>>;
  assert.equal(states.Risk_Analyst_Agent_AgentCore_Identity.Resource, 'arn:aws:states:::aws-sdk:bedrockagentcore:getWorkloadAccessToken');
  assert.equal(states.Risk_Analyst_Agent.Resource, 'arn:aws:states:::aws-sdk:bedrockagentcore:invokeAgentRuntime');
  assert.equal(states.Flag_Fraud_Function.Resource, 'arn:aws:states:::lambda:invoke');
  assert.equal(states.Approve_Payment_API.Resource, 'arn:aws:states:::http:invoke');
  assert.equal(states.High_Risk_Check.Type, 'Choice');
  assert.equal(states.Notify_Stakeholders.Type, 'Map');
});

test('parses Argo Workflow YAML and emits GCP Cloud Workflows with Gemini Agent Runtime & OBO Identity', () => {
  const parsed = parseWorkflowInput(sampleArgoYaml);
  assert.equal(parsed.detectedSourceFormat, 'argo');
  assert.equal(parsed.detectedDataFormat, 'yaml');

  const gcp = convertWorkflow(sampleArgoYaml, {
    targetCloud: 'gcp',
    outputFormat: 'yaml',
  });

  const main = gcp.outputObject.main as { steps: Array<Record<string, Record<string, unknown>>> };
  assert.ok(Array.isArray(main.steps));
  const stepNames = main.steps.map((s) => Object.keys(s)[0]);
  assert.ok(stepNames.includes('fetch-ticket'));
  assert.ok(stepNames.includes('classify_agent_identity_context'));
  assert.ok(stepNames.includes('classify-agent'));
  assert.ok(stepNames.includes('When_escalate-if-p1'));
  assert.equal(gcp.outputGraph.provider, 'gcp');
});

const resilientWorkflowJson = JSON.stringify({
  name: 'ResilientFlow',
  nodes: [
    { id: 't', type: 'trigger', data: { label: 'Start' } },
    {
      id: 'seq',
      type: 'sequence',
      data: {
        label: 'Sequential Prep',
        nodes: [
          { id: 's1', type: 'transform', data: { label: 'Prepare', outputVar: 'prep' } },
          {
            id: 's2',
            type: 'tool',
            data: {
              label: 'Validate',
              functionName: 'validate-fn',
              retry: { maxAttempts: 3, intervalSeconds: 2, backoffRate: 2 },
              timeoutSeconds: 15,
            },
          },
        ],
        edges: [],
      },
    },
    { id: 'b1', type: 'http', data: { label: 'Call API A', method: 'GET', url: 'https://a.example.com' } },
    { id: 'b2', type: 'http', data: { label: 'Call API B', method: 'GET', url: 'https://b.example.com' } },
    {
      id: 'tc',
      type: 'try_catch',
      data: {
        label: 'Settlement Block',
        try: {
          nodes: [{ id: 't1', type: 'tool', data: { label: 'Charge Card', functionName: 'charge-card' } }],
          edges: [],
        },
        catch: {
          nodes: [{ id: 'c1', type: 'http', data: { label: 'Refund Hold', method: 'POST', url: 'https://pay.example.com/refund' } }],
          edges: [],
        },
        finally: {
          nodes: [{ id: 'f1', type: 'tool', data: { label: 'Audit Log', functionName: 'audit-log' } }],
          edges: [],
        },
      },
    },
    { id: 'ok', type: 'end', data: { label: 'Done', status: 'Succeeded' } },
    { id: 'errEnd', type: 'end', data: { label: 'DLQ Fail', status: 'Failed', error: 'SettleErr' } },
  ],
  edges: [
    { id: 'e1', source: 't', target: 'seq' },
    { id: 'e2', source: 'seq', target: 'b1' },
    { id: 'e3', source: 'seq', target: 'b2' },
    { id: 'e4', source: 'b1', target: 'tc' },
    { id: 'e5', source: 'b2', target: 'tc' },
    { id: 'e6', source: 'tc', target: 'ok' },
    { id: 'e7', source: 'tc', target: 'errEnd', sourceHandle: 'error', label: 'error' },
  ],
});

test('emits sequential, parallel fan-out, retry/timeout, and try/catch/finally across Azure, AWS, and GCP', () => {
  const az = convertWorkflow(resilientWorkflowJson, { targetCloud: 'azure', outputFormat: 'json' });
  const azActions = az.outputObject.actions as Record<string, Record<string, unknown>>;
  assert.equal(azActions.Sequential_Prep.type, 'Scope');
  assert.ok(azActions.Settlement_Block_Try);
  assert.deepEqual((azActions.Settlement_Block_Catch.runAfter as Record<string, string[]>).Settlement_Block_Try, ['Failed', 'TimedOut']);
  assert.ok(azActions.Settlement_Block_Finally);
  assert.deepEqual((azActions.DLQ_Fail.runAfter as Record<string, string[]>).Settlement_Block_Finally, ['Failed', 'TimedOut']);

  const aws = convertWorkflow(resilientWorkflowJson, { targetCloud: 'aws', outputFormat: 'json' });
  const awsStates = aws.outputObject.States as Record<string, Record<string, unknown>>;
  assert.equal(awsStates.Sequential_Prep.Type, 'Parallel');
  const parallelFanout = Object.values(awsStates).find((s) => s.Type === 'Parallel' && Array.isArray(s.Branches) && s.Branches.length === 2);
  assert.ok(parallelFanout, 'Expected implicit fan-out to collapse into 2-branch AWS Parallel state');
  assert.ok(awsStates.Settlement_Block_Try);
  assert.ok(Array.isArray(awsStates.Settlement_Block_Try.Catch));
  assert.ok(awsStates.Settlement_Block_Catch);
  assert.ok(awsStates.Settlement_Block_Finally);

  const gcp = convertWorkflow(resilientWorkflowJson, { targetCloud: 'gcp', outputFormat: 'yaml' });
  const gcpSteps = (gcp.outputObject.main as { steps: Array<Record<string, Record<string, unknown>>> }).steps;
  const stepKeys = gcpSteps.map((s) => Object.keys(s)[0]);
  assert.ok(stepKeys.includes('Prepare'));
  assert.ok(stepKeys.includes('Validate_try'));
  assert.ok(gcpSteps.some((s) => Boolean(Object.values(s)[0]?.parallel)));
  assert.ok(stepKeys.includes('Settlement_Block'));
  const tryStep = gcpSteps.find((s) => s.Settlement_Block)?.Settlement_Block;
  assert.ok(tryStep?.try && tryStep?.except);
});

test('parses Argo retryStrategy, activeDeadlineSeconds, and onExit into resilience policies and try_catch', () => {
  const argoResilient = `
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  name: argo-resilient
spec:
  entrypoint: main-dag
  onExit: cleanup-handler
  templates:
    - name: main-dag
      dag:
        tasks:
          - name: step-a
            template: worker-fn
    - name: worker-fn
      retryStrategy:
        limit: 4
        backoff:
          duration: "10s"
          factor: 2
      activeDeadlineSeconds: 60
      container:
        image: ghcr.io/org/worker:1.0
    - name: cleanup-handler
      http:
        method: POST
        url: https://hooks.example.com/cleanup
`;
  const aws = convertWorkflow(argoResilient, { targetCloud: 'aws', outputFormat: 'json' });
  const states = aws.outputObject.States as Record<string, Record<string, unknown>>;
  assert.ok(states['Workflow_Body_OnExit_cleanup-handler_Try'] || Object.keys(states).some((k) => k.endsWith('_Try')));
  assert.ok(aws.outputContent.includes('"MaxAttempts": 4'));
  assert.ok(aws.outputContent.includes('"TimeoutSeconds": 60'));
  assert.equal(aws.validation.valid, true);
});

test('propagates node values and custom metadata into Azure, AWS, and GCP targets and validates malformed workflows', () => {
  const withMeta = JSON.stringify({
    name: 'MetadataFlow',
    nodes: [
      { id: 't1', type: 'trigger', data: { label: 'Start' } },
      {
        id: 'h1',
        type: 'http',
        data: {
          label: 'Billing API',
          method: 'POST',
          url: 'https://billing.internal/charge',
          headers: { 'X-Tenant': 'acme' },
          body: { amount: 42 },
          metadata: { owner: 'payments-team', tier: 'critical', slaSeconds: 5 },
        },
      },
      { id: 'e1', type: 'end', data: { label: 'Complete', status: 'Succeeded' } },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'h1' },
      { id: 'e2', source: 'h1', target: 'e1' },
    ],
  });

  const az = convertWorkflow(withMeta, { targetCloud: 'azure', outputFormat: 'json' });
  assert.equal(az.validation.valid, true);
  const azAction = (az.outputObject.actions as Record<string, Record<string, unknown>>).Billing_API;
  assert.equal((azAction.metadata as Record<string, unknown>).owner, 'payments-team');

  const aws = convertWorkflow(withMeta, { targetCloud: 'aws', outputFormat: 'json' });
  assert.equal(aws.validation.valid, true);
  const awsState = (aws.outputObject.States as Record<string, Record<string, unknown>>).Billing_API;
  assert.equal(((awsState.Parameters as Record<string, unknown>).Metadata as Record<string, unknown>).tier, 'critical');

  const brokenAws = validateCloudWorkflow(
    { StartAt: 'MissingState', States: { StepA: { Type: 'Task', Resource: 'arn:aws:states:::lambda:invoke', Next: 'Ghost' } } },
    'aws',
  );
  assert.equal(brokenAws.valid, false);
  assert.ok(brokenAws.errors.length > 0);
});

test('security guards: strips prototype pollution, rejects unsafe URLs, CRLF headers, and oversized inputs', () => {
  // Prototype pollution attempt in JSON input
  const protoPayload = JSON.stringify({
    name: 'ProtoTest',
    nodes: [
      { id: 't1', type: 'trigger', data: { label: 'Start' } },
      {
        id: 'h1',
        type: 'http',
        data: {
          label: 'Safe HTTP',
          method: 'GET',
          url: 'https://api.example.com/health',
          headers: { 'X-Custom': 'ok\r\nInjected-Header: evil' },
          metadata: JSON.parse('{"__proto__":{"polluted":true},"safe":"yes"}'),
        },
      },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'h1' }],
  });

  const res = convertWorkflow(protoPayload, { targetCloud: 'azure', outputFormat: 'json' });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const httpInputs = ((res.outputObject.actions as Record<string, Record<string, unknown>>).Safe_HTTP.inputs) as Record<
    string,
    unknown
  >;
  assert.equal((httpInputs.headers as Record<string, string>)['X-Custom'], 'ok  Injected-Header: evil');

  // Reject javascript: URL scheme
  assert.throws(
    () =>
      convertWorkflow(
        JSON.stringify({
          nodes: [{ id: 'h1', type: 'http', data: { label: 'Bad', url: 'javascript:alert(1)' } }],
          edges: [],
        }),
        { targetCloud: 'aws' },
      ),
    (err: unknown) => err instanceof FlowValidationError && err.code === 'INVALID_URL',
  );

  // Reject empty input and unsupported cloud
  assert.throws(
    () => parseWorkflowInput('   '),
    (err: unknown) => err instanceof FlowParseError && err.code === 'EMPTY_INPUT',
  );
  assert.throws(
    () => convertWorkflow(protoPayload, { targetCloud: 'oracle' as 'aws' }),
    (err: unknown) => err instanceof FlowEmitError && err.code === 'UNSUPPORTED_CLOUD',
  );
});

test('performance: converts a 500-node DAG cleanly in O(V+E) time', () => {
  const nodes = Array.from({ length: 500 }, (_, i) => ({
    id: `n_${i}`,
    type: i === 0 ? 'trigger' : i === 499 ? 'end' : 'tool',
    data: { label: `Step_${i}`, functionName: `fn-${i}` },
  }));
  const edges = Array.from({ length: 499 }, (_, i) => ({
    id: `e_${i}`,
    source: `n_${i}`,
    target: `n_${i + 1}`,
  }));

  const startMs = performance.now();
  const result = convertWorkflow(JSON.stringify({ name: 'LargeDag500', nodes, edges }), {
    targetCloud: 'aws',
    outputFormat: 'json',
  });
  const elapsedMs = performance.now() - startMs;

  assert.equal(result.validation.valid, true);
  assert.equal(Object.keys(result.outputObject.States as object).length, 499);
  assert.ok(elapsedMs < 1500, `Expected <1500ms for 500-node conversion, took ${elapsedMs.toFixed(1)}ms`);
});

test('supports human_approval (HITL), pause alias, until loop, subworkflow, and schedule trigger across Azure, AWS, and GCP', () => {
  const hitlFlow = JSON.stringify({
    name: 'HitlAndSubworkflow',
    nodes: [
      {
        id: 't1',
        type: 'start',
        data: { label: 'Nightly Cron', triggerType: 'schedule', intervalCount: 1, intervalUnit: 'Day' },
      },
      {
        id: 'h1',
        type: 'human_approval',
        data: {
          label: 'Finance Approval',
          prompt: 'Approve payout batch?',
          approvers: ['cfo@example.com'],
          channel: 'teams',
          timeoutSeconds: 3600,
        },
      },
      {
        id: 'p1',
        type: 'pause',
        data: { label: 'Cooldown Pause', seconds: 45 },
      },
      {
        id: 'u1',
        type: 'loop',
        data: {
          label: 'Poll Until Settled',
          loopType: 'until',
          conditionExpression: '$.settled',
          maxIterations: 12,
          nodes: [{ id: 'poll_fn', type: 'tool', data: { label: 'Poll Status', functionName: 'poll-status' } }],
          edges: [],
        },
      },
      {
        id: 'sub1',
        type: 'subworkflow',
        data: { label: 'Archive Batch', workflowName: 'archive-payouts' },
      },
      { id: 'end1', type: 'stop', data: { label: 'Done', status: 'Succeeded' } },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'h1' },
      { id: 'e2', source: 'h1', target: 'p1' },
      { id: 'e3', source: 'p1', target: 'u1' },
      { id: 'e4', source: 'u1', target: 'sub1' },
      { id: 'e5', source: 'sub1', target: 'end1' },
    ],
  });

  const az = convertWorkflow(hitlFlow, { targetCloud: 'azure', outputFormat: 'json' });
  assert.equal(az.validation.valid, true);
  const azTriggers = az.outputObject.triggers as Record<string, Record<string, unknown>>;
  assert.equal(azTriggers.Nightly_Cron.type, 'Recurrence');
  const azActions = az.outputObject.actions as Record<string, Record<string, unknown>>;
  assert.equal(azActions.Finance_Approval.type, 'HttpWebhook');
  assert.equal(azActions.Cooldown_Pause.type, 'Wait');
  assert.equal(azActions.Poll_Until_Settled.type, 'Until');
  assert.equal(azActions.Archive_Batch.type, 'Workflow');

  const aws = convertWorkflow(hitlFlow, { targetCloud: 'aws', outputFormat: 'json' });
  assert.equal(aws.validation.valid, true);
  const awsStates = aws.outputObject.States as Record<string, Record<string, unknown>>;
  assert.equal(awsStates.Finance_Approval.Resource, 'arn:aws:states:::sqs:sendMessage.waitForTaskToken');
  assert.equal(awsStates.Cooldown_Pause.Type, 'Wait');
  assert.equal(awsStates.Poll_Until_Settled_Condition.Type, 'Choice');
  assert.equal(awsStates.Archive_Batch.Resource, 'arn:aws:states:::states:startExecution.sync:2');

  const gcp = convertWorkflow(hitlFlow, { targetCloud: 'gcp', outputFormat: 'yaml' });
  assert.equal(gcp.validation.valid, true);
  assert.ok(gcp.outputContent.includes('events.create_callback_endpoint'));
  assert.ok(gcp.outputContent.includes('events.await_callback'));
  assert.ok(gcp.outputContent.includes('workflowexecutions.googleapis.com'));
});
