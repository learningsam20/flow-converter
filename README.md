# FlowConverter

## About

**FlowConverter** is a cross-cloud workflow transpiler, validator, CLI, REST API, and visual studio built with Node.js, TypeScript, and React. It converts developer-authored **React Flow** graphs and **Argo Workflows** (`YAML` or `JSON`) into import-ready, cloud-native orchestration definitions for:

- **Microsoft Azure** → **Azure Logic Apps** (Workflow Definition Language `2016-06-01`)
- **Amazon Web Services** → **AWS Step Functions** (Amazon States Language)
- **Google Cloud Platform** → **Google Cloud Workflows** (YAML / JSON)

Its core engine is packaged as a standalone, zero-filesystem npm library (**[`flowconverter-core`](packages/core)**) and consumed by both the CLI (`@flowconverter/cli`) and REST API (`@flowconverter/server`).

- [Requirements](docs/requirements.md)
- [Technical Specification](docs/spec.md)
- [System Architecture](docs/architecture.md)

---

## Features

- **Multi-Format Input & Output**: Auto-detects React Flow (`nodes`/`edges`, `parentId` subflows) and Argo Workflows (`dag`/`steps`, `when`, `withItems`/`withParam`) in JSON or YAML, and emits JSON or YAML for Azure, AWS, or GCP.
- **Hosted AI Agent & Identity Mapping**:
  - **Azure**: Microsoft Foundry Hosted Agents + **Microsoft Entra Agent ID** (`fmi_path` & OBO token exchange) + Managed Identity.
  - **AWS**: Amazon Bedrock AgentCore (`invokeAgentRuntime` / `invokeHarness`) + **AgentCore Identity** (`getWorkloadAccessToken` / `getResourceOauth2Token` Token Vault).
  - **GCP**: Vertex AI / Gemini Agent Engine (`:query`) + **SPIFFE Agent Identity** (`AGENT_IDENTITY` / `USER_DELEGATED_OBO`) + OAuth2/OIDC.
- **Serverless Tools & Logical Constructs**: Maps tools to Azure Functions, AWS Lambda, and Cloud Run Functions, plus HTTP calls, conditions (`If`/`Choice`/`switch`), multi-way switches, loops (`Foreach`/`Map`/`for`), sequential stages, and implicit/explicit parallel fan-out.
- **Resilience & Exception Handling**: Preserves retries, timeouts, `try`/`catch`/`finally` scopes, and error/timeout branch routing (`Failed,TimedOut` in Azure, `Retry`/`Catch` in AWS, `try`/`retry`/`except` in GCP).
- **Node Values & Metadata Preservation**: Transforms node parameters, headers, payloads, and custom metadata into each target cloud definition.
- **Cloud-Native Verification**: Structural, reachability, schema, and DAG dependency validator (`validateCloudWorkflow`) built into the SDK, CLI, API, and Studio UI.
- **Hardened Security & Performance**: Bounded input size (`2 MiB`), node/edge caps (`2,000` / `5,000`), nesting depth bounds, prototype-pollution key stripping, URL scheme allowlisting, CRLF header sanitization, typed `FlowConverterError` hierarchy, and $O(V + E)$ graph algorithms.
- **Professional Visual Studio UI**: Side-by-side Source and Cloud-Native Output visualizers with draggable split resizing, full-screen expand/collapse, zoom controls, syntax-highlighted code viewer with copy, node values/metadata inspector, upload dialog, validation report dialog, and artifact download.

---

## Cloud-Native Mapping Summary

| Concept | Azure Logic Apps | AWS Step Functions | GCP Cloud Workflows |
|---|---|---|---|
| **Hosted Agent** | Microsoft Foundry Hosted Agent (`Http` action) | Amazon Bedrock AgentCore (`invokeAgentRuntime` / `invokeHarness`) | Gemini Agent Runtime / Vertex AI Agent Engine (`:query`) |
| **Agent Identity & Auth** | Microsoft Entra Agent ID (`fmi_path` / OBO token exchange) + Managed Identity | Bedrock AgentCore Identity (`getWorkloadAccessToken` / `getResourceOauth2Token` Token Vault) | SPIFFE Agent Identity (`AGENT_IDENTITY` / `USER_DELEGATED_OBO`) + OAuth2 |
| **Tool / Function** | Azure Functions (`type: "Function"`) | AWS Lambda (`arn:aws:states:::lambda:invoke`) | Cloud Run Functions (`http.post` with `OIDC`) |
| **HTTP Call** | `type: "Http"` | `arn:aws:states:::http:invoke` (EventBridge `ConnectionArn`) | `call: http.request` |
| **Sequential / Parallel** | Chained `runAfter` / `Scope` branches | Sequential `Next` / `Parallel` state | Ordered `steps` / `parallel` block |
| **Condition / Switch** | `If` / `Switch` | `Choice` | `switch` |
| **Loop (`foreach` / `until`)** | `Foreach` / `Until` | `Map` (`INLINE`) / `Choice` loop | `for` |
| **Human in the Loop (HITL)** | `HttpWebhook` (`listCallbackUrl()`) | `.waitForTaskToken` (`$$.Task.Token`) | `events.create_callback_endpoint` + `await_callback` |
| **Sub-Workflow Call** | `Workflow` action | `states:startExecution.sync:2` | Cloud Workflows Executions API |
| **Retry / Timeout / Catch** | `retryPolicy` / `limit.timeout` / `Scope` + `Failed,TimedOut` | `Retry` / `TimeoutSeconds` / `Catch` | `try` / `retry` / `except` / `timeout` |
| **Start / Pause / Stop** | `Request` or `Recurrence` / `Wait` / `Response` & `Terminate` | `StartAt` / `Wait` / `Succeed` & `Fail` | `main` / `sys.sleep` / `return` & `raise` |

---

## How to Install

### Option A: Use the Published npm Library (`flowconverter-core`) in Your Project

Requires **Node.js >= 18**.

```bash
npm install flowconverter-core
```

### Option B: Run the Full Monorepo (CLI, REST API & Studio UI)

```bash
git clone git@github.com:learningsam20/flow-converter.git
cd flow-converter
npm install
npm run build
npm test
```

---

## How to Use

### 1. Programmatic Library (`flowconverter-core`)

```ts
import fs from 'node:fs';
import {
  convertWorkflow,
  parseWorkflowInput,
  validateCloudWorkflow,
  FlowConverterError,
} from 'flowconverter-core';

const rawInput = fs.readFileSync('./input/customer-order-reactflow.json', 'utf8');

try {
  // Convert React Flow or Argo (JSON/YAML) to Azure, AWS, or GCP
  const result = convertWorkflow(rawInput, {
    targetCloud: 'aws',   // 'azure' | 'aws' | 'gcp'
    outputFormat: 'json', // 'json' | 'yaml' (defaults to 'yaml' for gcp, 'json' for azure/aws)
  });

  console.log(result.outputContent);
  console.log('Valid:', result.validation.valid);
  console.log('Checks:', result.validation.checks);

  // Or inspect input IR / validate an existing cloud definition directly
  const parsed = parseWorkflowInput(rawInput);
  console.log('Detected:', parsed.detectedSourceFormat, parsed.ir.nodes.length);

  const report = validateCloudWorkflow(result.outputContent, 'aws');
  if (!report.valid) {
    console.error('Validation errors:', report.errors);
  }
} catch (err) {
  if (err instanceof FlowConverterError) {
    console.error(`[${err.code}] (${err.statusCode}): ${err.message}`);
  } else {
    throw err;
  }
}
```

### 2. CLI (`flowconverter`)

Input files are read from `./input/` (or any explicit path) and converted outputs are saved to `./output/`:

```bash
# Convert workflows to Azure Logic Apps, AWS Step Functions, or GCP Cloud Workflows
npm run cli -- convert -i customer-order-reactflow.json -c azure -f json
npm run cli -- convert -i incident-response-argo.yaml -c aws -f yaml
npm run cli -- convert -i resilient-payments-reactflow.json -c gcp -f yaml

# Validate a generated cloud-native workflow artifact
npm run cli -- validate -i output/resilient-payments-reactflow.aws.json

# Inspect an input workflow's detected format, nodes, and auth modes
npm run cli -- inspect -i customer-order-reactflow.json

# List workflows stored in ./input and ./output
npm run cli -- list
```

### 3. Visual Studio UI & REST API

```bash
# Development mode (API on :3001 + Vite UI on :5173)
npm run dev

# Or production mode (serves built Studio UI + API together on :3001)
npm run start --workspace=packages/server
```

- Open `http://localhost:5173` (dev) or `http://localhost:3001` (production).
- Upload `.json`/`.yaml` files into `input/`, select **Source** and **Output** workflows from the pane dropdowns, choose **Target** (`Azure · Logic Apps`, `AWS · Step Functions`, or `GCP · Cloud Workflows`) and format (`JSON`/`YAML`), click **Transform**, click any node to inspect values/metadata, click **Verified** to view validation checks, and click **Download** to export.

**REST API Endpoints**:
- `GET /api/health` — Server status and storage paths
- `GET /api/files` — List files in `input/` and `output/`
- `GET /api/files/input/:filename` & `GET /api/files/output/:filename` — Fetch raw definition, visual graph, and validation report
- `POST /api/upload` — Upload & validate an input workflow (`multipart/form-data` or `{ filename, content }`)
- `POST /api/convert` — Convert workflow to `azure` | `aws` | `gcp`, save to `output/`, and return visual graph + validation
- `GET /api/download/:filename` — Download output file from `output/`

---

## How to Publish `flowconverter-core` to npm

`packages/core` is configured as an independent, publish-ready npm package (`flowconverter-core`):

1. **Authenticate with npm**:
   ```bash
   npm login
   npm whoami
   ```
   *(For CI/CD, set `NODE_AUTH_TOKEN` / `NPM_TOKEN` with publish permissions.)*

2. **Verify package contents & tests**:
   ```bash
   npm run build --workspace=packages/core
   npm test --workspace=packages/core
   npm pack --dry-run --workspace=packages/core
   ```
   Confirm only `dist/` (without `*.test.*`), `README.md`, `LICENSE`, and `package.json` are included.

3. **Bump version (if releasing an update) and publish**:
   ```bash
   npm version patch --workspace=packages/core   # or minor / major
   npm publish --workspace=packages/core --access public
   ```
   *(Tip: `prepublishOnly` automatically runs tests and builds clean `dist/` before publishing.)*

4. **Verify installation from npm**:
   ```bash
   npm view flowconverter-core version
   ```
   Both `@flowconverter/cli` and `@flowconverter/server` already declare `"flowconverter-core": "^1.0.0"` in their dependencies, so they resolve to the local workspace during monorepo development and to the published npm package when installed standalone.
