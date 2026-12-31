#!/usr/bin/env node
// Parallel oxlint runner for mobile-lint, mirroring the file discovery,
// round-robin split, thread count and merged logging in
// .github/workflows/kilo-app-ci.yml.
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function streamFileTo(path, writeOut) {
  const fd = openSync(path, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let last = '';
  try {
    while (true) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes <= 0) break;
      const text = decoder.write(buffer.subarray(0, bytes));
      if (text.length > 0) {
        writeOut(text);
        last = text[text.length - 1];
      }
    }
    const tail = decoder.end();
    if (tail.length > 0) {
      writeOut(tail);
      last = tail[tail.length - 1];
    }
  } finally {
    closeSync(fd);
  }
  return last;
}

function runOxlintToFiles(oxlintPath, args, cwd, stdoutPath, stderrPath) {
  return new Promise(resolveRun => {
    let settled = false;
    const descriptors = [];
    const finish = result => {
      if (settled) return;
      settled = true;
      for (const fd of descriptors) {
        try {
          closeSync(fd);
        } catch {
          // The descriptor may already be closed after a synchronous spawn error.
        }
      }
      resolveRun(result);
    };
    let child;
    try {
      const stdoutFd = openSync(stdoutPath, 'w');
      descriptors.push(stdoutFd);
      const stderrFd = stdoutPath === stderrPath ? stdoutFd : openSync(stderrPath, 'w');
      if (stderrFd !== stdoutFd) descriptors.push(stderrFd);
      child = spawn(oxlintPath, args, { cwd, stdio: ['ignore', stdoutFd, stderrFd] });
    } catch (error) {
      finish({ code: 1, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.on('error', error => {
      finish({ code: 1, error: error instanceof Error ? error.message : String(error) });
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
  const tempDir = mkdtempSync(join(tmpdir(), 'kwf-oxlint-'));
  try {
    const filesPath = join(tempDir, 'files');
    const discoverErrPath = join(tempDir, 'discover.err');
    const discovery = await runOxlintToFiles(
      oxlintPath,
      ['--config', configPath, '--debug=files', ...targets],
      cwd,
      filesPath,
      discoverErrPath
    );
    const files = existsSync(filesPath)
      ? parseDiscoveredFiles(readFileSync(filesPath, 'utf8'))
      : [];
    if (discovery.code !== 0 || files.length === 0) {
      writeOut('::error::oxlint file discovery failed\n');
      if (discovery.error) writeOut(`${discovery.error}\n`);
      if (fileSize(discoverErrPath) > 0) streamFileTo(discoverErrPath, writeOut);
      return { status: 1, exitCode: 1, procs: 0, threads: 0, files, chunks: [] };
    }
    const procs = procsForCpus(cpus);
    const threads = threadsForCpus(cpus, procs);
    const chunks = splitFilesRoundRobin(files, procs);
    const runs = await Promise.all(
      chunks.map(async (chunkFiles, index) => {
        const logPath = join(tempDir, `lint-${index}.log`);
        if (chunkFiles.length === 0) {
          return { index, files: chunkFiles, code: 0, signal: null, logPath, spawned: false };
        }
        const result = await runOxlintToFiles(
          oxlintPath,
          ['--config', configPath, `--threads=${threads}`, ...chunkFiles],
          cwd,
          logPath,
          logPath
        );
        return {
          index,
          files: chunkFiles,
          code: result.code,
          signal: result.signal ?? null,
          error: result.error,
          logPath,
          spawned: true,
        };
      })
    );
    let status = 0;
    for (const run of runs) {
      if (run.code !== 0 || run.signal) status = 1;
      const hasLog = run.spawned && fileSize(run.logPath) > 0;
      if (hasLog) {
        writeOut(`::group::oxlint chunk ${run.index}\n`);
        const last = streamFileTo(run.logPath, writeOut);
        if (last !== '' && last !== '\n') writeOut('\n');
        writeOut('::endgroup::\n');
      }
      if (run.signal || (run.code !== 0 && !hasLog)) {
        const reason = run.error
          ? run.error
          : run.signal
            ? `signal ${run.signal}`
            : run.code
              ? `exit code ${run.code}`
              : 'terminated';
        writeOut(`::error::oxlint chunk ${run.index} failed: ${reason}\n`);
      }
    }
    return {
      status,
      exitCode: status === 0 ? 0 : 1,
      procs,
      threads,
      files,
      chunks: runs.map(({ index, files: chunkFiles, code, signal, error, spawned }) => ({
        index,
        files: chunkFiles,
        code,
        signal,
        error,
        spawned,
      })),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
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
