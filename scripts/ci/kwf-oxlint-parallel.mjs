#!/usr/bin/env node
// Parallel oxlint runner for mobile-lint, mirroring the file discovery,
// round-robin split, thread count and merged logging in
// .github/workflows/kilo-app-ci.yml.
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function procsForCpus(cpus) {
  return cpus >= 8 ? 4 : 2;
}

export function threadsForCpus(cpus, procs) {
  return Math.max(1, Math.floor(cpus / procs));
}

export function splitFilesRoundRobin(files, procs) {
  const chunks = Array.from({ length: procs }, () => []);
  files.forEach((file, index) => {
    chunks[(index + 1) % procs].push(file);
  });
  return chunks;
}

export function parseDiscoveredFiles(stdout) {
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

function runOxlint(oxlintPath, args, cwd, mergeOutput) {
  return new Promise(resolveRun => {
    let stdout = '';
    let stderr = '';
    let output = '';
    let settled = false;
    let child;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolveRun({ stdout, stderr, output, ...result });
    };
    try {
      child = spawn(oxlintPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finish({ code: 1, error: message, stderr: `${stderr}${message}\n` });
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (mergeOutput) output += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (mergeOutput) output += chunk;
    });
    child.on('error', error => {
      const message = error instanceof Error ? error.message : String(error);
      finish({
        code: 1,
        error: message,
        stderr: `${stderr}${message}\n`,
        output: mergeOutput ? `${output}${message}\n` : output,
      });
    });
    child.on('close', (code, signal) => {
      finish({ code: code ?? 1, signal });
    });
  });
}

export async function runOxlintParallel({
  cwd = process.cwd(),
  configPath,
  targets,
  oxlintPath = join(cwd, 'node_modules', '.bin', 'oxlint'),
  cpus = availableParallelism(),
  writeOut = text => process.stdout.write(text),
} = {}) {
  if (typeof configPath !== 'string' || configPath === '') {
    throw new Error('configPath is required');
  }
  if (
    !Array.isArray(targets) ||
    targets.length === 0 ||
    targets.some(target => typeof target !== 'string' || target === '')
  ) {
    throw new Error('at least one lint target is required');
  }
  const discovery = await runOxlint(
    oxlintPath,
    ['--config', configPath, '--debug=files', ...targets],
    cwd,
    false
  );
  const files = parseDiscoveredFiles(discovery.stdout);
  if (discovery.code !== 0 || files.length === 0) {
    writeOut('::error::oxlint file discovery failed\n');
    if (discovery.error) writeOut(`${discovery.error}\n`);
    writeOut(discovery.stderr);
    return { status: 1, exitCode: 1, procs: 0, threads: 0, files, chunks: [] };
  }
  const procs = procsForCpus(cpus);
  const threads = threadsForCpus(cpus, procs);
  const chunks = splitFilesRoundRobin(files, procs);
  const runs = await Promise.all(
    chunks.map(async (chunkFiles, index) => {
      if (chunkFiles.length === 0) {
        return { index, files: chunkFiles, code: 0, output: '' };
      }
      const result = await runOxlint(
        oxlintPath,
        ['--config', configPath, `--threads=${threads}`, ...chunkFiles],
        cwd,
        true
      );
      return {
        index,
        files: chunkFiles,
        code: result.code,
        output: result.output,
        error: result.error,
      };
    })
  );
  let status = 0;
  for (const run of runs) {
    if (run.code !== 0) status = 1;
    if (run.output.length > 0) {
      writeOut(`::group::oxlint chunk ${run.index}\n`);
      writeOut(run.output);
      if (!run.output.endsWith('\n')) writeOut('\n');
      writeOut('::endgroup::\n');
    } else if (run.code !== 0) {
      const reason = run.error ? run.error : run.code ? `exit code ${run.code}` : 'terminated';
      writeOut(`::error::oxlint chunk ${run.index} failed: ${reason}\n`);
    }
  }
  return {
    status,
    exitCode: status === 0 ? 0 : 1,
    procs,
    threads,
    files,
    chunks: runs,
  };
}

function parseCliArgs(argv) {
  let configPath = null;
  const targets = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--config') {
      configPath = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else {
      targets.push(arg);
    }
  }
  if (!configPath || targets.length === 0) {
    throw new Error('usage: kwf-oxlint-parallel.mjs --config <path> <target>...');
  }
  return { configPath, targets };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = await runOxlintParallel(options);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stdout.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
