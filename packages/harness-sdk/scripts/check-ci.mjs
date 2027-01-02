#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { availableParallelism, constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Phase 1 tasks only read `src/`, `e2e/`, and write `dist/` (build). They run
 * concurrently, bounded so a 12-vCPU CI slot runs the whole phase in one wave.
 *
 * Phase 2 tasks read `dist/` (check:platform, check:package), so they wait
 * until phase 1 is done.
 *
 * Phase 3 regenerates the migrations in place and asks git whether anything
 * moved, so it runs alone after phase 2: a phase 1/2 failure must never kill
 * it while it rewrites `src/plugins/store/migrations.ts`.
 */
export const PHASES = [
  ['typecheck', 'typecheck:e2e', 'lint', 'check:boundaries', 'test', 'test:ci-runner', 'build'],
  ['check:platform', 'check:package'],
  ['check:migrations'],
];

const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

export const defaultParallelism = () => Math.min(7, Math.max(2, availableParallelism()));

export const exitCodeForSignal = signal => 128 + (osConstants.signals[signal] ?? 0);

export const createRunState = ({
  graceMs = 2000,
  kill = (pid, signal) => process.kill(pid, signal),
  platform = process.platform,
  spawnTaskkill = spawn,
} = {}) => {
  const active = new Set();
  const killTimers = new Map();
  let reason = null;

  const killChild = (child, signal) => {
    if (platform === 'win32') {
      if (typeof child.pid !== 'number') {
        child.kill?.(signal);
        return;
      }
      let fellBack = false;
      const fallBack = () => {
        if (fellBack) {
          return;
        }
        fellBack = true;
        child.kill?.(signal);
      };
      let taskkill;
      try {
        taskkill = spawnTaskkill('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
        });
      } catch {
        fallBack();
        return;
      }
      const fallBackOnFailure = code => {
        if (code !== 0) {
          fallBack();
        }
      };
      taskkill.on?.('error', fallBack);
      taskkill.on?.('exit', fallBackOnFailure);
      taskkill.on?.('close', fallBackOnFailure);
      return;
    }
    try {
      if (typeof child.pid === 'number') {
        kill(-child.pid, signal);
        return;
      }
    } catch {
      /* fall back to the child itself */
    }
    child.kill?.(signal);
  };

  const terminateChild = (child, signal) => {
    if (!active.has(child)) {
      return;
    }
    killChild(child, signal);
    if (signal === 'SIGKILL' || killTimers.has(child)) {
      return;
    }
    const timer = setTimeout(() => {
      killTimers.delete(child);
      if (active.has(child)) {
        killChild(child, 'SIGKILL');
      }
    }, graceMs);
    timer.unref?.();
    killTimers.set(child, timer);
  };

  return {
    register: child => {
      active.add(child);
    },
    unregister: child => {
      active.delete(child);
      const timer = killTimers.get(child);
      if (timer !== undefined) {
        clearTimeout(timer);
        killTimers.delete(child);
      }
    },
    abort: why => {
      if (reason === null) {
        reason = why;
      }
      for (const child of active) {
        terminateChild(child, 'SIGTERM');
      }
    },
    get aborted() {
      return reason !== null;
    },
    get reason() {
      return reason;
    },
  };
};

export async function runPhase(scripts, options) {
  const {
    root,
    spawnProcess = spawn,
    concurrency = defaultParallelism(),
    onResult = () => {},
    state = createRunState(),
    platform = process.platform,
  } = options;
  const running = new Map();
  let next = 0;
  let failed;
  const results = [];

  const runOne = script =>
    new Promise(resolve => {
      /* Node 24 refuses to spawn `.cmd` shims without a shell (EINVAL), so
         Windows runs the fixed script names through cmd.exe. */
      const command = platform === 'win32' ? 'cmd.exe' : 'pnpm';
      const args = platform === 'win32' ? ['/d', '/s', '/c', `pnpm ${script}`] : [script];
      const child = spawnProcess(command, args, {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
      });
      running.set(script, child);
      state.register(child);
      const chunks = [];
      const output = () => Buffer.concat(chunks).toString('utf8');
      let settled = false;
      const settle = result => {
        if (settled) {
          return;
        }
        settled = true;
        running.delete(script);
        state.unregister(child);
        resolve(result);
      };
      const record = chunk => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      };
      child.stdout?.on('data', record);
      child.stderr?.on('data', record);
      child.on('error', error => {
        const message = error instanceof Error ? error.message : String(error);
        settle({
          script,
          ok: false,
          code: null,
          signal: null,
          error: message,
          output: `${output()}${message}\n`,
        });
      });
      child.on('close', (code, signal) => {
        settle({ script, ok: code === 0, code, signal, output: output() });
      });
    });

  const worker = async () => {
    while (!state.aborted && next < scripts.length) {
      const script = scripts[next];
      next += 1;
      const result = await runOne(script);
      results.push(result);
      onResult(result);
      if (!result.ok && failed === undefined) {
        failed = result;
        state.abort({ kind: 'failure', script: result.script });
      }
    }
  };

  const workers = Math.max(1, Math.min(concurrency, scripts.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));

  return { ok: failed === undefined && !state.aborted, results, failed };
}

export async function runCheckCi(options = {}) {
  const {
    root = join(import.meta.dirname, '..'),
    parallelism = defaultParallelism(),
    phases = PHASES,
    spawnProcess = spawn,
    write = text => process.stdout.write(text),
    signalSource = process,
    graceMs = 2000,
    kill = (pid, signal) => process.kill(pid, signal),
    platform = process.platform,
    spawnTaskkill = spawn,
  } = options;
  const state = createRunState({ graceMs, kill, platform, spawnTaskkill });
  const listeners = HANDLED_SIGNALS.map(signal => {
    const listener = () => state.abort({ kind: 'signal', signal });
    signalSource.on(signal, listener);
    return [signal, listener];
  });
  const removeListeners = () => {
    for (const [signal, listener] of listeners) {
      signalSource.off(signal, listener);
    }
  };

  try {
    for (const phase of phases) {
      if (state.reason?.kind === 'signal') {
        return { ok: false, signal: state.reason.signal };
      }
      if (state.aborted) {
        return { ok: false, failed: state.reason };
      }
      write(`\n${phase.join(', ')}\n`);
      const result = await runPhase(phase, {
        root,
        spawnProcess,
        concurrency: parallelism,
        state,
        platform,
        onResult: task => {
          const status = task.ok
            ? 'passed'
            : task.error !== undefined
              ? `failed (${task.error})`
              : `failed (${task.code !== null ? `exit ${String(task.code)}` : `signal ${String(task.signal)}`})`;
          write(`\n--- ${task.script}: ${status} ---\n`);
          if (task.output !== '') {
            write(task.output.endsWith('\n') ? task.output : `${task.output}\n`);
          }
        },
      });
      if (state.reason?.kind === 'signal') {
        return { ok: false, signal: state.reason.signal };
      }
      if (!result.ok) {
        return { ok: false, failed: result.failed ?? state.reason };
      }
    }
    return { ok: true };
  } finally {
    removeListeners();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runCheckCi();
  if (result.signal !== undefined) {
    process.exitCode = exitCodeForSignal(result.signal);
  } else if (!result.ok) {
    process.exitCode = 1;
  }
}
