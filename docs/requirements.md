# Requirements

Build the workflow converter that takes the below input and produces the prescribed output.
Input - react flow or argo workflow YAML or JSON files
Output - The tool will produce YAML or JSON output that can be used to import it into the cloud native workflow technologies. 

It must support following features:
- It must be a CLI tool as well as API
- It must support both YAML and JSON input
- It must support both YAML and JSON output
- It must support both react flow and argo workflow input
- It must allow users to specify target cloud viz. Azure, AWS, GCP
- It must support Logic app output for Azure, Step function for AWS and Cloud workflow for GCP
- The workflow must be converted in such a way that it can be imported into the target cloud native workflow technologies
- It must create a workflow in such a way that it can be used to orchestrate the workflow
- The agent calls must be converted to cloud native agent calls e.g. For Azure, it needs to be foundry hosted agent, For AWS, it needs to be Agentcore hosted agent and for GCP, it must be Gemini Agent runtime hosted agent.
- Similarly, the tool calls must be Azure functions, Lambda functions, Cloud run functions for Azure, AWS and GCP respectively.
- It must also support conversion of logical construct e.g. http calls, loops, conditions etc. These must be converted to cloud native construct for each cloud provider e.g. http call in react flow must be converted to Call Http API action in Azure logic app, AWS Step function and GCP cloud workflow.
- It must support authentication handling and agent identity-based processing in cloud native versions (e.g., Microsoft Entra Agent ID `fmi_path`/OBO & Managed Identity for Azure, Amazon Bedrock AgentCore Workload Identity / Token Vault for AWS, SPIFFE Agent Identity & OAuth2/OIDC for GCP).
- It must support sequential processing, parallel processing, and error/exception handling (retries, timeouts, try/catch/finally, and error-branch routing).
- It must preserve and transform node values and metadata into the target cloud workflows, and validate generated outputs for cloud-native correctness.
- The core transpiler engine must be packaged as a standalone, publishable npm library (`flowconverter-core`), hardened for security, performance, and typed error handling, and consumed as a dependency by the CLI and REST API.
- There must be a separate UI to visualize the input workflow and output workflow. UI must allow users to upload input files and select target cloud provider and then download the output workflow.
- The input and output must be stored in input, output folders
- It must allow visualize the output in respective technologies using existing libraries / SDK from corresponding cloud providers. If it is available in VSCode to see the preview, it is fine and no need of a separate UI.
- The UI should show a dropdown of input and output and then visualize both input and output side by side.
- Allow collapsing and expanding each side to see it full screen, zooming, and clicking nodes to inspect values and metadata.
- Use nodejs, typescript, react UI to build this e2e
- No unnecessary code, add relevant comments
- The APIs must be clean while UI must be really professional
