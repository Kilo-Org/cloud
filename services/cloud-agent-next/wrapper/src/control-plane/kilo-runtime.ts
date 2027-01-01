import {
  runtimeHarness,
  prepareKilo2RuntimeEnvironment,
  probeKilo2Health,
} from './runtime-harness.js';
import {
  GH_STACK_EXTENSION_NAME,
  GH_STACK_EXTENSIONS_ROOT,
} from '../../../src/shared/runtime-distribution.js';
import { GITHUB_REVIEW_TARGET_ENV } from '../../../src/shared/github-review-target.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createKiloClient as createKiloEventClient } from '@kilocode/sdk/v2/client';
import type {
  ControlDiagnosticReporter,
  KiloRestartFaultReason,
} from '../../../src/shared/control-diagnostics.js';
import type { ControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import { RUNTIME_CREDENTIAL_PROXY_AUDIENCE } from '../../../src/shared/runtime-credential-proxy-handle.js';
import type { ControlPlaneSessionCredentialsPayload } from '../../../src/shared/control-plane-protocol.js';
import { WORKSPACE_MCP_SERVER_NAME } from '../control/worktree-runtime.js';
import type { Harness } from './harness.js';
import type { HarnessActivityEvent } from './harness-activity.js';
import { createOwnedProcessScope, type OwnedProcessScope } from '../control/owned-processes.js';
import {
  admitControlWorkload,
  type ControlWorkload,
  type WorkloadSnapshot,
} from '../control/workload-cgroup.js';
import {
  type KiloEventFeed,
  type KiloEventFeedSource,
  type KiloFeedEvent,
} from './kilo-event-feed.js';
import { logToFile, withTimeoutAndAbort } from '../utils.js';
import { createSecretRedactor } from '../redact-output.js';
import {
  createKiloMemoryHold,
  workloadMemorySampler,
  type KiloMemorySample,
} from './kilo-memory-hold.js';
import { assertReplaySandboxBoundary } from './replay-sandbox.js';

import {
  createRuntimeActivity,
  type RuntimeActivity,
  type ActivityFault,
} from './runtime-activity.js';
import type { readSessionSnapshot } from './session-snapshot.js';
import type { ExecutionIdentity, ExecutionFailure, ExecutionRetry } from './session-supervisor.js';
import { writeCloudAgentRulesFile } from '../cloud-agent-rules-file.js';
import {
  closePinnedDescriptor,
  ensureTrustedChildDirectory,
  ensureTrustedSymlinkAt,
  pinTrustedHome,
  writeTrustedFileAt,
  type TrustedOwner,
} from './sandbox-files.js';
import {
  ensureWorkloadHome,
  handOverWorkspace,
  separatesFromWrapper,
  type WorkloadIdentity,
} from './workload-identity.js';
import type { AgentSandboxProvider } from '../../../src/shared/sandbox-provider.js';
import {
  createKiloServerCredential,
  kiloClientConfig,
  omitKiloServerAuthEnv,
  prepareKiloServerSpawnEnv,
  type KiloServer,
} from '../kilo-server-auth.js';

const PIDFILE_SUFFIX = '.pid.json';
const KILO_STARTUP_OUTPUT_LIMIT = 65_536;
/** Bound waiting for buffered startup stderr to drain after the process exits. */
const KILO_STDERR_FLUSH_MS = 250;
/** Stop a replaced runtime within this bound; the wrapper's own cleanup budget. */
const KILO_STOP_TIMEOUT_MS = 30_000;
/** Watchdog granularity: six checks per silence window detects the 30 s rule promptly. */
const SILENCE_CHECKS_PER_WINDOW = 6;
/**
 * Fraction of the silence window a reconnected stream gets to deliver a real
 * event: 12 s at the 30 s rule, past Kilo's first heartbeat (10 s after connect).
 * The first watchdog check after it (15 s) replaces a stream that stayed silent,
 * so the six reconnects still fit in the reconnect window.
 */
const RECONNECT_PROOF_FRACTION = 0.4;
/** The `/global/event` handshake frame (see `turn.ts` synthetic events). */
const KILO_CONNECTED_EVENT = 'server.connected';
/** Bound on one control-plane Kilo request (legacy `KILO_CONTROL_REQUEST_TIMEOUT_MS`). */
const KILO_CONTROL_REQUEST_TIMEOUT_MS = 10_000;

export type KiloPidfile = { pid: number; startTime: string };

export function parseKiloPidfile(text: string): KiloPidfile | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { pid, startTime } = record;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (typeof startTime !== 'string' || !/^\d+$/.test(startTime)) return undefined;
  return { pid, startTime };
}

export function kiloPidfilePath(directory: string, pid: number): string {
  return path.join(directory, `${pid}${PIDFILE_SUFFIX}`);
}

/** Spec §7 "Crash resistance": the stable pidfile directory across wrapper restarts. */
export function defaultKiloPidfileDirectory(env: Record<string, string | undefined> = process.env) {
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : os.tmpdir();
  return path.join(home, '.kilo-control', 'pids');
}

function readLinuxProcessStartTime(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/);
    // Field 3 (state) is index 0, so field 22 (starttime) is index 19.
    const startTime = fields[19];
    return startTime !== undefined && /^\d+$/.test(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // The process is already gone.
    }
  }
}

export type StaleKiloPidfileDeps = {
  directory: string;
  readProcessStartTime?: (pid: number) => string | undefined;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  log?: (message: string) => void;
};

/**
 * Spec §7 "Crash resistance": at startup kill the process groups of stale
 * pidfiles whose PID and process start time still match, then clear the file.
 * A reused PID or an unreadable start time is never kill authority.
 */
export async function cleanupStaleKiloPidfiles(deps: StaleKiloPidfileDeps): Promise<number> {
  const log = deps.log ?? logToFile;
  const readStartTime = deps.readProcessStartTime ?? readLinuxProcessStartTime;
  const kill = deps.killProcessGroup ?? defaultKillProcessGroup;
  let entries: string[];
  try {
    entries = await fsp.readdir(deps.directory);
  } catch {
    return 0;
  }
  let killed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(PIDFILE_SUFFIX)) continue;
    const file = path.join(deps.directory, entry);
    let record: KiloPidfile | undefined;
    try {
      record = parseKiloPidfile(await fsp.readFile(file, 'utf8'));
    } catch {
      record = undefined;
    }
    if (record) {
      const current = readStartTime(record.pid);
      if (current !== undefined && current === record.startTime) {
        kill(record.pid, 'SIGKILL');
        killed += 1;
        log(`control-plane killed stale kilo pid=${record.pid}`);
      }
    }
    await fsp.rm(file, { force: true }).catch(() => undefined);
  }
  return killed;
}

export type KiloRestartReason = KiloRestartFaultReason | 'credentials' | 'catalog';
export type KiloRestartInfo = {
  directory: string;
  reason: KiloRestartReason;
  trigger?: HealthRestartTrigger;
  interruptedExecutions?: ExecutionIdentity[];
  outcomeReason?: string;
};

/**
 * Observation and capacity faults alone do not prove Kilo stopped answering.
 */
export function isUnresponsiveRestart(info: Pick<KiloRestartInfo, 'reason' | 'trigger'>): boolean {
  return (
    info.reason === 'hang' &&
    info.trigger !== 'activity_capacity' &&
    info.trigger !== 'activity_observation'
  );
}

/**
 * The runtime's one lifecycle phase. `running` is healthy, `suspected` has seen
 * silence, `restarting` is replacing Kilo, `unavailable` spent the crash
 * budget, and `stopped` was shut down.
 */
export type KiloRuntimePhase = 'running' | 'suspected' | 'restarting' | 'unavailable' | 'stopped';

export type KiloRuntimeScheduler = {
  now(): number;
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

const defaultScheduler: KiloRuntimeScheduler = {
  now: () => Date.now(),
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

export type KiloProcess = KiloServer & {
  readonly pid: number;
  /** Every `kilo serve` the wrapper starts requires this credential. */
  readonly authorization: string;
  /** Resolves when the process exits, for any reason. */
  readonly exited: Promise<void>;
  stop(deadlineAt: number): Promise<boolean>;
};

/** The TCP port in a `kilo serve` URL, if it has one. */
export function kiloServerPort(server: KiloServer | undefined): number | undefined {
  if (server === undefined) return undefined;
  try {
    const port = Number(new URL(server.url).port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

export type KiloProcessSpawnInput = {
  directory: string;
  env: Record<string, string>;
  /** Env keys whose values are secrets; redacted from startup stderr by value. */
  secretEnvKeys?: readonly string[];
  workload?: ControlWorkload;
  /** Unprivileged OS identity for spawning `kilo serve`; drops wrapper privileges when active. */
  workloadIdentity?: WorkloadIdentity;
  onProcessScope?: (scope: OwnedProcessScope) => void;
  /** Aborts a hung startup; the spawner stops the process before rejecting. */
  signal?: AbortSignal;
};

export type KiloProcessSpawner = (input: KiloProcessSpawnInput) => Promise<KiloProcess>;

type KiloExitWatcher = {
  readonly pid?: number;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'error', listener: () => void): unknown;
};

export function watchKiloProcessExit(watcher: KiloExitWatcher, cleanup: () => void): Promise<void> {
  return new Promise(resolve => {
    const settle = (): void => {
      try {
        cleanup();
      } catch {
        // Cleanup must never keep a dead process from resolving its exit.
      } finally {
        resolve();
      }
    };
    watcher.once('exit', settle);
    watcher.once('error', () => {
      if (watcher.pid === undefined) settle();
    });
  });
}

export function cleanupFailedKiloStartup(
  stop: Promise<boolean>,
  cleanup: () => void
): Promise<void> {
  return stop
    .catch(() => false)
    .then(stopped => {
      if (!stopped) return;
      try {
        cleanup();
      } catch {
        // A failed startup still reports its original error.
      }
    });
}

async function awaitUntilAborted<T>(
  start: () => Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  signal?.throwIfAborted();
  const promise = start();
  if (signal === undefined) return promise;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          try {
            signal.throwIfAborted();
          } catch (error) {
            reject(error);
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

export type KiloProcessSpawnDeps = {
  harness?: ReturnType<typeof runtimeHarness>;
  createScope?: typeof createOwnedProcessScope;
};

export async function defaultSpawnKiloProcess(
  input: KiloProcessSpawnInput,
  deps: KiloProcessSpawnDeps = {}
): Promise<KiloProcess> {
  const backend = deps.harness ?? runtimeHarness();
  const workloadIdentity =
    input.workloadIdentity !== undefined && separatesFromWrapper(input.workloadIdentity)
      ? input.workloadIdentity
      : undefined;
  if (
    workloadIdentity !== undefined &&
    process.getuid?.() === 0 &&
    (!input.env.HOME || input.env.HOME.length === 0)
  ) {
    ensureWorkloadHome(workloadIdentity);
  }
  const baseEnv: Record<string, string> =
    workloadIdentity === undefined
      ? input.env
      : {
          ...input.env,
          HOME:
            input.env.HOME && input.env.HOME.length > 0 ? input.env.HOME : workloadIdentity.home,
          USER: workloadIdentity.user,
          LOGNAME: workloadIdentity.user,
        };
  const env =
    backend.kind === 'kilo2'
      ? await prepareKilo2RuntimeEnvironment(
          baseEnv,
          workloadIdentity === undefined ? undefined : { workload: workloadIdentity }
        )
      : baseEnv;
  input.signal?.throwIfAborted();
  const placement = admitControlWorkload(input.workload);
  const processes = (deps.createScope ?? createOwnedProcessScope)(placement);
  input.onProcessScope?.(processes);
  const credential = createKiloServerCredential(backend.username);
  const preparedEnv = prepareKiloServerSpawnEnv(
    env,
    workloadIdentity === undefined
      ? undefined
      : { owner: { uid: workloadIdentity.uid, gid: workloadIdentity.gid } }
  );
  const postGateEnv: Record<string, string> = {};
  if (preparedEnv.env.BUN_OPTIONS !== undefined) {
    postGateEnv.BUN_OPTIONS = preparedEnv.env.BUN_OPTIONS;
  }
  if (preparedEnv.env.BASH_ENV !== undefined) postGateEnv.BASH_ENV = preparedEnv.env.BASH_ENV;
  if (preparedEnv.env.ENV !== undefined) postGateEnv.ENV = preparedEnv.env.ENV;
  const redact = createSecretRedactor(
    input.env,
    [preparedEnv.env, credential.env],
    input.secretEnvKeys ?? []
  );
  // Own process group via the owned-process scope's detached spawn.
  let proc: ReturnType<typeof processes.spawn>;
  try {
    proc = processes.spawn(backend.cli, ['serve', '--hostname=127.0.0.1', '--port=0'], {
      cwd: input.directory,
      ...(workloadIdentity === undefined
        ? {}
        : { uid: workloadIdentity.uid, gid: workloadIdentity.gid }),
      env: {
        ...preparedEnv.env,
        ...credential.env,
      },
      postGateEnv,
    });
  } catch (error) {
    preparedEnv.cleanup();
    throw error;
  }
  const exited = watchKiloProcessExit(proc, () => preparedEnv.cleanup());
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let output = '';
      let stderr = '';
      let stderrTruncated = false;
      let stderrFinished = false;
      let exitFlushTimer: ReturnType<typeof setTimeout> | undefined;
      let exitFinish: (() => void) | undefined;
      const onAbort = (): void => fail(new Error('Kilo server startup aborted'));
      const onData = (chunk: Buffer): void => {
        output = (output + chunk.toString()).slice(-KILO_STARTUP_OUTPUT_LIMIT);
        const match = backend.ready.exec(output);
        if (match?.[1]) {
          cleanup();
          resolve(match[1]);
        }
      };
      const onStderr = (chunk: Buffer): void => {
        const next = stderr + chunk.toString();
        if (next.length > KILO_STARTUP_OUTPUT_LIMIT) {
          stderrTruncated = true;
          stderr = next.slice(-KILO_STARTUP_OUTPUT_LIMIT);
        } else {
          stderr = next;
        }
      };
      const onStderrFinished = (): void => {
        stderrFinished = true;
      };
      const withStderrTail = (message: string): string => {
        let tail = stderr;
        if (stderrTruncated) {
          const newline = tail.indexOf('\n');
          tail = newline === -1 ? '' : tail.slice(newline + 1);
        }
        const redacted = redact(tail).trim();
        return redacted.length === 0 ? message : `${message}\nKilo server stderr:\n${redacted}`;
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        const failExit = (): void => {
          fail(
            new Error(
              withStderrTail(
                `Kilo server exited before startup (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
              )
            )
          );
        };
        if (stderrFinished) {
          failExit();
          return;
        }
        exitFinish = failExit;
        proc.stderr.once('end', failExit);
        proc.stderr.once('close', failExit);
        exitFlushTimer = setTimeout(failExit, KILO_STDERR_FLUSH_MS);
        exitFlushTimer.unref?.();
      };
      const onError = (error: Error): void => {
        const errorCode = (error as NodeJS.ErrnoException).code;
        const base = error.message.length > 0 ? error.message : 'unknown error';
        const detail =
          typeof errorCode === 'string' && errorCode.length > 0 && !base.includes(errorCode)
            ? `${base} (${errorCode})`
            : base;
        fail(new Error(withStderrTail(`Kilo server failed to start: ${detail}`), { cause: error }));
      };
      const cleanup = (): void => {
        if (exitFlushTimer !== undefined) {
          clearTimeout(exitFlushTimer);
          exitFlushTimer = undefined;
        }
        if (exitFinish !== undefined) {
          proc.stderr.removeListener('end', exitFinish);
          proc.stderr.removeListener('close', exitFinish);
          exitFinish = undefined;
        }
        proc.stderr.removeListener('end', onStderrFinished);
        proc.stderr.removeListener('close', onStderrFinished);
        proc.stdout.removeListener('data', onData);
        proc.stderr.removeListener('data', onStderr);
        proc.stderr.resume();
        proc.removeListener('exit', onExit);
        proc.off('error', onError);
        input.signal?.removeEventListener('abort', onAbort);
      };
      const fail = (error: Error): void => {
        cleanup();
        reject(error);
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onStderr);
      proc.stderr.once('end', onStderrFinished);
      proc.stderr.once('close', onStderrFinished);
      proc.once('exit', onExit);
      proc.on('error', onError);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      if (input.signal?.aborted) onAbort();
    });
    proc.stdout.resume();
    if (proc.pid === undefined) throw new Error('Kilo server has no pid');
    input.signal?.throwIfAborted();
    const port = kiloServerPort({ url });
    if (port !== undefined) {
      await awaitUntilAborted(
        () => processes.recordServerListener?.(port, input.signal) ?? Promise.resolve(),
        input.signal
      );
    }
    input.signal?.throwIfAborted();
    const pid = proc.pid;
    return {
      pid,
      url,
      authorization: credential.authorization,
      exited,
      stop: deadlineAt => processes.stop(deadlineAt),
    };
  } catch (error) {
    void cleanupFailedKiloStartup(processes.stop(Date.now() + KILO_STOP_TIMEOUT_MS), () =>
      preparedEnv.cleanup()
    );
    throw error;
  }
}

export type KiloRuntimeOptions = {
  directory: string;
  env: Record<string, string>;
  /** Env keys whose values are secrets; redacted from startup stderr by value. */
  secretEnvKeys?: readonly string[];
  timers: ControlPlaneTimers;
  workload?: ControlWorkload;
  /** Unprivileged OS identity for spawning `kilo serve` and owning its HOME/worktree. */
  workloadIdentity?: WorkloadIdentity;
  pidfileDirectory: string;
  log?: (message: string) => void;
  onNativeDiagnostic?: ControlDiagnosticReporter;
  onTerminalDiagnostic?: ControlDiagnosticReporter;
  onEvent?: (event: KiloFeedEvent) => void;
  onHarnessActivity?: (event: HarnessActivityEvent) => void;
  onActivityChange?: () => void;
  onFeedInterrupted?: (nativeRuntimeId: string) => void;
  onDeadline?: (
    identity: ExecutionIdentity,
    reason: ExecutionFailure,
    retry: ExecutionRetry | undefined,
    stopped: Promise<boolean>
  ) => void;
  readSnapshot?: typeof readSessionSnapshot;
  /** Fired after Kilo comes back with a fresh process; B8 hands over busy turns. */
  onRestart?: (info: KiloRestartInfo) => void;
  /**
   * Overrides the workload snapshot source. Production reads the runtime's own
   * process scope; tests that cannot spawn one inject a snapshot here.
   */
  latestWorkloadSnapshot?: () => WorkloadSnapshot | undefined;
  /** Fired once when the 3-in-10-minutes budget is spent (spec §7 "Kilo supervision"). */
  onUnavailable?: (directory: string) => void;
  /** Fired when a hang restart starts or stops waiting on memory pressure (spec §7). */
  onMemoryHold?: (info: { directory: string; held: boolean }) => void;
  /** Samples the memory cap Kilo shares with tools; defaults to the workload parent. */
  sampleMemory?: () => KiloMemorySample | undefined;
  scheduler?: KiloRuntimeScheduler;
  spawnKilo?: KiloProcessSpawner;
  openFeed?: (source: KiloEventFeedSource, callbacks: KiloFeedCallbacks) => KiloEventFeed;
  /** One `GET /global/health`; resolves true when Kilo answered healthy. */
  probeHealth?: (signal: AbortSignal) => Promise<boolean>;
  /** Reads the OS process start time; undefined means "cannot verify". */
  readProcessStartTime?: (pid: number) => string | undefined;
  /** True when every session is idle and no PTY is open (credential install gate). */
  isIdle?: (client: Harness, directory: string, signal: AbortSignal) => Promise<boolean>;
  /** Names the reserved port in the agent rules; unknown leaves that rule out. */
  sandboxProvider?: AgentSandboxProvider;
  /** Adds the workspace Artifacts guidance to the agent rules when sync is running. */
  artifacts?: boolean;
  /** Creates the Kilo home/auth/runtime directories before spawn (spec §7). */
  prepareFilesystem?: (
    env: Record<string, string>,
    directory: string,
    sandboxProvider?: AgentSandboxProvider,
    artifacts?: boolean,
    workloadIdentity?: WorkloadIdentity
  ) => Promise<void>;
};

export type KiloFeedCallbacks = {
  onEvent: (event: KiloFeedEvent) => void;
  onHarnessActivity: (event: HarnessActivityEvent) => void;
  onFailure: () => void;
  /** The runtime's per-attempt abort signal, passed to the feed. */
  signal: AbortSignal;
};

export type KiloRuntime = {
  readonly nativeRuntimeId: string;
  readonly directory: string;
  readonly env: Record<string, string>;
  readonly client: Harness;
  ensure(): Promise<Harness>;
  /**
   * Stores the env immediately; the turn owner authorizes an idle restart.
   */
  installCredentials(
    env: Record<string, string>,
    cloudAgentMcp?: ControlPlaneSessionCredentialsPayload['cloudAgentMcp']
  ): Promise<void>;
  /** Restarts with the pending credentials when the runtime is idle. B8 calls this. */
  applyPendingCredentials(canRestart: () => boolean): Promise<boolean>;
  /** Restarts a healthy idle runtime to retry a settled model catalog load. */
  restartIdleCatalog(canRestart: () => boolean, signal?: AbortSignal): Promise<boolean>;
  isRetiredClient(client: Harness): boolean;
  /** The live phase; the native status line counts these without a second reader. */
  phase(): KiloRuntimePhase;
  isSuspected(): boolean;
  isRestarting(): boolean;
  isUnavailable(): boolean;
  /** The port of the live `kilo serve`; preview refuses it. */
  serverPort(): number | undefined;
  needsCompute(): boolean;
  hasLiveTreeExecutions(root: string): boolean | undefined;
  liveTreeExecutions(root: string): number[] | undefined;
  sessionState(id: string): ReturnType<RuntimeActivity['state']>;
  refreshActivity(): Promise<void>;
  shutdown(): Promise<void>;
};

/**
 * The runtime's client only while it is live. A restarting or unavailable
 * runtime has no client, and reading `.client` throws; a clean-up caller must
 * resolve through this so a release during a restart is a no-op instead of an
 * exception that escapes the frame handler.
 */
export function liveRuntimeClient(runtime: KiloRuntime | undefined): Harness | undefined {
  if (!runtime || runtime.isRestarting() || runtime.isUnavailable()) return undefined;
  try {
    return runtime.client;
  } catch {
    return undefined;
  }
}

type HealthProbeObservation = {
  startedAt: number;
  finishedAt?: number;
  signal: AbortSignal;
  outcome:
    | 'pending'
    | 'healthy'
    | 'unhealthy'
    | 'http_error'
    | 'parse_error'
    | 'invalid_payload'
    | 'request_error'
    | 'aborted'
    | 'unknown';
  httpStatus?: number;
};

export type HealthRestartTrigger =
  | 'health_probe_false'
  | 'sse_reconnect_budget'
  | 'process_exit'
  | 'no_client_retry'
  | ActivityFault;
type HealthDecisionResolution = 'fulfilled_false' | 'rejected' | 'not_applicable';

function createHealthProbe(
  server: KiloServer,
  directory: string,
  timeoutMs: number,
  observe: (observation: HealthProbeObservation) => void
): (signal: AbortSignal) => Promise<boolean> {
  if (runtimeHarness().kind === 'kilo2') return signal => probeKilo2Health(server, signal);
  const client = createKiloEventClient(kiloClientConfig(server, directory));
  return async (): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const observation: HealthProbeObservation = {
      startedAt: Date.now(),
      signal: controller.signal,
      outcome: 'pending',
    };
    observe(observation);
    try {
      const result = await client.global.health({ signal: controller.signal });
      const answered = result.data?.healthy === true;
      observation.finishedAt = Date.now();
      try {
        const status = result.response?.status;
        if (
          typeof status === 'number' &&
          Number.isInteger(status) &&
          status >= 100 &&
          status <= 599
        ) {
          observation.httpStatus = status;
        }
        const healthy: unknown = result.data?.healthy;
        observation.outcome = controller.signal.aborted
          ? 'aborted'
          : result.response && !result.response.ok
            ? 'http_error'
            : result.error instanceof SyntaxError
              ? 'parse_error'
              : answered
                ? 'healthy'
                : healthy === false
                  ? 'unhealthy'
                  : !result.response
                    ? 'request_error'
                    : result.error !== undefined
                      ? 'unknown'
                      : 'invalid_payload';
      } catch {
        observation.outcome = 'unknown';
      }
      return answered;
    } catch (error) {
      observation.finishedAt = Date.now();
      try {
        observation.outcome = controller.signal.aborted
          ? 'aborted'
          : error instanceof SyntaxError
            ? 'parse_error'
            : 'request_error';
      } catch {
        observation.outcome = 'unknown';
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}

function exitsWithin(kilo: KiloProcess, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    kilo.exited.then(() => true),
    new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** PTY half of credential maintenance; native idle comes from the supervisor. */
async function defaultIsIdle(
  client: Harness,
  directory: string,
  signal: AbortSignal
): Promise<boolean> {
  // The 10 s request deadline bounds a hung Kilo so it cannot stall the
  // credential re-prepare path before `session.ready`.
  const controller = new AbortController();
  const probeSignal = AbortSignal.any([signal, controller.signal]);
  try {
    return await withTimeoutAndAbort(client.terminals.isIdle(directory, probeSignal), {
      signal,
      timeoutMs: KILO_CONTROL_REQUEST_TIMEOUT_MS,
      timeoutMessage: 'Kilo request timed out',
      abortMessage: 'Kilo request cancelled',
    });
  } finally {
    controller.abort();
  }
}

/**
 * Spec §7 "Preparation" (legacy `worktree-runtime.ts` pre-spawn): create the
 * Kilo home and runtime directories and write auth.json and the Cloud Agent
 * rules before Kilo starts. Kilo reads both from disk, and a route with no git
 * and no setup commands never created the worktree directory itself.
 */
function ensurePinnedDirectory(
  target: string,
  homePin: { fd: number; path: string } | undefined,
  ownership: { allowedUid?: number; owner?: TrustedOwner }
): { fd: number; path: string; ownsFd: boolean } {
  const resolvedTarget = path.resolve(target);
  if (homePin !== undefined) {
    if (resolvedTarget === homePin.path) {
      return { fd: homePin.fd, path: homePin.path, ownsFd: false };
    }
    if (resolvedTarget.startsWith(`${homePin.path}${path.sep}`)) {
      const segments = path
        .relative(homePin.path, resolvedTarget)
        .split(path.sep)
        .filter(segment => segment.length > 0);
      let currentFd = homePin.fd;
      let currentPath = homePin.path;
      let ownsFd = false;
      try {
        for (const segment of segments) {
          const nextFd = ensureTrustedChildDirectory(currentFd, segment, {
            lexicalParent: currentPath,
            ...ownership,
          });
          if (ownsFd) closePinnedDescriptor(currentFd);
          currentFd = nextFd;
          currentPath = path.join(currentPath, segment);
          ownsFd = true;
        }
        return { fd: currentFd, path: currentPath, ownsFd };
      } catch (error) {
        if (ownsFd) closePinnedDescriptor(currentFd);
        throw error;
      }
    }
  }
  const pin = pinTrustedHome(
    resolvedTarget,
    ownership.allowedUid === undefined ? {} : { allowedUid: ownership.allowedUid }
  );
  return { fd: pin.fd, path: pin.path, ownsFd: true };
}

export async function prepareKiloFilesystem(
  env: Record<string, string>,
  directory: string,
  sandboxProvider?: AgentSandboxProvider,
  artifacts?: boolean,
  workloadIdentity?: WorkloadIdentity
): Promise<void> {
  const workload =
    workloadIdentity !== undefined && separatesFromWrapper(workloadIdentity)
      ? workloadIdentity
      : undefined;
  const allowedUid = workload?.uid;
  const owner =
    workload !== undefined && process.getuid?.() === 0
      ? { uid: workload.uid, gid: workload.gid }
      : undefined;
  const ownership = {
    ...(allowedUid === undefined ? {} : { allowedUid }),
    ...(owner === undefined ? {} : { owner }),
  };
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : workload?.home;
  const homePin =
    home !== undefined && home.length > 0
      ? pinTrustedHome(home, allowedUid === undefined ? {} : { allowedUid })
      : undefined;
  try {
    if (homePin !== undefined) {
      await writeCloudAgentRulesFile(
        homePin.path,
        {
          bashDefaultTimeoutMs: env.KILO_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS,
          ...(sandboxProvider ? { sandboxProvider } : {}),
          ...(artifacts ? { artifacts } : {}),
        },
        ownership
      );
    }
    const dataHome = env.XDG_DATA_HOME;
    if (dataHome !== undefined && dataHome.length > 0) {
      const dataHomePin = ensurePinnedDirectory(dataHome, homePin, ownership);
      try {
        const dataSubdir = runtimeHarness().dataDirectory;
        const authDirFd = ensureTrustedChildDirectory(dataHomePin.fd, dataSubdir, {
          lexicalParent: dataHomePin.path,
          ...ownership,
        });
        try {
          writeTrustedFileAt(authDirFd, 'auth.json', env.KILO_AUTH_CONTENT ?? '', {
            createMode: 0o600,
            lexicalParent: path.join(dataHomePin.path, dataSubdir),
            ...ownership,
          });
        } finally {
          closePinnedDescriptor(authDirFd);
        }
        // `gh` looks for extensions under `$XDG_DATA_HOME/gh/extensions`, while the
        // runtime HOME is per worktree and starts empty. Expose the image-baked
        // gh-stack extension through that path. An existing link (or an upgrade the
        // agent installed) is left untouched.
        const ghFd = ensureTrustedChildDirectory(dataHomePin.fd, 'gh', {
          lexicalParent: dataHomePin.path,
          ...ownership,
        });
        let extensionsFd: number | null = null;
        try {
          const ghPath = path.join(dataHomePin.path, 'gh');
          extensionsFd = ensureTrustedChildDirectory(ghFd, 'extensions', {
            lexicalParent: ghPath,
            ...ownership,
          });
          const ghStackSource = path.join(GH_STACK_EXTENSIONS_ROOT, GH_STACK_EXTENSION_NAME);
          ensureTrustedSymlinkAt(extensionsFd, GH_STACK_EXTENSION_NAME, ghStackSource, {
            lexicalParent: path.join(ghPath, 'extensions'),
            ...(owner === undefined ? {} : { owner }),
          });
        } finally {
          if (extensionsFd !== null) closePinnedDescriptor(extensionsFd);
          closePinnedDescriptor(ghFd);
        }
      } finally {
        if (dataHomePin.ownsFd) closePinnedDescriptor(dataHomePin.fd);
      }
    }
    const extraXdgDirs = [
      env.XDG_RUNTIME_DIR,
      ...(owner === undefined ? [] : [env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME]),
    ].filter((value): value is string => value !== undefined && value.length > 0);
    for (const xdgDir of extraXdgDirs) {
      const pin = ensurePinnedDirectory(xdgDir, homePin, ownership);
      try {
        if (owner !== undefined && pin.ownsFd && homePin === undefined) {
          fs.fchownSync(pin.fd, owner.uid, owner.gid);
        }
      } finally {
        if (pin.ownsFd) closePinnedDescriptor(pin.fd);
      }
    }
    const dirStat = await fsp.lstat(directory).catch(() => null);
    if (dirStat !== null && !dirStat.isDirectory()) {
      throw Object.assign(new Error(`Refusing non-directory workspace ${directory}`), {
        code: dirStat.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR',
      });
    }
    await fsp.mkdir(directory, { recursive: true });

    if (workload !== undefined && process.getuid?.() === 0) {
      if (homePin !== undefined) {
        await handOverWorkspace(workload, homePin.path);
      }
      for (const xdgDir of [
        env.XDG_DATA_HOME,
        env.XDG_CONFIG_HOME,
        env.XDG_CACHE_HOME,
        env.XDG_STATE_HOME,
        env.XDG_RUNTIME_DIR,
      ]) {
        if (xdgDir === undefined || xdgDir.length === 0) continue;
        const resolved = path.resolve(xdgDir);
        const insideHome =
          homePin !== undefined &&
          (resolved === homePin.path || resolved.startsWith(`${homePin.path}${path.sep}`));
        if (!insideHome) await handOverWorkspace(workload, resolved);
      }
      await handOverWorkspace(workload, directory);
    }
  } finally {
    if (homePin !== undefined) closePinnedDescriptor(homePin.fd);
  }
}

export function createKiloRuntime(options: KiloRuntimeOptions): KiloRuntime {
  const backend = runtimeHarness();
  const timers = options.timers.wrapper;
  const reconnectProofMs = Math.floor(timers.sseSilenceMs * RECONNECT_PROOF_FRACTION);
  const scheduler = options.scheduler ?? defaultScheduler;
  const log = options.log ?? logToFile;
  const spawnKilo = options.spawnKilo ?? defaultSpawnKiloProcess;
  const prepareFilesystem = options.prepareFilesystem ?? prepareKiloFilesystem;
  const isIdle = options.isIdle ?? defaultIsIdle;
  const openFeed =
    options.openFeed ??
    ((source: KiloEventFeedSource, callbacks: KiloFeedCallbacks) =>
      backend.feed({
        source,
        signal: callbacks.signal,
        onEvent: callbacks.onEvent,
        onHarnessActivity: callbacks.onHarnessActivity,
        onFailure: callbacks.onFailure,
        log,
      }));

  let kiloProcess: KiloProcess | undefined;
  let latestScope: OwnedProcessScope | undefined;
  // This runtime's own scope, never a sibling's: a restart must be attributed to
  // the memory this runtime's Kilo and tools actually used.
  const latestWorkloadSnapshot = (): WorkloadSnapshot | undefined =>
    latestScope?.latestSnapshot() ?? options.latestWorkloadSnapshot?.();
  let pidfilePath: string | undefined;
  let client: Harness | undefined;
  let feed: KiloEventFeed | undefined;
  let activity: RuntimeActivity | undefined;
  let nativeRuntimeId = '';
  let feedAttempt = 0;
  let probeHealth: ((signal: AbortSignal) => Promise<boolean>) | undefined;
  let healthObservation: HealthProbeObservation | undefined;
  let starting: Promise<Harness> | undefined;
  let startAbort: AbortController | undefined;
  let phase: KiloRuntimePhase = 'running';
  /** Spec §7: one health probe per silence episode, reset by any activity. */
  let probedThisEpisode = false;
  let pendingCredentials = false;
  let mcpRefresh: Promise<void> | undefined;
  /** Single-flight owner for the health probe and the reconnect loop. */
  let recovery: Promise<void> | undefined;
  let lastActivityAt = scheduler.now();
  let watchdog: unknown;
  const restarts: number[] = [];
  /** Spec §7: at most `sseReconnectLimit` stream reconnects per `sseReconnectWindowMs`. */
  const reconnects: number[] = [];
  const retiredClients = new WeakSet<Harness>();
  const memoryHold = createKiloMemoryHold({
    directory: options.directory,
    holdMs: timers.kiloMemoryHoldMs,
    sample: options.sampleMemory ?? workloadMemorySampler(options.workload),
    log,
    ...(options.onNativeDiagnostic ? { report: options.onNativeDiagnostic } : {}),
    onHeld: held => {
      activity?.holdMemory(held);
      options.onMemoryHold?.({ directory: options.directory, held });
    },
  });

  function onActivity(): void {
    lastActivityAt = scheduler.now();
    if (phase === 'suspected') phase = 'running';
    probedThisEpisode = false;
  }

  /** Kilo delivers events and its activity is observable, so a memory hold has recovered. */
  function isHealthy(): boolean {
    return (
      phase === 'running' &&
      scheduler.now() - lastActivityAt < timers.sseSilenceMs &&
      (activity?.isReady() ?? false)
    );
  }

  /** Reads the phase without TypeScript narrowing it to a stale assignment. */
  function currentPhase(): KiloRuntimePhase {
    return phase;
  }

  /** A runtime is suspected once it leaves `running`: suspected, restarting or unavailable. */
  function isSuspectedPhase(): boolean {
    return (
      phase === 'suspected' ||
      phase === 'restarting' ||
      phase === 'unavailable' ||
      (activity !== undefined && !activity.isReady())
    );
  }

  function pruneRestarts(now: number): void {
    while (restarts.length > 0 && now - restarts[0] >= timers.kiloRestartWindowMs) {
      restarts.shift();
    }
  }

  function pruneReconnects(now: number): void {
    while (reconnects.length > 0 && now - reconnects[0] >= timers.sseReconnectWindowMs) {
      reconnects.shift();
    }
  }

  /**
   * Opens one feed for a running Kilo and waits for it to prove itself: the
   * first delivered event resolves `true`, and a stream end or the
   * `healthRequestMs` bound resolves `false`. The runtime owns the hang rule,
   * so the feed runs no watchdog of its own.
   */
  function openAttempt(server: KiloServer, signal?: AbortSignal): Promise<boolean> {
    const attempt = ++feedAttempt;
    const processId = nativeRuntimeId;
    const currentActivity = activity;
    currentActivity?.lost();
    return new Promise<boolean>(resolve => {
      const controller = new AbortController();
      let settled = false;
      let first = true;
      const finish = (recovered: boolean): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (recovered) {
          feed = next;
        } else {
          controller.abort();
          next.close();
        }
        resolve(recovered);
        return true;
      };
      const timer = setTimeout(() => {
        controller.abort();
        finish(false);
      }, timers.healthRequestMs);
      const onAbort = (): void => {
        controller.abort();
        finish(false);
      };
      const next = openFeed(
        { directory: options.directory, server, nativeRuntimeId: processId },
        {
          signal: controller.signal,
          onEvent: event => {
            if (
              controller.signal.aborted ||
              currentPhase() === 'stopped' ||
              processId !== nativeRuntimeId ||
              attempt !== feedAttempt
            )
              return;
            // The first frame is always `server.connected`: it proves the stream
            // opened, not that Kilo is delivering events, so it must not clear
            // the silence episode (`lastActivityAt`, `suspected`, the probe).
            if (event.type !== KILO_CONNECTED_EVENT) onActivity();
            currentActivity?.observe(event);
            options.onEvent?.(event);
            backend.onEvent?.(event);
            if (first) {
              first = false;
              finish(true);
              currentActivity?.connected();
            }
          },
          onHarnessActivity: event => {
            if (
              controller.signal.aborted ||
              currentPhase() === 'stopped' ||
              processId !== nativeRuntimeId ||
              attempt !== feedAttempt
            )
              return;
            onActivity();
            currentActivity?.observeActivity(event);
            options.onHarnessActivity?.(event);
          },
          onFailure: () => {
            if (
              controller.signal.aborted ||
              processId !== nativeRuntimeId ||
              attempt !== feedAttempt
            )
              return;
            if (feed === next && client?.drainSession) {
              feed = undefined;
              options.onFeedInterrupted?.(processId);
              next.close();
            }
            currentActivity?.lost();
            // A stream end completes the current attempt; with none in flight it
            // starts a new recovery episode. It never restarts Kilo directly.
            if (!finish(false)) void enterRecovery();
          },
        }
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      void next.open().catch(() => finish(false));
    });
  }

  async function runRecovery(): Promise<void> {
    let refusedSince: number | undefined;
    while (phase === 'running' || phase === 'suspected') {
      const now = scheduler.now();
      pruneReconnects(now);
      if (reconnects.length >= timers.sseReconnectLimit) {
        // Refused reopens spend the budget within milliseconds of a crash, before the
        // process exit arrives. That exit then restarts Kilo for its real reason.
        const refused = kiloProcess;
        if (
          client?.drainSession &&
          refused &&
          refusedSince !== undefined &&
          now - refusedSince < timers.healthRequestMs
        ) {
          if (await exitsWithin(refused, timers.healthRequestMs)) return;
          if (refused !== kiloProcess) return;
        }
        // Spec §7: too many reconnects inside the window without a recovered
        // stream; restart Kilo.
        await restartHung('sse_reconnect_budget');
        return;
      }
      reconnects.push(now);
      phase = 'suspected';
      const current = kiloProcess;
      if (!current) return;
      const previous = feed;
      feed = undefined;
      if (previous && client?.drainSession) options.onFeedInterrupted?.(nativeRuntimeId);
      previous?.close();
      if (await openAttempt(current)) return;
      refusedSince ??= now;
    }
  }

  /**
   * Spec §7: a hang restart waits while Kilo stalls in reclaim at the memory cap. The next
   * check probes again, so a Kilo that recovers is seen within one check.
   */
  async function restartHung(
    trigger: HealthRestartTrigger,
    decisionResolution?: HealthDecisionResolution
  ): Promise<void> {
    if (memoryHold.holds(scheduler.now())) {
      probedThisEpisode = false;
      return;
    }
    await restart('hang', trigger, decisionResolution);
  }

  /** Runs `work` under the one single-flight owner for the probe and recovery. */
  function runSingleFlight(work: () => Promise<void>): Promise<void> {
    recovery ??= work().finally(() => {
      recovery = undefined;
    });
    return recovery;
  }

  /** Single-flight recovery shared by the silence probe and stream ends. */
  function enterRecovery(): Promise<void> {
    return runSingleFlight(runRecovery);
  }

  function startWatchdog(): void {
    if (watchdog !== undefined) return;
    const intervalMs = Math.max(1, Math.floor(timers.sseSilenceMs / SILENCE_CHECKS_PER_WINDOW));
    // The first check compares memory against this sample.
    memoryHold.sample(scheduler.now(), false);
    watchdog = scheduler.setInterval(() => {
      memoryHold.sample(scheduler.now(), isHealthy());
      activity?.tick();
      void checkSilence();
    }, intervalMs);
  }

  function stopWatchdog(): void {
    if (watchdog === undefined) return;
    scheduler.clearInterval(watchdog);
    watchdog = undefined;
  }

  async function probeRuntimeHealth(probe: (signal: AbortSignal) => Promise<boolean>) {
    let decisionResolution: HealthDecisionResolution = 'fulfilled_false';
    const answered = await withTimeoutAndAbort(probe(AbortSignal.timeout(timers.healthRequestMs)), {
      timeoutMs: timers.healthRequestMs,
      timeoutMessage: 'Kilo health request timed out',
      abortMessage: 'Kilo health request aborted',
    }).catch(() => {
      decisionResolution = 'rejected';
      return false;
    });
    return { answered, decisionResolution };
  }

  function checkObservation(processId: string): Promise<void> {
    return runSingleFlight(async () => {
      const observedActivity = activity;
      const unhealthySince = observedActivity?.observationFailureSince();
      const probe = probeHealth;
      if (!observedActivity || unhealthySince === undefined || !probe) return;
      const { answered, decisionResolution } = await probeRuntimeHealth(probe);
      if (
        nativeRuntimeId !== processId ||
        (phase !== 'running' && phase !== 'suspected') ||
        activity !== observedActivity ||
        observedActivity.observationFailureSince() !== unhealthySince
      )
        return;
      if (!answered) {
        await restartHung('health_probe_false', decisionResolution);
        return;
      }
      const now = scheduler.now();
      if (
        now - unhealthySince < 2 * timers.sseReconnectWindowMs &&
        observedActivity.hasRecentProgress(timers.sseSilenceMs)
      )
        return;
      await restartHung('activity_observation');
    });
  }

  async function checkSilence(): Promise<void> {
    if (phase !== 'running' && phase !== 'suspected') return;
    if (recovery) return;
    if (scheduler.now() - lastActivityAt < timers.sseSilenceMs) return;
    // Spec §7: silence means a real fault. New prompts wait from here.
    phase = 'suspected';
    if (!client) {
      // A failed restart left no live Kilo and no exit hook. Keep restarting so
      // the attempts count toward the 3-in-10-minutes budget, then fail routes
      // (`agent_unavailable`) instead of staying degraded with no Kilo forever.
      if (!starting) void restart('exit', 'no_client_retry');
      return;
    }
    if (probedThisEpisode) {
      // Already probed this episode and still silent: keep reconnecting without
      // another probe so the reconnect budget is reachable from the silence
      // path within `sseReconnectWindowMs`. The newest stream first gets its
      // proof window; replacing it sooner would end it before its heartbeat.
      const lastReconnectAt = reconnects.at(-1);
      if (lastReconnectAt !== undefined && scheduler.now() - lastReconnectAt < reconnectProofMs) {
        return;
      }
      await enterRecovery();
      return;
    }
    probedThisEpisode = true;
    const probe = probeHealth;
    if (!probe) return;
    await runSingleFlight(async () => {
      const { answered, decisionResolution } = await probeRuntimeHealth(probe);
      if (phase !== 'running' && phase !== 'suspected') return;
      if (!answered) {
        // No HTTP answer: Kilo is hung; restart it at once unless memory holds it.
        await restartHung('health_probe_false', decisionResolution);
        return;
      }
      // Kilo answered, so it is alive but its event stream stalled: recover the
      // stream (attempts are bounded by the reconnect budget) instead of
      // restarting the process.
      await runRecovery();
    });
  }

  async function stopProcess(): Promise<void> {
    feedAttempt++;
    activity?.dispose();
    activity = undefined;
    nativeRuntimeId = '';
    const current = kiloProcess;
    kiloProcess = undefined;
    // L3: never let `ensure` hand out the dead server's client.
    if (client !== undefined) retiredClients.add(client);
    client = undefined;
    probeHealth = undefined;
    const currentPidfile = pidfilePath;
    pidfilePath = undefined;
    const currentFeed = feed;
    feed = undefined;
    currentFeed?.close();
    if (!current) return;
    await current.stop(scheduler.now() + KILO_STOP_TIMEOUT_MS);
    if (currentPidfile !== undefined) {
      await fsp.rm(currentPidfile, { force: true }).catch(() => undefined);
    }
  }

  async function start(): Promise<Harness> {
    // Spec §7 pre-spawn filesystem: Kilo reads auth.json from disk, and a route
    // with no git and no setup commands never created the worktree directory.
    const env = options.env;
    assertReplaySandboxBoundary(env);
    await prepareFilesystem(
      env,
      options.directory,
      options.sandboxProvider,
      options.artifacts,
      options.workloadIdentity
    );
    if (currentPhase() === 'stopped') throw new Error('Kilo runtime is shutting down');
    const controller = new AbortController();
    startAbort = controller;
    const deadline = setTimeout(
      () => controller.abort(new Error('Kilo startup timed out')),
      timers.kiloRuntimeStartMs
    );
    let spawned: KiloProcess;
    try {
      spawned = await spawnKilo({
        directory: options.directory,
        env,
        signal: controller.signal,
        ...(options.secretEnvKeys ? { secretEnvKeys: options.secretEnvKeys } : {}),
        ...(options.workload ? { workload: options.workload } : {}),
        ...(options.workloadIdentity ? { workloadIdentity: options.workloadIdentity } : {}),
        onProcessScope: scope => {
          latestScope = scope;
        },
      });
    } catch (error) {
      clearTimeout(deadline);
      if (startAbort === controller) startAbort = undefined;
      throw error;
    }
    clearTimeout(deadline);
    if (phase === 'stopped') {
      await spawned.stop(scheduler.now() + KILO_STOP_TIMEOUT_MS);
      throw new Error('Kilo runtime is shutting down');
    }
    kiloProcess = spawned;
    nativeRuntimeId = randomUUID();
    let file: string | undefined;
    const startTime = (options.readProcessStartTime ?? readLinuxProcessStartTime)(spawned.pid);
    if (startTime !== undefined) {
      const pidfile = kiloPidfilePath(options.pidfileDirectory, spawned.pid);
      file = pidfile;
      await fsp
        .mkdir(options.pidfileDirectory, { recursive: true })
        .then(() => fsp.writeFile(pidfile, JSON.stringify({ pid: spawned.pid, startTime })))
        .catch(() => undefined);
    }
    if (currentPhase() === 'stopped') {
      if (file !== undefined) await fsp.rm(file, { force: true }).catch(() => undefined);
      throw new Error('Kilo runtime is shutting down');
    }
    pidfilePath = file;
    const server: KiloServer = { url: spawned.url, authorization: spawned.authorization };
    const kilo = backend.create({
      server,
      directory: options.directory,
      readSnapshot: options.readSnapshot,
      log,
      onTerminalDiagnostic: options.onTerminalDiagnostic,
      ...(options.workloadIdentity === undefined ? {} : { workload: options.workloadIdentity }),
    });
    const processId = nativeRuntimeId;
    activity = createRuntimeActivity({
      nativeRuntimeId: processId,
      directory: options.directory,
      client: kilo,
      timers,
      now: () => scheduler.now(),
      onDeadline: (identity, reason, retry, stopped) =>
        options.onDeadline?.(identity, reason, retry, stopped),
      onChange: () => options.onActivityChange?.(),
      onFault: reason => {
        if (nativeRuntimeId !== processId) return true;
        if (reason === 'activity_observation') {
          const now = scheduler.now();
          if (memoryHold.holds(now)) return false;
          const unhealthySince = activity?.observationFailureSince();
          if (
            !memoryHold.expired() &&
            unhealthySince !== undefined &&
            now - unhealthySince < 2 * timers.sseReconnectWindowMs
          ) {
            void checkObservation(processId);
            return false;
          }
        }
        void restart('hang', reason);
        return true;
      },
    });
    if (!(await openAttempt(server, controller.signal))) {
      // A failed start must not leave a usable-looking handle behind: clean up
      // so `ensure` re-spawns instead of returning a Kilo without a feed.
      await stopProcess();
      if (startAbort === controller) startAbort = undefined;
      throw new Error('Kilo event feed failed to open');
    }
    if (startAbort === controller) startAbort = undefined;
    if (currentPhase() === 'stopped') {
      await stopProcess();
      throw new Error('Kilo runtime is shutting down');
    }
    kiloProcess = spawned;
    pidfilePath = file;
    client = kilo;
    healthObservation = undefined;
    probeHealth =
      options.probeHealth ??
      createHealthProbe(server, options.directory, timers.healthRequestMs, observation => {
        healthObservation = observation;
      });
    pendingCredentials = options.env !== env;
    void spawned.exited.then(() => {
      if (spawned !== kiloProcess || (phase !== 'running' && phase !== 'suspected')) return;
      // Spec §7 "Kilo supervision": a Kilo process exit restarts Kilo.
      void restart('exit', 'process_exit');
    });
    lastActivityAt = scheduler.now();
    if (phase === 'suspected') phase = 'running';
    probedThisEpisode = false;
    // A new Kilo starts with a fresh reconnect budget; stale entries from the
    // previous process must not send an ordinary drop straight to restart.
    reconnects.length = 0;
    startWatchdog();
    await activity?.refresh();
    if (nativeRuntimeId !== processId || currentPhase() === 'stopped')
      throw new Error('Kilo runtime retired during activity snapshot');
    return kilo;
  }

  async function ensure(): Promise<Harness> {
    while (mcpRefresh !== undefined) await mcpRefresh;
    if (phase === 'stopped') throw new Error('Kilo runtime is shutting down');
    if (phase === 'unavailable') throw new Error('Kilo runtime is unavailable');
    if (client) return client;
    starting ??= start().finally(() => {
      starting = undefined;
    });
    return starting;
  }

  async function restart(
    reason: KiloRestartReason,
    trigger: HealthRestartTrigger | undefined,
    decisionResolution: HealthDecisionResolution = 'not_applicable'
  ): Promise<boolean> {
    if (phase === 'stopped' || phase === 'unavailable') return false;
    if (phase === 'restarting') return false;
    const now = scheduler.now();
    const outcomeReason =
      reason === 'hang' && trigger !== 'activity_capacity' && memoryHold.expired()
        ? ('sandbox_out_of_memory' as const)
        : undefined;
    memoryHold.release(now, 'restarted');
    // A deliberate credential refresh is not a fault and does not spend the
    // 3-in-10-minutes crash budget (spec §7 "Kilo supervision").
    if (reason !== 'credentials') {
      pruneRestarts(now);
      if (restarts.length >= timers.kiloRestartLimit) {
        // Spec §7: 3 restarts in 10 minutes per runtime, then routes fail.
        phase = 'unavailable';
        stopWatchdog();
        await stopProcess();
        log(`control-plane kilo runtime unavailable directory=${options.directory}`);
        options.onUnavailable?.(options.directory);
        options.onNativeDiagnostic?.('wrapper.lifecycle', { phase: 'kilo_unavailable' });
        return false;
      }
      restarts.push(now);
    }
    const interruptedExecutions =
      activity?.executions().filter(execution => execution.activity !== 'stopping') ?? [];
    phase = 'restarting';
    const restartWorkload = trigger === 'health_probe_false' ? latestWorkloadSnapshot() : undefined;
    let diagnostic = '';
    if (reason !== 'credentials') {
      const observation = trigger === 'health_probe_false' ? healthObservation : undefined;
      const duration = observation
        ? (observation.finishedAt ?? Date.now()) - observation.startedAt
        : 0;
      const silence = now - lastActivityAt;
      const bound = (value: number) =>
        Number.isFinite(value) ? Math.min(600_000, Math.max(0, Math.floor(value))) : 0;
      diagnostic = ` diagnostic=${JSON.stringify({
        trigger,
        probeOutcome:
          observation?.outcome ?? (trigger === 'health_probe_false' ? 'unknown' : 'not_applicable'),
        decisionResolution,
        innerAbortObserved: observation?.signal.aborted ?? false,
        ...(observation?.httpStatus !== undefined ? { httpStatus: observation.httpStatus } : {}),
        probeDurationMs: bound(duration),
        probeDurationClamped: bound(duration) !== duration,
        sseSilenceMs: bound(silence),
        sseSilenceClamped: bound(silence) !== silence,
        reconnectCount: Math.min(6, reconnects.length),
        ...(trigger === 'health_probe_false' && restartWorkload !== undefined
          ? {
              workload: {
                currentBytes: restartWorkload.currentBytes,
                aggregateMaxBytes: restartWorkload.aggregateMaxBytes,
                anonBytes: restartWorkload.anonBytes,
                fileBytes: restartWorkload.fileBytes,
                shmemBytes: restartWorkload.shmemBytes,
                toolCurrentBytes: restartWorkload.toolCurrentBytes,
                serverCurrentBytes: restartWorkload.serverCurrentBytes,
                pressureAvailable: restartWorkload.pressureAvailable,
              },
            }
          : {}),
      })}`;
    }
    log(
      `control-plane kilo restarting directory=${options.directory} reason=${reason} pid=${kiloProcess?.pid ?? 'none'}${diagnostic}`
    );
    // The decision, before the process is replaced. A credential refresh is not
    // a fault and is not projected.
    if (reason !== 'credentials') {
      options.onNativeDiagnostic?.('wrapper.lifecycle', {
        phase: 'kilo_restarting',
        kiloRestartReason: reason,
      });
    }
    try {
      // Share the start with `ensure` so a concurrent ensure cannot spawn a
      // second Kilo while the old process is being replaced (L3).
      starting ??= (async () => {
        await stopProcess();
        if (currentPhase() === 'stopped') throw new Error('Kilo runtime is shutting down');
        return start();
      })().finally(() => {
        starting = undefined;
      });
      await starting;
    } catch (error) {
      log(
        `control-plane kilo restart failed directory=${options.directory} reason=${reason} error=${
          error instanceof Error ? error.message : String(error)
        }`
      );
      if (currentPhase() !== 'stopped') phase = 'suspected';
      if (currentPhase() !== 'stopped' && reason !== 'credentials') {
        options.onNativeDiagnostic?.('wrapper.lifecycle', {
          phase: 'kilo_restart_failed',
          kiloRestartReason: reason,
        });
      }
      return false;
    }
    // The restart is complete before callbacks run, so a handler that calls
    // `ensure`/`isRestarting` sees a healthy runtime. A throwing handler must
    // not reject `restart()`, whose callers are fire-and-forget.
    const restarted = currentPhase() !== 'stopped';
    if (restarted) phase = 'running';
    log(
      `control-plane kilo restarted directory=${options.directory} reason=${reason} pid=${kiloProcess?.pid ?? 'none'}`
    );
    // A restart that landed on a shutdown is not a completed restart; do not
    // report it as healthy.
    if (restarted && reason !== 'credentials') {
      options.onNativeDiagnostic?.('wrapper.lifecycle', {
        phase: 'kilo_restarted',
        kiloRestartReason: reason,
      });
    }
    try {
      options.onRestart?.({
        directory: options.directory,
        reason,
        ...(trigger === undefined ? {} : { trigger }),
        interruptedExecutions,
        ...(outcomeReason === undefined ? {} : { outcomeReason }),
      });
    } catch (error) {
      log(
        `control-plane kilo restart handler failed directory=${options.directory} error=${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    return true;
  }

  async function applyPendingCredentials(canRestart: () => boolean): Promise<boolean> {
    const applyPhase = currentPhase();
    if (
      !pendingCredentials ||
      (activity !== undefined && !activity.isIdle()) ||
      applyPhase === 'stopped' ||
      applyPhase === 'unavailable' ||
      applyPhase === 'restarting'
    ) {
      return false;
    }
    const current = client;
    if (!current) {
      // Nothing running to replace; the next start picks up the stored env.
      if (!starting) pendingCredentials = false;
      return false;
    }
    let idle = false;
    try {
      idle = await isIdle(current, options.directory, new AbortController().signal);
    } catch {
      idle = false;
    }
    const phaseAfterIdle = currentPhase();
    if (
      !idle ||
      (activity !== undefined && !activity.isIdle()) ||
      !pendingCredentials ||
      client !== current ||
      starting !== undefined ||
      phaseAfterIdle === 'stopped' ||
      phaseAfterIdle === 'unavailable' ||
      phaseAfterIdle === 'restarting' ||
      !canRestart()
    ) {
      return false;
    }
    return restart('credentials', undefined);
  }

  /**
   * Replaces the process to retry a settled model catalog load, but only while
   * the runtime is healthy and has no live execution or terminal. The caller
   * proves the runtime is dedicated to its pending pre-dispatch turn; this
   * owner proves the process is idle, so a restart cannot interrupt work.
   */
  async function restartIdleCatalog(
    canRestart: () => boolean,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    if (
      currentPhase() !== 'running' ||
      starting !== undefined ||
      mcpRefresh !== undefined ||
      (activity !== undefined && !activity.isIdle())
    ) {
      return false;
    }
    const current = client;
    if (!current) return false;
    let idle = false;
    try {
      idle = await isIdle(current, options.directory, signal ?? new AbortController().signal);
    } catch {
      idle = false;
    }
    if (
      signal?.aborted ||
      !idle ||
      client !== current ||
      starting !== undefined ||
      mcpRefresh !== undefined ||
      currentPhase() !== 'running' ||
      (activity !== undefined && !activity.isIdle()) ||
      !canRestart()
    ) {
      return false;
    }
    return restart('catalog', undefined);
  }

  return {
    directory: options.directory,
    get env() {
      return omitKiloServerAuthEnv(options.env);
    },
    get client() {
      if (!client) throw new Error('Kilo runtime has not started');
      return client;
    },
    ensure,
    isRetiredClient: candidate => retiredClients.has(candidate),
    async installCredentials(env, cloudAgentMcp): Promise<void> {
      // The live environment is shared by every route on the key. Refuse a
      // frame that would change the policy the siblings run under; credential
      // rotation and the workspace MCP grant keep the policy and still apply.
      if (
        authorizationConfigurationSignature(options.env) !==
        authorizationConfigurationSignature(env)
      ) {
        throw new KiloWorktreePolicyMismatchError();
      }
      const installedHandle = options.env.KILOCODE_TOKEN;
      const incomingHandle = env.KILOCODE_TOKEN;
      const installedExp = proxyHandleExpiry(installedHandle);
      const incomingExp = proxyHandleExpiry(incomingHandle);
      if (installedExp !== undefined && incomingExp !== undefined) {
        // Stale handles cannot replace the current environment or MCP grant.
        if (installedHandle !== incomingHandle && incomingExp <= installedExp) return;
        if (installedHandle !== incomingHandle) pendingCredentials = true;
      } else {
        pendingCredentials = true;
      }
      // Repeated proxy handles can still carry a renewed MCP credential.
      options.env = env;
      if (client && cloudAgentMcp) {
        const previous = mcpRefresh;
        const refresh = (async () => {
          await previous;
          if (!client) return;
          try {
            await withTimeoutAndAbort(
              client.updateCloudAgentMcp(
                cloudAgentMcp,
                AbortSignal.timeout(KILO_CONTROL_REQUEST_TIMEOUT_MS)
              ),
              {
                timeoutMs: KILO_CONTROL_REQUEST_TIMEOUT_MS,
                timeoutMessage: 'Cloud Agent MCP credential refresh timed out',
                abortMessage: 'Cloud Agent MCP credential refresh aborted',
              }
            );
          } catch {
            pendingCredentials = true;
            log(
              'control-plane MCP credential refresh failed; retaining pending credential restart'
            );
          }
        })().finally(() => {
          if (mcpRefresh === refresh) mcpRefresh = undefined;
        });
        mcpRefresh = refresh;
        await refresh;
      }
    },
    applyPendingCredentials,
    restartIdleCatalog,
    get nativeRuntimeId() {
      return nativeRuntimeId;
    },
    needsCompute: () => activity?.needsCompute() ?? false,
    hasLiveTreeExecutions: root => activity?.hasLiveTreeExecutions(root),
    liveTreeExecutions: root => activity?.liveTreeExecutions(root),
    sessionState: id => activity?.state(id),
    refreshActivity: () => activity?.refresh() ?? Promise.resolve(),
    phase: currentPhase,
    isSuspected: isSuspectedPhase,
    isRestarting: () => phase === 'restarting',
    isUnavailable: () => phase === 'unavailable',
    serverPort: () => kiloServerPort(kiloProcess),
    async shutdown(): Promise<void> {
      if (phase === 'stopped') return;
      phase = 'stopped';
      memoryHold.release(scheduler.now(), 'stopped');
      startAbort?.abort(new Error('Kilo runtime is shutting down'));
      stopWatchdog();
      await stopProcess();
      client = undefined;
    },
  };
}

export type KiloRuntimesOptions = Omit<
  KiloRuntimeOptions,
  | 'directory'
  | 'env'
  | 'secretEnvKeys'
  | 'pidfileDirectory'
  | 'onRestart'
  | 'onUnavailable'
  | 'onDeadline'
  | 'onActivityChange'
  | 'onFeedInterrupted'
  | 'onMemoryHold'
> & {
  pidfileDirectory?: string;
  createRuntime?: (options: KiloRuntimeOptions) => KiloRuntime;
  /** Carries the runtime key so the handler can match its own turns (B8 finding 4). */
  onRestart?: (info: KiloRestartInfo & { key: string }) => void;
  onUnavailable?: (directory: string, key: string) => void;
  onDeadline?: (
    identity: ExecutionIdentity,
    reason: ExecutionFailure,
    retry: ExecutionRetry | undefined,
    key: string,
    stopped: Promise<boolean>
  ) => void;
  onActivityChange?: (key: string) => void;
  onFeedInterrupted?: (nativeRuntimeId: string, key: string) => void;
  onMemoryHold?: (info: { directory: string; held: boolean; key: string }) => void;
};

export type KiloRuntimes = {
  ensure(input: {
    key: string;
    directory: string;
    env: Record<string, string>;
    secretEnvKeys?: readonly string[];
    workload?: ControlWorkload;
  }): Promise<Harness>;
  get(key: string): KiloRuntime | undefined;
  remove(key: string): void;
  needsCompute(): boolean;
  suspected(): boolean;
  unavailable(): boolean;
  /** One walk of the existing runtimes map for the native status line. */
  summary(): {
    runtimeCount: number;
    suspectedCount: number;
    restartingCount: number;
    unavailableCount: number;
  };
  /** Live runtimes serving one directory; worktree deletion retires them (R2). */
  runtimesForDirectory(directory: string): KiloRuntime[];
  /** The ports of every live `kilo serve`; preview refuses them. */
  serverPorts(): number[];
  /** Stops and removes every runtime serving one directory (worktree deletion). */
  retireDirectory(directory: string): Promise<void>;
  shutdown(): Promise<void>;
};

/**
 * A route asked to reuse a warm shared runtime whose materialized MCP servers
 * differ. MCP is workspace configuration, so the route must fail rather than
 * silently run with another session's servers (legacy `worktree-runtime.ts`
 * `mcpSignature` drift rejection). Non-retryable: the caller must not drop and
 * recreate the runtime to "fix" it.
 */
export class KiloWorktreeMcpMismatchError extends Error {
  constructor() {
    super('Kilo worktree MCP configuration mismatch');
    this.name = 'KiloWorktreeMcpMismatchError';
  }
}

/**
 * A route asked to share a runtime with another route whose Kilo credential is
 * a different class: one side carries a runtime-credential-proxy handle, the
 * other a legacy alias. The runtime holds exactly one credential source, so
 * reusing it would serve a route through the wrong authorization path.
 * Non-retryable: the caller must not drop and recreate the runtime to "fix" it.
 */
export class KiloWorktreeCredentialClassMismatchError extends Error {
  constructor() {
    super('Kilo worktree credential class mismatch');
    this.name = 'KiloWorktreeCredentialClassMismatchError';
  }
}

/**
 * The runtime-credential-proxy handle audience. A handle is an HS256 JWT the
 * Worker mints; the wrapper decodes it locally (no Worker import) only to tell
 * a modern proxy credential from a legacy alias, never to verify it.
 */
function decodeProxyHandlePayload(token: string | undefined): Record<string, unknown> | undefined {
  if (!token) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const value: unknown = JSON.parse(decoded);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Whether an env token is a runtime-credential-proxy handle. Presence only:
 * grant ids and handle strings are never compared.
 */
export function isProxyHandleToken(token: string | undefined): boolean {
  return proxyHandleExpiry(token) !== undefined;
}

/**
 * The handle expiry in milliseconds, or undefined when the token is not a
 * decodable proxy handle. Undecodable tokens are treated as "different/newer"
 * by callers, so this deliberately returns undefined rather than throwing.
 */
export function proxyHandleExpiry(token: string | undefined): number | undefined {
  const payload = decodeProxyHandlePayload(token);
  if (!payload || payload.aud !== RUNTIME_CREDENTIAL_PROXY_AUDIENCE) return undefined;
  const exp = payload.exp;
  return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined;
}

/**
 * The workspace-profile MCP portion of the runtime configuration. Credential
 * refreshes rotate the Kilo alias inside `KILO_CONFIG_CONTENT`, and the
 * workspace-owned built-in server carries a rotating workspace credential, so
 * comparing the whole config or the raw server set would false-positive; only
 * the workspace-profile servers identify the shared runtime's configuration.
 */
function mcpConfigurationSignature(env: Record<string, string>): string {
  const raw = env.KILO_CONFIG_CONTENT;
  if (raw === undefined) return '';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return raw;
    const mcp = (parsed as { mcp?: unknown }).mcp;
    if (typeof mcp !== 'object' || mcp === null || Array.isArray(mcp)) {
      return JSON.stringify(mcp ?? {});
    }
    const profileServers = Object.fromEntries(
      Object.entries(mcp as Record<string, unknown>).filter(
        ([name]) => name !== WORKSPACE_MCP_SERVER_NAME
      )
    );
    return JSON.stringify(profileServers);
  } catch {
    return raw;
  }
}

/** Stable JSON with sorted object keys, so equal content compares equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The authorization content of the generated runtime configuration: the
 * composed permission map (the platform baseline with the session command
 * policy and the review publisher refusals) and the trusted review target.
 * Credentials, provider endpoints and the workspace MCP grant rotate between
 * routes on one key, so they are deliberately absent.
 */
function authorizationConfigurationSignature(env: Record<string, string>): string {
  const raw = env.KILO_CONFIG_CONTENT;
  let permission: unknown;
  if (raw === undefined) {
    permission = null;
  } else {
    // A configuration that cannot be read has its own signature, which includes
    // the raw text, so it matches only an identically written configuration.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return canonicalJson({
        unreadable: raw,
        reviewTarget: env[GITHUB_REVIEW_TARGET_ENV] ?? null,
      });
    }
    permission =
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      'permission' in parsed
        ? (parsed.permission ?? null)
        : null;
  }
  return canonicalJson({ permission, reviewTarget: env[GITHUB_REVIEW_TARGET_ENV] ?? null });
}

/**
 * A route asked to reuse a warm shared runtime whose generated authorization
 * policy differs from its own prepared policy. One runtime serves every route
 * on its key, so reusing it would run the joining route under another
 * session's policy. Non-retryable: the caller must not drop and recreate the
 * runtime to "fix" it.
 */
export class KiloWorktreePolicyMismatchError extends Error {
  constructor() {
    super('Kilo worktree authorization policy mismatch');
    this.name = 'KiloWorktreePolicyMismatchError';
  }
}

/**
 * One Kilo runtime per directory.
 * A fresh `ensure` after the restart budget is spent replaces the runtime,
 * which resets the budget (spec §7 "Preparation": a re-prepare starts fresh).
 */
export function createKiloRuntimes(options: KiloRuntimesOptions): KiloRuntimes {
  const createRuntime = options.createRuntime ?? createKiloRuntime;
  const pidfileDirectory = options.pidfileDirectory ?? defaultKiloPidfileDirectory();
  const runtimes = new Map<string, KiloRuntime>();

  const anySuspected = (): boolean => [...runtimes.values()].some(runtime => runtime.isSuspected());

  function join(existing: KiloRuntime, env: Record<string, string>): Promise<Harness> {
    // One runtime holds one credential source: a proxy handle and a legacy
    // alias must never share it. Compare presence only; a proxy handle's
    // grant id or string is deliberately ignored.
    if (
      isProxyHandleToken(existing.env.KILOCODE_TOKEN) !== isProxyHandleToken(env.KILOCODE_TOKEN)
    ) {
      throw new KiloWorktreeCredentialClassMismatchError();
    }
    // A runtime is shared by every route on its key: reuse only when the
    // materialized servers are unchanged.
    if (mcpConfigurationSignature(existing.env) !== mcpConfigurationSignature(env)) {
      throw new KiloWorktreeMcpMismatchError();
    }
    // The generated authorization policy travels with the runtime process.
    // A route whose prepared policy differs must fail instead of running
    // under the policy of the route that started the runtime.
    if (
      authorizationConfigurationSignature(existing.env) !== authorizationConfigurationSignature(env)
    ) {
      throw new KiloWorktreePolicyMismatchError();
    }
    return existing.ensure();
  }

  return {
    async ensure(input) {
      const existing = runtimes.get(input.key);
      if (existing && !existing.isUnavailable()) return join(existing, input.env);
      if (existing) {
        // Retire the old runtime before awaiting its shutdown: a second session
        // on the same key must not see the shutting-down runtime (`stopped`
        // reports not-unavailable) and call `ensure` on it. `remove` and
        // `retireDirectory` already delete before shutting down.
        runtimes.delete(input.key);
        await existing.shutdown();
        // Another session on the key can have started the replacement during
        // the shutdown. Creating a second one would orphan its Kilo server.
        const replacement = runtimes.get(input.key);
        if (replacement) return join(replacement, input.env);
      }
      const runtime = createRuntime({
        ...options,
        directory: input.directory,
        env: input.env,
        pidfileDirectory,
        ...(input.secretEnvKeys ? { secretEnvKeys: input.secretEnvKeys } : {}),
        ...(input.workload ? { workload: input.workload } : {}),
        onEvent: event => options.onEvent?.({ ...event, runtimeKey: input.key }),
        onHarnessActivity: event =>
          options.onHarnessActivity?.({ ...event, runtimeKey: input.key }),
        onRestart: info => options.onRestart?.({ ...info, key: input.key }),
        onDeadline: (identity, reason, retry, stopped) =>
          options.onDeadline?.(identity, reason, retry, input.key, stopped),
        onActivityChange: () => options.onActivityChange?.(input.key),
        onFeedInterrupted: id => options.onFeedInterrupted?.(id, input.key),
        onUnavailable: directory => options.onUnavailable?.(directory, input.key),
        onMemoryHold: info => options.onMemoryHold?.({ ...info, key: input.key }),
      });
      runtimes.set(input.key, runtime);
      return runtime.ensure();
    },
    get: key => runtimes.get(key),
    remove(key) {
      const runtime = runtimes.get(key);
      if (!runtime) return;
      runtimes.delete(key);
      void runtime.shutdown();
    },
    needsCompute: () => [...runtimes.values()].some(runtime => runtime.needsCompute()),
    suspected: anySuspected,
    unavailable: () => [...runtimes.values()].some(runtime => runtime.isUnavailable()),
    summary() {
      let suspectedCount = 0;
      let restartingCount = 0;
      let unavailableCount = 0;
      for (const runtime of runtimes.values()) {
        const phase = runtime.phase();
        if (phase === 'suspected') suspectedCount += 1;
        else if (phase === 'restarting') restartingCount += 1;
        else if (phase === 'unavailable') unavailableCount += 1;
      }
      return {
        runtimeCount: runtimes.size,
        suspectedCount,
        restartingCount,
        unavailableCount,
      };
    },
    runtimesForDirectory: directory =>
      [...runtimes.values()].filter(runtime => runtime.directory === directory),
    serverPorts: () =>
      [...runtimes.values()].flatMap(runtime => {
        const port = runtime.serverPort();
        return port === undefined ? [] : [port];
      }),
    async retireDirectory(directory) {
      const targets = [...runtimes.entries()].filter(
        ([, runtime]) => runtime.directory === directory
      );
      for (const [key] of targets) runtimes.delete(key);
      await Promise.all(targets.map(([, runtime]) => runtime.shutdown()));
    },
    async shutdown() {
      const all = [...runtimes.values()];
      runtimes.clear();
      await Promise.all(all.map(runtime => runtime.shutdown()));
    },
  };
}
