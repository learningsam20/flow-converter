export type TargetCloud = 'azure' | 'aws' | 'gcp';
export type DataFormat = 'json' | 'yaml';

export interface WorkflowFileMeta {
  name: string;
  format: DataFormat;
  detectedType: string;
  targetCloud?: TargetCloud;
  sizeBytes: number;
  updatedAt: string;
}

export interface VisualNodeData {
  label: string;
  kind: string;
  provider: 'reactflow' | 'argo' | 'azure' | 'aws' | 'gcp';
  badge: string;
  subtitle?: string;
  authBadge?: string;
  resilienceBadge?: string;
  details: Record<string, unknown>;
}

export interface VisualGraph {
  provider: 'reactflow' | 'argo' | 'azure' | 'aws' | 'gcp';
  title: string;
  nodes: Array<{
    id: string;
    type?: string;
    position: { x: number; y: number };
    data: VisualNodeData;
  }>;
  edges: Array<{
    id: string;
    source: string;
    target: string;
    sourceHandle?: string;
    label?: string;
    animated?: boolean;
    data?: { isError?: boolean };
  }>;
}

export interface InputFileResponse {
  filename: string;
  content: string;
  dataFormat: DataFormat;
  sourceFormat: 'reactflow' | 'argo';
  ir: Record<string, unknown>;
  visualGraph: VisualGraph;
}

export interface ValidationCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface ValidationReport {
  cloud: TargetCloud;
  valid: boolean;
  passedCount: number;
  totalCount: number;
  errors: string[];
  warnings: string[];
  checks: ValidationCheck[];
}

export interface OutputFileResponse {
  filename: string;
  content: string;
  format: DataFormat;
  targetCloud: TargetCloud;
  visualGraph: VisualGraph;
  validation?: ValidationReport;
}

export interface ConvertResponse {
  outputFilename: string;
  targetCloud: TargetCloud;
  outputFormat: DataFormat;
  outputContent: string;
  ir: Record<string, unknown>;
  inputGraph: VisualGraph;
  outputGraph: VisualGraph;
  validation: ValidationReport;
  warnings: string[];
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (payload as { error?: { message?: string } })?.error?.message ?? `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return payload as T;
}

export async function fetchFilesList(): Promise<{ input: WorkflowFileMeta[]; output: WorkflowFileMeta[] }> {
  const res = await fetch('/api/files');
  return parseJsonOrThrow(res);
}

export async function fetchInputFile(filename: string): Promise<InputFileResponse> {
  const res = await fetch(`/api/files/input/${encodeURIComponent(filename)}`);
  return parseJsonOrThrow(res);
}

export async function fetchOutputFile(filename: string): Promise<OutputFileResponse> {
  const res = await fetch(`/api/files/output/${encodeURIComponent(filename)}`);
  return parseJsonOrThrow(res);
}

export async function uploadWorkflowFile(file: File): Promise<{
  filename: string;
  sourceFormat: 'reactflow' | 'argo';
  dataFormat: DataFormat;
  visualGraph: VisualGraph;
}> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch('/api/upload', {
    method: 'POST',
    body: formData,
  });
  return parseJsonOrThrow(res);
}

export async function convertInputFile(params: {
  inputFilename: string;
  targetCloud: TargetCloud;
  outputFormat: DataFormat;
}): Promise<ConvertResponse> {
  const res = await fetch('/api/convert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonOrThrow(res);
}

export function getDownloadUrl(filename: string): string {
  return `/api/download/${encodeURIComponent(filename)}`;
}
