#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { availableParallelism, constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Dependency-aware check plan. Task order is the launch priority: the longest
 * root tasks come first, so `build` and `test` start in the first wave with
 * the short checks filling the remaining slots.
 *
 * `check:platform` and `check:package` read `dist/`, so they depend on
 * `build` alone and start as soon as it lands, even while `test` is running.
 *
 * `check:migrations` regenerates the migrations in place and asks git whether
 * anything moved, so it depends on every other task: nothing else may read
 * `src/plugins/store/migrations.ts` concurrently with the rewrite, and a
 * failing sibling's SIGTERM must never land mid-rewrite.
 */
export const CHECK_CI_TASKS = Object.freeze([
  { name: 'build', dependsOn: [] },
  { name: 'test', dependsOn: [] },
  { name: 'typecheck', dependsOn: [] },
  { name: 'typecheck:e2e', dependsOn: [] },
  { name: 'lint', dependsOn: [] },
  { name: 'check:boundaries', dependsOn: [] },
  { name: 'check:platform', dependsOn: ['build'] },
  { name: 'check:package', dependsOn: ['build'] },
  {
    name: 'check:migrations',
    dependsOn: [
      'build',
      'test',
      'typecheck',
      'typecheck:e2e',
      'lint',
      'check:boundaries',
      'test:ci-runner',
      'check:platform',
      'check:package',
    ],
  },
  { name: 'test:ci-runner', dependsOn: [] },
]);

const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

export const defaultParallelism = () => {
  const override = Number.parseInt(process.env.CHECK_CI_CONCURRENCY ?? '', 10);
  if (Number.isInteger(override) && override > 0) return override;
  return Math.min(6, Math.max(2, availableParallelism()));
};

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

const taskRunner =
  ({ root, spawnProcess, state, platform }) =>
  script =>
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
      state.register(child);
      const chunks = [];
      const output = () => Buffer.concat(chunks).toString('utf8');
      let settled = false;
      const settle = result => {
        if (settled) {
          return;
        }
        settled = true;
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

export async function runCheckCi(options = {}) {
  const {
    root = join(import.meta.dirname, '..'),
    parallelism = defaultParallelism(),
    tasks = CHECK_CI_TASKS,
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
    const plan = tasks.map(task => ({
      name: task.name,
      dependsOn: [...(task.dependsOn ?? [])],
    }));
    const order = new Map(plan.map((task, index) => [task.name, index]));
    const dependents = new Map(plan.map(task => [task.name, []]));
    for (const task of plan) {
      if (order.size !== plan.length) {
        throw new Error(`duplicate check task in plan: ${task.name}`);
      }
      for (const dependency of task.dependsOn) {
        if (!order.has(dependency)) {
          throw new Error(`unknown dependency ${dependency} for check task ${task.name}`);
        }
        dependents.get(dependency).push(task.name);
      }
    }
    const completed = new Set();
    const priority = name => (plan[order.get(name)].dependsOn.length === 0 ? 1 : 0);
    const byPriority = (a, b) => priority(a) - priority(b) || order.get(a) - order.get(b);
    const ready = plan
      .filter(task => task.dependsOn.length === 0)
      .map(task => task.name)
      .sort(byPriority);
    const running = new Map();
    let failed;
    let settleAll;
    const drained = new Promise(resolve => {
      settleAll = resolve;
    });
    const onResult = task => {
      const status = task.ok
        ? 'passed'
        : task.error !== undefined
          ? `failed (${task.error})`
          : `failed (${task.code !== null ? `exit ${String(task.code)}` : `signal ${String(task.signal)}`})`;
      write(`\n--- ${task.script}: ${status} ---\n`);
      if (task.output !== '') {
        write(task.output.endsWith('\n') ? task.output : `${task.output}\n`);
      }
    };
    const spawnTask = taskRunner({ root, spawnProcess, state, platform });

    const pump = () => {
      while (!state.aborted && running.size < parallelism && ready.length > 0) {
        const name = ready.shift();
        const promise = spawnTask(name);
        running.set(name, promise);
        promise.then(result => {
          running.delete(name);
          onResult(result);
          if (!result.ok) {
            if (failed === undefined) {
              failed = result;
              state.abort({ kind: 'failure', script: result.script });
            }
          } else {
            completed.add(name);
            for (const dependent of dependents.get(name)) {
              const task = plan[order.get(dependent)];
              if (task.dependsOn.every(dependency => completed.has(dependency))) {
                ready.push(dependent);
              }
            }
            ready.sort(byPriority);
          }
          pump();
        });
      }
      if (running.size === 0) {
        settleAll();
      }
    };
    pump();
    await drained;

    if (state.reason?.kind === 'signal') {
      return { ok: false, signal: state.reason.signal };
    }
    if (state.aborted || failed !== undefined) {
      return { ok: false, failed: failed ?? state.reason };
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
