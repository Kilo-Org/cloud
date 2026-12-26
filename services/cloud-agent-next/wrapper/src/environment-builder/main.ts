import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import {
  ENVIRONMENT_BUILD_LOG_PATH,
  type EnvironmentBuildResult,
} from '../../../src/shared/environment-build-protocol.js';
import { SETUP_COMMAND_INACTIVITY_TIMEOUT_MS } from '../../../src/shared/setup-script.js';
import { createRepositoryPreparation } from '../control-plane/repository-preparation.js';
import { createOwnedProcessScope } from '../control/owned-processes.js';
import { writeWorkspaceStamp } from '../control-plane/workspace-stamp.js';
import { git, type ProcessSpawn } from '../utils.js';
import { runSetupScript } from '../setup-script.js';
import { BuilderRefusedError, createBuilderClient } from './client.js';
import {
  removeBuildCredentials,
  stopOtherProcesses,
  stopOwnedProcesses,
  type CleanupInput,
} from './cleanup.js';
import { createBuildReporter } from './reporter.js';
import { runEnvironmentBuild } from './run.js';
import { takeRunner } from './runner-file.js';
import { installInterceptTrustIfEnabled } from '../control/cert.js';

/**
 * Environment builder entry point: the main process of a dedicated builder
 * container. It runs no Kilo and holds no session state. After it reports its
 * result it stays alive and idle, so the coordinator can snapshot the running
 * container and then stop it.
 */

const REPORT_INTERVAL_MS = 2_000;

const logPath = ENVIRONMENT_BUILD_LOG_PATH;

/** Cap on buffered diagnostic log bytes so a stalled disk cannot grow memory without bound. */
export const MAX_PENDING_LOG_BYTES = 64 * 1024;

export type EnvironmentBuildLogger = {
  log: (message: string) => void;
  flush: () => Promise<void>;
};

export type EnvironmentBuildLoggerOptions = {
  appendFile?: (path: string, data: string) => Promise<void>;
};

/**
 * Async, coalescing diagnostic logger. Burst log calls in the same tick share
 * one appendFile so per-chunk setup output never blocks the event loop.
 */
export function createEnvironmentBuildLogger(
  path: string,
  options: EnvironmentBuildLoggerOptions = {}
): EnvironmentBuildLogger {
  const appendFile =
    options.appendFile ?? ((file: string, data: string) => fs.appendFile(file, data));
  let lines: string[] = [];
  let head = 0;
  let pendingBytes = 0;
  let flushScheduled = false;
  let draining: Promise<void> | undefined;

  const takePending = (): string => {
    const data = lines.slice(head).join('');
    lines = [];
    head = 0;
    pendingBytes = 0;
    return data;
  };

  const drain = async (): Promise<void> => {
    while (lines.length > head) {
      const data = takePending();
      try {
        await appendFile(path, data);
      } catch {
        // Diagnostics only.
      }
    }
  };

  const kick = (): void => {
    if (draining !== undefined || lines.length === head) return;
    draining = drain().finally(() => {
      draining = undefined;
      if (lines.length > head) kick();
    });
  };

  const scheduleFlush = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      kick();
    });
  };

  return {
    log(message: string): void {
      const line = `${new Date().toISOString()} ${message}\n`;
      const lineBytes = Buffer.byteLength(line);
      if (lineBytes > MAX_PENDING_LOG_BYTES) return;
      lines.push(line);
      pendingBytes += lineBytes;
      while (pendingBytes > MAX_PENDING_LOG_BYTES && head < lines.length) {
        const evicted = lines[head];
        if (evicted === undefined) break;
        pendingBytes -= Buffer.byteLength(evicted);
        lines[head] = '';
        head += 1;
      }
      if (head === lines.length) {
        lines = [];
        head = 0;
        pendingBytes = 0;
      } else if (head > 1024 && head * 2 >= lines.length) {
        lines = lines.slice(head);
        head = 0;
      }
      scheduleFlush();
    },
    async flush(): Promise<void> {
      for (;;) {
        kick();
        if (draining === undefined) return;
        await draining;
      }
    },
  };
}

/**
 * Flushes buffered diagnostics before shared cleanup truncates the wrapper log,
 * so buffered pre-cleanup lines cannot land in the snapshot after truncation.
 */
export function createEnvironmentBuildCleanup(
  logger: Pick<EnvironmentBuildLogger, 'flush'>,
  cleanup: (input: CleanupInput) => Promise<string | null> = removeBuildCredentials
): (input: CleanupInput) => Promise<string | null> {
  return async input => {
    if (input.includeSharedCleanup !== false) await logger.flush();
    return cleanup(input);
  };
}

const logger = createEnvironmentBuildLogger(logPath);

function log(message: string): void {
  logger.log(message);
}

async function idle(): Promise<never> {
  await logger.flush();
  return idleUntilStopped();
}

function idleUntilStopped(): Promise<never> {
  // An unresolved promise alone does not keep the process alive.
  setInterval(() => undefined, 1 << 30);
  return new Promise<never>(() => undefined);
}

async function main(): Promise<void> {
  await installInterceptTrustIfEnabled(log);
  const runner = await takeRunner();
  if (runner === null) {
    log('environment builder received no endpoint or credential');
    return idle();
  }
  const client = createBuilderClient({ baseUrl: runner.url, credential: runner.credential });
  const inherited = { ...process.env };

  let input;
  try {
    input = await client.input();
  } catch (error) {
    log(
      `environment builder input unavailable: ${error instanceof Error ? error.message : 'unknown'}`
    );
    if (!(error instanceof BuilderRefusedError)) {
      await client
        .result({ outcome: 'failed', step: 'clone', reason: 'input_unavailable' })
        .catch(() => undefined);
    }
    return idle();
  }

  const ownedScope = process.pid === 1 ? undefined : createOwnedProcessScope();
  if (
    ownedScope !== undefined &&
    !(await ownedScope.captureSpawnBaseline()) &&
    !(await ownedScope.captureSpawnBaseline())
  ) {
    ownedScope.dispose();
    log('environment builder process baseline unavailable; setup was not started');
    await client
      .result({
        outcome: 'failed',
        step: 'cleanup',
        reason: 'cleanup_failed',
        detail: 'Setup process baseline is unavailable. No build commands were started.',
      })
      .catch(() => undefined);
    return idle();
  }

  const { deadlineAt } = input;
  const controller = new AbortController();
  const deadline = setTimeout(
    () => controller.abort(new Error('build deadline')),
    Math.max(0, deadlineAt - Date.now())
  );
  const reporter = createBuildReporter({
    client,
    intervalMs: REPORT_INTERVAL_MS,
    onCancel: () => controller.abort(new Error('build canceled')),
    log,
  });
  reporter.start();
  const repository = createRepositoryPreparation({
    runGit: (args, options) => git(args, options),
    runSetup: (command, directory, env, onOutput, signal) =>
      runSetupScript(command, {
        cwd: directory,
        env,
        inheritEnv: false,
        ...(signal ? { signal } : {}),
        inactivityTimeoutMs: SETUP_COMMAND_INACTIVITY_TIMEOUT_MS,
        // A build installs and warms what sessions later reuse, so a setup
        // command may use the rest of the build deadline.
        hardTimeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(onOutput ? { onOutput } : {}),
      }),
    sleep: (ms, signal) =>
      new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      }),
    mkdir: directory => fs.mkdir(directory, { recursive: true }).then(() => undefined),
    hasGit: directory =>
      fs.access(`${directory}/.git/HEAD`).then(
        () => true,
        () => false
      ),
    log,
  });

  let result: EnvironmentBuildResult;
  let ownedStopped = false;
  const outsideScope: ProcessSpawn = (command, args, options) => spawn(command, args, options);
  const runGit = (args: string[], options?: Parameters<typeof git>[1]) =>
    git(args, ownedStopped ? { ...options, spawn: outsideScope } : options);
  const run = () =>
    runEnvironmentBuild({
      input,
      reporter,
      repository,
      runGit,
      retireScm: input.retireScm ? () => client.retireScm(controller.signal) : undefined,
      stopProcesses: async () => {
        if (ownedScope === undefined) {
          await stopOtherProcesses();
          return;
        }
        await stopOwnedProcesses(ownedScope);
        // Cleanup's short Git reads must not re-enter the sealed scope.
        ownedStopped = true;
      },
      cleanup: createEnvironmentBuildCleanup(logger),
      writeStamp: (directory, stamp) => writeWorkspaceStamp(directory, true, stamp),
      signal: controller.signal,
      inherited,
      logPath,
    });
  try {
    result = await (ownedScope === undefined ? run() : ownedScope.run(run));
  } finally {
    clearTimeout(deadline);
  }
  log(`environment builder finished outcome=${result.outcome}`);
  reporter.stop();
  await reporter.flush();
  try {
    await client.result(result);
  } catch (error) {
    log(
      `environment builder result not delivered: ${error instanceof Error ? error.message : 'unknown'}`
    );
  }
  return idle();
}

if (import.meta.main) {
  void main().catch(error => {
    log(`environment builder failed: ${error instanceof Error ? error.message : 'unknown'}`);
    return idle();
  });
}
