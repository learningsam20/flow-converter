# FlowConverter Architecture

## 1. System Topology

FlowConverter is structured as a modular TypeScript monorepo separating the **reusable npm transpiler library (`flowconverter-core`)** from the CLI, REST API server, and interactive React Studio UI.

```mermaid
flowchart LR
    subgraph Clients["Clients & Consumers"]
        CLI["@flowconverter/cli\n(flowconverter binary)"]
        API["@flowconverter/server\n(Express REST API)"]
        EXT["External Node/TS Apps\n(npm install flowconverter-core)"]
        UI["@flowconverter/web\n(React + @xyflow/react Studio)"]
    end

    subgraph Core["flowconverter-core (Published npm Library)"]
        SEC["Security & Bounds\n(Size, Depth, Proto-Safe, URL/CRLF)"]
        PARSE["Input Parsers\n(React Flow & Argo YAML/JSON)"]
        IR["Canonical WorkflowIR\n& O(V+E) Graph Utils"]
        EMIT["Cloud Emitters\n(Azure WDL · AWS ASL · GCP Workflows)"]
        VAL["Cloud-Native Validators\n(Schema, Reachability, DAG Checks)"]
        VIS["Cloud Output Visualizers\n(Artifact -> VisualGraph)"]
    end

    subgraph Storage["Local Workspace Storage"]
        IN["./input/"]
        OUT["./output/"]
    end

    UI -->|REST /api/*| API
    CLI -->|imports| Core
    API -->|imports| Core
    EXT -->|imports| Core
    CLI <--> Storage
    API <--> Storage

    PARSE --> SEC --> IR --> EMIT --> VAL --> VIS
```

---

## 2. Core Library Pipeline (`flowconverter-core`)

The library has **zero filesystem (`node:fs`) or network dependencies**, making it safe to bundle, embed, and publish to npm (`flowconverter-core`).

1. **Input Guard & Parsing (`security.ts`, `parsers/`)**:
   - Enforces configurable limits (`maxBytes` 2 MiB default, `maxNodes` 2,000, `maxEdges` 5,000, `maxDepth` 16).
   - Strips `__proto__`, `constructor`, and `prototype` keys recursively from parsed JSON/YAML payloads to prevent prototype pollution.
   - Validates HTTP/endpoint URLs (rejecting `javascript:`, `file:`, `data:` schemes and CRLF characters) and strips `\r`/`\n` from HTTP headers.
   - Auto-detects `reactflow` vs `argo` (`dag` / `steps`) and `json` vs `yaml`.
2. **Canonical Intermediate Representation (`ir/`)**:
   - Normalizes triggers, hosted AI agents, serverless tools, HTTP calls, conditions, switches, loops, parallel branches, sequential stages, `try_catch` scopes, waits, transforms, and terminal states.
   - Carries cloud-agnostic `AuthConfig` (Entra Agent ID `fmi_path`/OBO, Bedrock AgentCore Workload Identity/Token Vault, GCP SPIFFE Agent Identity/OAuth2/OIDC) and `ErrorPolicy` (`retry`, `timeoutSeconds`, `continueOnError`).
   - Uses $O(V + E)$ index-queued topological ordering and implicit fan-out/fan-in collapsing.
3. **Cloud Emitters (`emitters/`)**:
   - **Azure (`azure.ts`)**: Emits `2016-06-01` Logic Apps Workflow Definition Language (`triggers`, `actions`, `runAfter`, `Scope`, `If`, `Switch`, `Foreach`, `retryPolicy`, `limit.timeout`, Entra Agent ID token exchange, Foundry Hosted Agent, Azure Functions).
   - **AWS (`aws.ts`)**: Emits Amazon States Language (`StartAt`, `States`, `Task`, `Choice`, `Map`, `Parallel`, `Wait`, `Pass`, `Succeed`, `Fail`, `Retry`, `Catch`, `TimeoutSeconds`, Bedrock AgentCore `invokeAgentRuntime` / `invokeHarness`, AgentCore Identity, Lambda, HTTP Invoke).
   - **GCP (`gcp.ts`)**: Emits Google Cloud Workflows (`main.steps`, `http.*`, `switch`, `for`, `parallel`, `try`/`retry`/`except`, `sys.sleep`, `assign`, `return`/`raise`, Vertex AI / Gemini Agent Engine `:query`, SPIFFE Agent Identity context, Cloud Run Functions with OIDC).
4. **Cloud-Native Validation (`validators/cloudValidator.ts`)**:
   - Validates emitted definitions against each cloud's structural and DAG invariants (e.g., Logic Apps `$schema` and sibling `runAfter` integrity; Step Functions `StartAt` reachability, terminal exclusivity, and ARN checks; Cloud Workflows step structure and `${...}` expressions).
5. **Round-Trip Visual Adapters (`visual/cloudVisualizers.ts`)**:
   - Parses generated cloud output text back into a provider-specific `VisualGraph` for side-by-side rendering in `@xyflow/react`.

---

## 3. Error Handling Model

`flowconverter-core` exports a structured error hierarchy (`errors.ts`) so CLI, API, and external SDK consumers can handle failures deterministically:

- `FlowConverterError` (base class with `code`, `statusCode`, `details`)
  - `FlowParseError` (`EMPTY_INPUT`, `INPUT_TOO_LARGE`, `INVALID_JSON`, `INVALID_YAML`, `UNSAFE_INPUT`, `UNSUPPORTED_FORMAT`, `NESTING_TOO_DEEP`) -> HTTP `400`
  - `FlowValidationError` (`INVALID_WORKFLOW`, `LIMIT_EXCEEDED`, `INVALID_URL`, `DANGLING_REFERENCE`) -> HTTP `400` / `422`
  - `FlowEmitError` (`UNSUPPORTED_CLOUD`, `UNSUPPORTED_OUTPUT_FORMAT`, `EMIT_FAILED`) -> HTTP `400`

---

## 4. Consumers: CLI, REST API & Studio UI

- **CLI (`packages/cli`)**: Consumes `flowconverter-core` to run `convert`, `inspect`, `validate`, and `list` commands against `./input/` and `./output/`.
- **REST API (`packages/server`)**: Express 5 server consuming `flowconverter-core` with path-traversal-safe filename sanitization, 5 MiB upload limits, and clean JSON error envelopes mapped from `FlowConverterError.statusCode`.
- **Studio UI (`apps/web`)**: React 19 + TypeScript + Vite + `@xyflow/react` + `@dagrejs/dagre` side-by-side studio featuring draggable split panes, full-screen expand/collapse, Visual & syntax-highlighted Code views, zoom controls, node values/metadata inspector, upload modal, validation report dialog, and artifact download.
