import type { DataFormat, SourceFormat, VisualGraph, WorkflowIR } from '../ir/types.js';
import { detectSourceFormat, parseStructuredText } from '../ir/utils.js';
import { parseArgoWorkflow } from './argo.js';
import { parseReactFlow } from './reactflow.js';

export interface ParseInputOptions {
  inputFormat?: DataFormat | 'auto';
  sourceFormat?: SourceFormat | 'auto';
  fallbackName?: string;
}

export interface ParsedInputResult {
  ir: WorkflowIR;
  visualGraph: VisualGraph;
  detectedDataFormat: DataFormat;
  detectedSourceFormat: SourceFormat;
}

/**
 * Parses a raw YAML or JSON workflow string (React Flow or Argo Workflows)
 * into the canonical WorkflowIR and an input VisualGraph.
 */
export function parseWorkflowInput(rawText: string, options: ParseInputOptions = {}): ParsedInputResult {
  const { data, format } = parseStructuredText(rawText, options.inputFormat ?? 'auto');
  const sourceFormat =
    options.sourceFormat && options.sourceFormat !== 'auto'
      ? options.sourceFormat
      : detectSourceFormat(data);

  const parsed =
    sourceFormat === 'argo'
      ? parseArgoWorkflow(data, options.fallbackName)
      : parseReactFlow(data, options.fallbackName);

  return {
    ir: parsed.ir,
    visualGraph: parsed.visualGraph,
    detectedDataFormat: format,
    detectedSourceFormat: sourceFormat,
  };
}
