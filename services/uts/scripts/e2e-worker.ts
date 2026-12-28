/** Shared Worker process lifecycle helpers for the UTS end-to-end scripts. */
import { type ChildProcess, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type SpawnGuard = {
  promise: Promise<never>;
  fail: (error: Error) => void;
};

/** Rejects pending readiness waits when a Worker process cannot be spawned. */
export function createSpawnGuard(): SpawnGuard {
  const { promise, reject } = Promise.withResolvers<never>();
  promise.catch(() => undefined);
  return { promise, fail: reject };
}

export type StartWorkerOptions = {
  label: string;
  cwd: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  workDir: string;
  logFile: string;
  lines: string[];
  guard: SpawnGuard;
};

/** Starts one detached `wrangler dev` and appends its output to `lines` and `logFile`. */
export function startWorker({
  label,
  cwd,
  args,
  env = {},
  workDir,
  logFile,
  lines,
  guard,
}: StartWorkerOptions): ChildProcess {
  const file = createWriteStream(logFile, { flags: 'a' });
  const child = spawn('./node_modules/.bin/wrangler', [...args], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      WRANGLER_REGISTRY_PATH: join(workDir, 'registry'),
      XDG_CONFIG_HOME: join(workDir, 'xdg'),
      WRANGLER_SEND_METRICS: 'false',
      ...env,
    },
  });
  const collect = (chunk: Buffer) => {
    lines.push(chunk.toString());
    file.write(chunk);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  child.once('exit', () => file.end());
  child.once('error', error => guard.fail(new Error(`${label} did not start: ${error.message}`)));
  return child;
}

export function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const onExit = () => {
    clearTimeout(timer);
    resolve(true);
  };
  const timer = setTimeout(() => {
    child.off('exit', onExit);
    resolve(false);
  }, ms);
  child.once('exit', onExit);
  return promise;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Stops a detached Worker's process group, escalating to SIGKILL after `graceMs`. */
export async function stopWorker(child: ChildProcess | undefined, graceMs: number): Promise<void> {
  if (child?.pid === undefined) return;
  if (child.exitCode === null && child.signalCode === null) signalGroup(child.pid, 'SIGTERM');
  if (!(await waitForExit(child, graceMs))) {
    signalGroup(child.pid, 'SIGKILL');
    await waitForExit(child, 5000);
  }
}

/** Polls `url` until any HTTP response arrives, racing the spawn-failure guard. */
export async function waitForHttp(
  url: string,
  timeoutMessage: string,
  guard: SpawnGuard
): Promise<void> {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const answered = await fetch(url).then(
      () => true,
      () => false
    );
    if (answered) return;
    await Promise.race([sleep(1000), guard.promise]);
  }
  throw new Error(timeoutMessage);
}
