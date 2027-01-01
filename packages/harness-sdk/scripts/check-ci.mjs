#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Phase 1 tasks only read `src/`, `e2e/`, and write `dist/` (build). They run
 * concurrently, bounded so a 4-vCPU CI slot does not thrash.
 *
 * Phase 2 tasks read `dist/` (check:platform, check:package) or regenerate the
 * migrations in place (check:migrations), so they wait until phase 1 is done.
 * Neither of the two `dist/` readers touches the migration files, so all three
 * can run together.
 */
export const PHASES = [
  ['typecheck', 'typecheck:e2e', 'lint', 'check:boundaries', 'test', 'build'],
  ['check:platform', 'check:package', 'check:migrations'],
];

export const defaultParallelism = () => Math.min(4, Math.max(2, availableParallelism()));

const terminate = child => {
  try {
    if (process.platform !== 'win32' && typeof child.pid === 'number') {
      process.kill(-child.pid, 'SIGTERM');
      return;
    }
  } catch {
    /* fall back to the child itself */
  }
  child.kill?.('SIGTERM');
};

export async function runPhase(scripts, options) {
  const {
    root,
    spawnProcess = spawn,
    concurrency = defaultParallelism(),
    onResult = () => {},
  } = options;
  const running = new Map();
  let next = 0;
  let stopped = false;
  let failed;
  const results = [];

  const runOne = script =>
    new Promise(resolve => {
      const child = spawnProcess('pnpm', [script], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      running.set(script, child);
      let output = '';
      let settled = false;
      const settle = result => {
        if (settled) {
          return;
        }
        settled = true;
        running.delete(script);
        resolve(result);
      };
      child.stdout?.on('data', chunk => {
        output += chunk;
      });
      child.stderr?.on('data', chunk => {
        output += chunk;
      });
      child.on('error', error => {
        settle({
          script,
          ok: false,
          code: null,
          signal: null,
          output: `${output}${String(error)}\n`,
        });
      });
      child.on('close', (code, signal) => {
        settle({ script, ok: code === 0, code, signal, output });
      });
    });

  const worker = async () => {
    while (!stopped && next < scripts.length) {
      const script = scripts[next];
      next += 1;
      const result = await runOne(script);
      results.push(result);
      onResult(result);
      if (!result.ok && failed === undefined) {
        failed = result;
        stopped = true;
        for (const child of running.values()) {
          terminate(child);
        }
      }
    }
  };

  const workers = Math.max(1, Math.min(concurrency, scripts.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));

  return { ok: failed === undefined, results, failed };
}

export async function runCheckCi(options = {}) {
  const {
    root = join(import.meta.dirname, '..'),
    parallelism = defaultParallelism(),
    phases = PHASES,
    spawnProcess = spawn,
    write = text => process.stdout.write(text),
  } = options;

  for (const phase of phases) {
    write(`\n${phase.join(', ')}\n`);
    const result = await runPhase(phase, {
      root,
      spawnProcess,
      concurrency: parallelism,
      onResult: task => {
        const status = task.ok
          ? 'passed'
          : `failed (${task.code !== null ? `exit ${String(task.code)}` : `signal ${String(task.signal)}`})`;
        write(`\n--- ${task.script}: ${status} ---\n`);
        if (task.output !== '') {
          write(task.output.endsWith('\n') ? task.output : `${task.output}\n`);
        }
      },
    });
    if (!result.ok) {
      return { ok: false, failed: result.failed };
    }
  }
  return { ok: true };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runCheckCi();
  process.exit(result.ok ? 0 : 1);
}
