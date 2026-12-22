# flowconverter-core

## About

**`flowconverter-core`** is a zero-filesystem, TypeScript-first workflow transpilation and validation library for Node.js (`>= 18`). It converts **React Flow** graphs and **Argo Workflows** (`YAML` or `JSON`) into directly importable, cloud-native definitions for **Azure Logic Apps**, **AWS Step Functions**, and **Google Cloud Workflows**.

## Features

- **Inputs**: React Flow (`nodes`/`edges`, `parentId` subflows) and Argo Workflows (`dag`/`steps`, `when`, `withItems`/`withParam`, `retryStrategy`, `activeDeadlineSeconds`, `onExit`) in JSON or YAML.
- **Cloud Targets**: Azure Logic Apps WDL (`2016-06-01`), AWS Step Functions ASL, and Google Cloud Workflows (`main.steps`).
- **Agent Identity & Auth**: Microsoft Entra Agent ID (`fmi_path` / OBO) + Foundry Hosted Agent (Azure), Bedrock AgentCore Identity + Runtime/Harness (AWS), and SPIFFE Agent Identity + Vertex AI Agent Engine (GCP).
- **Tools & Control Flow**: Serverless functions (Azure Functions, AWS Lambda, Cloud Run Functions), HTTP calls, conditions, switches, loops, sequential stages, and implicit/explicit parallel fan-out.
- **Resilience & Error Handling**: Retries, timeouts, `try`/`catch`/`finally` scopes, and error/timeout branch routing.
- **Security, Performance & Validation**: Bounded input/node/edge/depth limits, prototype-pollution stripping, URL/CRLF sanitization, $O(V + E)$ graph traversals, typed `FlowConverterError` classes, and built-in `validateCloudWorkflow` verification.

## Cloud-Native Mapping Summary

| Concept | Azure Logic Apps | AWS Step Functions | GCP Cloud Workflows |
|---|---|---|---|
| **Hosted Agent** | Microsoft Foundry Hosted Agent | Bedrock AgentCore (`invokeAgentRuntime` / `invokeHarness`) | Vertex AI / Gemini Agent Engine (`:query`) |
| **Agent Identity & Auth** | Microsoft Entra Agent ID (`fmi_path` / OBO) | AgentCore Identity (`getWorkloadAccessToken` / Token Vault) | SPIFFE Agent Identity + OAuth2 |
| **Tool / Function** | Azure Functions (`Function`) | AWS Lambda (`lambda:invoke`) | Cloud Run Functions (`OIDC`) |
| **HTTP / Control Flow** | `Http`, `If`, `Switch`, `Foreach`, `Scope`, `Wait`, `Compose` | `http:invoke`, `Choice`, `Map`, `Parallel`, `Wait`, `Pass` | `http.request`, `switch`, `for`, `parallel`, `sys.sleep`, `assign` |
| **Retry / Catch** | `retryPolicy`, `limit.timeout`, `Failed,TimedOut` | `Retry`, `TimeoutSeconds`, `Catch` | `try` / `retry` / `except` / `timeout` |

## How to Install

```bash
npm install flowconverter-core
```

## How to Use

### Convert & Validate a Workflow

```ts
import {
  convertWorkflow,
  parseWorkflowInput,
  validateCloudWorkflow,
  FlowConverterError,
} from 'flowconverter-core';

try {
  const result = convertWorkflow(rawReactFlowOrArgoText, {
    targetCloud: 'aws',   // 'azure' | 'aws' | 'gcp'
    outputFormat: 'json', // 'json' | 'yaml'
  });

  console.log(result.outputContent);
  console.log('Valid:', result.validation.valid);
  console.log('Checks:', result.validation.checks);
} catch (err) {
  if (err instanceof FlowConverterError) {
    console.error(`[${err.code}] ${err.message}`);
  }
}
```

### Parse Input or Validate Cloud Output Independently

```ts
const parsed = parseWorkflowInput(rawText);
console.log(parsed.detectedSourceFormat, parsed.ir.nodes);

const report = validateCloudWorkflow(cloudYamlOrJson, 'azure');
if (!report.valid) {
  console.error(report.errors);
}
```

## How to Publish (Maintainers)

```bash
npm login
npm pack --dry-run --workspace=packages/core
npm publish --workspace=packages/core --access public
```

## Source Repository

[https://github.com/learningsam20/flow-converter](https://github.com/learningsam20/flow-converter/tree/main/packages/core)
