import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from './app.js';

test('REST API uploads, lists, converts, visualizes, and downloads workflows', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-api-'));
  const inputDir = path.join(tmpRoot, 'input');
  const outputDir = path.join(tmpRoot, 'output');

  const app = createApp({ inputDir, outputDir });
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = (await fetch(`${baseUrl}/api/health`).then((r) => r.json())) as { status: string };
    assert.equal(health.status, 'ok');

    const rfWorkflow = {
      name: 'ApiTestFlow',
      nodes: [
        { id: 't1', type: 'trigger', data: { label: 'Webhook' } },
        {
          id: 'a1',
          type: 'agent',
          data: {
            label: 'Support Agent',
            agentName: 'support-agent',
            auth: { mode: 'obo', blueprintId: 'bp-1', oauth2Provider: 'okta' },
          },
        },
        { id: 'e1', type: 'end', data: { label: 'Finish', status: 'Succeeded' } },
      ],
      edges: [
        { id: 'edge1', source: 't1', target: 'a1' },
        { id: 'edge2', source: 'a1', target: 'e1' },
      ],
    };

    const uploadRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'api-test.json', content: JSON.stringify(rfWorkflow) }),
    });
    assert.equal(uploadRes.status, 201);

    const convertRes = await fetch(`${baseUrl}/api/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputFilename: 'api-test.json', targetCloud: 'azure', outputFormat: 'json' }),
    });
    assert.equal(convertRes.status, 200);
    const converted = (await convertRes.json()) as {
      outputFilename: string;
      outputGraph: { provider: string };
    };
    assert.equal(converted.outputFilename, 'api-test.azure.json');
    assert.equal(converted.outputGraph.provider, 'azure');

    const listRes = (await fetch(`${baseUrl}/api/files`).then((r) => r.json())) as {
      input: unknown[];
      output: unknown[];
    };
    assert.equal(listRes.input.length, 1);
    assert.equal(listRes.output.length, 1);

    const dlRes = await fetch(`${baseUrl}/api/download/api-test.azure.json`);
    assert.equal(dlRes.status, 200);
    const dlText = await dlRes.text();
    assert.ok(dlText.includes('Support_Agent_Acquire_Entra_Agent_ID_Token'));
  } finally {
    server.close();
  }
});
