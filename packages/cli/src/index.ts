#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import {
  convertWorkflow,
  FlowConverterError,
  parseStructuredText,
  parseWorkflowInput,
  validateCloudWorkflow,
  type DataFormat,
  type SourceFormat,
  type TargetCloud,
} from 'flowconverter-core';

function findWorkspaceRoot(startDir = process.cwd()): string {
  // Prefer current working directory if it has input/ or output/ folders
  return startDir;
}

function resolveInputPath(rawPath: string, rootDir: string): string {
  if (path.isAbsolute(rawPath)) return rawPath;
  const direct = path.resolve(rootDir, rawPath);
  return direct;
}

async function resolveExistingInput(rawPath: string, rootDir: string): Promise<string> {
  const direct = resolveInputPath(rawPath, rootDir);
  try {
    await fs.access(direct);
    return direct;
  } catch {
    const inInputDir = path.resolve(rootDir, 'input', rawPath);
    await fs.access(inInputDir);
    return inInputDir;
  }
}

export function createCliProgram(rootDir = findWorkspaceRoot()): Command {
  const program = new Command();

  program
    .name('flowconverter')
    .description('Convert React Flow and Argo Workflows (YAML/JSON) into Azure Logic Apps, AWS Step Functions, or GCP Cloud Workflows')
    .version('1.0.0');

  program
    .command('convert')
    .description('Convert an input workflow to a cloud-native workflow definition')
    .requiredOption('-i, --input <path>', 'Input workflow file path (or filename inside ./input/)')
    .requiredOption('-c, --cloud <cloud>', 'Target cloud provider: azure | aws | gcp')
    .option('-o, --output <path>', 'Output file path (defaults to ./output/<name>.<cloud>.<ext>)')
    .option('-f, --output-format <format>', 'Output serialization format: json | yaml')
    .option('-s, --source-format <source>', 'Input workflow format: auto | reactflow | argo', 'auto')
    .option('--input-format <fmt>', 'Input data format: auto | json | yaml', 'auto')
    .option('--config <path>', 'Optional JSON/YAML cloud config overrides')
    .option('--stdout', 'Also print converted output to stdout', false)
    .action(async (opts) => {
      try {
        const cloud = String(opts.cloud).toLowerCase() as TargetCloud;
        if (!['azure', 'aws', 'gcp'].includes(cloud)) {
          console.error(`Error: Unsupported target cloud "${opts.cloud}". Use azure, aws, or gcp.`);
          process.exitCode = 2;
          return;
        }

        const inputPath = await resolveExistingInput(opts.input, rootDir);
        const rawInput = await fs.readFile(inputPath, 'utf8');
        const baseName = path.basename(inputPath, path.extname(inputPath));

        const outputFormat = (opts.outputFormat?.toLowerCase() ?? (cloud === 'gcp' ? 'yaml' : 'json')) as DataFormat;
        if (!['json', 'yaml'].includes(outputFormat)) {
          console.error(`Error: Unsupported output format "${opts.outputFormat}". Use json or yaml.`);
          process.exitCode = 2;
          return;
        }

        let cloudConfigOverrides: Record<string, unknown> | undefined;
        if (opts.config) {
          const cfgText = await fs.readFile(resolveInputPath(opts.config, rootDir), 'utf8');
          cloudConfigOverrides = parseStructuredText(cfgText, 'auto').data;
        }

        const parsedInput = parseWorkflowInput(rawInput, {
          inputFormat: opts.inputFormat as DataFormat | 'auto',
          sourceFormat: opts.sourceFormat as SourceFormat | 'auto',
          fallbackName: baseName,
        });

        if (cloudConfigOverrides) {
          parsedInput.ir.cloudConfig = {
            ...(parsedInput.ir.cloudConfig ?? {}),
            ...cloudConfigOverrides,
          };
        }

        const result = convertWorkflow(rawInput, {
          targetCloud: cloud,
          outputFormat,
          inputFormat: opts.inputFormat as DataFormat | 'auto',
          sourceFormat: opts.sourceFormat as SourceFormat | 'auto',
          fallbackName: baseName,
        });

        const outputDir = path.resolve(rootDir, 'output');
        await fs.mkdir(outputDir, { recursive: true });
        const ext = outputFormat === 'yaml' ? 'yaml' : 'json';
        const outputPath = opts.output
          ? path.resolve(rootDir, opts.output)
          : path.join(outputDir, `${baseName}.${cloud}.${ext}`);

        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        await fs.writeFile(outputPath, result.outputContent, 'utf8');

        console.error(
          `Converted "${path.basename(inputPath)}" (${parsedInput.detectedSourceFormat}/${parsedInput.detectedDataFormat}) -> ${cloud.toUpperCase()} (${outputFormat}) at ${outputPath}`,
        );
        console.error(
          `  Validation: ${result.validation.valid ? 'VALID' : 'INVALID'} (${result.validation.passedCount}/${result.validation.totalCount} checks passed)`,
        );
        for (const w of result.warnings) {
          console.error(`  Warning: ${w}`);
        }
        if (!result.validation.valid) {
          for (const e of result.validation.errors) {
            console.error(`  Error: ${e}`);
          }
          process.exitCode = 1;
        }
        if (opts.stdout) {
          process.stdout.write(result.outputContent);
        }
      } catch (err) {
        if (err instanceof FlowConverterError) {
          console.error(`Conversion failed [${err.code}]: ${err.message}`);
        } else {
          console.error(`Conversion failed: ${(err as Error).message}`);
        }
        process.exitCode = 1;
      }
    });

  program
    .command('inspect')
    .description('Parse an input workflow and print detected format, node count, and auth summary')
    .requiredOption('-i, --input <path>', 'Input workflow file path')
    .action(async (opts) => {
      try {
        const inputPath = await resolveExistingInput(opts.input, rootDir);
        const raw = await fs.readFile(inputPath, 'utf8');
        const parsed = parseWorkflowInput(raw, { fallbackName: path.basename(inputPath, path.extname(inputPath)) });

        console.log(
          JSON.stringify(
            {
              name: parsed.ir.name,
              sourceFormat: parsed.detectedSourceFormat,
              dataFormat: parsed.detectedDataFormat,
              nodeCount: parsed.ir.nodes.length,
              edgeCount: parsed.ir.edges.length,
              nodes: parsed.ir.nodes.map((n) => ({
                id: n.id,
                label: n.label,
                kind: n.kind,
                authMode: 'auth' in n.config ? n.config.auth?.mode : undefined,
              })),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        console.error(`Inspect failed: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });

  program
    .command('validate')
    .description('Validate a generated cloud-native workflow file (Azure Logic Apps, AWS Step Functions, GCP Workflows)')
    .requiredOption('-i, --input <path>', 'Cloud workflow file path (or filename inside ./output/)')
    .option('-c, --cloud <cloud>', 'Optional target cloud hint: azure | aws | gcp')
    .action(async (opts) => {
      try {
        let targetPath = resolveInputPath(opts.input, rootDir);
        try {
          await fs.access(targetPath);
        } catch {
          targetPath = path.resolve(rootDir, 'output', opts.input);
          await fs.access(targetPath);
        }
        const raw = await fs.readFile(targetPath, 'utf8');
        const report = validateCloudWorkflow(raw, opts.cloud as TargetCloud | undefined);
        console.log(JSON.stringify(report, null, 2));
        if (!report.valid) {
          process.exitCode = 1;
        }
      } catch (err) {
        console.error(`Validation failed: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });

  program
    .command('list')
    .description('List workflow files stored in ./input and ./output')
    .action(async () => {
      const inputDir = path.resolve(rootDir, 'input');
      const outputDir = path.resolve(rootDir, 'output');
      const listDir = async (dir: string) => {
        try {
          const entries = await fs.readdir(dir);
          return entries.filter((f) => /\.(json|ya?ml)$/i.test(f)).sort();
        } catch {
          return [];
        }
      };

      console.log(
        JSON.stringify(
          {
            input: await listDir(inputDir),
            output: await listDir(outputDir),
          },
          null,
          2,
        ),
      );
    });

  return program;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('flowconverter')) {
  createCliProgram().parseAsync(process.argv);
}
