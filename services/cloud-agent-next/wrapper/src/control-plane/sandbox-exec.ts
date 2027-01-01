import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { spawnGated } from '../control/gated-spawn.js';
import {
  acquireChildSubreaper,
  isKernelThread,
  processIdentity,
  releaseChildSubreaper,
  type ProcessIdentity,
} from '../control/owned-processes.js';
import {
  closeExecCgroupLeaf,
  execCgroupHasLiveMembers,
  killExecCgroupLeaf,
  releaseIntoCgroup,
  removeExecCgroupLeaf,
  signalExecCgroupMembers,
  type ExecCgroupLeaf,
  type SetupCgroup,
  type SetupCgroupAdmission,
} from '../control/setup-cgroup.js';
import { isCredentialFreeProxy } from './proxy-url.js';
import { separatesFromWrapper, type WorkloadIdentity } from './workload-identity.js';
import { SANDBOX_PROCESS_INVENTORY_MAX } from '../../../src/shared/control-plane-protocol.js';
import type {
  SandboxProcessInventoryEntry,
  ControlPlaneSandboxProcessCreditFrame,
  ControlPlaneSandboxProcessOutputFrame,
  ControlPlaneSandboxProcessSignalFrame,
  ControlPlaneSandboxProcessStartFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { BITBUCKET_TOKEN_ENV } from '../../../src/shared/bitbucket-review-target.js';
import {
  isReservedProfileEnvVar,
  isStrippedGitConfigEnvVar,
} from '../../../src/shared/runtime-environment.js';

/** Output ring bound for one process. */
export const SANDBOX_EXEC_RING_BYTES = 4 * 1024 * 1024;
/** Output ring bound across every live process in the wrapper. */
export const SANDBOX_EXEC_AGGREGATE_RING_BYTES = 16 * 1024 * 1024;
/** Largest output chunk a `process.output` frame carries. */
export const SANDBOX_EXEC_CHUNK_BYTES = 16 * 1024;
/** How long a TERM signal gets before the wrapper sends KILL. */
export const SANDBOX_EXEC_KILL_GRACE_MS = 5_000;
/** Detached processes are capped independently of the workspace idle timeout. */
export const SANDBOX_EXEC_DETACHED_MAX_LIFETIME_MS = 24 * 60 * 60_000;
/** Bound on draining the output streams after the child exits. */
export const SANDBOX_EXEC_DRAIN_MS = 5_000;
/** Completed processes kept for replay; a newer exit drops the oldest one. */
export const SANDBOX_EXEC_MAX_RETAINED_EXITS = 256;
/** How often a stubborn teardown refreshes fallback discovery until its deadline. */
const SANDBOX_EXEC_TEARDOWN_REFRESH_MS = 100;
/** Raw output bytes batched into one asynchronous ring write before backpressure. */
const SANDBOX_EXEC_RING_WRITE_BATCH_BYTES = 256 * 1024;
/** Short lifetime of a shared fallback scan snapshot. */
const FALLBACK_SCAN_TTL_MS = 20;

type RingBufferHandle = Awaited<ReturnType<typeof fsp.open>>;

const INHERITED_GIT_CREDENTIALS = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GITLAB_OAUTH_TOKEN',
  BITBUCKET_TOKEN_ENV,
  'BITBUCKET_APP_PASSWORD',
]);

export type SandboxExecPorts = {
  /** Sends one output or exit frame; false when the socket is gone. */
  send(frame: ControlPlaneSandboxProcessOutputFrame): boolean;
  /** Sends the terminal frame for a process. */
  sendExit(processId: string, result: SandboxProcessExit): void;
};

export type SandboxOutputGap = { fromSeq: number; toSeq: number; reason: 'ring_trim' };

export type SandboxProcessExit = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  error?: string;
  /** Bytes dropped from the bounded ring under pressure. */
  droppedBytes?: number;
  /** Bytes that never left the ring because the peer granted no credit. */
  withheldBytes?: number;
  /** The sequence ranges the ring dropped, bounded for the wire. */
  outputGaps?: SandboxOutputGap[];
};

export type SandboxExecOptions = {
  workspaceRoot: string;
  /** The unprivileged identity every command runs under. Null refuses execution. */
  workload: WorkloadIdentity | null;
  /** The cgroup leaf every command runs in; `unavailable` refuses execution. */
  workloadCgroup?: () => SetupCgroupAdmission;
  /** HOME the workload processes see. Defaults to the identity's home. */
  home?: string;
  /** Test-only: allow the current uid as a workload stand-in. */
  allowUnseparatedIdentityForTest?: boolean;
  /** Byte-credit default granted when the DO has not granted any. */
  initialCreditBytes?: number;
  perProcessRingBytes?: number;
  aggregateRingBytes?: number;
  maxRetainedExits?: number;
  defaultTimeoutMs?: number;
  /**
   * Resolves a cwd to an already-pinned directory and a path the runtime can
   * open. Null refuses the start; it never falls back to the workspace root.
   */
  resolveCwd?: (input: string | undefined) => { cwd: string; close: () => void } | null;
  log?: (message: string) => void;
} & SandboxExecPorts;

type RingRecord = { seq: number; stream: 'stdout' | 'stderr'; data: string };

type RingIndexEntry = { seq: number; offset: number; lineBytes: number; rawBytes: number };

type SandboxChild = {
  readonly pid: number;
  readonly exited: Promise<number | null>;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): void;
};

type SandboxSpawn = {
  child: SandboxChild;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  rootIdentity: ProcessIdentity | null;
  execLeaf: ExecCgroupLeaf | null;
  execToken: string | null;
  subreaperHeld: boolean;
};

type FallbackScan = {
  entries: Map<number, ProcessIdentity>;
  /** Only PIDs whose environment matched one of the scanned exec tokens. */
  matchedTokens: Map<number, string[]>;
  /** The exec tokens this scan searched for. */
  tokens: ReadonlySet<string>;
  ownGroup: number;
  ownSession: number;
  scannedAt: number;
  /** Fallback activity generation when the scan began. */
  activity: number;
};

type ProcessState = {
  processId: string;
  child: SandboxChild;
  ringPath: string;
  ringHandle: RingBufferHandle | null;
  /** Serializes every ring operation so writes, trims, reads and cleanup never overlap. */
  ringTail: Promise<void>;
  ringBytes: number;
  ringIndex: RingIndexEntry[];
  nextSeq: number;
  sentSeq: number;
  sentOffset: number;
  nextRecordBytes: number;
  lastSeq: number;
  credit: number;
  exited: boolean;
  exit: SandboxProcessExit | null;
  timer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  reaped: boolean;
  rootIdentity: ProcessIdentity | null;
  execLeaf: ExecCgroupLeaf | null;
  execToken: string | null;
  subreaperHeld: boolean;
  teardownTask: Promise<void> | null;
  teardownDone: boolean;
  /** Forgets the completed process; it holds this state until it is cleared. */
  forgetTimer: ReturnType<typeof setTimeout> | null;
  detached: boolean;
  pumps: Promise<void>[];
  outputAbort: AbortController;
  /** Ring bytes dropped to keep the per-process and aggregate budgets. */
  droppedBytes: number;
  outputGaps: SandboxOutputGap[];
  /** A queued or running backlog flush; credit frames coalesce behind it. */
  flushQueued: boolean;
  /** Lifecycle generation a covering completion scan must have started after. */
  teardownRequiredActivity: number;
  /** The terminal exit frame has been sent and its result is final. */
  terminalSent: boolean;
  forgotten: boolean;
  aborted: boolean;
};

const BASE_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'TZ'] as const;

/** The CA trust and proxy-bypass names a process needs to reach the network through egress. */
const NETWORK_TRUST_ENV = [
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GIT_SSL_CAINFO',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'NO_PROXY',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
] as const;
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const;

/**
 * The inherited network environment: CA trust names and proxies. The wrapper
 * keeps every proxy; a workload gets only a proxy without credentials.
 */
export function networkEnvironment(inherited: NodeJS.ProcessEnv): {
  wrapper: Record<string, string>;
  workload: Record<string, string>;
} {
  const trust: Record<string, string> = {};
  for (const key of NETWORK_TRUST_ENV) {
    const value = inherited[key];
    if (value !== undefined) trust[key] = value;
  }
  const wrapper = { ...trust };
  const workload = { ...trust };
  for (const key of PROXY_ENV) {
    const value = inherited[key];
    if (value === undefined) continue;
    wrapper[key] = value;
    if (isCredentialFreeProxy(value)) workload[key] = value;
  }
  return { wrapper, workload };
}

/**
 * True when one workload name is platform-owned and must never be passed through.
 * A name with `=` is too: the process would read `HOME=/x` as the variable `HOME`.
 */
export function isReservedWorkloadEnvVar(name: string): boolean {
  return (
    name.includes('=') ||
    isReservedProfileEnvVar(name) ||
    INHERITED_GIT_CREDENTIALS.has(name) ||
    isStrippedGitConfigEnvVar(name)
  );
}

/**
 * The environment one workload process inherits: a minimal base, the network
 * trust and credential-free proxies, plus the caller's non-reserved names.
 * Platform control variables, inherited Git credentials and Git configuration
 * overrides never reach a workload, so a command cannot read or displace the
 * wrapper's own credential handling.
 */
export function workloadEnvironment(
  input: Record<string, string> | undefined,
  inherited: NodeJS.ProcessEnv,
  home: string
): Record<string, string> {
  const env: Record<string, string> = networkEnvironment(inherited).workload;
  for (const name of BASE_ENV) {
    const value = inherited[name];
    if (value !== undefined && value !== '') env[name] = value;
  }
  env.HOME = home;
  if (env.PATH === undefined) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  for (const [name, value] of Object.entries(input ?? {})) {
    if (isReservedWorkloadEnvVar(name)) continue;
    env[name] = value;
  }
  return env;
}

/**
 * Why a spawn failed. A program missing from PATH is the caller's mistake and retrying cannot fix
 * it, so only an unexplained failure stays the retryable `unavailable`. A file that is found but
 * cannot run (no execute bit, a missing shebang interpreter) still spawns in the sandbox and exits
 * 127, so it needs no case here.
 */
function spawnRefusal(
  error: unknown,
  program: string
): { ok: false; code: string; message: string } {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
    const name = program.length > 200 ? `${program.slice(0, 200)}…` : program;
    return { ok: false, code: 'command_not_found', message: `Command not found: ${name}` };
  }
  return { ok: false, code: 'unavailable', message: 'The process could not start' };
}

/** The gate shell would report a missing program as exit code 127; refuse it before the spawn. */
function assertProgramExists(program: string, cwd: string, searchPath: string | undefined): void {
  const found = program.includes('/')
    ? fs.existsSync(path.resolve(cwd, program))
    : Bun.which(program, { PATH: searchPath ?? '' }) !== null;
  if (!found) throw Object.assign(new Error('Command not found'), { code: 'ENOENT' });
}

/**
 * The command the gate shell runs, so that a placed process starts as an
 * unmanaged one does. The gate is a socket on stdin: without caller input the
 * command gets `/dev/null` instead, because tools such as `rg` read a socket.
 * `dash` drops environment names that are not shell identifiers, so `env` sets
 * those again.
 */
function placedCommand(argv: string[], env: Record<string, string>, hasStdin: boolean): string[] {
  const program = argv[0] ?? '';
  const assignments = Object.entries(env)
    .filter(([name]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && /^[^=]+$/.test(name))
    .map(([name, value]) => `${name}=${value}`);
  // `exec` and `env` would read such a name as an option or an assignment.
  if (program.startsWith('-') || (assignments.length > 0 && program.includes('='))) {
    throw new Error('The program name is not supported');
  }
  const command = assignments.length > 0 ? ['/usr/bin/env', '--', ...assignments, ...argv] : argv;
  return hasStdin ? command : ['/bin/sh', '-c', 'exec "$@" </dev/null', 'kilo-exec', ...command];
}

function captureRootIdentity(pid: number): ProcessIdentity | null {
  if (process.platform !== 'linux') return null;
  try {
    return processIdentity(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

function scheduleFailedExecLeafCleanup(leaf: ExecCgroupLeaf): void {
  const deadline = Date.now() + 1_000;
  const step = (): void => {
    killExecCgroupLeaf(leaf, 'SIGKILL');
    if (removeExecCgroupLeaf(leaf)) return;
    if (Date.now() >= deadline) {
      closeExecCgroupLeaf(leaf);
      return;
    }
    const timer = setTimeout(step, 20);
    timer.unref?.();
  };
  step();
}

function liveProcessState(state: string): boolean {
  return state !== 'Z' && state !== 'X' && state !== 'x';
}

const FALLBACK_SCAN_CONCURRENCY = 16;

async function mapConcurrent<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(FALLBACK_SCAN_CONCURRENCY, items.length) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) continue;
        await run(item);
      }
    }
  );
  await Promise.all(workers);
}

const EXEC_TOKEN_ENV_PREFIX = Buffer.from('KILO_SANDBOX_EXEC_TOKEN=', 'utf8');

async function writeRingBytes(
  handle: RingBufferHandle,
  buffer: Buffer,
  position: number
): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const result = await handle.write(buffer, written, buffer.length - written, position + written);
    if (result.bytesWritten <= 0) throw new Error('The process output ring could not be written');
    written += result.bytesWritten;
  }
}

async function readRingBytes(
  handle: RingBufferHandle,
  buffer: Buffer,
  position: number,
  length: number
): Promise<void> {
  let read = 0;
  while (read < length) {
    const want = Math.min(64 * 1024, length - read);
    const result = await handle.read(buffer, read, want, position + read);
    if (result.bytesRead <= 0) throw new Error('The process output ring is incomplete');
    read += result.bytesRead;
  }
}

async function readFallbackScan(tokens: ReadonlySet<string>): Promise<FallbackScan> {
  let own: ProcessIdentity | undefined;
  try {
    own = processIdentity(process.pid, await fsp.readFile(`/proc/${process.pid}/stat`, 'utf8'));
  } catch {
    // The wrapper's own identity is unavailable; scans still run without exclusions.
  }
  const ownGroup = own?.group ?? -1;
  const ownSession = own?.session ?? -1;
  const empty = (): FallbackScan => ({
    entries: new Map(),
    matchedTokens: new Map(),
    tokens,
    ownGroup,
    ownSession,
    scannedAt: Date.now(),
    activity: 0,
  });
  let names: string[];
  try {
    names = await fsp.readdir('/proc');
  } catch {
    return empty();
  }
  const pids = names
    .filter(name => /^\d+$/.test(name))
    .map(Number)
    .filter(pid => pid > 1);
  const entries = new Map<number, ProcessIdentity>();
  await mapConcurrent(pids, async pid => {
    try {
      entries.set(pid, processIdentity(pid, await fsp.readFile(`/proc/${pid}/stat`, 'utf8')));
    } catch {
      // Processes come and go while scanning.
    }
  });
  const matchedTokens = new Map<number, string[]>();
  if (tokens.size > 0) {
    const maxTokenBytes = Math.max(
      ...Array.from(tokens, token => Buffer.byteLength(token, 'utf8'))
    );
    const readablePids = [...entries.values()]
      .filter(
        identity =>
          identity.pid !== process.pid &&
          !isKernelThread(identity) &&
          liveProcessState(identity.state) &&
          identity.group !== ownGroup &&
          identity.session !== ownSession
      )
      .map(identity => identity.pid);
    await mapConcurrent(readablePids, async pid => {
      try {
        const environ = await fsp.readFile(`/proc/${pid}/environ`);
        const matches = matchingEnvironTokens(environ, tokens, maxTokenBytes);
        if (matches.length > 0) matchedTokens.set(pid, matches);
      } catch {
        // An unreadable environment never counts as a match.
      }
    });
  }
  return {
    entries,
    matchedTokens,
    tokens,
    ownGroup,
    ownSession,
    scannedAt: Date.now(),
    activity: 0,
  };
}

function matchingEnvironTokens(
  environ: Buffer,
  tokens: ReadonlySet<string>,
  maxTokenBytes: number
): string[] {
  const matches: string[] = [];
  let start = 0;
  for (let index = 0; index <= environ.length; index += 1) {
    if (index !== environ.length && environ[index] !== 0) continue;
    const entryLength = index - start;
    if (entryLength > EXEC_TOKEN_ENV_PREFIX.length) {
      if (
        environ.subarray(start, start + EXEC_TOKEN_ENV_PREFIX.length).equals(EXEC_TOKEN_ENV_PREFIX)
      ) {
        const valueLength = entryLength - EXEC_TOKEN_ENV_PREFIX.length;
        if (valueLength <= maxTokenBytes) {
          const value = environ.toString('utf8', start + EXEC_TOKEN_ENV_PREFIX.length, index);
          if (tokens.has(value) && !matches.includes(value)) matches.push(value);
        }
      }
    }
    start = index + 1;
  }
  return matches;
}

function webStream(readable: Readable): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Uint8Array> = readable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      readable.destroy();
    },
  });
}

/**
 * Runs workspace commands as the wrapper's workload identity.
 *
 * Every process gets a private directory under the system temporary directory
 * holding a bounded output ring. Output is appended to the ring and streamed
 * only while the Sandbox DO grants byte credit, so heavy stdout never grows
 * wrapper memory and never delays the heartbeat or control frames.
 */
export class SandboxExec {
  private readonly processes = new Map<string, ProcessState>();
  private readonly options: SandboxExecOptions;
  private ringRoot: string | null = null;
  private ringGeneration = 0;
  private totalRingBytes = 0;
  private aggregateTrimTask: Promise<boolean> | null = null;
  private fallbackSnapshot: FallbackScan | null = null;
  private fallbackScanTask: {
    tokens: ReadonlySet<string>;
    promise: Promise<FallbackScan>;
    startedActivity: number | null;
  } | null = null;
  /** Monotonic lifecycle/teardown activity used to reject stale completion scans. */
  private fallbackActivity = 0;

  constructor(options: SandboxExecOptions) {
    this.options = options;
  }

  get ringBytes(): number {
    return this.totalRingBytes;
  }

  get liveProcesses(): number {
    let total = 0;
    for (const state of this.processes.values()) if (!state.exited) total += 1;
    return total;
  }

  /**
   * The live-process inventory the heartbeat and hello carry. Completed
   * processes are never mixed in: the wire schema has one 64-entry budget and a
   * completed entry could displace a live ID the DO must not forget. Terminal
   * results travel through {@link replayTerminal} instead.
   */
  inventory(): SandboxProcessInventoryEntry[] {
    return [...this.processes.values()]
      .filter(state => !state.exited)
      .map(state => ({ processId: state.processId, status: 'running' }));
  }

  /**
   * The terminal result of every completed process still retained (the ring and
   * exit stay for five minutes after exit). A reconnect re-sends these frames so
   * an evicted DO marks the exact process exited and can still replay its
   * bounded output from the ring.
   */
  replayTerminal(): Array<{ processId: string; exit: SandboxProcessExit }> {
    return [...this.processes.values()]
      .filter(state => state.exited && state.terminalSent && state.exit !== null)
      .map(state => ({ processId: state.processId, exit: state.exit as SandboxProcessExit }));
  }

  private root(): string {
    if (this.ringRoot !== null) return this.ringRoot;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-sandbox-exec-'));
    fs.chmodSync(root, 0o700);
    this.ringRoot = root;
    return root;
  }

  /**
   * Lexical fallback for a runtime that provides no pinned resolver. An
   * absolute path outside the workspace is refused; it is never replaced by the
   * workspace root.
   */
  private workspaceCwd(input: string | undefined): string {
    const root = path.resolve(this.options.workspaceRoot);
    if (input === undefined || input === '' || input === '/workspace' || input === '/workspace/')
      return root;
    const candidate = input.startsWith('/workspace/')
      ? path.join(root, input.slice('/workspace/'.length))
      : path.isAbsolute(input)
        ? path.resolve(input)
        : path.resolve(root, input);
    const relative = path.relative(root, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('The working directory is outside the workspace');
    return candidate;
  }

  /**
   * Starts one process. The call returns once the child exists; output and the
   * exit arrive as frames.
   */
  start(
    frame: ControlPlaneSandboxProcessStartFrame
  ): { ok: true; processId: string } | { ok: false; code: string; message: string } {
    if (this.processes.has(frame.processId))
      return { ok: false, code: 'conflict', message: 'The process already exists' };
    // The cap covers live processes and the start being admitted, checked before
    // any cwd pin, ring or child, so a refused start leaves no phantom process.
    if (this.liveProcesses >= SANDBOX_PROCESS_INVENTORY_MAX) {
      this.options.log?.('sandbox_exec_process_capacity_reached');
      return {
        ok: false,
        code: 'capacity',
        message: `At most ${SANDBOX_PROCESS_INVENTORY_MAX} processes can run at once`,
      };
    }
    const identity = this.options.workload;
    if (
      identity === null ||
      (!this.options.allowUnseparatedIdentityForTest && !separatesFromWrapper(identity))
    ) {
      this.options.log?.('sandbox_exec_isolation_unavailable');
      return {
        ok: false,
        code: 'unavailable',
        message: 'Workload isolation is unavailable in this sandbox image',
      };
    }
    let resolved: { cwd: string; close: () => void } | null;
    try {
      resolved = this.options.resolveCwd
        ? this.options.resolveCwd(frame.cwd)
        : { cwd: this.workspaceCwd(frame.cwd), close: () => undefined };
    } catch {
      resolved = null;
    }
    if (resolved === null) {
      return { ok: false, code: 'invalid_path', message: 'The working directory is not allowed' };
    }
    const home = this.options.home ?? identity.home;
    try {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    } catch {
      resolved.close();
      this.options.log?.('sandbox_exec_home_unavailable');
      return { ok: false, code: 'unavailable', message: 'The workload home is unavailable' };
    }
    const timeoutMs =
      frame.timeoutMs > 0
        ? frame.timeoutMs
        : frame.detached === true
          ? SANDBOX_EXEC_DETACHED_MAX_LIFETIME_MS
          : (this.options.defaultTimeoutMs ?? 0);
    // Open the ring before the child exists: a failed ring must not leave a
    // process with no record, timeout or cleanup.
    const ringPath = path.join(
      this.root(),
      `${encodeURIComponent(frame.processId)}-${++this.ringGeneration}.ring`
    );
    try {
      const ringFd = fs.openSync(ringPath, 'w+', 0o600);
      fs.closeSync(ringFd);
    } catch {
      resolved.close();
      this.options.log?.('sandbox_exec_ring_unavailable');
      return { ok: false, code: 'unavailable', message: 'The output ring is unavailable' };
    }
    let spawned: SandboxSpawn;
    try {
      spawned = this.spawn(frame, resolved.cwd, home, identity);
    } catch (error) {
      fs.rmSync(ringPath, { force: true });
      this.options.log?.('sandbox_exec_spawn_failed');
      return spawnRefusal(error, frame.argv[0] ?? '');
    } finally {
      resolved.close();
    }
    this.fallbackActivity += 1;
    this.fallbackSnapshot = null;
    const state: ProcessState = {
      processId: frame.processId,
      child: spawned.child,
      ringPath,
      ringHandle: null,
      ringTail: Promise.resolve(),
      ringBytes: 0,
      ringIndex: [],
      nextSeq: 0,
      sentSeq: 0,
      sentOffset: 0,
      nextRecordBytes: 0,
      lastSeq: 0,
      credit: this.options.initialCreditBytes ?? 0,
      exited: false,
      exit: null,
      timer: null,
      killTimer: null,
      reaped: false,
      rootIdentity: spawned.rootIdentity,
      execLeaf: spawned.execLeaf,
      execToken: spawned.execToken,
      subreaperHeld: spawned.subreaperHeld,
      teardownTask: null,
      teardownDone: false,
      forgetTimer: null,
      detached: frame.detached === true,
      pumps: [],
      outputAbort: new AbortController(),
      droppedBytes: 0,
      outputGaps: [],
      flushQueued: false,
      teardownRequiredActivity: this.fallbackActivity,
      terminalSent: false,
      forgotten: false,
      aborted: false,
    };
    this.processes.set(frame.processId, state);
    const onReaped = () => {
      state.reaped = true;
      this.clearTimers(state);
    };
    void state.child.exited.then(onReaped, onReaped);
    if (timeoutMs > 0) {
      state.timer = setTimeout(() => {
        state.exit = { exitCode: null, signal: 'SIGTERM', timedOut: true };
        this.terminate(state, 'TERM');
      }, timeoutMs);
    }
    state.pumps.push(
      this.pump(state, 'stdout', spawned.stdout),
      this.pump(state, 'stderr', spawned.stderr)
    );
    void this.awaitExit(state);
    return { ok: true, processId: frame.processId };
  }

  /**
   * Starts the child inside the workload cgroup, so its memory counts against
   * the workload cap and not the wrapper's reserve. A host without a workload
   * cgroup starts it directly; a failed placement throws and nothing runs.
   */
  private spawn(
    frame: ControlPlaneSandboxProcessStartFrame,
    cwd: string,
    home: string,
    identity: WorkloadIdentity
  ): SandboxSpawn {
    const env = workloadEnvironment(frame.env, process.env, home);
    const admission = this.options.workloadCgroup?.() ?? 'unmanaged';
    if (admission === 'unavailable') throw new Error('The workload cgroup is unavailable');
    let placementLeaf: SetupCgroup | null = null;
    let execLeaf: ExecCgroupLeaf | null = null;
    if (admission !== 'unmanaged') {
      assertProgramExists(frame.argv[0] ?? '', cwd, env.PATH);
      if (admission.createExecLeaf !== undefined) {
        execLeaf = admission.createExecLeaf() ?? null;
        if (execLeaf === null) throw new Error('The per-command cgroup is unavailable');
        placementLeaf = execLeaf;
      } else {
        placementLeaf = admission;
      }
    }
    let execToken: string | null = null;
    if (execLeaf === null) {
      execToken = crypto.randomUUID();
      // Reserved by the KILO* prefix, so caller environment cannot displace it.
      env.KILO_SANDBOX_EXEC_TOKEN = execToken;
    }
    const subreaperHeld =
      execLeaf === null && process.platform === 'linux' ? acquireChildSubreaper() : false;
    if (admission === 'unmanaged') {
      try {
        const child = Bun.spawn({
          cmd: frame.argv,
          cwd,
          env,
          stdin: frame.stdin === undefined ? 'ignore' : new Blob([frame.stdin]),
          stdout: 'pipe',
          stderr: 'pipe',
          detached: true,
          uid: identity.uid,
          gid: identity.gid,
        });
        return {
          child: {
            pid: child.pid,
            exited: child.exited,
            get signalCode() {
              return typeof child.signalCode === 'string' ? child.signalCode : null;
            },
            kill(signal) {
              child.kill(signal);
            },
          },
          stdout: child.stdout,
          stderr: child.stderr,
          rootIdentity: captureRootIdentity(child.pid),
          execLeaf: null,
          execToken,
          subreaperHeld,
        };
      } catch (error) {
        if (subreaperHeld) releaseChildSubreaper();
        throw error;
      }
    }
    if (placementLeaf === null) {
      if (subreaperHeld) releaseChildSubreaper();
      throw new Error('The workload cgroup is unavailable');
    }
    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      const [command = '', ...args] = placedCommand(frame.argv, env, frame.stdin !== undefined);
      child = spawnGated(command, args, {
        cwd,
        env,
        stdio: 'pipe',
        detached: true,
        uid: identity.uid,
        gid: identity.gid,
      });
      const spawnedChild = child;
      const exited = Promise.withResolvers<number | null>();
      spawnedChild.once('exit', code => exited.resolve(code));
      spawnedChild.once('error', () => exited.resolve(null));
      const { pid } = spawnedChild;
      if (pid === undefined) throw new Error('The process has no pid');
      const rootIdentity = captureRootIdentity(pid);
      releaseIntoCgroup(placementLeaf, spawnedChild, frame.stdin);
      return {
        child: {
          pid,
          exited: exited.promise,
          get signalCode() {
            return spawnedChild.signalCode;
          },
          kill: signal => {
            spawnedChild.kill(signal);
          },
        },
        stdout: webStream(spawnedChild.stdout),
        stderr: webStream(spawnedChild.stderr),
        rootIdentity,
        execLeaf,
        execToken,
        subreaperHeld,
      };
    } catch (error) {
      if (execLeaf !== null) scheduleFailedExecLeafCleanup(execLeaf);
      if (subreaperHeld) releaseChildSubreaper();
      throw error;
    }
  }

  private async pump(
    state: ProcessState,
    stream: 'stdout' | 'stderr',
    readable: ReadableStream<Uint8Array>
  ): Promise<void> {
    const reader = readable.getReader();
    const signal = state.outputAbort.signal;
    const cancel = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || state.exited) break;
        if (value !== undefined && value.byteLength > 0) await this.ingest(state, stream, value);
      }
    } catch {
      // A killed process closes its streams; the exit frame is authoritative.
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }

  private enqueueRing<T>(state: ProcessState, operation: () => Promise<T>): Promise<T> {
    const run = state.ringTail.then(operation, operation);
    state.ringTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async ringHandleForWrite(state: ProcessState): Promise<RingBufferHandle> {
    if (state.ringHandle === null) {
      state.ringHandle = await fsp.open(state.ringPath, 'r+', 0o600);
    }
    return state.ringHandle;
  }

  private async closeRing(state: ProcessState): Promise<void> {
    const handle = state.ringHandle;
    if (handle === null) return;
    state.ringHandle = null;
    await handle.close();
  }

  private async ingest(
    state: ProcessState,
    stream: 'stdout' | 'stderr',
    value: Uint8Array
  ): Promise<void> {
    for (
      let batchStart = 0;
      batchStart < value.byteLength;
      batchStart += SANDBOX_EXEC_RING_WRITE_BATCH_BYTES
    ) {
      if (state.exited || state.aborted || state.forgotten) break;
      const batchEnd = Math.min(value.byteLength, batchStart + SANDBOX_EXEC_RING_WRITE_BATCH_BYTES);
      await this.enqueueRing(state, async () => {
        await this.appendBatch(state, stream, value, batchStart, batchEnd);
      });
      if (this.totalRingBytes > this.aggregateCap()) await this.ensureAggregateWithinCap();
    }
  }

  private async appendBatch(
    state: ProcessState,
    stream: 'stdout' | 'stderr',
    value: Uint8Array,
    start: number,
    end: number
  ): Promise<void> {
    if (state.exited || state.aborted || state.forgotten) return;
    const items: Array<{
      seq: number;
      rawBytes: number;
      lineBytes: number;
      batchOffset: number;
      record: RingRecord;
    }> = [];
    const buffers: Buffer[] = [];
    let batchOffset = 0;
    for (let offset = start; offset < end; offset += SANDBOX_EXEC_CHUNK_BYTES) {
      const slice = value.subarray(offset, Math.min(end, offset + SANDBOX_EXEC_CHUNK_BYTES));
      const record: RingRecord = {
        seq: state.nextSeq,
        stream,
        data: Buffer.from(slice).toString('base64'),
      };
      state.nextSeq += 1;
      state.lastSeq = record.seq;
      // The original slice length is the exact decoded size; never decode the
      // base64 payload again just to account for credit.
      const rawBytes = slice.byteLength;
      const buffer = Buffer.from(`${JSON.stringify(record)}\n`);
      items.push({
        seq: record.seq,
        rawBytes,
        lineBytes: buffer.length,
        batchOffset,
        record,
      });
      buffers.push(buffer);
      batchOffset += buffer.length;
    }
    if (items.length === 0) return;
    const batch = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
    if (batch === undefined) return;
    let itemIndex = 0;
    while (itemIndex < items.length) {
      if (state.aborted || state.forgotten) return;
      const item = items[itemIndex];
      if (item === undefined) return;
      // Write the not-yet-committed suffix as one async batch. If a trim
      // replaces the ring mid-batch, the loop rewrites the remaining suffix at
      // the new logical end; bytes written after the trimmed prefix are never
      // treated as committed.
      const handle = await this.ringHandleForWrite(state);
      await writeRingBytes(handle, batch.subarray(item.batchOffset), state.ringBytes);
      let trimRewroteRing = false;
      while (itemIndex < items.length) {
        const current = items[itemIndex];
        if (current === undefined) break;
        if (state.aborted || state.forgotten) return;
        const offset = state.ringBytes;
        state.ringIndex.push({
          seq: current.seq,
          offset,
          lineBytes: current.lineBytes,
          rawBytes: current.rawBytes,
        });
        state.ringBytes += current.lineBytes;
        this.totalRingBytes += current.lineBytes;
        let trimRewroteRingNow = false;
        if (state.ringBytes > this.perProcessCap()) {
          trimRewroteRingNow = await this.trimRing(state);
        }
        if (state.credit > 0 && !state.aborted && !state.forgotten) {
          const tail = state.ringIndex.at(-1);
          if (state.sentSeq === current.seq && tail !== undefined && tail.seq === current.seq) {
            // Unbacklogged output streams from memory without reading the ring
            // file; the record is already written for later replay.
            if (current.rawBytes > state.credit) {
              state.nextRecordBytes = current.rawBytes;
            } else if (
              this.options.send({
                type: 'sandbox.process.output',
                processId: state.processId,
                seq: current.seq,
                stream,
                data: current.record.data,
              })
            ) {
              state.credit -= current.rawBytes;
              state.nextRecordBytes = 0;
              state.sentSeq = current.seq + 1;
              state.sentOffset += current.lineBytes;
            }
          } else {
            await this.flush(state);
          }
        }
        itemIndex += 1;
        if (trimRewroteRingNow) {
          trimRewroteRing = true;
          break;
        }
      }
      if (!trimRewroteRing) break;
    }
  }

  /** Prune completed rings first, then trim live rings to the remaining budget. */
  private async ensureAggregateWithinCap(): Promise<void> {
    while (this.totalRingBytes > this.aggregateCap()) {
      let task = this.aggregateTrimTask;
      if (task === null) {
        task = this.runAggregateTrim()
          .catch(() => false)
          .finally(() => {
            if (this.aggregateTrimTask === task) this.aggregateTrimTask = null;
          });
        this.aggregateTrimTask = task;
      }
      // Stop when a trimming pass cannot reclaim anything (for example during
      // abortAll when every peer is already forgotten), so ingest cannot spin
      // forever and deadlock abortAll waiting on the pumps.
      if (!(await task)) return;
    }
  }

  private async runAggregateTrim(): Promise<boolean> {
    for (;;) {
      const cap = this.aggregateCap();
      if (this.totalRingBytes <= cap) return true;
      const limit = cap * 0.85;
      const excess = this.totalRingBytes - limit;
      const before = this.totalRingBytes;
      const absorbing = this.findAbsorbingPeer(excess);
      if (absorbing !== null) {
        let trimmed = false;
        await this.enqueueRing(absorbing, async () => {
          if (absorbing.forgotten || this.totalRingBytes <= limit) return;
          const currentExcess = this.totalRingBytes - limit;
          const newest = absorbing.ringIndex.at(-1);
          if (newest === undefined || absorbing.ringBytes - currentExcess < newest.lineBytes)
            return;
          trimmed = await this.trimRing(absorbing, absorbing.ringBytes - currentExcess, true);
        });
        if (trimmed && this.totalRingBytes < before) continue;
      }
      const peerBefore = this.totalRingBytes;
      await this.trimPeersToward(limit);
      if (this.totalRingBytes > cap) await this.dropWholePeers(cap);
      if (this.totalRingBytes <= cap) return true;
      if (this.totalRingBytes >= peerBefore) return false;
    }
  }

  private findAbsorbingPeer(excess: number): ProcessState | null {
    let completed: ProcessState | null = null;
    let live: ProcessState | null = null;
    for (const peer of this.processes.values()) {
      if (peer.forgotten || peer.ringBytes <= 0) continue;
      const newest = peer.ringIndex.at(-1);
      if (newest === undefined || peer.ringBytes - excess < newest.lineBytes) continue;
      if (peer.exited) {
        if (completed === null || peer.ringBytes > completed.ringBytes) completed = peer;
      } else if (live === null || peer.ringBytes > live.ringBytes) {
        live = peer;
      }
    }
    return completed ?? live;
  }

  private ringPeers(completed: boolean): ProcessState[] {
    const peers: ProcessState[] = [];
    for (const peer of this.processes.values()) {
      if (!peer.forgotten && peer.exited === completed && peer.ringBytes > 0) peers.push(peer);
    }
    return peers;
  }

  private async trimPeersToward(limit: number): Promise<void> {
    // Completed peers give up output first; never sort the whole process set.
    for (const completed of [true, false]) {
      for (const peer of this.ringPeers(completed)) {
        if (this.totalRingBytes <= limit) return;
        await this.enqueueRing(peer, async () => {
          if (peer.forgotten || this.totalRingBytes <= limit) return;
          const newest = peer.ringIndex.at(-1);
          if (newest === undefined) return;
          const absorbable = peer.ringBytes - newest.lineBytes;
          if (absorbable <= 0) return;
          const excess = this.totalRingBytes - limit;
          await this.trimRing(peer, peer.ringBytes - Math.min(excess, absorbable), true);
        });
      }
    }
  }

  private async dropWholePeers(cap: number): Promise<void> {
    for (const completed of [true, false]) {
      for (const peer of this.ringPeers(completed)) {
        if (this.totalRingBytes <= cap) return;
        await this.enqueueRing(peer, async () => {
          if (peer.forgotten || peer.ringBytes <= 0 || this.totalRingBytes <= cap) return;
          await this.trimRing(peer, 0, true);
        });
      }
    }
  }

  private perProcessCap(): number {
    return Math.min(
      this.options.perProcessRingBytes ?? SANDBOX_EXEC_RING_BYTES,
      SANDBOX_EXEC_RING_BYTES
    );
  }

  private aggregateCap(): number {
    return Math.min(
      this.options.aggregateRingBytes ?? SANDBOX_EXEC_AGGREGATE_RING_BYTES,
      SANDBOX_EXEC_AGGREGATE_RING_BYTES
    );
  }

  /**
   * Drops the oldest records until the tail fits its bound. The bound is by
   * bytes, never by sequence number, so a long-lived process with few records
   * is not trimmed just because its sequence numbers are large. Unsent records
   * get a 75% hysteresis bound so the next chunks do not rewrite the ring on
   * every append.
   */
  private async trimRing(
    state: ProcessState,
    targetBytes = this.perProcessCap() / 2,
    dropUnsent = false
  ): Promise<boolean> {
    const cap = this.perProcessCap();
    const unsentBound = cap * 0.75;
    const index = state.ringIndex;
    let keepStart = index.length;
    let bytes = 0;
    for (let position = index.length - 1; position >= 0; position -= 1) {
      const entry = index[position];
      if (entry === undefined) continue;
      const unsent = entry.seq >= state.sentSeq;
      // Under aggregate pressure `dropUnsent` shrinks every peer to the target;
      // otherwise sent output is pruned first and unsent output gets a
      // hysteresis bound below the cap.
      const bound = dropUnsent ? targetBytes : unsent ? unsentBound : Math.min(targetBytes, cap);
      if (bytes + entry.lineBytes > bound) break;
      bytes += entry.lineBytes;
      keepStart = position;
    }
    if (keepStart === 0) return true;
    const keep = index.slice(keepStart);
    const oldBytes = state.ringBytes;
    const sourceOffset = keep[0]?.offset ?? oldBytes;
    const retainedBytes = oldBytes - sourceOffset;
    let sentOffset = 0;
    for (const entry of keep) {
      if (entry.seq < state.sentSeq) sentOffset += entry.lineBytes;
    }
    const temporary = `${state.ringPath}.tmp`;
    let target: RingBufferHandle | null = null;
    let source: RingBufferHandle | null = null;
    let ownsSource = false;
    try {
      target = await fsp.open(temporary, 'w+', 0o600);
      if (retainedBytes > 0) {
        source = state.ringHandle;
        if (source === null) {
          source = await fsp.open(state.ringPath, 'r');
          ownsSource = true;
        }
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, retainedBytes));
        let copied = 0;
        while (copied < retainedBytes) {
          const want = Math.min(chunk.length, retainedBytes - copied);
          const result = await source.read(chunk, 0, want, sourceOffset + copied);
          if (result.bytesRead <= 0) throw new Error('The process output ring is incomplete');
          await writeRingBytes(target, chunk.subarray(0, result.bytesRead), copied);
          copied += result.bytesRead;
        }
      }
      await target.close();
      target = null;
      if (ownsSource && source !== null) {
        await source.close();
        source = null;
        ownsSource = false;
      }
    } catch {
      if (target !== null) await target.close().catch(() => undefined);
      if (ownsSource && source !== null) await source.close().catch(() => undefined);
      await fsp.unlink(temporary).catch(() => undefined);
      this.options.log?.('sandbox_exec_ring_trim_failed');
      return false;
    }
    try {
      await this.closeRing(state);
      await fsp.rename(temporary, state.ringPath);
    } catch {
      await fsp.unlink(temporary).catch(() => undefined);
      if (!state.exited && state.ringHandle === null) {
        try {
          state.ringHandle = await fsp.open(state.ringPath, 'r+', 0o600);
        } catch {
          // Leave the descriptor closed; the next append reports the failure.
        }
      }
      this.options.log?.('sandbox_exec_ring_trim_failed');
      return false;
    }
    // A finished process keeps its descriptor closed; the ring path is enough
    // for a later replay or aggregate trim.
    if (!state.exited && state.ringHandle === null) {
      try {
        state.ringHandle = await fsp.open(state.ringPath, 'r+', 0o600);
      } catch {
        // The ring file was replaced; commit bookkeeping to match it.
      }
    }
    for (let droppedIndex = 0; droppedIndex < keepStart; droppedIndex += 1) {
      const entry = index[droppedIndex];
      if (entry === undefined) continue;
      state.droppedBytes += entry.lineBytes;
      const last = state.outputGaps.at(-1);
      if (last !== undefined && entry.seq === last.toSeq + 1) last.toSeq = entry.seq;
      else if (state.outputGaps.length < 16)
        state.outputGaps.push({ fromSeq: entry.seq, toSeq: entry.seq, reason: 'ring_trim' });
    }
    for (const entry of keep) entry.offset -= sourceOffset;
    state.ringIndex = keep;
    state.ringBytes = retainedBytes;
    this.totalRingBytes -= oldBytes - retainedBytes;
    state.sentOffset = sentOffset;
    state.nextRecordBytes = 0;
    return true;
  }

  private async ringRange(
    state: ProcessState,
    offset: number,
    length: number
  ): Promise<RingRecord[]> {
    if (length <= 0) return [];
    let handle = state.ringHandle;
    let ownsHandle = false;
    if (handle === null) {
      handle = await fsp.open(state.ringPath, 'r');
      ownsHandle = true;
    }
    let text: string;
    try {
      const buffer = Buffer.allocUnsafe(length);
      await readRingBytes(handle, buffer, offset, length);
      text = buffer.toString('utf8');
    } finally {
      if (ownsHandle) await handle.close();
    }
    const records: RingRecord[] = [];
    for (const line of text.split('\n')) {
      if (line === '') continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof Reflect.get(parsed, 'seq') === 'number' &&
          typeof Reflect.get(parsed, 'data') === 'string'
        ) {
          records.push(parsed as RingRecord);
        }
      } catch {
        // A torn final line is ignored; records are appended atomically enough
        // for a bounded best-effort ring.
      }
    }
    return records;
  }

  private lowerBoundSeq(state: ProcessState, seq: number): number {
    const index = state.ringIndex;
    let low = 0;
    let high = index.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const entry = index[middle];
      if (entry !== undefined && entry.seq < seq) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private async flush(state: ProcessState): Promise<void> {
    if (state.aborted || state.forgotten) return;
    if (state.credit <= 0 || state.credit < state.nextRecordBytes) return;
    const index = state.ringIndex;
    const maxBatchBytes = 256 * 1024;
    let cursor = this.lowerBoundSeq(state, state.sentSeq);
    while (cursor < index.length && state.credit > 0) {
      if (state.aborted || state.forgotten) return;
      const first = index[cursor];
      if (first === undefined) return;
      if (first.rawBytes > state.credit) {
        state.nextRecordBytes = first.rawBytes;
        return;
      }
      let end = cursor;
      let lineBytes = 0;
      let rawBytes = 0;
      while (end < index.length) {
        const entry = index[end];
        if (entry === undefined) break;
        if (end > cursor && lineBytes + entry.lineBytes > maxBatchBytes) break;
        if (rawBytes + entry.rawBytes > state.credit) break;
        lineBytes += entry.lineBytes;
        rawBytes += entry.rawBytes;
        end += 1;
      }
      if (end === cursor) {
        end = cursor + 1;
        lineBytes = first.lineBytes;
      }
      let records: RingRecord[];
      try {
        records = await this.ringRange(state, first.offset, lineBytes);
      } catch {
        // A ring read is best-effort for streaming; the exit frame and a
        // later replay report the authoritative failure.
        return;
      }
      if (state.aborted || state.forgotten) return;
      let consumed = cursor;
      for (const record of records) {
        if (state.aborted || state.forgotten) return;
        const entry = index[consumed];
        if (entry === undefined) break;
        consumed += 1;
        if (entry.rawBytes > state.credit) {
          state.nextRecordBytes = entry.rawBytes;
          return;
        }
        if (
          !this.options.send({
            type: 'sandbox.process.output',
            processId: state.processId,
            seq: record.seq,
            stream: record.stream,
            data: record.data,
          })
        )
          return;
        state.credit -= entry.rawBytes;
        state.nextRecordBytes = 0;
        state.sentSeq = record.seq + 1;
        state.sentOffset += entry.lineBytes;
      }
      if (consumed === cursor) return;
      cursor = consumed;
    }
  }

  private scheduleFlush(state: ProcessState): void {
    if (state.flushQueued || state.aborted || state.forgotten) return;
    state.flushQueued = true;
    void this.enqueueRing(state, async () => {
      state.flushQueued = false;
      if (state.aborted || state.forgotten) return;
      try {
        await this.flush(state);
      } catch {
        // A ring read is best-effort for streaming; the exit frame and a
        // later replay report the authoritative failure.
      }
    }).catch(() => undefined);
  }

  /** The DO grants output credit; nothing streams while credit is zero. */
  credit(frame: ControlPlaneSandboxProcessCreditFrame): void {
    const state = this.processes.get(frame.processId);
    if (state === undefined) return;
    state.credit += frame.bytes;
    this.scheduleFlush(state);
  }

  signal(
    frame: ControlPlaneSandboxProcessSignalFrame
  ): { ok: true } | { ok: false; message: string } {
    const state = this.processes.get(frame.processId);
    if (state === undefined) return { ok: false, message: 'The process does not exist' };
    if (state.exited) return { ok: true };
    this.terminate(state, frame.signal);
    return { ok: true };
  }

  private clearTimers(state: ProcessState): void {
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    state.killTimer = null;
  }

  private terminate(state: ProcessState, signal: 'TERM' | 'KILL' | 'INT'): void {
    const mapped = signal === 'INT' ? 'SIGINT' : signal === 'KILL' ? 'SIGKILL' : 'SIGTERM';
    if (!state.reaped) this.signalProcessTree(state, mapped);
    if (signal === 'KILL') {
      this.clearTimers(state);
      void this.ensureTeardown(state);
      return;
    }
    if (state.reaped || state.killTimer !== null) return;
    state.killTimer = setTimeout(() => {
      state.killTimer = null;
      if (state.reaped) return;
      this.signalProcessTree(state, 'SIGKILL');
      void this.ensureTeardown(state);
    }, SANDBOX_EXEC_KILL_GRACE_MS);
    state.killTimer.unref?.();
  }

  private signalProcessTree(state: ProcessState, signal: NodeJS.Signals): void {
    this.signalRoot(state, signal);
    if (state.execLeaf !== null) {
      if (signal === 'SIGKILL') killExecCgroupLeaf(state.execLeaf, signal);
      else signalExecCgroupMembers(state.execLeaf, signal);
    } else if (!state.reaped) {
      void this.signalFallbackDescendants(state, signal);
    }
  }

  /**
   * Signals the root only while it is unreaped and its recorded start time
   * still matches; after reap the PID may belong to an unrelated process.
   */
  private signalRoot(state: ProcessState, signal: NodeJS.Signals): boolean {
    if (state.reaped) return false;
    const pid = state.child.pid;
    if (process.platform === 'linux') {
      if (state.rootIdentity === null) {
        try {
          state.child.kill(signal);
          return true;
        } catch {
          return false;
        }
      }
      try {
        const fresh = processIdentity(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
        if (
          fresh.identity !== state.rootIdentity.identity ||
          isKernelThread(fresh) ||
          !liveProcessState(fresh.state)
        ) {
          return false;
        }
        if (fresh.group === pid) process.kill(-pid, signal);
        else process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      try {
        if (state.reaped) return false;
        state.child.kill(signal);
        return true;
      } catch {
        return false;
      }
    }
  }

  private fallbackTokensFor(state: ProcessState): Set<string> {
    const tokens = new Set<string>();
    if (state.execToken !== null) tokens.add(state.execToken);
    for (const process of this.processes.values()) {
      if (!process.teardownDone && process.execToken !== null) tokens.add(process.execToken);
    }
    return tokens;
  }

  private hasActiveTeardown(): boolean {
    for (const state of this.processes.values()) {
      if (state.teardownTask !== null) return true;
    }
    return false;
  }

  private clearIdleFallbackSnapshot(): void {
    if (this.fallbackScanTask !== null || this.hasActiveTeardown()) return;
    this.fallbackSnapshot = null;
  }

  private invalidateFallbackSnapshot(): void {
    this.fallbackActivity += 1;
    this.fallbackSnapshot = null;
  }

  /**
   * Returns a full process scan. Completion scans never accept a cached
   * snapshot, but they may join a covering in-flight scan that started after
   * the caller's last required teardown activity. A request that needs a newly
   * added token chains a new scan that includes the union of tokens.
   */
  private fallbackScan(
    tokens: ReadonlySet<string>,
    fresh: boolean,
    requiredActivity = 0
  ): Promise<FallbackScan> {
    const covers = (scanned: ReadonlySet<string>): boolean => {
      for (const token of tokens) if (!scanned.has(token)) return false;
      return true;
    };
    if (!fresh) {
      const cached = this.fallbackSnapshot;
      if (
        cached !== null &&
        Date.now() - cached.scannedAt < FALLBACK_SCAN_TTL_MS &&
        (cached.activity ?? 0) >= requiredActivity &&
        covers(cached.tokens)
      ) {
        return Promise.resolve(cached);
      }
      const inFlight = this.fallbackScanTask;
      if (
        inFlight !== null &&
        covers(inFlight.tokens) &&
        (inFlight.startedActivity === null || inFlight.startedActivity >= requiredActivity)
      ) {
        return inFlight.promise;
      }
    } else {
      const inFlight = this.fallbackScanTask;
      if (
        inFlight !== null &&
        covers(inFlight.tokens) &&
        (inFlight.startedActivity === null || inFlight.startedActivity >= requiredActivity)
      ) {
        return inFlight.promise;
      }
    }
    const previous = this.fallbackScanTask;
    const scanTokens = new Set(tokens);
    if (previous !== null) {
      for (const token of previous.tokens) scanTokens.add(token);
    }
    const task = {
      tokens: scanTokens,
      promise: Promise.resolve<FallbackScan>(undefined as never),
      startedActivity: null as number | null,
    };
    const promise = (async (): Promise<FallbackScan> => {
      if (previous !== null) await previous.promise.catch(() => undefined);
      const startActivity = this.fallbackActivity;
      task.startedActivity = startActivity;
      const scan = await readFallbackScan(scanTokens);
      scan.activity = startActivity;
      if (this.hasActiveTeardown()) {
        const current = this.fallbackSnapshot;
        if (
          current === null ||
          scan.scannedAt >= current.scannedAt ||
          (scan.activity ?? 0) >= (current.activity ?? 0)
        ) {
          this.fallbackSnapshot = scan;
        }
      }
      return scan;
    })().finally(() => {
      if (this.fallbackScanTask?.promise === promise) this.fallbackScanTask = null;
      this.clearIdleFallbackSnapshot();
    });
    task.promise = promise;
    this.fallbackScanTask = task;
    return promise;
  }

  private async signalFallbackDescendants(
    state: ProcessState,
    signal: NodeJS.Signals,
    fresh = false
  ): Promise<boolean> {
    if (process.platform !== 'linux') return false;
    if (state.execToken === null && state.rootIdentity === null) return false;
    let scan: FallbackScan;
    try {
      scan = await this.fallbackScan(
        this.fallbackTokensFor(state),
        fresh,
        fresh ? state.teardownRequiredActivity : 0
      );
    } catch {
      return false;
    }
    return this.signalFallbackDescendantsFromScan(state, signal, scan);
  }

  private fallbackTargetsFromScan(state: ProcessState, scan: FallbackScan): ProcessIdentity[] {
    const token = state.execToken;
    const excluded = new Set<number>([1, process.pid, state.child.pid]);
    if (scan.ownGroup > 1) excluded.add(scan.ownGroup);
    if (scan.ownSession > 1) excluded.add(scan.ownSession);
    const targets = new Set<number>();
    const knownPids = new Set<number>();
    const knownGroups = new Set<number>();
    const knownSessions = new Set<number>();
    const seed = (identity: ProcessIdentity): void => {
      if (excluded.has(identity.pid)) return;
      targets.add(identity.pid);
      knownPids.add(identity.pid);
      if (identity.group > 1 && identity.group !== scan.ownGroup) knownGroups.add(identity.group);
      const session = identity.session ?? 0;
      if (session > 1 && session !== scan.ownSession) knownSessions.add(session);
    };
    if (token !== null) {
      for (const identity of scan.entries.values()) {
        if (
          excluded.has(identity.pid) ||
          isKernelThread(identity) ||
          !liveProcessState(identity.state)
        ) {
          continue;
        }
        if (scan.matchedTokens.get(identity.pid)?.includes(token) === true) seed(identity);
      }
    }
    const rootIdentity = state.rootIdentity;
    if (rootIdentity !== null) {
      const leader = scan.entries.get(rootIdentity.pid);
      const rootReused = leader !== undefined && leader.identity !== rootIdentity.identity;
      if (!rootReused) {
        // The recorded root group and session remain valid while its PID is free or still the
        // same process, so token-cleared descendants in that scope are still reachable after reap.
        // Only a root that led its own group or session owns that scope; an inherited group or
        // session can belong to unrelated processes and must not be seeded.
        if (rootIdentity.pid > 1) knownPids.add(rootIdentity.pid);
        if (
          rootIdentity.group === rootIdentity.pid &&
          rootIdentity.group > 1 &&
          rootIdentity.group !== scan.ownGroup
        ) {
          knownGroups.add(rootIdentity.group);
        }
        const session = rootIdentity.session ?? 0;
        if (session === rootIdentity.pid && session > 1 && session !== scan.ownSession) {
          knownSessions.add(session);
        }
      }
    }
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const identity of scan.entries.values()) {
        if (targets.has(identity.pid) || excluded.has(identity.pid)) continue;
        if (isKernelThread(identity) || !liveProcessState(identity.state)) continue;
        const session = identity.session ?? 0;
        if (
          knownPids.has(identity.parent) ||
          knownGroups.has(identity.group) ||
          knownSessions.has(session)
        ) {
          seed(identity);
          expanded = true;
        }
      }
    }
    const result: ProcessIdentity[] = [];
    for (const pid of targets) {
      const entry = scan.entries.get(pid);
      if (entry !== undefined && !excluded.has(pid)) result.push(entry);
    }
    return result;
  }

  private signalTargets(targets: readonly ProcessIdentity[], signal: NodeJS.Signals): boolean {
    let signaled = false;
    for (const entry of targets) {
      const pid = entry.pid;
      if (pid <= 1 || pid === process.pid) continue;
      try {
        // Revalidate the recorded identity immediately before signaling so a
        // reused PID is never signaled.
        const fresh = processIdentity(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
        if (
          fresh.identity !== entry.identity ||
          isKernelThread(fresh) ||
          !liveProcessState(fresh.state)
        ) {
          continue;
        }
        process.kill(pid, signal);
        signaled = true;
      } catch {
        // The descendant exited or changed identity before its signal.
      }
    }
    return signaled;
  }

  private signalFallbackDescendantsFromScan(
    state: ProcessState,
    signal: NodeJS.Signals,
    scan: FallbackScan
  ): boolean {
    return this.signalTargets(this.fallbackTargetsFromScan(state, scan), signal);
  }

  private ensureTeardown(state: ProcessState): Promise<void> {
    if (state.teardownTask !== null) return state.teardownTask;
    if (state.teardownDone) return Promise.resolve();
    // Completion scans must start after teardown begins, never join a scan
    // that started while the root was still able to fork descendants.
    this.invalidateFallbackSnapshot();
    state.teardownRequiredActivity = this.fallbackActivity;
    const task = this.runTeardown(state)
      .catch(() => undefined)
      .finally(() => {
        state.teardownDone = true;
        state.teardownTask = null;
        if (state.subreaperHeld) {
          state.subreaperHeld = false;
          releaseChildSubreaper();
        }
        this.clearIdleFallbackSnapshot();
      });
    state.teardownTask = task;
    return task;
  }

  private async runTeardown(state: ProcessState): Promise<void> {
    const deadline = Date.now() + 2_000;
    let discovered: ProcessIdentity[] = [];
    let lastDiscoveryAt = 0;
    let needsFreshScan = true;
    for (;;) {
      if (state.execLeaf !== null) {
        if (!execCgroupHasLiveMembers(state.execLeaf)) {
          if (removeExecCgroupLeaf(state.execLeaf)) break;
        } else {
          killExecCgroupLeaf(state.execLeaf, 'SIGKILL');
        }
      } else {
        const refreshDue =
          !needsFreshScan && Date.now() - lastDiscoveryAt >= SANDBOX_EXEC_TEARDOWN_REFRESH_MS;
        if (needsFreshScan || refreshDue) {
          let scan: FallbackScan;
          try {
            scan = await this.fallbackScan(
              this.fallbackTokensFor(state),
              true,
              state.teardownRequiredActivity
            );
          } catch {
            break;
          }
          lastDiscoveryAt = Date.now();
          needsFreshScan = false;
          discovered = this.fallbackTargetsFromScan(state, scan);
          if (discovered.length === 0) break;
          if (!this.signalTargets(discovered, 'SIGKILL')) break;
          state.teardownRequiredActivity = ++this.fallbackActivity;
        } else {
          const found = this.signalTargets(discovered, 'SIGKILL');
          if (found) {
            state.teardownRequiredActivity = ++this.fallbackActivity;
          } else {
            needsFreshScan = true;
            if (Date.now() >= deadline) break;
            continue;
          }
        }
        if (Date.now() >= deadline) break;
      }
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (state.execLeaf !== null) removeExecCgroupLeaf(state.execLeaf);
    // A leaf that could not be removed stays open: its descriptors resolve to the still-existing
    // directory, and closing them would leave procsPath pointing at a reusable descriptor number.
  }

  private async awaitExit(state: ProcessState): Promise<void> {
    let exitCode: number | null = null;
    try {
      exitCode = await state.child.exited;
    } catch {
      exitCode = null;
    }
    if (!state.reaped) {
      state.reaped = true;
      this.clearTimers(state);
    }
    // Descendants begin teardown immediately, before output drain, so they
    // cannot keep mutating the workspace or hold the pipes open.
    const teardown = this.ensureTeardown(state);
    // The child's exit does not mean its pipes are drained: a large final write
    // can still be in flight. Drain with a bound, then flush what the current
    // credit allows before the terminal frame.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.allSettled(state.pumps).then(() => true),
      new Promise<false>(resolve => {
        drainTimer = setTimeout(() => resolve(false), SANDBOX_EXEC_DRAIN_MS);
        drainTimer.unref?.();
      }),
    ]);
    if (drainTimer !== undefined) clearTimeout(drainTimer);
    await teardown;
    state.exited = true;
    this.clearIdleFallbackSnapshot();
    const signaled = state.child.signalCode;
    const exit: SandboxProcessExit = state.exit ?? {
      exitCode,
      signal: signaled,
      timedOut: false,
    };
    if (!drained) {
      state.outputAbort.abort();
      exit.error = 'output_drain_timeout';
    }
    if (state.droppedBytes > 0) {
      exit.droppedBytes = state.droppedBytes;
      exit.outputGaps = [...state.outputGaps];
    }
    state.exit = exit;
    await this.enqueueRing(state, async () => {
      if (state.forgotten) return;
      await this.flush(state);
      if (state.forgotten) return;
      const withheldBytes = this.unsentBytes(state);
      if (withheldBytes > 0) exit.withheldBytes = withheldBytes;
      this.options.sendExit(state.processId, exit);
      state.terminalSent = true;
      await this.closeRing(state);
    });
    if (state.forgotten) return;
    if (this.processes.get(state.processId) !== state) return;
    // Move the entry to the end, so completed entries stay in exit order.
    this.processes.delete(state.processId);
    this.processes.set(state.processId, state);
    state.forgetTimer = setTimeout(() => this.forget(state.processId), 5 * 60_000);
    state.forgetTimer.unref?.();
    this.dropOldestExits();
  }

  private dropOldestExits(): void {
    const exited = [...this.processes.values()].filter(state => state.exited && state.terminalSent);
    const excess =
      exited.length - (this.options.maxRetainedExits ?? SANDBOX_EXEC_MAX_RETAINED_EXITS);
    for (const state of exited.slice(0, Math.max(0, excess))) this.forget(state.processId);
  }

  /** Ring bytes the peer never received because no credit covered them. */
  private unsentBytes(state: ProcessState): number {
    return state.ringBytes - state.sentOffset;
  }

  /** Replays the ring from a sequence number, bounded by the caller's budget. */
  readOutput(
    processId: string,
    fromSeq: number,
    maxBytes: number
  ): Promise<Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }>> {
    const state = this.processes.get(processId);
    if (state === undefined)
      return Promise.reject(new Error('The process output ring is unavailable'));
    return this.enqueueRing(state, async () => {
      if (state.forgotten || this.processes.get(processId) !== state)
        throw new Error('The process output ring is unavailable');
      const index = state.ringIndex;
      const cursor = this.lowerBoundSeq(state, fromSeq);
      let bytes = 0;
      let end = cursor;
      while (end < index.length) {
        const entry = index[end];
        if (entry === undefined) break;
        if (bytes + entry.rawBytes > maxBytes) break;
        bytes += entry.rawBytes;
        end += 1;
      }
      if (end === cursor) return [];
      const first = index[cursor];
      const last = index[end - 1];
      if (first === undefined || last === undefined) return [];
      const records = await this.ringRange(
        state,
        first.offset,
        last.offset + last.lineBytes - first.offset
      );
      if (state.forgotten || this.processes.get(processId) !== state)
        throw new Error('The process output ring is unavailable');
      const chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> = [];
      for (const record of records) {
        if (record.seq < fromSeq) continue;
        chunks.push({ seq: record.seq, stream: record.stream, data: record.data });
      }
      return chunks;
    });
  }

  /** Drops one finished process and its ring file. */
  forget(processId: string): void {
    const state = this.processes.get(processId);
    if (state === undefined || !state.exited || !state.terminalSent || state.forgotten) return;
    if (state.forgetTimer !== null) clearTimeout(state.forgetTimer);
    state.forgotten = true;
    this.processes.delete(processId);
    if (state.execLeaf !== null) closeExecCgroupLeaf(state.execLeaf);
    this.invalidateFallbackSnapshot();
    this.clearIdleFallbackSnapshot();
    void this.enqueueRing(state, async () => {
      // Subtract after any trim already queued for this ring so the aggregate
      // counter is never debited twice, then release the ring file.
      this.totalRingBytes -= state.ringBytes;
      state.ringBytes = 0;
      state.ringIndex = [];
      await this.closeRing(state).catch(() => undefined);
      await fsp.unlink(state.ringPath).catch(() => undefined);
    }).catch(() => undefined);
  }

  /** Terminates every process and removes the ring directory. */
  async abortAll(): Promise<void> {
    const deadline = Date.now() + 2_000;
    for (const state of this.processes.values()) {
      this.clearTimers(state);
      state.aborted = true;
      if (state.reaped && !state.exited) state.outputAbort.abort();
      if (!state.reaped) this.terminate(state, 'KILL');
      else if (!state.teardownDone) void this.ensureTeardown(state);
    }
    while (Date.now() < deadline) {
      for (const state of this.processes.values()) {
        state.aborted = true;
        if (state.reaped && !state.exited) state.outputAbort.abort();
        if (!state.reaped) this.signalProcessTree(state, 'SIGKILL');
        if (!state.teardownDone) void this.ensureTeardown(state);
      }
      if (this.liveProcesses === 0 && this.teardownsSettled()) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const states = [...this.processes.values()];
    for (const state of states) {
      if (state.forgetTimer !== null) clearTimeout(state.forgetTimer);
      state.aborted = true;
      state.forgotten = true;
      state.outputAbort.abort();
      if (state.execLeaf !== null) closeExecCgroupLeaf(state.execLeaf);
    }
    await Promise.allSettled(states.map(state => Promise.allSettled(state.pumps)));
    await Promise.allSettled(
      states.map(state =>
        this.enqueueRing(state, async () => {
          await this.closeRing(state).catch(() => undefined);
        })
      )
    );
    this.processes.clear();
    this.totalRingBytes = 0;
    this.invalidateFallbackSnapshot();
    this.fallbackSnapshot = null;
    this.aggregateTrimTask = null;
    await this.fallbackScanTask?.promise.catch(() => undefined);
    this.fallbackSnapshot = null;
    if (this.ringRoot !== null) {
      await fsp.rm(this.ringRoot, { recursive: true, force: true }).catch(() => undefined);
      this.ringRoot = null;
    }
  }

  private teardownsSettled(): boolean {
    for (const state of this.processes.values()) {
      if (!state.teardownDone) return false;
    }
    return true;
  }
}
