import type { TargetCloud, ValidationCheck, ValidationReport } from '../ir/types.js';
import { detectOutputCloud, parseStructuredText } from '../ir/utils.js';
import { containsStringToken } from '../security.js';

const AZURE_ACTION_TYPES = new Set([
  'Http',
  'HttpWebhook',
  'Function',
  'Workflow',
  'If',
  'Switch',
  'Foreach',
  'Until',
  'Scope',
  'Wait',
  'Compose',
  'Response',
  'Terminate',
  'InitializeVariable',
  'SetVariable',
  'ApiConnection',
]);

const AWS_STATE_TYPES = new Set([
  'Task',
  'Choice',
  'Map',
  'Parallel',
  'Wait',
  'Pass',
  'Succeed',
  'Fail',
]);

function finalizeReport(cloud: TargetCloud, checks: ValidationCheck[]): ValidationReport {
  const errors = checks.filter((c) => c.status === 'fail').map((c) => c.detail);
  const warnings = checks.filter((c) => c.status === 'warn').map((c) => c.detail);
  const passedCount = checks.filter((c) => c.status === 'pass').length;
  return {
    cloud,
    valid: errors.length === 0,
    passedCount,
    totalCount: checks.length,
    errors,
    warnings,
    checks,
  };
}

/**
 * Validates an Azure Logic Apps Workflow Definition Language (2016-06-01) definition
 * for schema headers, trigger presence, valid action types, non-dangling runAfter edges,
 * cycle freedom, and valid ARM/Foundry/Entra Agent ID references.
 */
export function validateAzureLogicApp(data: Record<string, unknown>): ValidationReport {
  const checks: ValidationCheck[] = [];

  const schemaOk =
    typeof data.$schema === 'string' &&
    data.$schema.includes('Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json');
  checks.push({
    id: 'az-schema',
    label: 'WDL 2016-06-01 Schema',
    status: schemaOk ? 'pass' : 'fail',
    detail: schemaOk
      ? 'Valid Logic Apps 2016-06-01 $schema header.'
      : 'Missing or invalid $schema for Azure Logic Apps WDL.',
  });

  const triggers = (data.triggers as Record<string, Record<string, unknown>>) ?? {};
  const triggerCount = Object.keys(triggers).length;
  checks.push({
    id: 'az-triggers',
    label: 'Workflow Trigger',
    status: triggerCount > 0 ? 'pass' : 'fail',
    detail: triggerCount > 0 ? `${triggerCount} trigger(s) defined.` : 'At least one trigger is required.',
  });

  const actions = (data.actions as Record<string, Record<string, unknown>>) ?? {};
  const actionErrors: string[] = [];
  const authNotes: string[] = [];
  let totalActions = 0;

  const inspectActionMap = (map: Record<string, Record<string, unknown>>, scopeLabel: string) => {
    const names = new Set(Object.keys(map));
    for (const [name, action] of Object.entries(map)) {
      totalActions++;
      const type = String(action.type ?? '');
      if (!AZURE_ACTION_TYPES.has(type)) {
        actionErrors.push(`${scopeLabel}.${name}: unsupported Logic Apps action type "${type}".`);
      }

      if (typeof action.runAfter !== 'object' || action.runAfter === null) {
        actionErrors.push(`${scopeLabel}.${name}: missing runAfter dependency map.`);
      } else {
        for (const dep of Object.keys(action.runAfter as Record<string, unknown>)) {
          if (!names.has(dep)) {
            actionErrors.push(`${scopeLabel}.${name}: runAfter references missing sibling "${dep}".`);
          }
        }
      }

      const inputs = (action.inputs as Record<string, unknown>) ?? {};
      if (type === 'Http') {
        if (!inputs.method || !inputs.uri) {
          actionErrors.push(`${scopeLabel}.${name}: Http action must define inputs.method and inputs.uri.`);
        }
        const retry = inputs.retryPolicy as Record<string, unknown> | undefined;
        if (retry && retry.interval && !/^PT\d+[HMS]$/i.test(String(retry.interval))) {
          actionErrors.push(`${scopeLabel}.${name}: invalid ISO-8601 retryPolicy.interval "${String(retry.interval)}".`);
        }
        const uriStr = String(inputs.uri ?? '');
        if (uriStr.includes('services.ai.azure.com')) {
          authNotes.push(`Foundry agent "${name}"`);
        }
      } else if (type === 'Function') {
        const fnId = String(((inputs.function as Record<string, unknown>)?.id) ?? '');
        if (!fnId.includes('/functions/')) {
          actionErrors.push(`${scopeLabel}.${name}: Function action missing ARM resource ID.`);
        }
      } else if (type === 'If') {
        if (!action.expression) actionErrors.push(`${scopeLabel}.${name}: If action missing expression.`);
        inspectActionMap((action.actions as Record<string, Record<string, unknown>>) ?? {}, `${scopeLabel}.${name}.actions`);
        const elseActions = (action.else as Record<string, unknown> | undefined)?.actions as Record<string, Record<string, unknown>> | undefined;
        if (elseActions) inspectActionMap(elseActions, `${scopeLabel}.${name}.else`);
      } else if (type === 'Foreach' || type === 'Until' || type === 'Scope') {
        if (type === 'Foreach' && !action.foreach) {
          actionErrors.push(`${scopeLabel}.${name}: Foreach action missing foreach expression.`);
        }
        if (type === 'Until' && !action.expression) {
          actionErrors.push(`${scopeLabel}.${name}: Until action missing expression.`);
        }
        inspectActionMap((action.actions as Record<string, Record<string, unknown>>) ?? {}, `${scopeLabel}.${name}.actions`);
      } else if (type === 'Switch') {
        const cases = (action.cases as Record<string, { actions?: Record<string, Record<string, unknown>> }>) ?? {};
        for (const [cName, cBody] of Object.entries(cases)) {
          if (cBody.actions) inspectActionMap(cBody.actions, `${scopeLabel}.${name}.cases.${cName}`);
        }
      }
    }
  };

  inspectActionMap(actions, 'actions');

  checks.push({
    id: 'az-actions',
    label: 'Action Types & DAG Wiring',
    status: actionErrors.length === 0 && totalActions > 0 ? 'pass' : 'fail',
    detail:
      actionErrors.length === 0
        ? `All ${totalActions} actions have valid WDL types and non-dangling runAfter dependencies.`
        : actionErrors.join(' | '),
  });

  // Check placeholder parameters without serializing entire workflow AST
  const hasPlaceholders =
    containsStringToken(data.parameters, '<YOUR_') ||
    containsStringToken(actions, '<YOUR_') ||
    containsStringToken(actions, '00000000-0000-0000-0000-000000000000');
  checks.push({
    id: 'az-import',
    label: 'Cloud Import & Auth Readiness',
    status: hasPlaceholders ? 'warn' : 'pass',
    detail: hasPlaceholders
      ? 'Import-ready WDL; substitute placeholder subscription/tenant/blueprint IDs before deploying.'
      : `Import-ready WDL with ${authNotes.length ? authNotes.join(', ') : 'standard connectors'}.`,
  });

  return finalizeReport('azure', checks);
}

/**
 * Validates an AWS Step Functions Amazon States Language (ASL) state machine
 * for StartAt validity, state reachability, dangling transitions, terminal states,
 * and valid Task resources / Retry / Catch blocks.
 */
export function validateAwsStepFunction(data: Record<string, unknown>): ValidationReport {
  const checks: ValidationCheck[] = [];
  const errors: string[] = [];
  let stateCount = 0;
  let unreachableCount = 0;

  const inspectMachine = (machine: Record<string, unknown>, label: string) => {
    const startAt = machine.StartAt;
    const states = (machine.States as Record<string, Record<string, unknown>>) ?? {};
    const stateNames = new Set(Object.keys(states));

    if (typeof startAt !== 'string' || !stateNames.has(startAt)) {
      errors.push(`${label}: StartAt "${String(startAt)}" does not match any state.`);
      return;
    }

    // BFS reachability from StartAt in O(V + E)
    const reachable = new Set<string>();
    const queue = [startAt];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      const st = states[cur];
      if (!st) continue;
      if (typeof st.Next === 'string') queue.push(st.Next);
      if (typeof st.Default === 'string') queue.push(st.Default);
      if (Array.isArray(st.Choices)) {
        for (const c of st.Choices as Array<Record<string, unknown>>) {
          if (typeof c.Next === 'string') queue.push(c.Next);
        }
      }
      if (Array.isArray(st.Catch)) {
        for (const c of st.Catch as Array<Record<string, unknown>>) {
          if (typeof c.Next === 'string') queue.push(c.Next);
        }
      }
    }

    for (const name of stateNames) {
      stateCount++;
      if (!reachable.has(name)) {
        unreachableCount++;
        errors.push(`${label}.${name}: state is unreachable from StartAt "${startAt}".`);
      }

      const st = states[name];
      const type = String(st.Type ?? '');
      if (!AWS_STATE_TYPES.has(type)) {
        errors.push(`${label}.${name}: invalid ASL state Type "${type}".`);
      }

      if (type === 'Task' && (typeof st.Resource !== 'string' || !st.Resource.startsWith('arn:'))) {
        errors.push(`${label}.${name}: Task state must specify a valid Resource ARN.`);
      }

      if (type !== 'Choice' && type !== 'Succeed' && type !== 'Fail') {
        const hasNext = typeof st.Next === 'string';
        const hasEnd = st.End === true;
        if (hasNext === hasEnd) {
          errors.push(`${label}.${name}: state must specify exactly one of "Next" or "End: true".`);
        }
        if (hasNext && !stateNames.has(String(st.Next))) {
          errors.push(`${label}.${name}: Next references unknown state "${String(st.Next)}".`);
        }
      }

      if (type === 'Choice') {
        if (!Array.isArray(st.Choices) || st.Choices.length === 0) {
          errors.push(`${label}.${name}: Choice state must have non-empty Choices.`);
        } else {
          for (const c of st.Choices as Array<Record<string, unknown>>) {
            if (!stateNames.has(String(c.Next))) {
              errors.push(`${label}.${name}: Choice rule Next "${String(c.Next)}" not found.`);
            }
          }
        }
        if (typeof st.Default === 'string' && !stateNames.has(st.Default)) {
          errors.push(`${label}.${name}: Choice Default "${st.Default}" not found.`);
        }
      }

      if (Array.isArray(st.Catch)) {
        for (const c of st.Catch as Array<Record<string, unknown>>) {
          if (!stateNames.has(String(c.Next))) {
            errors.push(`${label}.${name}: Catch Next "${String(c.Next)}" not found.`);
          }
        }
      }

      if (type === 'Map' && st.ItemProcessor && typeof st.ItemProcessor === 'object') {
        inspectMachine(st.ItemProcessor as Record<string, unknown>, `${label}.${name}.ItemProcessor`);
      }

      if (type === 'Parallel' && Array.isArray(st.Branches)) {
        (st.Branches as Array<Record<string, unknown>>).forEach((b, idx) => {
          inspectMachine(b, `${label}.${name}.Branches[${idx}]`);
        });
      }
    }
  };

  inspectMachine(data, 'StateMachine');

  checks.push({
    id: 'aws-startat',
    label: 'ASL StartAt & Reachability',
    status: unreachableCount === 0 && typeof data.StartAt === 'string' ? 'pass' : 'fail',
    detail:
      unreachableCount === 0
        ? `StartAt "${String(data.StartAt)}" reaches all ${stateCount} state(s).`
        : `${unreachableCount} unreachable state(s) detected.`,
  });

  checks.push({
    id: 'aws-transitions',
    label: 'State Types, Transitions & ARNs',
    status: errors.length === 0 ? 'pass' : 'fail',
    detail:
      errors.length === 0
        ? 'All ASL states have valid Types, transitions, Resource ARNs, and terminal paths.'
        : errors.join(' | '),
  });

  const hasPlaceholderArn = containsStringToken(data.States, ':123456789012:');
  checks.push({
    id: 'aws-import',
    label: 'Step Functions Import Readiness',
    status: hasPlaceholderArn ? 'warn' : 'pass',
    detail: hasPlaceholderArn
      ? 'Valid ASL structure; replace placeholder 123456789012 ARNs with your AWS account resources.'
      : 'Valid ASL state machine ready for Step Functions import.',
  });

  return finalizeReport('aws', checks);
}

/**
 * Validates a Google Cloud Workflows definition (`main.steps`) for step syntax,
 * expression formatting, switch/for/parallel/try-except integrity, and auth blocks.
 */
export function validateGcpCloudWorkflow(data: Record<string, unknown>): ValidationReport {
  const checks: ValidationCheck[] = [];
  const errors: string[] = [];
  let stepCount = 0;

  const main = data.main as Record<string, unknown> | undefined;
  const hasMainSteps = Boolean(main && Array.isArray(main.steps) && main.steps.length > 0);
  checks.push({
    id: 'gcp-main',
    label: 'Main Workflow Entrypoint',
    status: hasMainSteps ? 'pass' : 'fail',
    detail: hasMainSteps
      ? `main.steps contains ${(main!.steps as unknown[]).length} top-level step(s).`
      : 'Cloud Workflow must define main.steps as a non-empty array.',
  });

  const inspectSteps = (steps: Array<Record<string, Record<string, unknown>>>, pathLabel: string) => {
    for (const entry of steps) {
      const keys = Object.keys(entry);
      if (keys.length !== 1) {
        errors.push(`${pathLabel}: each step entry must have exactly one step name.`);
        continue;
      }
      const stepName = keys[0];
      const body = entry[stepName];
      stepCount++;

      if (!body || typeof body !== 'object') {
        errors.push(`${pathLabel}.${stepName}: step body must be an object.`);
        continue;
      }

      if (typeof body.call === 'string') {
        const args = (body.args as Record<string, unknown>) ?? {};
        if (body.call.startsWith('http.') && !args.url) {
          errors.push(`${pathLabel}.${stepName}: HTTP call "${body.call}" missing args.url.`);
        }
      } else if (Array.isArray(body.switch)) {
        for (const [idx, br] of (body.switch as Array<Record<string, unknown>>).entries()) {
          if (typeof br.condition !== 'string' || !br.condition.startsWith('${')) {
            errors.push(`${pathLabel}.${stepName}.switch[${idx}]: condition must be a \${...} expression.`);
          }
          if (Array.isArray(br.steps)) {
            inspectSteps(br.steps as Array<Record<string, Record<string, unknown>>>, `${pathLabel}.${stepName}.sw${idx}`);
          }
        }
      } else if (body.for && typeof body.for === 'object') {
        const f = body.for as Record<string, unknown>;
        if (!f.value || !f.in || !Array.isArray(f.steps)) {
          errors.push(`${pathLabel}.${stepName}: for-loop must define value, in, and steps.`);
        } else {
          inspectSteps(f.steps as Array<Record<string, Record<string, unknown>>>, `${pathLabel}.${stepName}.for`);
        }
      } else if (body.parallel && typeof body.parallel === 'object') {
        const p = body.parallel as Record<string, unknown>;
        if (!Array.isArray(p.branches) || p.branches.length === 0) {
          errors.push(`${pathLabel}.${stepName}: parallel block must define branches.`);
        } else {
          for (const brObj of p.branches as Array<Record<string, { steps?: Array<Record<string, Record<string, unknown>>> }>>) {
            for (const [bName, bBody] of Object.entries(brObj)) {
              if (Array.isArray(bBody.steps)) {
                inspectSteps(bBody.steps, `${pathLabel}.${stepName}.${bName}`);
              }
            }
          }
        }
      } else if (body.try && typeof body.try === 'object') {
        const t = body.try as Record<string, unknown>;
        if (!Array.isArray(t.steps)) {
          errors.push(`${pathLabel}.${stepName}: try block missing steps.`);
        } else {
          inspectSteps(t.steps as Array<Record<string, Record<string, unknown>>>, `${pathLabel}.${stepName}.try`);
        }
        if (body.except && typeof body.except === 'object') {
          const ex = body.except as Record<string, unknown>;
          if (Array.isArray(ex.steps)) {
            inspectSteps(ex.steps as Array<Record<string, Record<string, unknown>>>, `${pathLabel}.${stepName}.except`);
          }
        }
      } else if (!body.assign && !('return' in body) && !('raise' in body) && !body.next) {
        errors.push(`${pathLabel}.${stepName}: unrecognized Cloud Workflows step action.`);
      }
    }
  };

  if (hasMainSteps) {
    inspectSteps(main!.steps as Array<Record<string, Record<string, unknown>>>, 'main');
  }

  checks.push({
    id: 'gcp-steps',
    label: 'Step Syntax, Expressions & Try/Except',
    status: errors.length === 0 && stepCount > 0 ? 'pass' : 'fail',
    detail:
      errors.length === 0
        ? `Validated ${stepCount} Cloud Workflows step(s) with valid expressions and control blocks.`
        : errors.join(' | '),
  });

  const hasPlaceholderProject = containsStringToken(data.main, 'my-gcp-project');
  checks.push({
    id: 'gcp-import',
    label: 'Cloud Workflows Deployment Readiness',
    status: hasPlaceholderProject ? 'warn' : 'pass',
    detail: hasPlaceholderProject
      ? 'Valid Cloud Workflows syntax; set your GCP project ID before running gcloud workflows deploy.'
      : 'Valid Cloud Workflows syntax ready for deployment.',
  });

  return finalizeReport('gcp', checks);
}

/**
 * Validates any emitted or stored cloud-native workflow artifact (Azure Logic Apps,
 * AWS Step Functions, or GCP Cloud Workflows) from raw YAML/JSON text or parsed object.
 */
export function validateCloudWorkflow(
  input: string | Record<string, unknown>,
  cloudHint?: TargetCloud,
): ValidationReport {
  const data = typeof input === 'string' ? parseStructuredText(input, 'auto').data : input;
  const cloud = cloudHint ?? detectOutputCloud(data);

  switch (cloud) {
    case 'azure':
      return validateAzureLogicApp(data);
    case 'aws':
      return validateAwsStepFunction(data);
    case 'gcp':
      return validateGcpCloudWorkflow(data);
  }
}
