import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = process.env.FLOWCONVERTER_ROOT
  ? path.resolve(process.env.FLOWCONVERTER_ROOT)
  : path.resolve(__dirname, '../../..');

const inputDir = process.env.INPUT_DIR ? path.resolve(process.env.INPUT_DIR) : path.join(workspaceRoot, 'input');
const outputDir = process.env.OUTPUT_DIR ? path.resolve(process.env.OUTPUT_DIR) : path.join(workspaceRoot, 'output');
const builtWebDir = path.join(workspaceRoot, 'apps/web/dist');
const staticWebDir = fs.existsSync(builtWebDir) ? builtWebDir : undefined;

const port = Number(process.env.PORT ?? 3001);
const app = createApp({ inputDir, outputDir, staticWebDir });

app.listen(port, () => {
  console.log(`FlowConverter API server listening on http://localhost:${port}`);
  console.log(`  Input folder : ${inputDir}`);
  console.log(`  Output folder: ${outputDir}`);
});
