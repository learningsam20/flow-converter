import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCliProgram } from './index.js';

test('CLI converts React Flow YAML in input/ to AWS Step Functions JSON in output/', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-cli-'));
  await fs.mkdir(path.join(tmpRoot, 'input'), { recursive: true });
  await fs.mkdir(path.join(tmpRoot, 'output'), { recursive: true });

  const sampleYaml = `
name: CliSampleFlow
nodes:
  - id: start
    type: trigger
    data:
      label: Start
  - id: agent1
    type: agent
    data:
      label: Planner Agent
      agentName: planner
      auth:
        mode: agent_identity
        workloadIdentityName: planner-wi
edges:
  - id: e1
    source: start
    target: agent1
`;
  await fs.writeFile(path.join(tmpRoot, 'input', 'sample.yaml'), sampleYaml, 'utf8');

  const program = createCliProgram(tmpRoot);
  await program.parseAsync(['node', 'flowconverter', 'convert', '-i', 'sample.yaml', '-c', 'aws', '-f', 'json']);

  const outPath = path.join(tmpRoot, 'output', 'sample.aws.json');
  const outContent = await fs.readFile(outPath, 'utf8');
  const parsed = JSON.parse(outContent);
  assert.equal(parsed.StartAt, 'Planner_Agent_AgentCore_Identity');
  assert.ok(parsed.States.Planner_Agent);
});
