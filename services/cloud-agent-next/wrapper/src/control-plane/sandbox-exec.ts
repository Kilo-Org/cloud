import { workloadGitEnvironment } from './workload-git.js';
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

type ProcessState = {
  processId: string;
  child: ReturnType<typeof Bun.spawn>;
  ringPath: string;
  ringFd: number;
  ringBytes: number;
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
  detached: boolean;
  pumps: Promise<void>[];
  outputAbort: AbortController;
  /** Ring bytes dropped to keep the per-process and aggregate budgets. */
  droppedBytes: number;
  outputGaps: SandboxOutputGap[];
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

  constructor(options: SandboxExecOptions) {
    this.options = options;
  }

  get ringBytes(): number {
    let total = 0;
    for (const state of this.processes.values()) total += state.ringBytes;
    return total;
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
    try {
      child = Bun.spawn({
        cmd: frame.argv,
        cwd: resolved.cwd,
        env: {
          ...workloadEnvironment(frame.env, process.env, home),
          ...workloadGitEnvironment(identity),
        },
        stdin: frame.stdin === undefined ? 'ignore' : new Blob([frame.stdin]),
        stdout: 'pipe',
        stderr: 'pipe',
        detached: true,
        uid: identity.uid,
        gid: identity.gid,
      });
    } catch (error) {
      fs.closeSync(ringFd);
      fs.rmSync(ringPath, { force: true });
      this.options.log?.('sandbox_exec_spawn_failed');
      return spawnRefusal(error, frame.argv[0] ?? '');
    } finally {
      resolved.close();
    }
    const state: ProcessState = {
      processId: frame.processId,
      child,
      ringPath,
      ringFd,
      ringBytes: 0,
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
      detached: frame.detached === true,
      pumps: [],
      outputAbort: new AbortController(),
      droppedBytes: 0,
      outputGaps: [],
    };
    this.processes.set(frame.processId, state);
    if (timeoutMs > 0) {
      state.timer = setTimeout(() => {
        state.exit = { exitCode: null, signal: 'SIGTERM', timedOut: true };
        this.terminate(state, 'TERM');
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
      this.appendRing(state, record);
      // Stream already-granted credit before the process exits; a busy stdout
      // must not wait for the next credit frame.
      if (state.credit > 0) this.flush(state);
    }
  }

  private appendRing(state: ProcessState, record: RingRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    fs.writeSync(state.ringFd, line);
    state.ringBytes += bytes;
    if (state.ringBytes > this.perProcessCap()) this.trimRing(state);
    if (this.ringBytes > this.aggregateCap()) this.trimAggregate();
  }

  /** Prune completed rings first, then trim live rings to the remaining budget. */
  private trimAggregate(): void {
    const peers = [...this.processes.values()]
      .filter(candidate => candidate.ringBytes > 0)
      .sort(
        (left, right) =>
          Number(right.exited) - Number(left.exited) || right.ringBytes - left.ringBytes
      );
    for (const peer of peers) {
      const excess = this.ringBytes - this.aggregateCap();
      if (excess <= 0) return;
      this.trimRing(peer, Math.max(0, peer.ringBytes - excess), true);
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
   * Drops the oldest records until the tail fits half the cap. The bound is by
   * bytes, never by sequence number, so a long-lived process with few records
   * is not trimmed just because its sequence numbers are large. Unsent records
   * are kept while the ring is under its cap.
   */
  private trimRing(
    state: ProcessState,
    targetBytes = this.perProcessCap() / 2,
    dropUnsent = false
  ): void {
    const cap = this.perProcessCap();
    const records = this.readRing(state);
    const keep: RingRecord[] = [];
    let bytes = 0;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (record === undefined) continue;
      const size = Buffer.byteLength(`${JSON.stringify(record)}\n`);
      const unsent = record.seq >= state.sentSeq;
      // Under aggregate pressure `dropUnsent` shrinks every peer to the target;
      // otherwise sent output is pruned first and unsent output may use the cap.
      const bound = dropUnsent ? targetBytes : unsent ? cap : Math.min(targetBytes, cap);
      if (bytes + size > bound) break;
      keep.unshift(record);
      bytes += size;
    }
    const kept = new Set(keep.map(record => record.seq));
    const dropped = records.filter(record => !kept.has(record.seq));
    for (const record of dropped) {
      const size = Buffer.byteLength(`${JSON.stringify(record)}\n`);
      state.droppedBytes += size;
      const last = state.outputGaps.at(-1);
      if (last !== undefined && record.seq === last.toSeq + 1) last.toSeq = record.seq;
      else if (state.outputGaps.length < 16)
        state.outputGaps.push({ fromSeq: record.seq, toSeq: record.seq, reason: 'ring_trim' });
    }
    const temporary = `${state.ringPath}.tmp`;
    const fd = fs.openSync(temporary, 'w+', 0o600);
    let sentOffset = 0;
    try {
      for (const record of keep) {
        const written = fs.writeSync(fd, `${JSON.stringify(record)}\n`);
        if (record.seq < state.sentSeq) sentOffset += written;
      }
    } finally {
      fs.closeSync(fd);
    }
    this.closeRing(state);
    fs.renameSync(temporary, state.ringPath);
    // A finished process keeps its descriptor closed; the ring path is enough
    // for a later replay or aggregate trim.
    if (!state.exited) state.ringFd = fs.openSync(state.ringPath, 'a+', 0o600);
    state.ringBytes = bytes;
    state.sentOffset = sentOffset;
    state.nextRecordBytes = 0;
  }

  private readRing(state: ProcessState, offset = 0): RingRecord[] {
    try {
      return this.readRetainedRing(state, offset);
    } catch {
      return [];
    }
  }

  private readRetainedRing(state: ProcessState, offset = 0): RingRecord[] {
    if (offset >= state.ringBytes) return [];
    const fd = state.ringFd < 0 ? fs.openSync(state.ringPath, 'r') : state.ringFd;
    let text: string;
    try {
      const buffer = Buffer.allocUnsafe(state.ringBytes - offset);
      let read = 0;
      while (read < buffer.length) {
        const count = fs.readSync(fd, buffer, read, buffer.length - read, offset + read);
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

  private flush(state: ProcessState): void {
    if (state.credit <= 0 || state.credit < state.nextRecordBytes) return;
    for (const record of this.readRing(state, state.sentOffset)) {
      if (state.credit <= 0) break;
      const bytes = Buffer.byteLength(record.data, 'base64');
      if (bytes > state.credit) {
        state.nextRecordBytes = bytes;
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
      state.credit -= bytes;
      state.nextRecordBytes = 0;
      state.sentSeq = record.seq + 1;
      state.sentOffset += Buffer.byteLength(`${JSON.stringify(record)}\n`);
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
    this.terminate(state, frame.signal);
    return { ok: true };
  }

  private terminate(state: ProcessState, signal: 'TERM' | 'KILL' | 'INT'): void {
    this.signalGroup(
      state,
      signal === 'INT' ? 'SIGINT' : signal === 'KILL' ? 'SIGKILL' : 'SIGTERM'
    );
    if (signal === 'KILL' || state.killTimer !== null) return;
    state.killTimer = setTimeout(
      () => this.signalGroup(state, 'SIGKILL'),
      SANDBOX_EXEC_KILL_GRACE_MS
    );
  }

  private signalGroup(state: ProcessState, signal: NodeJS.Signals): void {
    try {
      process.kill(-state.child.pid, signal);
    } catch {
      try {
        state.child.kill(signal);
      } catch {
        // The process has already exited.
      }
    }
  }

  private async awaitExit(state: ProcessState): Promise<void> {
    let exitCode: number | null = null;
    try {
      exitCode = await state.child.exited;
    } catch {
      exitCode = null;
    }
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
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
    state.exited = true;
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    this.signalGroup(state, 'SIGKILL');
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
    const chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> = [];
    let bytes = 0;
    for (const record of this.readRetainedRing(state)) {
      if (record.seq < fromSeq) continue;
      const size = Buffer.byteLength(record.data, 'base64');
      if (bytes + size > maxBytes) break;
      chunks.push({ seq: record.seq, stream: record.stream, data: record.data });
      bytes += size;
    }
    return chunks;
  }

  /** Drops one finished process and its ring file. */
  forget(processId: string): void {
    const state = this.processes.get(processId);
    if (state === undefined || !state.exited) return;
    this.processes.delete(processId);
    try {
      fs.unlinkSync(state.ringPath);
    } catch {
      // Already gone.
    }
  }

  /** Terminates every process and removes the ring directory. */
  async abortAll(): Promise<void> {
    for (const state of this.processes.values()) {
      if (state.exited) continue;
      this.terminate(state, 'KILL');
    }
    const deadline = Date.now() + 2_000;
    while (this.liveProcesses > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    for (const state of this.processes.values()) this.closeRing(state);
    this.processes.clear();
    if (this.ringRoot !== null) {
      await fsp.rm(this.ringRoot, { recursive: true, force: true }).catch(() => undefined);
      this.ringRoot = null;
    }
  }
}
