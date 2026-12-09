import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

export type SandboxProcessExit = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  error?: string;
};

export type SandboxExecOptions = {
  workspaceRoot: string;
  /** HOME the workload processes see. Defaults to a private directory. */
  home?: string;
  /** Byte-credit default granted when the DO has not granted any. */
  initialCreditBytes?: number;
  perProcessRingBytes?: number;
  aggregateRingBytes?: number;
  defaultTimeoutMs?: number;
  /** Optional unprivileged identity; omitted when the image has no workload user. */
  workload?: { uid: number; gid: number } | null;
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
  lastSeq: number;
  credit: number;
  exited: boolean;
  exit: SandboxProcessExit | null;
  timer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  detached: boolean;
};

const BASE_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'TZ'] as const;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
 * The environment one workload process inherits: a minimal base plus the
 * caller's non-reserved names. Platform control variables, inherited Git
 * credentials and Git configuration overrides never reach a workload, so a
 * command cannot read or displace the wrapper's own credential handling.
 */
export function workloadEnvironment(
  input: Record<string, string> | undefined,
  inherited: NodeJS.ProcessEnv,
  home: string
): Record<string, string> {
  const env: Record<string, string> = {};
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

  inventory(): SandboxProcessInventoryEntry[] {
    return [...this.processes.values()].map(state => ({
      processId: state.processId,
      status: state.exited ? 'exited' : 'running',
    }));
  }

  private root(): string {
    if (this.ringRoot !== null) return this.ringRoot;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-sandbox-exec-'));
    fs.chmodSync(root, 0o700);
    this.ringRoot = root;
    return root;
  }

  /** Normalizes `cwd` to a directory beneath the workspace root. */
  private resolveCwd(input: string | undefined): string {
    const root = path.resolve(this.options.workspaceRoot);
    if (input === undefined || input === '' || input === '/workspace' || input === '/workspace/')
      return root;
    const candidate = input.startsWith('/workspace/')
      ? path.join(root, input.slice('/workspace/'.length))
      : path.isAbsolute(input)
        ? path.resolve(input)
        : path.resolve(root, input);
    const relative = path.relative(root, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return root;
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
    const cwd = this.resolveCwd(frame.cwd);
    const home = this.options.home ?? path.join(this.root(), 'home');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const timeoutMs =
      frame.timeoutMs > 0
        ? frame.timeoutMs
        : frame.detached === true
          ? SANDBOX_EXEC_DETACHED_MAX_LIFETIME_MS
          : (this.options.defaultTimeoutMs ?? 0);
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn({
        cmd: frame.argv,
        cwd,
        env: workloadEnvironment(frame.env, process.env, home),
        stdin: frame.stdin === undefined ? 'ignore' : new Blob([frame.stdin]),
        stdout: 'pipe',
        stderr: 'pipe',
        ...(this.options.workload === null || this.options.workload === undefined
          ? {}
          : { uid: this.options.workload.uid, gid: this.options.workload.gid }),
      });
    } catch (error) {
      this.options.log?.(`sandbox exec start failed: ${messageOf(error)}`);
      return { ok: false, code: 'unavailable', message: 'The process could not start' };
    }
    const ringPath = path.join(this.root(), `${encodeURIComponent(frame.processId)}.ring`);
    const ringFd = fs.openSync(ringPath, 'w+', 0o600);
    const state: ProcessState = {
      processId: frame.processId,
      child,
      ringPath,
      ringFd,
      ringBytes: 0,
      nextSeq: 0,
      sentSeq: 0,
      lastSeq: 0,
      credit: this.options.initialCreditBytes ?? 0,
      exited: false,
      exit: null,
      timer: null,
      killTimer: null,
      detached: frame.detached === true,
    };
    this.processes.set(frame.processId, state);
    if (timeoutMs > 0) {
      state.timer = setTimeout(() => {
        state.exit = { exitCode: null, signal: 'SIGTERM', timedOut: true };
        this.terminate(state, 'TERM');
      }, timeoutMs);
    }
    void this.pump(state, 'stdout', child.stdout as ReadableStream<Uint8Array>);
    void this.pump(state, 'stderr', child.stderr as ReadableStream<Uint8Array>);
    void this.awaitExit(state);
    this.flush(state);
    return { ok: true, processId: frame.processId };
  }

  private async pump(
    state: ProcessState,
    stream: 'stdout' | 'stderr',
    readable: ReadableStream<Uint8Array>
  ): Promise<void> {
    const reader = readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined && value.byteLength > 0) this.ingest(state, stream, value);
      }
    } catch {
      // A killed process closes its streams; the exit frame is authoritative.
    } finally {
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
    }
  }

  private appendRing(state: ProcessState, record: RingRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    fs.writeSync(state.ringFd, line);
    state.ringBytes += bytes;
    if (state.ringBytes > this.perProcessCap()) this.trimRing(state);
    if (this.ringBytes > this.aggregateCap()) this.trimLargest(state);
  }

  /** Keeps every ring inside the aggregate budget by trimming the largest peer. */
  private trimLargest(exclude: ProcessState): void {
    const peers = [...this.processes.values()]
      .filter(candidate => candidate !== exclude && candidate.ringBytes > 0)
      .sort((left, right) => right.ringBytes - left.ringBytes);
    for (const peer of peers) {
      if (this.ringBytes <= this.aggregateCap()) return;
      this.trimRing(peer);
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

  /** Drops the oldest half of a ring, keeping the newest bounded tail. */
  private trimRing(state: ProcessState): void {
    const keepFrom = Math.max(state.sentSeq, state.nextSeq - Math.floor(state.nextSeq / 2));
    const records = this.readRing(state).filter(record => record.seq >= keepFrom);
    const temporary = `${state.ringPath}.tmp`;
    const fd = fs.openSync(temporary, 'w+', 0o600);
    let bytes = 0;
    try {
      for (const record of records) {
        const line = `${JSON.stringify(record)}\n`;
        fs.writeSync(fd, line);
        bytes += Buffer.byteLength(line);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.closeSync(state.ringFd);
    fs.renameSync(temporary, state.ringPath);
    state.ringFd = fs.openSync(state.ringPath, 'a', 0o600);
    state.ringBytes = bytes;
  }

  private readRing(state: ProcessState): RingRecord[] {
    let text: string;
    try {
      text = fs.readFileSync(state.ringPath, 'utf8');
    } catch {
      return [];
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
    if (state.credit <= 0) return;
    for (const record of this.readRing(state)) {
      if (state.credit <= 0) break;
      if (record.seq < state.sentSeq) continue;
      const bytes = Buffer.byteLength(record.data, 'base64');
      if (bytes > state.credit) break;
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
      state.sentSeq = record.seq + 1;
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
    try {
      state.child.kill(signal === 'INT' ? 'SIGINT' : signal === 'KILL' ? 'SIGKILL' : 'SIGTERM');
    } catch {
      return;
    }
    if (signal === 'KILL' || state.killTimer !== null) return;
    state.killTimer = setTimeout(() => {
      try {
        state.child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    }, SANDBOX_EXEC_KILL_GRACE_MS);
  }

  private async awaitExit(state: ProcessState): Promise<void> {
    let exitCode: number | null = null;
    try {
      exitCode = await state.child.exited;
    } catch {
      exitCode = null;
    }
    state.exited = true;
    if (state.timer !== null) clearTimeout(state.timer);
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    const exit: SandboxProcessExit = state.exit ?? {
      exitCode,
      signal: null,
      timedOut: false,
    };
    state.exit = exit;
    // Stream only what the current credit allows; the rest stays in the ring for
    // a reconnect read. Credit is never invented at exit.
    this.flush(state);
    this.options.sendExit(state.processId, exit);
    this.closeRing(state);
    const cleanup = setTimeout(() => this.forget(state.processId), 5 * 60_000);
    cleanup.unref?.();
  }

  private closeRing(state: ProcessState): void {
    try {
      fs.closeSync(state.ringFd);
    } catch {
      // Already closed.
    }
    this.ringBytesNow(state);
  }

  private ringBytesNow(state: ProcessState): void {
    try {
      state.ringBytes = fs.statSync(state.ringPath).size;
    } catch {
      state.ringBytes = 0;
    }
  }

  /** Replays the ring from a sequence number, bounded by the caller's budget. */
  readOutput(
    processId: string,
    fromSeq: number,
    maxBytes: number
  ): Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> {
    const state = this.processes.get(processId);
    if (state === undefined) return [];
    const chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> = [];
    let bytes = 0;
    for (const record of this.readRing(state)) {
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
