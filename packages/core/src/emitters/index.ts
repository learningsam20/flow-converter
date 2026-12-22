import { FlowEmitError } from '../errors.js';
import type { TargetCloud, WorkflowIR } from '../ir/types.js';
import { emitAwsStepFunction } from './aws.js';
import { emitAzureLogicApp } from './azure.js';
import { emitGcpCloudWorkflow } from './gcp.js';

export interface EmitResult {
  definition: Record<string, unknown>;
  warnings: string[];
}

/**
 * Emits a cloud-native workflow definition for the specified target cloud.
 */
export function emitCloudWorkflow(ir: WorkflowIR, targetCloud: TargetCloud): EmitResult {
  switch (targetCloud) {
    case 'azure':
      return emitAzureLogicApp(ir);
    case 'aws':
      return emitAwsStepFunction(ir);
    case 'gcp':
      return emitGcpCloudWorkflow(ir);
    default:
      throw new FlowEmitError(
        'UNSUPPORTED_CLOUD',
        `Unsupported target cloud "${String(targetCloud)}". Expected "azure", "aws", or "gcp".`,
      );
  }
}
