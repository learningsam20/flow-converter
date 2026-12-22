import { FlowEmitError } from './errors.js';
import { emitCloudWorkflow } from './emitters/index.js';
import type { ConversionResult, DataFormat, SourceFormat, TargetCloud } from './ir/types.js';
import { serializeStructuredObject } from './ir/utils.js';
import { parseWorkflowInput } from './parsers/index.js';
import { validateCloudWorkflow } from './validators/cloudValidator.js';
import { parseCloudOutputToVisualGraph } from './visual/cloudVisualizers.js';

export * from './errors.js';
export * from './security.js';
export * from './ir/types.js';
export * from './ir/utils.js';
export { parseWorkflowInput, type ParseInputOptions, type ParsedInputResult } from './parsers/index.js';
export { parseReactFlow } from './parsers/reactflow.js';
export { parseArgoWorkflow } from './parsers/argo.js';
export { emitCloudWorkflow } from './emitters/index.js';
export { emitAzureLogicApp } from './emitters/azure.js';
export { emitAwsStepFunction } from './emitters/aws.js';
export { emitGcpCloudWorkflow } from './emitters/gcp.js';
export {
  validateCloudWorkflow,
  validateAzureLogicApp,
  validateAwsStepFunction,
  validateGcpCloudWorkflow,
} from './validators/cloudValidator.js';
export {
  parseCloudOutputToVisualGraph,
  parseLogicAppToVisualGraph,
  parseStepFunctionToVisualGraph,
  parseGcpWorkflowToVisualGraph,
} from './visual/cloudVisualizers.js';

export interface ConvertWorkflowOptions {
  targetCloud: TargetCloud;
  outputFormat?: DataFormat;
  inputFormat?: DataFormat | 'auto';
  sourceFormat?: SourceFormat | 'auto';
  fallbackName?: string;
}

/**
 * End-to-end conversion entry point: parses React Flow or Argo Workflow (JSON/YAML),
 * normalizes to WorkflowIR, emits cloud-native definition (Azure/AWS/GCP) in JSON or YAML,
 * validates the emitted definition, and constructs both input and output VisualGraphs.
 */
export function convertWorkflow(rawInput: string, options: ConvertWorkflowOptions): ConversionResult {
  if (!options || !['azure', 'aws', 'gcp'].includes(options.targetCloud)) {
    throw new FlowEmitError(
      'UNSUPPORTED_CLOUD',
      `Unsupported target cloud "${String(options?.targetCloud)}". Expected "azure", "aws", or "gcp".`,
    );
  }
  const outputFormat: DataFormat =
    options.outputFormat ?? (options.targetCloud === 'gcp' ? 'yaml' : 'json');
  if (outputFormat !== 'json' && outputFormat !== 'yaml') {
    throw new FlowEmitError(
      'UNSUPPORTED_OUTPUT_FORMAT',
      `Unsupported output format "${String(outputFormat)}". Expected "json" or "yaml".`,
    );
  }

  const parsed = parseWorkflowInput(rawInput, {
    inputFormat: options.inputFormat,
    sourceFormat: options.sourceFormat,
    fallbackName: options.fallbackName,
  });

  const { definition, warnings } = emitCloudWorkflow(parsed.ir, options.targetCloud);
  const validation = validateCloudWorkflow(definition, options.targetCloud);
  const outputContent = serializeStructuredObject(definition, outputFormat);
  const { visualGraph: outputGraph } = parseCloudOutputToVisualGraph(
    outputContent,
    options.targetCloud,
    `${parsed.ir.name} (${options.targetCloud.toUpperCase()})`,
  );

  return {
    ir: parsed.ir,
    targetCloud: options.targetCloud,
    outputFormat,
    outputContent,
    outputObject: definition,
    inputGraph: parsed.visualGraph,
    outputGraph,
    validation,
    warnings: [...warnings, ...validation.warnings],
  };
}
