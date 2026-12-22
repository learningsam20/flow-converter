import fs from 'node:fs/promises';
import path from 'node:path';
import cors from 'cors';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import {
  convertWorkflow,
  detectOutputCloud,
  FlowConverterError,
  parseCloudOutputToVisualGraph,
  parseStructuredText,
  parseWorkflowInput,
  validateCloudWorkflow,
  type DataFormat,
  type SourceFormat,
  type TargetCloud,
} from 'flowconverter-core';

export interface ServerPaths {
  inputDir: string;
  outputDir: string;
  staticWebDir?: string;
}

interface WorkflowFileMeta {
  name: string;
  format: DataFormat;
  detectedType: string;
  targetCloud?: TargetCloud;
  sizeBytes: number;
  updatedAt: string;
}

function handleRouteError(res: Response, err: unknown, fallbackCode: string) {
  if (err instanceof FlowConverterError) {
    sendError(res, err.statusCode, err.code, err.message, err.details);
    return;
  }
  const code = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 400;
  sendError(res, code, fallbackCode, (err as Error).message);
}

function safeFilename(raw: string): string {
  const base = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') {
    throw new Error('Invalid filename.');
  }
  return base;
}

function sendError(res: Response, status: number, code: string, message: string, details?: unknown) {
  res.status(status).json({
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  });
}

async function listWorkflowFiles(dir: string, kind: 'input' | 'output'): Promise<WorkflowFileMeta[]> {
  await fs.mkdir(dir, { recursive: true });
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: WorkflowFileMeta[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/\.(json|ya?ml)$/i.test(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const stat = await fs.stat(fullPath);
    const format: DataFormat = /\.ya?ml$/i.test(entry.name) ? 'yaml' : 'json';
    let detectedType = 'unknown';
    let targetCloud: TargetCloud | undefined;

    try {
      const content = await fs.readFile(fullPath, 'utf8');
      if (kind === 'input') {
        const parsed = parseWorkflowInput(content);
        detectedType = parsed.detectedSourceFormat;
      } else {
        const { data } = parseStructuredText(content, 'auto');
        targetCloud = detectOutputCloud(data);
        detectedType =
          targetCloud === 'azure'
            ? 'logic-app'
            : targetCloud === 'aws'
              ? 'step-function'
              : 'cloud-workflow';
      }
    } catch {
      // Leave detectedType as unknown if file isn't valid workflow syntax
    }

    files.push({
      name: entry.name,
      format,
      detectedType,
      targetCloud,
      sizeBytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
  }

  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export function createApp(paths: ServerPaths): express.Express {
  const app = express();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

  app.use(cors());
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      version: '1.0.0',
      inputDir: paths.inputDir,
      outputDir: paths.outputDir,
    });
  });

  app.get('/api/files', async (_req: Request, res: Response) => {
    try {
      const [input, output] = await Promise.all([
        listWorkflowFiles(paths.inputDir, 'input'),
        listWorkflowFiles(paths.outputDir, 'output'),
      ]);
      res.json({ input, output });
    } catch (err) {
      sendError(res, 500, 'LIST_FAILED', (err as Error).message);
    }
  });

  app.get('/api/files/input/:filename', async (req: Request, res: Response) => {
    try {
      const filename = safeFilename(String(req.params.filename));
      const fullPath = path.join(paths.inputDir, filename);
      const content = await fs.readFile(fullPath, 'utf8');
      const parsed = parseWorkflowInput(content, {
        fallbackName: path.basename(filename, path.extname(filename)),
      });
      res.json({
        filename,
        content,
        dataFormat: parsed.detectedDataFormat,
        sourceFormat: parsed.detectedSourceFormat,
        ir: parsed.ir,
        visualGraph: parsed.visualGraph,
      });
    } catch (err) {
      handleRouteError(res, err, 'INPUT_READ_FAILED');
    }
  });

  app.get('/api/files/output/:filename', async (req: Request, res: Response) => {
    try {
      const filename = safeFilename(String(req.params.filename));
      const fullPath = path.join(paths.outputDir, filename);
      const content = await fs.readFile(fullPath, 'utf8');
      const format: DataFormat = /\.ya?ml$/i.test(filename) ? 'yaml' : 'json';
      const { cloud, visualGraph } = parseCloudOutputToVisualGraph(content, undefined, filename);
      const validation = validateCloudWorkflow(content, cloud);
      res.json({
        filename,
        content,
        format,
        targetCloud: cloud,
        visualGraph,
        validation,
      });
    } catch (err) {
      handleRouteError(res, err, 'OUTPUT_READ_FAILED');
    }
  });

  app.post('/api/upload', upload.single('file'), async (req: Request, res: Response) => {
    try {
      let filename = '';
      let content = '';

      if (req.file) {
        filename = safeFilename(req.file.originalname);
        content = req.file.buffer.toString('utf8');
      } else if (req.body && typeof req.body.filename === 'string' && typeof req.body.content === 'string') {
        filename = safeFilename(req.body.filename);
        content = req.body.content;
      } else {
        sendError(res, 400, 'MISSING_FILE', 'Provide a multipart "file" or JSON { filename, content }.');
        return;
      }

      if (!/\.(json|ya?ml)$/i.test(filename)) {
        sendError(res, 400, 'UNSUPPORTED_EXTENSION', 'Only .json, .yaml, and .yml files are supported.');
        return;
      }

      const parsed = parseWorkflowInput(content, {
        fallbackName: path.basename(filename, path.extname(filename)),
      });

      await fs.mkdir(paths.inputDir, { recursive: true });
      await fs.writeFile(path.join(paths.inputDir, filename), content, 'utf8');

      res.status(201).json({
        filename,
        sourceFormat: parsed.detectedSourceFormat,
        dataFormat: parsed.detectedDataFormat,
        ir: parsed.ir,
        visualGraph: parsed.visualGraph,
      });
    } catch (err) {
      handleRouteError(res, err, 'INVALID_WORKFLOW');
    }
  });

  app.post('/api/convert', async (req: Request, res: Response) => {
    try {
      const {
        inputFilename,
        content: rawContent,
        targetCloud,
        outputFormat,
        sourceFormat,
        outputFilename: customOutputName,
      } = (req.body ?? {}) as {
        inputFilename?: string;
        content?: string;
        targetCloud?: TargetCloud;
        outputFormat?: DataFormat;
        sourceFormat?: SourceFormat | 'auto';
        outputFilename?: string;
      };

      if (!targetCloud || !['azure', 'aws', 'gcp'].includes(targetCloud)) {
        sendError(res, 400, 'INVALID_CLOUD', 'targetCloud must be one of "azure", "aws", or "gcp".');
        return;
      }

      let workflowText = rawContent;
      let baseName = 'workflow';

      if (inputFilename) {
        const safeIn = safeFilename(inputFilename);
        const fullInPath = path.join(paths.inputDir, safeIn);
        workflowText = await fs.readFile(fullInPath, 'utf8');
        baseName = path.basename(safeIn, path.extname(safeIn));
      }

      if (!workflowText || typeof workflowText !== 'string') {
        sendError(res, 400, 'MISSING_INPUT', 'Provide either "inputFilename" or raw "content".');
        return;
      }

      const resolvedOutFormat: DataFormat = outputFormat ?? (targetCloud === 'gcp' ? 'yaml' : 'json');
      if (!['json', 'yaml'].includes(resolvedOutFormat)) {
        sendError(res, 400, 'INVALID_FORMAT', 'outputFormat must be "json" or "yaml".');
        return;
      }

      const result = convertWorkflow(workflowText, {
        targetCloud,
        outputFormat: resolvedOutFormat,
        sourceFormat: sourceFormat ?? 'auto',
        fallbackName: baseName,
      });

      const ext = resolvedOutFormat === 'yaml' ? 'yaml' : 'json';
      const outputFilename = safeFilename(customOutputName ?? `${baseName}.${targetCloud}.${ext}`);
      await fs.mkdir(paths.outputDir, { recursive: true });
      await fs.writeFile(path.join(paths.outputDir, outputFilename), result.outputContent, 'utf8');

      res.json({
        outputFilename,
        targetCloud,
        outputFormat: resolvedOutFormat,
        outputContent: result.outputContent,
        outputObject: result.outputObject,
        ir: result.ir,
        inputGraph: result.inputGraph,
        outputGraph: result.outputGraph,
        validation: result.validation,
        warnings: result.warnings,
      });
    } catch (err) {
      handleRouteError(res, err, 'CONVERSION_FAILED');
    }
  });

  app.get('/api/download/:filename', async (req: Request, res: Response) => {
    try {
      const filename = safeFilename(String(req.params.filename));
      const fullPath = path.join(paths.outputDir, filename);
      await fs.access(fullPath);
      res.download(fullPath, filename);
    } catch {
      sendError(res, 404, 'FILE_NOT_FOUND', 'Requested output file does not exist.');
    }
  });

  if (paths.staticWebDir) {
    app.use(express.static(paths.staticWebDir));
  }

  return app;
}
