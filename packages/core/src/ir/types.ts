export type SourceFormat = 'reactflow' | 'argo';
export type TargetCloud = 'azure' | 'aws' | 'gcp';
export type DataFormat = 'json' | 'yaml';

export type NodeKind =
  | 'trigger'
  | 'agent'
  | 'tool'
  | 'http'
  | 'condition'
  | 'switch'
  | 'loop'
  | 'parallel'
  | 'sequence'
  | 'try_catch'
  | 'human_approval'
  | 'subworkflow'
  | 'wait'
  | 'transform'
  | 'end';

export type AuthMode =
  | 'managed_identity'
  | 'agent_identity'
  | 'oidc'
  | 'oauth2'
  | 'obo'
  | 'api_key'
  | 'connection'
  | 'none';

export type IdentityType =
  | 'workload'
  | 'agent_identity'
  | 'service_account'
  | 'user_delegated_obo';

export interface RetryPolicy {
  maxAttempts: number;
  intervalSeconds?: number;
  backoffRate?: number;
  maxIntervalSeconds?: number;
  retryOn?: string[];
}

export interface ErrorPolicy {
  retry?: RetryPolicy;
  timeoutSeconds?: number;
  continueOnError?: boolean;
  catchErrorEquals?: string[];
}

/**
 * Cloud-agnostic authentication and per-agent identity specification.
 * Emitters translate these fields into Entra Agent ID / Managed Identity (Azure),
 * Bedrock AgentCore Identity / EventBridge Connection (AWS), or
 * SPIFFE Agent Identity / OIDC / OAuth2 (GCP).
 */
export interface AuthConfig {
  mode: AuthMode;
  identityType?: IdentityType;
  /** Azure Entra Agent ID Blueprint application ID & fmi_path */
  blueprintId?: string;
  agentIdentityId?: string;
  fmiPath?: string;
  tenantId?: string;
  /** Azure User-Assigned Managed Identity resource ID */
  identityResourceId?: string;
  /** AWS Bedrock AgentCore Workload Identity / Token Vault / EventBridge Connection */
  workloadIdentityArn?: string;
  workloadIdentityName?: string;
  oauth2Provider?: string;
  connectionArn?: string;
  /** GCP Service Account / SPIFFE Agent Identity */
  serviceAccount?: string;
  spiffeId?: string;
  audience?: string;
  scopes?: string[];
  /** Delegated / OBO user token expression (e.g. "$.userToken" or "@triggerHeaders()?['Authorization']") */
  userAssertionPath?: string;
  /** Header / secret fallback for API key or bearer tokens */
  headerName?: string;
  secretRef?: string;
}

export interface TriggerConfig {
  kind: 'trigger';
  triggerType?: 'http' | 'manual' | 'schedule' | 'event';
  method?: string;
  path?: string;
  scheduleCron?: string;
  intervalCount?: number;
  intervalUnit?: 'Second' | 'Minute' | 'Hour' | 'Day';
  inputSchema?: Record<string, unknown>;
  auth?: AuthConfig;
}

export interface AgentConfig {
  kind: 'agent';
  agentName: string;
  prompt?: string;
  inputMapping?: unknown;
  outputVar?: string;
  /** Cloud-specific overrides */
  endpoint?: string;
  account?: string;
  project?: string;
  region?: string;
  mode?: 'runtime' | 'harness';
  runtimeArn?: string;
  harnessArn?: string;
  reasoningEngineId?: string;
  sessionId?: string;
  auth?: AuthConfig;
}

export interface ToolConfig {
  kind: 'tool';
  functionName: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  payload?: unknown;
  outputVar?: string;
  /** Cloud-specific overrides */
  resourceId?: string;
  functionApp?: string;
  resourceGroup?: string;
  subscriptionId?: string;
  functionArn?: string;
  url?: string;
  region?: string;
  project?: string;
  auth?: AuthConfig;
}

export interface HttpConfig {
  kind: 'http';
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  timeoutSeconds?: number;
  outputVar?: string;
  auth?: AuthConfig;
}

export interface ConditionConfig {
  kind: 'condition';
  expression: string;
  left?: string;
  operator?: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'exists';
  right?: unknown;
}

export interface SwitchCase {
  value: string;
  operator?: 'eq' | 'contains';
  label?: string;
}

export interface SwitchConfig {
  kind: 'switch';
  expression: string;
  cases: SwitchCase[];
}

export interface LoopConfig {
  kind: 'loop';
  loopType?: 'foreach' | 'until' | 'while';
  itemsExpression: string;
  conditionExpression?: string;
  itemVar?: string;
  maxConcurrency?: number;
  maxIterations?: number;
  bodyNodes: IRNode[];
  bodyEdges: IREdge[];
}

export interface ParallelBranch {
  name: string;
  nodes: IRNode[];
  edges: IREdge[];
}

export interface ParallelConfig {
  kind: 'parallel';
  branches: ParallelBranch[];
  maxConcurrency?: number;
}

export interface SequenceConfig {
  kind: 'sequence';
  nodes: IRNode[];
  edges: IREdge[];
}

export interface TryCatchConfig {
  kind: 'try_catch';
  tryNodes: IRNode[];
  tryEdges: IREdge[];
  catchNodes: IRNode[];
  catchEdges: IREdge[];
  finallyNodes?: IRNode[];
  finallyEdges?: IREdge[];
  errorEquals?: string[];
  errorVar?: string;
}

export interface HumanApprovalConfig {
  kind: 'human_approval';
  prompt: string;
  approvers?: string[];
  channel?: 'email' | 'slack' | 'teams' | 'webhook';
  callbackUrl?: string;
  timeoutSeconds?: number;
  outputVar?: string;
  auth?: AuthConfig;
}

export interface SubworkflowConfig {
  kind: 'subworkflow';
  workflowName: string;
  workflowId?: string;
  inputMapping?: unknown;
  waitForCompletion?: boolean;
  outputVar?: string;
  auth?: AuthConfig;
}

export interface WaitConfig {
  kind: 'wait';
  seconds: number;
  reason?: string;
}

export interface TransformConfig {
  kind: 'transform';
  assignments?: Record<string, unknown>;
  expression?: unknown;
  outputVar?: string;
}

export interface EndConfig {
  kind: 'end';
  status: 'Succeeded' | 'Failed';
  error?: string;
  cause?: string;
  returnValue?: unknown;
}

export type NodeConfig =
  | TriggerConfig
  | AgentConfig
  | ToolConfig
  | HttpConfig
  | ConditionConfig
  | SwitchConfig
  | LoopConfig
  | ParallelConfig
  | SequenceConfig
  | TryCatchConfig
  | HumanApprovalConfig
  | SubworkflowConfig
  | WaitConfig
  | TransformConfig
  | EndConfig;

export interface IRNode {
  id: string;
  label: string;
  kind: NodeKind;
  config: NodeConfig;
  errorPolicy?: ErrorPolicy;
  position?: { x: number; y: number };
  metadata?: Record<string, unknown>;
}

export interface IREdge {
  id: string;
  source: string;
  target: string;
  /**
   * Branch semantics:
   * - Condition: 'true' | 'false'
   * - Switch: '<caseValue>' | 'default'
   * - Error/Exception: 'error' | 'catch' | 'timeout'
   */
  branch?: string;
  label?: string;
}

export interface CloudConfig {
  region?: string;
  /** Azure defaults */
  azureSubscriptionId?: string;
  azureResourceGroup?: string;
  azureFunctionApp?: string;
  azureFoundryAccount?: string;
  azureFoundryProject?: string;
  azureTenantId?: string;
  /** AWS defaults */
  awsAccountId?: string;
  awsRegion?: string;
  awsConnectionArn?: string;
  /** GCP defaults */
  gcpProjectId?: string;
  gcpRegion?: string;
  gcpServiceAccount?: string;
}

export interface WorkflowIR {
  id: string;
  name: string;
  description?: string;
  sourceFormat: SourceFormat;
  cloudConfig?: CloudConfig;
  auth?: AuthConfig;
  nodes: IRNode[];
  edges: IREdge[];
  metadata?: Record<string, unknown>;
}

/**
 * Normalized visual graph structure consumed by the React Flow UI
 * for both input workflows and parsed cloud-native output workflows.
 */
export interface VisualNode {
  id: string;
  type?: string;
  position: { x: number; y: number };
  data: {
    label: string;
    kind: string;
    provider: 'reactflow' | 'argo' | 'azure' | 'aws' | 'gcp';
    badge: string;
    subtitle?: string;
    authBadge?: string;
    resilienceBadge?: string;
    details: Record<string, unknown>;
  };
}

export interface VisualEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  label?: string;
  animated?: boolean;
  data?: Record<string, unknown>;
}

export interface VisualGraph {
  provider: 'reactflow' | 'argo' | 'azure' | 'aws' | 'gcp';
  title: string;
  nodes: VisualNode[];
  edges: VisualEdge[];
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

export interface ConversionResult {
  ir: WorkflowIR;
  targetCloud: TargetCloud;
  outputFormat: DataFormat;
  outputContent: string;
  outputObject: Record<string, unknown>;
  inputGraph: VisualGraph;
  outputGraph: VisualGraph;
  validation: ValidationReport;
  warnings: string[];
}
