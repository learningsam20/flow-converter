# FlowConverter Technical Specification

## 1. Overview & Purpose

**FlowConverter** is a cross-cloud workflow transpiler, orchestration normalizer, CLI tool, REST API, and interactive side-by-side visual studio built with Node.js, TypeScript, and React. It converts developer-authored workflow definitions—**React Flow** graphs and **Argo Workflows** manifests in **JSON or YAML**—into cloud-native, directly importable, executable workflow definitions for:

- **Microsoft Azure**: **Azure Logic Apps** (Workflow Definition Language `2016-06-01`)
- **Amazon Web Services (AWS)**: **AWS Step Functions** (Amazon States Language — ASL)
- **Google Cloud Platform (GCP)**: **Google Cloud Workflows** (Cloud Workflows YAML/JSON syntax)

Beyond structural translation of control flow, FlowConverter maps **agent invocations**, **tool/function calls**, and **logical/network constructs** (HTTP API calls, loops, conditionals, switches, parallel fan-out, delays/waits, transforms, and termination states) to each cloud provider's native primitives so the generated artifact can be imported and orchestrated directly in the target cloud.

---

## 2. Scope & Functional Requirements

| ID | Requirement | Specification |
|----|-------------|---------------|
| FR-1 | **Input Formats** | Accept **React Flow** (`nodes` + `edges` graph JSON/YAML) and **Argo Workflows** (`apiVersion: argoproj.io/v1alpha1`, `kind: Workflow` / `WorkflowTemplate` with `steps` or `dag` templates) in both **YAML** and **JSON**. Auto-detect input format (`reactflow` \| `argo`) and serialization (`yaml` \| `json`), with optional explicit overrides. |
| FR-2 | **Output Formats** | Emit **YAML** or **JSON** targeting **Azure Logic Apps** (`azure`), **AWS Step Functions** (`aws`), or **GCP Cloud Workflows** (`gcp`). Output must conform to each cloud provider's native import schema so it can be imported and orchestrated directly. |
| FR-3 | **Dual Interface (CLI & API)** | Provide a Node.js/TypeScript CLI (`flowconverter`) and a clean HTTP REST API (`/api/...`) powered by the exact same core transpilation engine. |
| FR-4 | **File Storage Convention** | Store uploaded/source workflows in `<workspace>/input/` and generated/converted workflows in `<workspace>/output/`. Support listing, reading, converting, and downloading files from these folders via both CLI and UI/API. |
| FR-5 | **Agent Call Mapping** | Convert workflow agent nodes/steps into cloud-native hosted agent calls:<br>• **Azure**: **Microsoft Foundry Hosted Agent** invocation (`https://<account>.services.ai.azure.com/api/projects/<project>/agents/<agent>/endpoint/protocols/openai/responses?api-version=v1` with `ManagedServiceIdentity` auth)<br>• **AWS**: **Amazon Bedrock AgentCore Hosted Agent** invocation (`arn:aws:states:::aws-sdk:bedrockagentcore:invokeAgentRuntime` or `arn:aws:states:::bedrockagentcore:invokeHarness`)<br>• **GCP**: **Gemini Agent Runtime / Vertex AI Agent Engine** hosted agent invocation (`https://<location>-aiplatform.googleapis.com/v1/projects/<project>/locations/<location>/reasoningEngines/<agentId>:query` with `OAuth2` auth) |
| FR-6 | **Tool / Function Call Mapping** | Convert workflow tool/function nodes/steps into cloud-native serverless function calls:<br>• **Azure**: **Azure Functions** (`type: "Function"` with ARM `function.id`)<br>• **AWS**: **AWS Lambda** (`Type: "Task"`, `Resource: "arn:aws:states:::lambda:invoke"`)<br>• **GCP**: **Cloud Run Functions** (`call: http.post` targeting `https://<region>-<project>.cloudfunctions.net/<fn>` or Cloud Run URL with `OIDC` auth) |
| FR-7 | **Logical & Control Constructs** | Convert HTTP calls, conditionals (`if`/`else`), multi-branch switches, loops (`for-each` / `while` / `withItems` / `withParam`), parallel branches, wait/delay, data transform/compose, and success/failure termination into native cloud constructs. |
| FR-8 | **Visual Studio UI** | Provide a professional React + TypeScript UI allowing users to:<br>1. Upload input workflow files (YAML/JSON) and persist them to `input/`<br>2. Select target cloud (`azure`, `aws`, `gcp`) and output format (`json`, `yaml`) and convert (persisting to `output/`)<br>3. Select existing files from **Input** and **Output** dropdowns<br>4. Visualize Input and Output workflows **side by side** using interactive graph renderers tailored to each technology (React Flow, Argo DAG/Steps, Azure Logic Apps Designer view, AWS Step Functions Workflow Studio view, GCP Cloud Workflows graph view) plus inspect raw YAML/JSON<br>5. **Collapse / Expand** either side to full-screen width<br>6. **Download** the converted output workflow |

---

## 3. System Architecture

The codebase is organized as a clean, modular TypeScript monorepo using npm workspaces:

```text
flowconverter/
├── docs/
│   ├── requirements.md          # Original requirements
│   └── spec.md                  # This technical specification
├── input/                       # Stored input workflow files (YAML / JSON)
├── output/                      # Generated cloud-native output files (YAML / JSON)
├── packages/
│   ├── core/                    # Publishable npm library (`flowconverter-core`)
│   │   └── src/
│   │       ├── errors.ts        # Typed error hierarchy (FlowConverterError, FlowParseError, ...)
│   │       ├── security.ts      # Size/depth/node limits, prototype-pollution & URL/header sanitization
│   │       ├── ir/              # Canonical Intermediate Representation (WorkflowIR) & O(V+E) utils
│   │       ├── parsers/         # React Flow parser, Argo Workflow parser, auto-detector
│   │       ├── emitters/        # Azure Logic Apps, AWS Step Functions, GCP Workflows emitters
│   │       ├── validators/      # Cloud-native structural, DAG & schema validators
│   │       ├── visual/          # Cloud-native graph adapters (parse cloud output -> visual nodes/edges)
│   │       └── index.ts         # Public npm library entrypoint
│   ├── server/                  # Clean Express/Node REST API + static UI serving
│   │   └── src/
│   │       ├── routes/          # /api/health, /api/files, /api/convert, /api/visualize
│   │       └── index.ts
│   └── cli/                     # CLI tool (`flowconverter`)
│       └── src/
│           └── index.ts
├── apps/
│   └── web/                     # Professional React + TypeScript + Vite UI (@xyflow/react + @dagrejs/dagre)
│       └── src/
│           ├── components/      # Toolbar, SideBySideStudio, WorkflowPane, CloudNode, InspectorDrawer, UploadModal
│           ├── api/             # Typed API client
│           └── styles/          # Design tokens & responsive CSS
├── package.json                 # Workspace root scripts (`dev`, `build`, `test`, `cli`)
└── tsconfig.base.json           # Shared strict TypeScript configuration
```

### Design Principles
1. **Standalone npm Library (`flowconverter-core`)**: The core parser, IR, emitters, validator, and visual graph adapters live in a pure, zero-filesystem-dependency npm package (`flowconverter-core`) consumed by both `@flowconverter/cli` and `@flowconverter/server`.
2. **IR-First Pipeline**: `Input (JSON/YAML) -> Security Sanitize & Detect -> Parse -> WorkflowIR -> Validate -> Cloud Emitter -> Cloud Output Validator -> Output (JSON/YAML)`. Decouples N input formats from M cloud targets ($N + M$ instead of $N \times M$).
3. **Security, Performance & Typed Errors**: Guard against oversized payloads, prototype pollution (`__proto__`, `constructor`, `prototype`), CRLF header/URL injection, unsafe URL schemes, and unbounded recursion (`MAX_NESTING_DEPTH`); enforce $O(V + E)$ graph traversals; and throw structured `FlowConverterError` subclasses (`FlowParseError`, `FlowValidationError`, `FlowEmitError`).
4. **Import-Ready Output**: Generated definitions contain valid schema headers, triggers/start states, dependency wiring (`runAfter`, `Next`, `steps`), and explicit placeholder resource identifiers or user-supplied configuration overrides (`cloudConfig`) so definitions import cleanly into Azure Portal/ARM, AWS Step Functions Studio, and Google Cloud Console.
5. **Round-Trip Visualization**: Output visualization parses the **actual generated cloud artifact** (Logic Apps WDL, Step Functions ASL, or Cloud Workflows YAML/JSON) rather than faking it from the input, ensuring what the user sees on the right pane faithfully reflects the exported cloud-native artifact.

---

## 4. Canonical Intermediate Representation (`WorkflowIR`)

All inputs normalize into a strongly typed `WorkflowIR`:

```ts
export type SourceFormat = 'reactflow' | 'argo';
export type TargetCloud = 'azure' | 'aws' | 'gcp';
export type DataFormat = 'json' | 'yaml';

export type NodeKind =
  | 'trigger'       // Workflow entry point / webhook / manual trigger
  | 'agent'         // AI Agent invocation (Foundry / AgentCore / Gemini Agent Runtime)
  | 'tool'          // Serverless function call (Azure Function / Lambda / Cloud Run Function)
  | 'http'          // HTTP / REST API call
  | 'condition'     // Boolean if/else branch
  | 'switch'        // Multi-way case routing
  | 'loop'          // Foreach / Map / For-loop container
  | 'parallel'      // Concurrent multi-branch fan-out/fan-in
  | 'sequence'      // Explicit sequential stage container
  | 'try_catch'     // Structured Try / Catch / Finally error-handling scope
  | 'human_approval'// Human-in-the-Loop (HITL) callback/approval gate
  | 'subworkflow'   // Nested / child workflow invocation
  | 'wait'          // Pause / delay / sleep duration
  | 'transform'     // Data mapping / variable assignment / compose
  | 'end';          // Explicit success / failure / return terminal state
```

### `WorkflowIR` Structure
- `id: string` — Sanitized workflow identifier
- `name: string` — Human-readable workflow name
- `description?: string`
- `sourceFormat: SourceFormat`
- `metadata?: Record<string, unknown>` — Cloud configuration hints (region, subscription/account/project IDs, resource group, auth mode, parameters)
- `nodes: IRNode[]` — Normalized step definitions:
  - `id: string` (safe alphanumeric/underscore identifier)
  - `label: string`
  - `kind: NodeKind`
  - `config`: discriminated union per `NodeKind`:
    - `agent`: `{ agentName, endpoint?, project?, account?, region?, runtimeArn?, harnessArn?, reasoningEngineId?, mode?: 'runtime' | 'harness', prompt?, inputMapping?, outputVar? }`
    - `tool`: `{ functionName, resourceId?, functionApp?, resourceGroup?, subscriptionId?, functionArn?, url?, region?, project?, method?, payload?, authType?, outputVar? }`
    - `http`: `{ method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE', url, headers?, query?, body?, connectionArn?, auth?, timeoutSeconds?, outputVar? }`
    - `condition`: `{ expression, left?, operator?, right?, trueTarget?, falseTarget? }`
    - `switch`: `{ expression, cases: Array<{ value: string; target?: string }>, defaultTarget? }`
    - `loop`: `{ itemsExpression, itemVar?, bodyNodes: IRNode[], bodyEdges: IREdge[], maxConcurrency? }`
    - `parallel`: `{ branches: Array<{ name: string; nodes: IRNode[]; edges: IREdge[] }> }`
    - `wait`: `{ seconds?: number; duration?: string; unit?: 'Second'|'Minute'|'Hour'; count?: number }`
    - `transform`: `{ expression?, assignments?: Record<string, unknown> }`
    - `end`: `{ status: 'Succeeded' | 'Failed', error?, cause?, returnValue? }`
  - `position?: { x: number; y: number }`
- `edges: IREdge[]` — Directed transitions `{ id, source, target, branch?: 'true' | 'false' | 'default' | string, label? }`

---

## 5. Input Format Specifications

### 5.1 React Flow Input (`reactflow`)
Supports standard React Flow serialized state (`nodes`, `edges`, optional `viewport`, `name`, `metadata`).
- **Node recognition**: Each React Flow node inspects `node.type` and `node.data.kind` / `node.data.nodeType` / `node.data.stepType` (case-insensitive):
  - `trigger`, `start`, `input`, `webhook` $\rightarrow$ `trigger`
  - `agent`, `ai-agent`, `llm-agent`, `foundry-agent`, `agentcore`, `gemini-agent` $\rightarrow$ `agent`
  - `tool`, `function`, `lambda`, `azure-function`, `cloud-function`, `cloud-run` $\rightarrow$ `tool`
  - `http`, `http-request`, `api`, `rest`, `webhook-call` $\rightarrow$ `http`
  - `condition`, `if`, `branch` $\rightarrow$ `condition`
  - `switch`, `router`, `choice` $\rightarrow$ `switch`
  - `loop`, `foreach`, `for-each`, `map`, `iterate` $\rightarrow$ `loop` (supports nested subflow via `parentId` / `parentNode` or `data.nodes` + `data.edges`, OR inline loop body subgraph detected from edges!)
  - `parallel`, `fanout`, `fork` $\rightarrow$ `parallel` (supports child nodes via `parentId` or multi-branch subgraphs)
  - `wait`, `delay`, `sleep` $\rightarrow$ `wait`
  - `transform`, `compose`, `assign`, `code`, `pass` $\rightarrow$ `transform`
  - `end`, `output`, `succeed`, `fail`, `return`, `terminate` $\rightarrow$ `end`
- **Edge routing**: Edge `sourceHandle` or `data.branch` / `label` maps conditional/switch edges (`true`/`yes` vs `false`/`no`, or `case:<val>` / `default`).

### 5.2 Argo Workflows Input (`argo`)
Supports Kubernetes-style Argo Workflows (`kind: Workflow` or `kind: WorkflowTemplate` or `kind: CronWorkflow`):
- **Entrypoint resolution**: Reads `spec.entrypoint` and traverses `spec.templates[]`:
  - **`dag` templates**: Parses `dag.tasks[]` and their `dependencies` / `depends` expressions (including `&&`, `||`, `.Succeeded`, `.Failed`, `when` conditionals, `withItems` / `withParam` loops).
  - **`steps` templates**: Parses sequential outer list (`- - stepA`) and parallel inner steps (`- - stepA \n  - stepB`) into sequential chains or `parallel` blocks, honoring `when` conditions and `withItems` / `withParam` loops.
  - **Leaf template classification** (via `metadata.annotations['flowconverter.io/kind']`, `template.metadata.labels['flowconverter.io/kind']`, template name/container image/args/HTTP plugin/script):
    - `http` template (`template.http`) $\rightarrow$ `http`
    - `suspend` template (`template.suspend`) $\rightarrow$ `wait`
    - Agent annotation/label/env/args (e.g. `agent`, `foundry`, `agentcore`, `gemini-agent`) $\rightarrow$ `agent`
    - Tool/function annotation/label/image/resource $\rightarrow$ `tool`
    - `script` / `container` generic step $\rightarrow$ `tool` (or `transform` if annotated)
    - `when` clauses on tasks/steps $\rightarrow$ synthesized `condition` wrapper node around the gated task
    - `withItems` / `withParam` / `withSequence` $\rightarrow$ synthesized `loop` node containing the repeated step

---

## 6. Cloud-Native Construct Mapping Matrix

### 6.1 Mapping Overview

| IR Construct | Azure Logic Apps (`2016-06-01`) | AWS Step Functions (ASL) | GCP Cloud Workflows |
|---|---|---|---|
| **Entry / Trigger** | `triggers.When_a_HTTP_request_is_received` (`type: "Request"`, `kind: "Http"`) | `StartAt: "<firstState>"` | `main: { params: [input], steps: [...] }` |
| **Agent Call** | `type: "Http"` targeting Microsoft Foundry Hosted Agent protocol endpoint (`.../agents/<agent>/endpoint/protocols/openai/responses?api-version=v1`) with `authentication: { type: "ManagedServiceIdentity", audience: "https://ai.azure.com" }` | `type: "Task"`, `Resource: "arn:aws:states:::aws-sdk:bedrockagentcore:invokeAgentRuntime"` (or `arn:aws:states:::bedrockagentcore:invokeHarness` when `mode: "harness"`) | `call: http.post` to Vertex AI / Gemini Agent Engine (`https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>/reasoningEngines/<agentId>:query`) with `auth: { type: OAuth2 }` |
| **Tool / Function Call** | `type: "Function"`, `inputs: { function: { id: "/subscriptions/.../functions/<fn>" }, method: "POST", body: ... }` | `Type: "Task"`, `Resource: "arn:aws:states:::lambda:invoke"`, `Parameters: { FunctionName: "...", "Payload.$": "$" }` | `call: http.post` to Cloud Run Functions (`https://<region>-<project>.cloudfunctions.net/<fn>` or Cloud Run URL) with `auth: { type: OIDC }` |
| **HTTP API Call** | `type: "Http"`, `inputs: { method, uri, headers, queries, body }` | `Type: "Task"`, `Resource: "arn:aws:states:::http:invoke"`, `Parameters: { ApiEndpoint, Method, Headers, RequestBody, Authentication: { ConnectionArn } }` | `call: http.request` (or `http.get` / `http.post` / `http.put` / `http.delete`), `args: { url, method, headers, query, body }`, `result` |
| **Condition (`if`/`else`)** | `type: "If"`, `expression`, `actions: {...}`, `else: { actions: {...} }` | `Type: "Choice"`, `Choices: [{ Variable, ..., Next }]`, `Default` | `switch: [{ condition: "${...}", next: "..." }], next: "..."` (or nested step blocks) |
| **Switch (`case`)** | `type: "Switch"`, `expression`, `cases: {...}`, `default: { actions: {...} }` | `Type: "Choice"` with multiple `Choices` rules + `Default` | `switch` with multiple `{ condition, next }` branches + default `next` |
| **Loop (`foreach` / `map`)** | `type: "Foreach"`, `foreach: "@..."`, `actions: {...}`, optional `runtimeConfiguration.concurrency` | `Type: "Map"`, `ItemsPath: "$..."`, `ItemProcessor: { ProcessorConfig: { Mode: "INLINE" }, StartAt, States }`, `MaxConcurrency` | `for: { value: item, in: "${...}", steps: [...] }` |
| **Parallel Fan-Out** | Parallel sibling actions sharing the same `runAfter` predecessor (or `Scope` branches), converged by a join action whose `runAfter` lists all branches | `Type: "Parallel"`, `Branches: [{ StartAt, States }, ...]`, `Next` | `parallel: { branches: [{ branch_1: { steps: [...] } }, ...] }` |
| **Sequential Stage** | Chained actions wired sequentially via `runAfter` (or grouped in a sequential `Scope`) | Sequential `Next` state chain | Ordered `steps` list |
| **Try / Catch / Finally** | `Scope` (`Try`) + error handler (`runAfter: { Try: ["Failed", "TimedOut"] }`) + cleanup (`runAfter: { Try: [...], Catch: [...] }`) | `Parallel` Try scope with `Catch: [{ ErrorEquals, ResultPath, Next }]` + converging `Finally` state | `try: { steps }, retry: ..., except: { as: err, steps }` |
| **Human in the Loop (HITL)** | `type: "HttpWebhook"` (`listCallbackUrl()` pause & resume) | `Task` with `.waitForTaskToken` (`$$.Task.Token`) | `events.create_callback_endpoint` + `events.await_callback` |
| **Sub-Workflow Call** | `type: "Workflow"` (child Logic App) | `Task` (`arn:aws:states:::states:startExecution.sync:2`) | `http.post` to `workflowexecutions.googleapis.com` |
| **Retry & Timeout Policy** | Action `retryPolicy` (`exponential`/`fixed`, `count`, `interval`) & `limit.timeout` (`PT<n>S`) | Task/Map/Parallel `Retry: [{ ErrorEquals, IntervalSeconds, MaxAttempts, BackoffRate }]` & `TimeoutSeconds` | `try` + `retry` (`max_retries`, `backoff`) & `args.timeout` |
| **Error / Catch Edges** | Action `runAfter: { prev: ["Failed", "TimedOut"] }` | State `Catch: [{ ErrorEquals: ["States.ALL"], Next }]` | `try` / `except` wrapper around failing step |
| **Wait / Delay** | `type: "Wait"`, `inputs: { interval: { count, unit } }` | `Type: "Wait"`, `Seconds: <n>` | `call: sys.sleep`, `args: { seconds: <n> }` |
| **Transform / Compose** | `type: "Compose"`, `inputs: ...` | `Type: "Pass"`, `Parameters` / `Result` | `assign: [{ <var>: <expr> }]` |
| **End / Terminate** | `type: "Response"` (for HTTP return) or `type: "Terminate"` (`runStatus: "Succeeded" | "Failed"`) | `Type: "Succeed"` or `Type: "Fail"` (`Error`, `Cause`) | `return: ${...}` or `raise: { message: "..." }` |

### 6.2 Cloud Emitter Details & Orchestration Guarantees

1. **Azure Logic Apps Emitter**:
   - Emits valid WDL JSON (`$schema: "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#"`, `contentVersion: "1.0.0.0"`, `parameters`, `triggers`, `actions`, `outputs`).
   - Supports optional ARM wrapper or direct Logic Apps definition (default: direct `workflowdefinition.json` compatible with Logic Apps Standard `workflow.json` and Azure Portal Code View import; when serialized as YAML, cleanly converts the exact schema object).
   - Properly chains `runAfter` dependencies for sequential edges, merges parallel/branch convergence points, and scopes `If`/`Switch`/`Foreach` child actions inside their container `actions` maps.
   - Sanitizes action names to Logic Apps constraints (alphanumeric + `_` / `-`).

2. **AWS Step Functions Emitter**:
   - Emits valid Amazon States Language (`Comment`, `StartAt`, `States` with `QueryLanguage: "JSONPath"` compatibility).
   - Handles linear transitions (`Next`), terminal states (`End: true` / `Succeed` / `Fail`), `Choice` branching with automatic convergence or terminal propagation, `Map` inline `ItemProcessor`, and `Parallel` `Branches` sub-state machines.
   - Ensures every state is reachable from `StartAt` and all paths terminate cleanly without dangling `Next` references.

3. **GCP Cloud Workflows Emitter**:
   - Emits valid Cloud Workflows structure (`main: { params: [input], steps: [ ... ] }`), native YAML (or JSON) with sequential step list, `switch` conditional jumps/blocks, `for` loops, `parallel` blocks, `http.*` calls, `sys.sleep`, `assign`, and `return`/`raise`.
   - Generates unique step names and valid `${...}` expression syntax.

### 6.3 Authentication & Agent Identity-Based Processing

FlowConverter preserves and translates authentication and per-agent identity requirements into native cloud security constructs:

| Security Capability | Azure Logic Apps + Entra Agent ID | AWS Step Functions + AgentCore Identity | GCP Cloud Workflows + Agent Identity |
|---|---|---|---|
| **Workflow Execution Auth** | `ManagedServiceIdentity` (`SystemAssigned` or `UserAssigned`) on `Http` actions with scoped `audience` | Step Functions IAM Execution Role + `Authentication.ConnectionArn` (EventBridge Connections / Secrets Manager) | Workflow Service Account with native `auth: { type: OIDC }` (Cloud Run) and `auth: { type: OAuth2, scopes }` (Vertex AI) |
| **Per-Agent Identity (Autonomous)** | **Microsoft Entra Agent ID** two-step `fmi_path` token exchange (`client_credentials` with `fmi_path` targeting the Agent Identity SP under a Blueprint) or Entra SDK for AgentID sidecar, yielding an agent-scoped Bearer token | **Bedrock AgentCore Workload Identity** (`arn:aws:states:::aws-sdk:bedrockagentcore:getWorkloadAccessToken` / `WorkloadIdentity` + `RuntimeSessionId`) passed into `invokeAgentRuntime` / `invokeHarness` | **SPIFFE Agent Identity** (`identity_type: AGENT_IDENTITY`, `spiffe://.../agent/<name>`) propagated via OAuth2/OIDC token and `X-Goog-Agent-Identity` context |
| **User-Delegated (OBO)** | Entra Agent ID **On-Behalf-Of (OBO)** flow (`api://<blueprintId>/access_as_user` + `fmi_path`) forwarding user assertion cleanly | AgentCore **Token Vault** (`getResourceOauth2Token` with `OAuth2Provider` & user session binding) | User-delegated OAuth2 / OIDC assertion forwarded with scoped `delegated_scopes` and `subject_token` |
| **HTTP / Tool Auth** | `ManagedServiceIdentity`, `ActiveDirectoryOAuth`, `Raw` Bearer/API-key via `@parameters(...)`, and ARM-authenticated `Function` invocations | EventBridge `ConnectionArn` for HTTP tasks; IAM-scoped `lambda:invoke` with propagated `identityContext` payload | `OIDC` audience-bound tokens for Cloud Run Functions; `OAuth2` or secret-backed headers for external HTTP APIs |

---

## 7. CLI Specification

Binary name: `flowconverter` (also runnable via `npm run cli -- ...` or `node packages/cli/dist/index.js`).

### Commands & Flags
```text
flowconverter convert [options]
  -i, --input <path>          Path to input file (defaults to resolving inside ./input/)
  -o, --output <path>         Path to output file (defaults to ./output/<basename>.<cloud>.<ext>)
  -c, --cloud <cloud>         Target cloud: azure | aws | gcp (required)
  -f, --output-format <fmt>   Output format: json | yaml (default: json for azure/aws, yaml for gcp)
  -s, --source-format <fmt>   Override input type: auto | reactflow | argo (default: auto)
  --input-format <fmt>        Override input parsing: auto | json | yaml (default: auto)
  --config <path>             Optional JSON/YAML cloud config overrides (project, region, ARNs, etc.)
  --stdout                    Print output to stdout in addition to writing output file
  --validate                  Validate IR and emitted output structure (default: true)

flowconverter list
  Lists files currently stored in ./input/ and ./output/

flowconverter inspect -i <path>
  Parses an input file and prints detected format, node summary, and IR diagnostics
```

### Exit Codes
- `0`: Success
- `1`: Validation / parsing / conversion error
- `2`: Invalid CLI arguments or file not found

---

## 8. REST API Specification

Base URL: `http://localhost:3001/api` (configurable via `PORT` env var; Vite dev server proxies `/api` to the backend).

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/health` | Health check returning `{ status: "ok", version, inputDir, outputDir }` |
| `GET` | `/api/files` | Lists files in `input/` and `output/` with metadata (`name`, `format`, `detectedType`, `targetCloud`, `sizeBytes`, `updatedAt`) |
| `GET` | `/api/files/input/:filename` | Returns raw file content, parsed metadata, and normalized visual graph (`nodes`, `edges`) for an input file |
| `GET` | `/api/files/output/:filename` | Returns raw file content, detected cloud target (`azure` \| `aws` \| `gcp`), and cloud-native visual graph (`nodes`, `edges`) parsed from the output artifact |
| `POST` | `/api/upload` | Uploads a workflow file (`multipart/form-data` or JSON `{ filename, content }`), validates it parses as React Flow or Argo Workflow, saves it to `input/`, and returns file metadata + preview graph |
| `POST` | `/api/convert` | Converts either an uploaded payload (`content`) or an existing `inputFilename` to target `cloud` (`azure` \| `aws` \| `gcp`) and `outputFormat` (`json` \| `yaml`), writes result to `output/`, and returns `{ outputFilename, cloud, outputFormat, outputContent, ir, inputGraph, outputGraph, warnings }` |
| `GET` | `/api/download/:filename` | Downloads a file from `output/` with `Content-Disposition: attachment` |

All error responses return consistent JSON:
```json
{
  "error": {
    "code": "INVALID_WORKFLOW",
    "message": "Human-readable explanation",
    "details": []
  }
}
```

---

## 9. UI & Visualization Specification

### 9.1 Technology Stack
- **React 19 + TypeScript + Vite**
- **`@xyflow/react`** for interactive zoom/pan/minimap/node-selection canvas rendering on both panes
- **`@dagrejs/dagre`** for automatic hierarchical layout of Argo Workflows, Azure Logic Apps, AWS Step Functions, and GCP Cloud Workflows graphs

### 9.2 Cloud-Native Visual Fidelity
Both panes render authentic technology-specific graphs:
- **Left Pane (Input Visualizer)**:
  - Dropdown selector listing all workflows in `input/` (with format badge: `React Flow` or `Argo Workflow`, plus `JSON` / `YAML`).
  - Renders **React Flow** graphs using preserved coordinates (or dagre fallback if missing) and **Argo Workflows** (`dag` / `steps`) with Argo-style step/container/template cards, `when` badges, and `withItems` loop groups.
- **Right Pane (Output Visualizer)**:
  - Dropdown selector listing all converted workflows in `output/` (with cloud badge: `Azure Logic Apps`, `AWS Step Functions`, `GCP Cloud Workflows`).
  - Parses the **actual output JSON/YAML** via `@flowconverter/core`'s cloud visualizers (`parseLogicAppToVisualGraph`, `parseStepFunctionToVisualGraph`, `parseGcpWorkflowToVisualGraph`) and renders:
    - **Azure Logic Apps View**: Trigger card at top (`When a HTTP request is received`), Azure-styled action cards (`Foundry Hosted Agent`, `Azure Function`, `HTTP`, `Condition`, `For each`, `Wait`, `Compose`, `Response`), `Succeeded` / `Failed` `runAfter` edge labels.
    - **AWS Step Functions View**: Start pill $\rightarrow$ ASL State nodes (`Task` with Lambda / Bedrock AgentCore / HTTP badges, `Choice` diamond/decision cards, `Map` loop container, `Parallel` fan-out, `Wait`, `Pass`, `Succeed`/`Fail` terminals) $\rightarrow$ End.
    - **GCP Cloud Workflows View**: `main` entry $\rightarrow$ Step cards (`Gemini Agent Runtime`, `Cloud Run Function`, `http.request`, `switch`, `for`, `parallel`, `sys.sleep`, `assign`, `return`).

### 9.3 Professional Studio Capabilities
1. **Top Control Bar**:
   - Brand mark & title
   - **Upload Workflow** button (supports drag-and-drop or file picker for `.json`, `.yaml`, `.yml` into `input/`)
   - **Target Cloud** segmented selector (`Azure Logic Apps` | `AWS Step Functions` | `GCP Cloud Workflows`)
   - **Output Format** toggle (`JSON` | `YAML`)
   - **Convert** primary action button (converts active input, saves to `output/`, auto-selects it in Output dropdown)
   - **Download Output** button
2. **Side-by-Side Split Canvas**:
   - Left pane header: Input dropdown + **View Mode** toggle (`Visual` | `Code`) + **Expand Fullscreen / Restore** button
   - Right pane header: Output dropdown + **View Mode** toggle (`Visual` | `Code`) + **Expand Fullscreen / Restore** button
   - Clicking **Expand** on either side collapses the opposite pane smoothly so the active pane occupies 100% width; clicking **Restore** (or `Esc`) returns to 50/50 side-by-side comparison.
3. **Node Inspector Drawer**:
   - Clicking any node in either the Input or Output graph opens a clean contextual inspector showing the node's cloud-native type, resource/endpoint, expressions, configuration JSON/YAML, and mapping notes.

---

## 10. Verification & Acceptance Criteria

1. **Sample Inputs & Generated Outputs**:
   - Ship representative sample workflows in `input/` covering React Flow JSON, React Flow YAML, Argo DAG YAML, and Argo Steps JSON—each exercising `trigger`, `agent`, `tool`, `http`, `condition`/`switch`, `loop`, `parallel`, `wait`, `transform`, and `end`.
   - Generate verified outputs in `output/` for Azure, AWS, and GCP in both JSON and YAML.
2. **Automated Tests**:
   - Unit & integration tests covering:
     - React Flow (JSON & YAML) parsing and Argo Workflows (DAG & Steps, JSON & YAML) parsing
     - Azure Logic Apps, AWS Step Functions, and GCP Cloud Workflows emission (schema structure, agent mapping, tool mapping, HTTP mapping, loops, conditions, parallel)
     - Cloud output visual parsers (round-trip verification from generated output back into visual graph nodes/edges)
     - CLI execution (`convert`, `list`, `inspect`)
     - REST API endpoints (`/api/health`, `/api/files`, `/api/upload`, `/api/convert`, `/api/download`)
3. **End-to-End UI Verification**:
   - Build passes cleanly (`tsc` + `vite build`).
   - Browser verification of side-by-side rendering, dropdown selection, file upload, cloud conversion, collapse/expand full-screen toggle, node inspector, and download.
