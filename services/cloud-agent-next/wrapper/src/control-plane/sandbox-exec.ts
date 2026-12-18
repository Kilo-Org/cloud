import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { separatesFromWrapper, type WorkloadIdentity } from './workload-identity.js';
import { SANDBOX_PROCESS_INVENTORY_MAX } from '../../../src/shared/control-plane-protocol.js';
import type {
  SandboxProcessInventoryEntry,
  ControlPlaneSandboxProcessCreditFrame,
  ControlPlaneSandboxProcessOutputFrame,
  ControlPlaneSandboxProcessSignalFrame,
  ControlPlaneSandboxProcessStartFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  RESERVED_ENV_VARS,
  RESERVED_ENV_VAR_PREFIXES,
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
/** Bound on re-sending SIGKILL to owned descendants until they exit. */
const SANDBOX_EXEC_CONTAIN_MS = 2_000;

const INHERITED_GIT_CREDENTIALS = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GITLAB_OAUTH_TOKEN',
  'BITBUCKET_TOKEN',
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
  /** HOME the workload processes see. Defaults to the identity's home. */
  home?: string;
  /** Test-only: allow the current uid as a workload stand-in. */
  allowUnseparatedIdentityForTest?: boolean;
  /** Test-only: run the spawn gate even when the cgroup is unavailable. */
  forceSpawnGateForTest?: boolean;
  /** Test-only: allow starts without cgroup containment. */
  allowUncontainedForTest?: boolean;
  /** Test-only: override per-process cgroup creation. */
  createCgroupForTest?: () => SandboxProcessCgroup | undefined;
  /** Byte-credit default granted when the DO has not granted any. */
  initialCreditBytes?: number;
  perProcessRingBytes?: number;
  aggregateRingBytes?: number;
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

type ProcessState = {
  processId: string;
  child: ReturnType<typeof Bun.spawn>;
  ringPath: string;
  ringFd: number;
  ringBytes: number;
  ringIndex: RingIndexEntry[];
  nextSeq: number;
  sentSeq: number;
  sentOffset: number;
  nextRecordBytes: number;
  lastSeq: number;
  credit: number;
  exited: boolean;
  /** True as soon as the root child has been reaped, before draining exits. */
  reaped: boolean;
  exit: SandboxProcessExit | null;
  timer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  detached: boolean;
  pumps: Promise<void>[];
  outputAbort: AbortController;
  /** Ring bytes dropped to keep the per-process and aggregate budgets. */
  droppedBytes: number;
  outputGaps: SandboxOutputGap[];
  rootIdentity: ProcStat | null;
  token: string;
  markerPath: string | null;
  cgroup: SandboxProcessCgroup | null;
  /** True once the root process is confirmed to be inside `cgroup`. */
  cgroupPlaced: boolean;
  /** True once cleanup has taken over this state. */
  disposed: boolean;
};

type ProcStat = {
  pid: number;
  state: string;
  parent: number;
  group: number;
  session: number;
  identity: string;
};

export type SandboxProcessCgroup = {
  directory: string;
  relative: string;
  procs: string;
  kill: string;
};

type ProcSnapshot = {
  entries: Map<number, ProcStat>;
  tokens: Map<string, number[]>;
  markers: Map<string, number[]>;
};

type CgroupCleanup = {
  directory: string;
  state: ProcessState | null;
  attemptsLeft: number;
  timer: ReturnType<typeof setTimeout> | null;
};

const SANDBOX_PROCESS_TOKEN_ENV = 'KILO_SANDBOX_PROCESS_TOKEN';
const SANDBOX_PROCESS_MARKER_FD = 3;
const PROC_ROOT = '/proc';
const CGROUP_ROOT = '/sys/fs/cgroup';
const CGROUP_FS_MAGIC = 0x63677270;
const CGROUP_REMOVAL_ATTEMPTS = 60;
const CGROUP_REMOVAL_RETRY_MS = 50;
const PROC_SCAN_CONCURRENCY = 32;
// Keep the shell gate in sync with the gate used by the wrapper's other
// containment paths: it waits for one line on stdin before replacing itself
// with the workload command, so cgroup placement completes before any fork.
const SPAWN_GATE_PREFIX = 'IFS= read -r start && [ "$start" = start ]';
const SPAWN_GATE_EXEC = 'exec "$@"';
const SPAWN_GATE_SCRIPT = `${SPAWN_GATE_PREFIX} && ${SPAWN_GATE_EXEC}`;
const SPAWN_GATE_START = 'start\n';
const SHELL_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isDeferredGateEnvVar(name: string): boolean {
  return (
    name.startsWith('LD_') ||
    name.startsWith('DYLD_') ||
    name.startsWith('BASH_FUNC_') ||
    name === 'BASH_ENV' ||
    name === 'ENV' ||
    name === 'SHELLOPTS' ||
    name === 'BASHOPTS' ||
    name === 'GLIBC_TUNABLES'
  );
}

function isReadOnlyShellEnvVar(name: string): boolean {
  return name === 'SHELLOPTS' || name === 'BASHOPTS';
}

function quoteShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function spawnGateScript(restored: Record<string, string>): string {
  const entries = Object.entries(restored);
  if (entries.length === 0) return SPAWN_GATE_SCRIPT;
  const exports = entries.map(([name, value]) => `${name}=${quoteShellLiteral(value)}`).join(' ');
  return `${SPAWN_GATE_PREFIX} && export ${exports} && ${SPAWN_GATE_EXEC}`;
}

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
    const url = URL.parse(value);
    if (
      (url?.protocol === 'http:' || url?.protocol === 'https:') &&
      url.hostname !== '' &&
      url.username === '' &&
      url.password === ''
    ) {
      workload[key] = value;
    }
  }
  return { wrapper, workload };
}

/** True when one workload name is platform-owned and must never be passed through. */
export function isReservedWorkloadEnvVar(name: string): boolean {
  return (
    (RESERVED_ENV_VARS as readonly string[]).includes(name) ||
    RESERVED_ENV_VAR_PREFIXES.some(prefix => name.startsWith(prefix)) ||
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

function isLiveProcState(state: string): boolean {
  return state !== 'Z' && state !== 'X' && state !== 'x';
}

function procDepth(pid: number, entries: Map<number, ProcStat>): number {
  const seen = new Set<number>([pid]);
  let depth = 0;
  let parent = entries.get(pid)?.parent;
  while (parent !== undefined && parent > 1 && parent !== process.pid && !seen.has(parent)) {
    seen.add(parent);
    const info = entries.get(parent);
    if (info === undefined) break;
    depth += 1;
    parent = info.parent;
  }
  return depth;
}

/**
 * Orders processes with each parent before its descendants. A shell waiting on
 * a child resumes its script when the child dies, so signaling a child first
 * can let a workload run one more command before its own signal arrives.
 */
function orderParentFirst<T>(
  items: Iterable<T>,
  pidOf: (item: T) => number,
  entries: Map<number, ProcStat>
): T[] {
  const depths = new Map<number, number>();
  const depth = (pid: number): number => {
    let value = depths.get(pid);
    if (value === undefined) {
      value = procDepth(pid, entries);
      depths.set(pid, value);
    }
    return value;
  };
  return [...items].sort((left, right) => {
    const leftPid = pidOf(left);
    const rightPid = pidOf(right);
    return depth(leftPid) - depth(rightPid) || leftPid - rightPid;
  });
}

function parseProcStat(pid: number, text: string): ProcStat | undefined {
  if (!text.startsWith(`${pid} (`)) return undefined;
  const close = text.lastIndexOf(')');
  if (close < 0 || text[close + 1] !== ' ') return undefined;
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const parent = Number(fields[1]);
  const group = Number(fields[2]);
  const session = Number(fields[3]);
  const starttime = fields[19];
  if (
    state === undefined ||
    !/^[A-Za-z]$/.test(state) ||
    !Number.isSafeInteger(parent) ||
    parent < 0 ||
    !Number.isSafeInteger(group) ||
    group < 0 ||
    !Number.isSafeInteger(session) ||
    session < 0 ||
    starttime === undefined ||
    !/^\d+$/.test(starttime)
  ) {
    return undefined;
  }
  return { pid, state, parent, group, session, identity: `${pid}:${starttime}` };
}

function readProcStat(pid: number): ProcStat | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return parseProcStat(pid, fs.readFileSync(`${PROC_ROOT}/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
}

async function readProcStatAsync(pid: number): Promise<ProcStat | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    return parseProcStat(pid, await fsp.readFile(`${PROC_ROOT}/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
}

function parsePidList(value: string): number[] {
  const pids: number[] = [];
  for (const line of value.split('\n')) {
    const trimmed = line.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

async function processInCgroupAsync(pid: number, relative: string): Promise<boolean> {
  try {
    const membership = await fsp.readFile(`${PROC_ROOT}/${pid}/cgroup`, 'utf8');
    return membership
      .split('\n')
      .some(line => line.startsWith('0::') && line.slice(3) === relative);
  } catch {
    return false;
  }
}

function isErofs(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EROFS';
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function remountCgroupWritable(target: string): void {
  spawnSync('mount', ['-o', 'remount,rw', target], { stdio: 'ignore' });
}

function createSandboxProcessCgroup(): SandboxProcessCgroup | undefined {
  if (process.platform !== 'linux') return undefined;
  let directory: string | undefined;
  try {
    const membership = fs
      .readFileSync(`${PROC_ROOT}/self/cgroup`, 'utf8')
      .split('\n')
      .find(line => line.startsWith('0::'))
      ?.slice(3);
    if (
      membership === undefined ||
      !path.posix.isAbsolute(membership) ||
      path.posix.normalize(membership) !== membership
    ) {
      return undefined;
    }
    const parent = path.join(CGROUP_ROOT, membership);
    if (fs.statfsSync(parent).type !== CGROUP_FS_MAGIC) return undefined;
    const name = `kilo-sandbox-exec-${crypto.randomUUID()}`;
    directory = path.join(parent, name);
    try {
      fs.mkdirSync(directory);
    } catch (error) {
      if (!isErofs(error)) throw error;
      remountCgroupWritable(parent);
      fs.mkdirSync(directory);
    }
    const procs = path.join(directory, 'cgroup.procs');
    if (!fs.existsSync(procs)) throw new Error('cgroup.procs unavailable');
    return {
      directory,
      relative: path.posix.join(membership, name),
      procs,
      kill: path.join(directory, 'cgroup.kill'),
    };
  } catch {
    if (directory !== undefined) {
      try {
        fs.rmdirSync(directory);
      } catch {
        // The leaf was never created or disappeared with the failure.
      }
    }
    return undefined;
  }
}

function programLookup(
  program: string,
  env: Record<string, string>,
  cwd: string
): 'found' | 'missing' | 'unknown' {
  if (program === '') return 'missing';
  // Keep relative lookups anchored to the raw cwd string so a pinned
  // `/proc/self/fd/<fd>` path is traversed by the kernel before `..` instead of
  // being lexically collapsed by `path.resolve`.
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`;
  if (program.includes('/')) {
    const candidate = path.isAbsolute(program) ? program : `${base}${program}`;
    try {
      fs.statSync(candidate);
      return 'found';
    } catch (error) {
      return isEnoent(error) ? 'missing' : 'unknown';
    }
  }
  let unknown = false;
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    const directory = entry === '' ? '.' : entry;
    const candidate = path.isAbsolute(directory)
      ? `${directory.endsWith('/') ? directory : `${directory}/`}${program}`
      : `${base}${directory}/${program}`;
    try {
      fs.statSync(candidate);
      return 'found';
    } catch (error) {
      if (!isEnoent(error)) unknown = true;
    }
  }
  return unknown ? 'unknown' : 'missing';
}

type SpawnGateSink = {
  write(chunk: string | Uint8Array): unknown;
  flush(): unknown;
  end(): unknown;
};

async function writeSpawnGateData(sink: SpawnGateSink, input: string): Promise<void> {
  const bytes = Buffer.from(input);
  let offset = 0;
  let flushedAfterZero = false;
  while (offset < bytes.byteLength) {
    const chunk = offset === 0 ? bytes : bytes.subarray(offset);
    const written = await Promise.resolve(sink.write(chunk));
    if (written === true) return;
    if (typeof written !== 'number' || written < 0) {
      throw new Error('The spawn gate write failed');
    }
    if (written === 0) {
      if (flushedAfterZero) throw new Error('The spawn gate write stalled');
      flushedAfterZero = true;
      await Promise.resolve(sink.flush());
      continue;
    }
    flushedAfterZero = false;
    offset += written;
    if (offset < bytes.byteLength) {
      await Promise.resolve(sink.flush());
    }
  }
}

async function releaseSpawnGate(
  child: { stdin?: unknown },
  input: string | undefined
): Promise<void> {
  if (typeof child.stdin !== 'object' || child.stdin === null) return;
  const sink = child.stdin as Partial<SpawnGateSink>;
  if (
    typeof sink.write !== 'function' ||
    typeof sink.flush !== 'function' ||
    typeof sink.end !== 'function'
  ) {
    return;
  }
  try {
    await writeSpawnGateData(sink as SpawnGateSink, SPAWN_GATE_START);
    if (input !== undefined && input.length > 0) {
      await writeSpawnGateData(sink as SpawnGateSink, input);
    }
    await Promise.resolve(sink.flush());
    await Promise.resolve(sink.end());
  } catch {
    try {
      await Promise.resolve(sink.end());
    } catch {
      // The gate already exited.
    }
  }
}

async function readProcessEnvironAsync(pid: number): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return await fsp.readFile(`${PROC_ROOT}/${pid}/environ`, 'latin1');
  } catch {
    return null;
  }
}

async function readProcessMarkerAsync(pid: number): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return await fsp.readlink(`${PROC_ROOT}/${pid}/fd/${SANDBOX_PROCESS_MARKER_FD}`);
  } catch {
    return null;
  }
}

async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  visit: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await visit(items[index]);
    }
  });
  await Promise.all(workers);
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
  private readonly cgroupCleanups = new Map<string, CgroupCleanup>();
  private readonly options: SandboxExecOptions;
  private ringRoot: string | null = null;
  private totalRingBytes = 0;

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
      .filter(state => state.exited && state.exit !== null)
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
    const ringPath = path.join(this.root(), `${encodeURIComponent(frame.processId)}.ring`);
    let ringFd: number;
    try {
      ringFd = fs.openSync(ringPath, 'w+', 0o600);
    } catch {
      resolved.close();
      this.options.log?.('sandbox_exec_ring_unavailable');
      return { ok: false, code: 'unavailable', message: 'The output ring is unavailable' };
    }
    let child: ReturnType<typeof Bun.spawn>;
    const token = crypto.randomUUID();
    const cgroup =
      this.options.createCgroupForTest !== undefined
        ? this.options.createCgroupForTest()
        : createSandboxProcessCgroup();
    if (cgroup === undefined && this.options.allowUncontainedForTest !== true) {
      this.options.log?.('sandbox_exec_uncontained');
      fs.closeSync(ringFd);
      fs.rmSync(ringPath, { force: true });
      resolved.close();
      return {
        ok: false,
        code: 'unavailable',
        message: 'Process containment is unavailable in this sandbox image',
      };
    }
    let markerFile: string | null = null;
    let markerPath: string | null = null;
    let markerFd: number | undefined;
    if (process.platform === 'linux') {
      const rawMarkerPath = path.join(this.root(), `${token}.marker`);
      try {
        markerFd = fs.openSync(rawMarkerPath, fs.constants.O_CREAT | fs.constants.O_RDONLY, 0o600);
        markerFile = rawMarkerPath;
        markerPath = fs.realpathSync(rawMarkerPath);
      } catch {
        if (markerFd !== undefined) {
          try {
            fs.closeSync(markerFd);
          } catch {
            // The descriptor never opened.
          }
          markerFd = undefined;
        }
        if (markerFile !== null) fs.rmSync(markerFile, { force: true });
        if (cgroup !== undefined) {
          try {
            fs.rmdirSync(cgroup.directory);
          } catch {
            // The leaf was never created or disappeared with the failure.
          }
        }
        fs.closeSync(ringFd);
        fs.rmSync(ringPath, { force: true });
        resolved.close();
        this.options.log?.('sandbox_exec_marker_unavailable');
        return { ok: false, code: 'unavailable', message: 'The containment marker is unavailable' };
      }
    }
    const gate =
      frame.argv.length > 0 &&
      (cgroup !== undefined || this.options.forceSpawnGateForTest === true);
    try {
      const env = workloadEnvironment(frame.env, process.env, home);
      env[SANDBOX_PROCESS_TOKEN_ENV] = token;
      let cmd = frame.argv;
      let spawnEnv = env;
      if (gate) {
        const program = frame.argv[0];
        if (program === undefined || programLookup(program, env, resolved.cwd) === 'missing') {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        const restored: Record<string, string> = {};
        spawnEnv = { ...env };
        for (const name of Object.keys(spawnEnv)) {
          if (!isDeferredGateEnvVar(name)) continue;
          const value = spawnEnv[name];
          delete spawnEnv[name];
          if (
            value !== undefined &&
            !isReadOnlyShellEnvVar(name) &&
            SHELL_ENV_NAME.test(name) &&
            !value.includes('\0')
          ) {
            restored[name] = value;
          }
        }
        cmd = ['/bin/sh', '-c', spawnGateScript(restored), 'kilo-sandbox-exec', ...frame.argv];
      }
      if (markerFd !== undefined) {
        child = Bun.spawn({
          cmd,
          cwd: resolved.cwd,
          env: spawnEnv,
          stdio: [
            gate ? 'pipe' : frame.stdin === undefined ? 'ignore' : new Blob([frame.stdin]),
            'pipe',
            'pipe',
            markerFd,
          ],
          detached: true,
          uid: identity.uid,
          gid: identity.gid,
        });
      } else {
        child = Bun.spawn({
          cmd,
          cwd: resolved.cwd,
          env: spawnEnv,
          stdin: gate ? 'pipe' : frame.stdin === undefined ? 'ignore' : new Blob([frame.stdin]),
          stdout: 'pipe',
          stderr: 'pipe',
          detached: true,
          uid: identity.uid,
          gid: identity.gid,
        });
      }
    } catch (error) {
      if (markerFile !== null) fs.rmSync(markerFile, { force: true });
      if (cgroup !== undefined) {
        try {
          fs.rmdirSync(cgroup.directory);
        } catch {
          // The leaf was never created or disappeared with the failure.
        }
      }
      fs.closeSync(ringFd);
      fs.rmSync(ringPath, { force: true });
      this.options.log?.('sandbox_exec_spawn_failed');
      return spawnRefusal(error, frame.argv[0] ?? '');
    } finally {
      if (markerFd !== undefined) {
        try {
          fs.closeSync(markerFd);
        } catch {
          // The descriptor was already closed.
        }
      }
      resolved.close();
    }
    const rootPid = typeof child.pid === 'number' ? child.pid : undefined;
    const rootIdentity = rootPid === undefined ? null : (readProcStat(rootPid) ?? null);
    const state: ProcessState = {
      processId: frame.processId,
      child,
      ringPath,
      ringFd,
      ringBytes: 0,
      ringIndex: [],
      nextSeq: 0,
      sentSeq: 0,
      sentOffset: 0,
      nextRecordBytes: 0,
      lastSeq: 0,
      credit: this.options.initialCreditBytes ?? 0,
      exited: false,
      reaped: false,
      exit: null,
      timer: null,
      killTimer: null,
      detached: frame.detached === true,
      pumps: [],
      outputAbort: new AbortController(),
      droppedBytes: 0,
      outputGaps: [],
      rootIdentity,
      token,
      markerPath,
      cgroup: cgroup ?? null,
      cgroupPlaced: false,
      disposed: false,
    };
    if (cgroup === undefined) {
      this.processes.set(frame.processId, state);
      this.options.log?.('sandbox_exec_uncontained');
    } else if (this.placeProcessInCgroup(state)) {
      this.processes.set(frame.processId, state);
    } else {
      this.options.log?.('sandbox_exec_uncontained');
      if (this.options.allowUncontainedForTest !== true) {
        // The spawn gate keeps the command blocked before it can fork, so a
        // failed placement can stop the root and refuse the start instead of
        // running the command without containment.
        state.disposed = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // The blocked gate already exited.
        }
        try {
          const gateInput = child.stdin as { end?: () => unknown } | undefined;
          void Promise.resolve(gateInput?.end?.()).catch(() => undefined);
        } catch {
          // The blocked gate already exited.
        }
        for (const stream of [child.stdout, child.stderr]) {
          if (
            typeof stream === 'object' &&
            stream !== null &&
            'cancel' in stream &&
            typeof stream.cancel === 'function'
          ) {
            try {
              void Promise.resolve(stream.cancel()).catch(() => undefined);
            } catch {
              // The stream was already closed.
            }
          }
        }
        void child.exited.catch(() => undefined);
        if (markerPath !== null) fs.rmSync(markerPath, { force: true });
        this.closeRing(state);
        fs.rmSync(ringPath, { force: true });
        this.queueCgroupRemoval(state);
        return {
          ok: false,
          code: 'unavailable',
          message: 'Process containment is unavailable in this sandbox image',
        };
      }
      this.processes.set(frame.processId, state);
      this.queueCgroupRemoval(state);
    }
    if (gate) void releaseSpawnGate(child, frame.stdin);
    if (timeoutMs > 0) {
      state.timer = setTimeout(() => {
        if (state.disposed || state.reaped || state.exited) return;
        state.exit = { exitCode: null, signal: 'SIGTERM', timedOut: true };
        void this.terminate(state, 'TERM');
      }, timeoutMs);
    }
    state.pumps.push(
      this.pump(state, 'stdout', child.stdout as ReadableStream<Uint8Array>),
      this.pump(state, 'stderr', child.stderr as ReadableStream<Uint8Array>)
    );
    void this.awaitExit(state);
    return { ok: true, processId: frame.processId };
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
        if (value !== undefined && value.byteLength > 0) this.ingest(state, stream, value);
      }
    } catch {
      // A killed process closes its streams; the exit frame is authoritative.
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }

  private ingest(state: ProcessState, stream: 'stdout' | 'stderr', value: Uint8Array): void {
    for (let offset = 0; offset < value.byteLength; offset += SANDBOX_EXEC_CHUNK_BYTES) {
      const slice = value.subarray(offset, offset + SANDBOX_EXEC_CHUNK_BYTES);
      const record: RingRecord = {
        seq: state.nextSeq,
        stream,
        data: Buffer.from(slice).toString('base64'),
      };
      state.nextSeq += 1;
      state.lastSeq = record.seq;
      const entry = this.appendRing(state, record);
      // Stream already-granted credit before the process exits; a busy stdout
      // must not wait for the next credit frame.
      if (state.credit > 0) {
        const tail = state.ringIndex.at(-1);
        if (state.sentSeq === record.seq && tail !== undefined && tail.seq === record.seq) {
          // Unbacklogged output streams from memory without touching the ring
          // file; the record is already durable in the ring for later replay.
          if (entry.rawBytes > state.credit) {
            state.nextRecordBytes = entry.rawBytes;
          } else if (
            this.options.send({
              type: 'sandbox.process.output',
              processId: state.processId,
              seq: record.seq,
              stream,
              data: record.data,
            })
          ) {
            state.credit -= entry.rawBytes;
            state.nextRecordBytes = 0;
            state.sentSeq = record.seq + 1;
            state.sentOffset += entry.lineBytes;
          }
        } else {
          this.flush(state);
        }
      }
    }
  }

  private appendRing(state: ProcessState, record: RingRecord): RingIndexEntry {
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line);
    const rawBytes = Buffer.byteLength(record.data, 'base64');
    const offset = state.ringBytes;
    fs.writeSync(state.ringFd, line);
    const entry: RingIndexEntry = { seq: record.seq, offset, lineBytes, rawBytes };
    state.ringIndex.push(entry);
    state.ringBytes += lineBytes;
    this.totalRingBytes += lineBytes;
    if (state.ringBytes > this.perProcessCap()) this.trimRing(state);
    if (this.totalRingBytes > this.aggregateCap()) this.trimAggregate();
    return entry;
  }

  /** Prune completed rings first, then trim live rings to the remaining budget. */
  private trimAggregate(): void {
    const cap = this.aggregateCap();
    const peers = [...this.processes.values()]
      .filter(candidate => candidate.ringBytes > 0)
      .sort(
        (left, right) =>
          Number(right.exited) - Number(left.exited) || right.ringBytes - left.ringBytes
      );
    // Aim for the hysteresis target without emptying a small ring that cannot
    // absorb the whole excess: a larger peer can give up older records instead.
    this.trimAggregateToward(peers, cap * 0.85);
    if (this.totalRingBytes <= cap) return;
    // Keeping one record in every peer can still exceed the hard cap; drop
    // whole rings as a last resort.
    for (const peer of peers) {
      if (this.totalRingBytes <= cap) return;
      this.trimRing(peer, 0, true);
    }
  }

  private trimAggregateToward(peers: ProcessState[], limit: number): void {
    for (const peer of peers) {
      if (this.totalRingBytes <= limit) return;
      const excess = this.totalRingBytes - limit;
      const newest = peer.ringIndex.at(-1);
      if (newest === undefined || peer.ringBytes - excess < newest.lineBytes) continue;
      this.trimRing(peer, peer.ringBytes - excess, true);
      return;
    }
    // No single peer can cover the excess; take what each can give up while
    // keeping its newest record.
    for (const peer of peers) {
      if (this.totalRingBytes <= limit) return;
      const newest = peer.ringIndex.at(-1);
      if (newest === undefined) continue;
      const absorbable = peer.ringBytes - newest.lineBytes;
      if (absorbable <= 0) continue;
      const excess = this.totalRingBytes - limit;
      this.trimRing(peer, peer.ringBytes - Math.min(excess, absorbable), true);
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
  private trimRing(
    state: ProcessState,
    targetBytes = this.perProcessCap() / 2,
    dropUnsent = false
  ): void {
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
    if (keepStart === 0) return;
    const keep = index.slice(keepStart);
    for (let droppedIndex = 0; droppedIndex < keepStart; droppedIndex += 1) {
      const entry = index[droppedIndex];
      if (entry === undefined) continue;
      state.droppedBytes += entry.lineBytes;
      const last = state.outputGaps.at(-1);
      if (last !== undefined && entry.seq === last.toSeq + 1) last.toSeq = entry.seq;
      else if (state.outputGaps.length < 16)
        state.outputGaps.push({ fromSeq: entry.seq, toSeq: entry.seq, reason: 'ring_trim' });
    }
    const oldBytes = state.ringBytes;
    const sourceOffset = keep[0]?.offset ?? oldBytes;
    const retainedBytes = oldBytes - sourceOffset;
    let sentOffset = 0;
    for (const entry of keep) {
      if (entry.seq < state.sentSeq) sentOffset += entry.lineBytes;
    }
    const temporary = `${state.ringPath}.tmp`;
    const targetFd = fs.openSync(temporary, 'w+', 0o600);
    let sourceFd = -1;
    try {
      if (retainedBytes > 0) {
        sourceFd = state.ringFd < 0 ? fs.openSync(state.ringPath, 'r') : state.ringFd;
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, retainedBytes));
        let copied = 0;
        while (copied < retainedBytes) {
          const want = Math.min(chunk.length, retainedBytes - copied);
          const count = fs.readSync(sourceFd, chunk, 0, want, sourceOffset + copied);
          if (count <= 0) throw new Error('The process output ring is incomplete');
          let written = 0;
          while (written < count) {
            written += fs.writeSync(targetFd, chunk, written, count - written);
          }
          copied += count;
        }
      }
    } finally {
      fs.closeSync(targetFd);
      if (sourceFd >= 0 && state.ringFd < 0) fs.closeSync(sourceFd);
    }
    this.closeRing(state);
    fs.renameSync(temporary, state.ringPath);
    // A finished process keeps its descriptor closed; the ring path is enough
    // for a later replay or aggregate trim.
    if (!state.exited) state.ringFd = fs.openSync(state.ringPath, 'a+', 0o600);
    for (const entry of keep) entry.offset -= sourceOffset;
    state.ringIndex = keep;
    state.ringBytes = retainedBytes;
    this.totalRingBytes -= oldBytes - retainedBytes;
    state.sentOffset = sentOffset;
    state.nextRecordBytes = 0;
  }

  private ringRange(state: ProcessState, offset: number, length: number): RingRecord[] {
    if (length <= 0) return [];
    const fd = state.ringFd < 0 ? fs.openSync(state.ringPath, 'r') : state.ringFd;
    let text: string;
    try {
      const buffer = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const want = Math.min(64 * 1024, length - read);
        const count = fs.readSync(fd, buffer, read, want, offset + read);
        if (count <= 0) throw new Error('The process output ring is incomplete');
        read += count;
      }
      text = buffer.toString('utf8');
    } finally {
      if (state.ringFd < 0) fs.closeSync(fd);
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

  private flush(state: ProcessState): void {
    if (state.credit <= 0 || state.credit < state.nextRecordBytes) return;
    const index = state.ringIndex;
    const maxBatchBytes = 256 * 1024;
    let cursor = this.lowerBoundSeq(state, state.sentSeq);
    while (cursor < index.length && state.credit > 0) {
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
        records = this.ringRange(state, first.offset, lineBytes);
      } catch {
        // A ring read is best-effort for streaming; the exit frame and a
        // later replay report the authoritative failure.
        return;
      }
      let consumed = cursor;
      for (const record of records) {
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

  /** The DO grants output credit; nothing streams while credit is zero. */
  credit(frame: ControlPlaneSandboxProcessCreditFrame): void {
    const state = this.processes.get(frame.processId);
    if (state === undefined) return;
    state.credit += frame.bytes;
    this.flush(state);
  }

  signal(
    frame: ControlPlaneSandboxProcessSignalFrame
  ): { ok: true } | { ok: false; message: string } {
    const state = this.processes.get(frame.processId);
    if (state === undefined) return { ok: false, message: 'The process does not exist' };
    if (state.exited) return { ok: true };
    void this.terminate(state, frame.signal);
    return { ok: true };
  }

  private placeProcessInCgroup(state: ProcessState): boolean {
    const cgroup = state.cgroup;
    if (cgroup === null) return false;
    const pid = typeof state.child.pid === 'number' ? state.child.pid : undefined;
    try {
      if (pid === undefined) throw new Error('Root process unavailable');
      if (process.platform === 'linux') {
        const fresh = readProcStat(pid);
        if (
          fresh === undefined ||
          state.rootIdentity === null ||
          fresh.identity !== state.rootIdentity.identity
        ) {
          throw new Error('Root process identity changed');
        }
      }
      fs.writeFileSync(cgroup.procs, `${pid}\n`);
      if (!parsePidList(fs.readFileSync(cgroup.procs, 'utf8')).includes(pid)) {
        throw new Error('Cgroup placement unconfirmed');
      }
      state.cgroupPlaced = true;
      return true;
    } catch {
      state.cgroupPlaced = false;
      return false;
    }
  }

  private activeCgroup(state: ProcessState): SandboxProcessCgroup | null {
    return state.cgroup !== null && state.cgroupPlaced ? state.cgroup : null;
  }

  private queueCgroupRemoval(state: ProcessState): void {
    const cgroup = state.cgroup;
    if (cgroup === null) return;
    const directory = cgroup.directory;
    let cleanup = this.cgroupCleanups.get(directory);
    if (cleanup === undefined) {
      cleanup = {
        directory,
        state,
        attemptsLeft: CGROUP_REMOVAL_ATTEMPTS,
        timer: null,
      };
      this.cgroupCleanups.set(directory, cleanup);
    } else {
      cleanup.state = state;
      if (cleanup.timer !== null) {
        clearTimeout(cleanup.timer);
        cleanup.timer = null;
      }
    }
    this.attemptCgroupRemoval(directory);
  }

  private attemptCgroupRemoval(directory: string): void {
    const cleanup = this.cgroupCleanups.get(directory);
    if (cleanup === undefined) return;
    cleanup.timer = null;
    try {
      fs.rmdirSync(directory);
      this.finishCgroupRemoval(cleanup);
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT') {
        this.finishCgroupRemoval(cleanup);
        return;
      }
      if (code === 'EROFS') remountCgroupWritable(path.dirname(directory));
    }
    if (cleanup.attemptsLeft <= 0) {
      this.cgroupCleanups.delete(directory);
      this.options.log?.('sandbox_exec_cgroup_removal_failed');
      return;
    }
    cleanup.attemptsLeft -= 1;
    cleanup.timer = setTimeout(() => {
      cleanup.timer = null;
      this.attemptCgroupRemoval(directory);
    }, CGROUP_REMOVAL_RETRY_MS);
    cleanup.timer.unref?.();
  }

  private finishCgroupRemoval(cleanup: CgroupCleanup): void {
    this.cgroupCleanups.delete(cleanup.directory);
    if (cleanup.state?.cgroup?.directory === cleanup.directory) {
      cleanup.state.cgroup = null;
      cleanup.state.cgroupPlaced = false;
    }
  }

  private async cgroupMembers(state: ProcessState): Promise<Set<number>> {
    const cgroup = this.activeCgroup(state);
    if (cgroup === null) return new Set();
    try {
      const pids = parsePidList(await fsp.readFile(cgroup.procs, 'utf8'));
      return new Set(pids.filter(pid => pid > 1 && pid !== process.pid));
    } catch {
      return new Set();
    }
  }

  private async captureProcSnapshot(
    states: ProcessState[],
    cgroupByState: Map<ProcessState, Set<number>>
  ): Promise<ProcSnapshot> {
    const tokens = new Map<string, number[]>();
    const markers = new Map<string, number[]>();
    if (process.platform !== 'linux') return { entries: new Map(), tokens, markers };
    const wantedTokens = new Set<string>();
    const wantedMarkers = new Set<string>();
    for (const state of states) {
      if (this.activeCgroup(state) !== null) continue;
      wantedTokens.add(state.token);
      if (state.markerPath !== null) wantedMarkers.add(state.markerPath);
    }
    const entries = new Map<number, ProcStat>();
    if (wantedTokens.size === 0 && wantedMarkers.size === 0) {
      const cgroupPids = new Set<number>();
      for (const pids of cgroupByState.values()) {
        for (const pid of pids) cgroupPids.add(pid);
      }
      await forEachConcurrent([...cgroupPids], PROC_SCAN_CONCURRENCY, async pid => {
        const info = await readProcStatAsync(pid);
        if (info !== undefined && isLiveProcState(info.state)) entries.set(pid, info);
      });
      return { entries, tokens, markers };
    }
    let names: string[];
    try {
      names = await fsp.readdir(PROC_ROOT);
    } catch {
      return { entries, tokens, markers };
    }
    const pids: number[] = [];
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid <= 1 || pid === process.pid) continue;
      pids.push(pid);
    }
    await forEachConcurrent(pids, PROC_SCAN_CONCURRENCY, async pid => {
      const info = await readProcStatAsync(pid);
      if (info !== undefined && isLiveProcState(info.state)) entries.set(pid, info);
    });
    const tokenPrefix = `${SANDBOX_PROCESS_TOKEN_ENV}=`;
    await forEachConcurrent([...entries.keys()], PROC_SCAN_CONCURRENCY, async pid => {
      const [environ, marker] = await Promise.all([
        wantedTokens.size > 0 ? readProcessEnvironAsync(pid) : Promise.resolve(null),
        wantedMarkers.size > 0 ? readProcessMarkerAsync(pid) : Promise.resolve(null),
      ]);
      if (environ !== null) {
        for (const field of environ.split('\0')) {
          if (!field.startsWith(tokenPrefix)) continue;
          const token = field.slice(tokenPrefix.length);
          if (!wantedTokens.has(token)) continue;
          const list = tokens.get(token);
          if (list === undefined) tokens.set(token, [pid]);
          else list.push(pid);
        }
      }
      if (marker !== null && wantedMarkers.has(marker)) {
        const list = markers.get(marker);
        if (list === undefined) markers.set(marker, [pid]);
        else list.push(pid);
      }
    });
    return { entries, tokens, markers };
  }

  private ownedProcessesFromSnapshot(
    state: ProcessState,
    snapshot: ProcSnapshot,
    cgroupPids: Set<number>
  ): ProcStat[] {
    const entries = snapshot.entries;
    const owned = new Set<number>();
    if (this.activeCgroup(state) !== null) {
      for (const pid of cgroupPids) owned.add(pid);
    } else {
      for (const pid of snapshot.tokens.get(state.token) ?? []) owned.add(pid);
      if (state.markerPath !== null) {
        for (const pid of snapshot.markers.get(state.markerPath) ?? []) owned.add(pid);
      }
      const rootPid = typeof state.child.pid === 'number' ? state.child.pid : undefined;
      const rootInfo = rootPid === undefined ? undefined : entries.get(rootPid);
      const rootVerified =
        !state.reaped &&
        rootPid !== undefined &&
        state.rootIdentity !== null &&
        rootInfo !== undefined &&
        rootInfo.identity === state.rootIdentity.identity &&
        rootInfo.parent === process.pid;
      if (rootVerified && rootPid !== undefined && rootInfo !== undefined) {
        owned.add(rootPid);
        // A root PID may only anchor group/session membership while its identity
        // is verified live; after reap the numeric ID could belong elsewhere.
        for (const info of entries.values()) {
          if (rootInfo.group === rootPid && info.group === rootPid) owned.add(info.pid);
          if (rootInfo.session === rootPid && info.session === rootPid) owned.add(info.pid);
        }
      }
      const children = new Map<number, number[]>();
      for (const info of entries.values()) {
        const list = children.get(info.parent);
        if (list === undefined) children.set(info.parent, [info.pid]);
        else list.push(info.pid);
      }
      const queue = [...owned];
      for (let index = 0; index < queue.length; index += 1) {
        const parent = queue[index];
        if (parent === undefined) continue;
        for (const child of children.get(parent) ?? []) {
          if (child === process.pid || owned.has(child)) continue;
          owned.add(child);
          queue.push(child);
        }
      }
    }
    const result: ProcStat[] = [];
    for (const pid of owned) {
      if (pid <= 1 || pid === process.pid) continue;
      const info = entries.get(pid);
      if (info !== undefined) result.push(info);
    }
    return result;
  }

  private async signalCgroupMembers(
    state: ProcessState,
    pids: number[],
    signal: NodeJS.Signals,
    skip: ((pid: number) => boolean) | undefined,
    entries: Map<number, ProcStat>
  ): Promise<Set<number>> {
    const cgroup = this.activeCgroup(state);
    const signaled = new Set<number>();
    if (cgroup === null) return signaled;
    for (const pid of orderParentFirst(pids, pid => pid, entries)) {
      if (pid <= 1 || pid === process.pid) continue;
      if (skip?.(pid) === true) continue;
      const info = entries.get(pid);
      if (info === undefined || !isLiveProcState(info.state)) continue;
      if (!(await processInCgroupAsync(pid, cgroup.relative))) continue;
      const fresh = await readProcStatAsync(pid);
      if (fresh === undefined || fresh.identity !== info.identity) continue;
      try {
        process.kill(pid, signal);
        signaled.add(pid);
      } catch {
        // The member exited between verification and the signal.
      }
    }
    return signaled;
  }

  private async killCgroup(
    state: ProcessState,
    members: number[],
    entries: Map<number, ProcStat>
  ): Promise<Set<number>> {
    const cgroup = this.activeCgroup(state);
    if (cgroup === null) return new Set();
    try {
      fs.writeFileSync(cgroup.kill, '1');
      return new Set(members);
    } catch {
      return this.signalCgroupMembers(state, members, 'SIGKILL', undefined, entries);
    }
  }

  private signalChildFallback(
    state: ProcessState,
    signal: NodeJS.Signals,
    pid: number,
    signaled: Set<number>
  ): void {
    try {
      state.child.kill(signal);
      signaled.add(pid);
    } catch {
      // The process has already exited.
    }
  }

  /** Sends the pre-reap root signal once; returns the signaled process group, if any. */
  private signalRoot(
    state: ProcessState,
    signal: NodeJS.Signals,
    signaled: Set<number>
  ): number | null {
    if (state.reaped) return null;
    const pid = typeof state.child.pid === 'number' ? state.child.pid : undefined;
    if (pid === undefined) return null;
    if (process.platform !== 'linux') {
      try {
        process.kill(-pid, signal);
        signaled.add(pid);
        return pid;
      } catch {
        this.signalChildFallback(state, signal, pid, signaled);
        return null;
      }
    }
    const rootIdentity = state.rootIdentity;
    if (rootIdentity === null) {
      this.signalChildFallback(state, signal, pid, signaled);
      return null;
    }
    const fresh = readProcStat(pid);
    if (fresh === undefined) {
      this.signalChildFallback(state, signal, pid, signaled);
      return null;
    }
    if (!isLiveProcState(fresh.state)) return null;
    if (fresh.identity !== rootIdentity.identity || fresh.parent !== process.pid) return null;
    if (fresh.group === pid) {
      try {
        process.kill(-pid, signal);
        signaled.add(pid);
        return pid;
      } catch {
        // Fall back to the identity-verified root process.
      }
    }
    try {
      process.kill(pid, signal);
      signaled.add(pid);
    } catch {
      // The process has already exited.
    }
    return null;
  }

  private signalOwnedNonLinux(state: ProcessState, signal: NodeJS.Signals): void {
    if (state.reaped) return;
    const pid = typeof state.child.pid === 'number' ? state.child.pid : undefined;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // The process group is already gone; fall through to the child handle.
    }
    this.signalChildFallback(state, signal, pid, new Set());
  }

  private async signalOwnedFromSnapshot(
    state: ProcessState,
    signal: NodeJS.Signals,
    snapshot: ProcSnapshot,
    cgroupPids: Set<number>
  ): Promise<void> {
    const signaled = new Set<number>();
    const rootPid = typeof state.child.pid === 'number' ? state.child.pid : undefined;
    const cgroup = this.activeCgroup(state);
    if (cgroup !== null && signal === 'SIGKILL') {
      const killed = await this.killCgroup(state, [...cgroupPids], snapshot.entries);
      for (const pid of killed) signaled.add(pid);
    }
    let rootGroup: number | null = null;
    if (!state.reaped && (rootPid === undefined || !signaled.has(rootPid))) {
      rootGroup = this.signalRoot(state, signal, signaled);
    }
    if (cgroup !== null && signal !== 'SIGKILL') {
      const cgroupSignaled = await this.signalCgroupMembers(
        state,
        [...cgroupPids],
        signal,
        pid =>
          signaled.has(pid) ||
          (rootGroup !== null && snapshot.entries.get(pid)?.group === rootGroup),
        snapshot.entries
      );
      for (const pid of cgroupSignaled) signaled.add(pid);
    }
    const owned = orderParentFirst(
      this.ownedProcessesFromSnapshot(state, snapshot, cgroupPids),
      info => info.pid,
      snapshot.entries
    );
    for (const info of owned) {
      if (signaled.has(info.pid)) continue;
      if (rootGroup !== null && info.group === rootGroup) continue;
      const fresh = await readProcStatAsync(info.pid);
      if (fresh === undefined || !isLiveProcState(fresh.state)) continue;
      if (fresh.identity !== info.identity) continue;
      try {
        process.kill(info.pid, signal);
        signaled.add(info.pid);
      } catch {
        // The process exited before its verified signal was sent.
      }
    }
  }

  private async signalOwned(state: ProcessState, signal: NodeJS.Signals): Promise<void> {
    if (process.platform !== 'linux') {
      this.signalOwnedNonLinux(state, signal);
      return;
    }
    const cgroupPids = await this.cgroupMembers(state);
    const snapshot = await this.captureProcSnapshot([state], new Map([[state, cgroupPids]]));
    await this.signalOwnedFromSnapshot(state, signal, snapshot, cgroupPids);
  }

  private async killOwnedUntilGone(state: ProcessState, timeoutMs: number): Promise<void> {
    if (process.platform !== 'linux') {
      this.signalOwnedNonLinux(state, 'SIGKILL');
      return;
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const cgroupPids = await this.cgroupMembers(state);
      const snapshot = await this.captureProcSnapshot([state], new Map([[state, cgroupPids]]));
      const owned = this.ownedProcessesFromSnapshot(state, snapshot, cgroupPids);
      await this.signalOwnedFromSnapshot(state, 'SIGKILL', snapshot, cgroupPids);
      if (owned.length === 0 || Date.now() >= deadline) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  private async terminate(state: ProcessState, signal: 'TERM' | 'KILL' | 'INT'): Promise<void> {
    if (state.disposed) return;
    const nodeSignal = signal === 'INT' ? 'SIGINT' : signal === 'KILL' ? 'SIGKILL' : 'SIGTERM';
    await this.signalOwned(state, nodeSignal);
    if (
      state.disposed ||
      nodeSignal === 'SIGKILL' ||
      state.killTimer !== null ||
      state.reaped ||
      state.exited
    ) {
      return;
    }
    state.killTimer = setTimeout(() => {
      state.killTimer = null;
      if (state.disposed || state.exited) return;
      void this.signalOwned(state, 'SIGKILL');
    }, SANDBOX_EXEC_KILL_GRACE_MS);
    state.killTimer.unref?.();
  }

  private async awaitExit(state: ProcessState): Promise<void> {
    let exitCode: number | null = null;
    try {
      exitCode = await state.child.exited;
    } catch {
      exitCode = null;
    }
    state.reaped = true;
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    state.killTimer = null;
    // The root is reaped, so its PID is no longer signalable, but descendants
    // that left its process group may still be running and must die before the
    // process leaves the live inventory.
    const containment = this.killOwnedUntilGone(state, SANDBOX_EXEC_CONTAIN_MS);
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
    await containment;
    state.exited = true;
    const signaled = state.child.signalCode ?? null;
    const exit: SandboxProcessExit = state.exit ?? {
      exitCode,
      signal: signaled === null ? null : typeof signaled === 'string' ? signaled : String(signaled),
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
    this.flush(state);
    const withheldBytes = this.unsentBytes(state);
    if (withheldBytes > 0) exit.withheldBytes = withheldBytes;
    this.options.sendExit(state.processId, exit);
    this.closeRing(state);
    if (state.cgroup !== null) this.queueCgroupRemoval(state);
    const cleanup = setTimeout(() => this.forget(state.processId), 5 * 60_000);
    cleanup.unref?.();
  }

  /** Ring bytes the peer never received because no credit covered them. */
  private unsentBytes(state: ProcessState): number {
    return state.ringBytes - state.sentOffset;
  }

  private closeRing(state: ProcessState): void {
    const fd = state.ringFd;
    if (fd < 0) return;
    state.ringFd = -1;
    fs.closeSync(fd);
  }

  /** Replays the ring from a sequence number, bounded by the caller's budget. */
  readOutput(
    processId: string,
    fromSeq: number,
    maxBytes: number
  ): Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> {
    const state = this.processes.get(processId);
    if (state === undefined) throw new Error('The process output ring is unavailable');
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
    const records = this.ringRange(
      state,
      first.offset,
      last.offset + last.lineBytes - first.offset
    );
    const chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> = [];
    for (const record of records) {
      if (record.seq < fromSeq) continue;
      chunks.push({ seq: record.seq, stream: record.stream, data: record.data });
    }
    return chunks;
  }

  /** Drops one finished process and its ring file. */
  forget(processId: string): void {
    const state = this.processes.get(processId);
    if (state === undefined || !state.exited) return;
    this.processes.delete(processId);
    this.totalRingBytes -= state.ringBytes;
    try {
      fs.unlinkSync(state.ringPath);
    } catch {
      // Already gone.
    }
    if (state.markerPath !== null) {
      try {
        fs.unlinkSync(state.markerPath);
      } catch {
        // Already gone.
      }
    }
    if (state.cgroup !== null) this.queueCgroupRemoval(state);
  }

  /** Terminates every process and removes the ring directory. */
  async abortAll(): Promise<void> {
    const states = [...this.processes.values()];
    for (const state of states) {
      state.disposed = true;
      if (state.timer !== null) clearTimeout(state.timer);
      state.timer = null;
      if (state.killTimer !== null) clearTimeout(state.killTimer);
      state.killTimer = null;
    }
    const deadline = Date.now() + 2_000;
    for (;;) {
      let snapshot: ProcSnapshot | null = null;
      let cgroupByState = new Map<ProcessState, Set<number>>();
      if (process.platform === 'linux' && states.length > 0) {
        const pairs = await Promise.all(
          states.map(async state => [state, await this.cgroupMembers(state)] as const)
        );
        cgroupByState = new Map(pairs);
        snapshot = await this.captureProcSnapshot(states, cgroupByState);
      }
      let pending = false;
      for (const state of states) {
        const cgroupPids = cgroupByState.get(state) ?? new Set<number>();
        const owned =
          process.platform === 'linux' && snapshot !== null
            ? this.ownedProcessesFromSnapshot(state, snapshot, cgroupPids)
            : [];
        const live = owned.length > 0;
        if (!state.exited || live) {
          if (process.platform === 'linux' && snapshot !== null) {
            await this.signalOwnedFromSnapshot(state, 'SIGKILL', snapshot, cgroupPids);
          } else {
            this.signalOwnedNonLinux(state, 'SIGKILL');
          }
        }
        if (live || !state.exited) pending = true;
      }
      if (!pending || Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    for (const state of this.processes.values()) {
      state.disposed = true;
      if (state.timer !== null) clearTimeout(state.timer);
      state.timer = null;
      if (state.killTimer !== null) clearTimeout(state.killTimer);
      state.killTimer = null;
      this.closeRing(state);
    }
    for (const state of this.processes.values()) {
      if (state.cgroup !== null) this.queueCgroupRemoval(state);
    }
    const cgroupDeadline = Date.now() + 500;
    while (
      [...this.processes.values()].some(state => state.cgroup !== null) &&
      Date.now() < cgroupDeadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    this.processes.clear();
    this.totalRingBytes = 0;
    if (this.ringRoot !== null) {
      await fsp.rm(this.ringRoot, { recursive: true, force: true }).catch(() => undefined);
      this.ringRoot = null;
    }
  }
}
