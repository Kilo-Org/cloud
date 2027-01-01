import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import type { Subprocess } from 'bun';
import type {
  ControlPlaneSandboxTerminalConnectFrame,
  ControlPlaneSandboxTerminalCreateFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS,
  SANDBOX_TERMINAL_CAPABILITY_HEADER,
  SANDBOX_TERMINAL_CLOSE,
  SANDBOX_TERMINAL_LIMITS,
  sandboxTerminalClientMessageSchema,
  sandboxTerminalUrl,
  type SandboxTerminalExitMessage,
} from '../../../src/shared/sandbox-terminal-protocol.js';
import { closeWebSocketQuietly as closeQuietly } from '../../../src/shared/websocket-close.js';
import { workloadEnvironment } from './sandbox-exec.js';
import { separatesFromWrapper, type WorkloadIdentity } from './workload-identity.js';

type AuthenticatedWebSocketConstructor = typeof WebSocket & {
  new (url: string, options: { headers: Record<string, string>; proxy?: string }): WebSocket;
};

type SandboxTerminalLimits = Record<keyof typeof SANDBOX_TERMINAL_LIMITS, number>;

export type SandboxTerminalResult =
  | { ok: true }
  | { ok: false; code: string; message: string; retryable: boolean };

export type SandboxTerminalsOptions = {
  /** The unprivileged workload identity; null refuses every terminal. */
  workload: WorkloadIdentity | null;
  /** Test-only: allow the current uid as a workload stand-in. */
  allowUnseparatedIdentityForTest?: boolean;
  /** Pins a workspace-relative directory, exactly as exec does. */
  resolveCwd: (input: string | undefined) => { cwd: string; close: () => void } | null;
  /** The wrapper's control URL; the dial-back URL is derived from it. */
  controlUrl: string;
  /** The signed launch credential; the Worker admits the dial-back with it. */
  credential: string;
  proxyUrl?: string;
  log?: (message: string) => void;
  /** Test-only overrides. */
  limits?: Partial<SandboxTerminalLimits>;
  connectTimeoutMs?: number;
  killGraceMs?: number;
};

type TerminalState = {
  id: string;
  pty: Bun.Terminal;
  child: Subprocess;
  /** The attached client, or null while detached. */
  socket: WebSocket | null;
  /** The newest dial-back still opening; an older one that opens late is discarded. */
  connecting: WebSocket | null;
  /** Output produced while detached; only the newest bytes are kept. */
  pending: Uint8Array<ArrayBuffer>[];
  pendingBytes: number;
  exit: SandboxTerminalExitMessage | null;
  /** Settles once `exit` is recorded and the client, if attached, has the exit message. */
  ended: Promise<void>;
  lastActivityAt: number;
  closing: boolean;
  detachedTimer: ReturnType<typeof setTimeout> | null;
  lifetimeTimer: ReturnType<typeof setTimeout>;
  killTimer: ReturnType<typeof setTimeout> | null;
  signalRetryTimer: ReturnType<typeof setTimeout> | null;
  /** Session-discovery attempts spent within the current signal budget. */
  signalAttempts: number;
  /** Wall-clock deadline for session discovery when signalling a setsid terminal. */
  signalDeadline: number;
  /** Whether the shell runs under `setsid -c -w` and owns a separate terminal session. */
  usesSetsid: boolean;
  /** The shell's session leader identity once discovered from /proc. */
  shellSession: ProcIdentity | null;
  /** Invalidates in-flight signal attempts when a newer signal or exit wins. */
  signalToken: number;
};

type ProcStat = {
  pid: number;
  ppid: number;
  pgrp: number;
  session: number;
  startTime: number;
};

type ProcIdentity = { pid: number; startTime: number };

type ProcSnapshot = {
  entries: ProcStat[];
  byPid: Map<number, ProcStat>;
  createdAt: number;
};

const SHELL_EXIT_DRAIN_MS = 250;
const SESSION_DISCOVERY_POLL_MS = 10;
const SESSION_DISCOVERY_MAX_ATTEMPTS = 20;
const SESSION_DISCOVERY_TIMEOUT_MS = 200;
const PROC_SNAPSHOT_TTL_MS = 50;
const PROC_SNAPSHOT_MAX_ENTRIES = 4;
const PROC_READ_CONCURRENCY = 16;
const HAS_PROC = fsSync.existsSync('/proc');

const procSnapshotCache = new Map<string, ProcSnapshot>();
let procSnapshotVersion = 0;
let procSnapshotInFlight: Promise<ProcSnapshot | null> | null = null;
let procSnapshotInFlightVersion = 0;

function invalidateProcSnapshots(): void {
  procSnapshotVersion += 1;
  procSnapshotCache.clear();
  procSnapshotInFlight = null;
  procSnapshotInFlightVersion = 0;
}

async function readProcStat(pid: number): Promise<ProcStat | null> {
  let raw: string;
  try {
    raw = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const close = raw.lastIndexOf(')');
  if (close === -1) return null;
  const fields = raw.slice(close + 2).split(' ');
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  const startTime = Number(fields[19]);
  if (
    !Number.isInteger(ppid) ||
    !Number.isInteger(pgrp) ||
    !Number.isInteger(session) ||
    !Number.isInteger(startTime)
  ) {
    return null;
  }
  return { pid, ppid, pgrp, session, startTime };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await run(item);
    }
  });
  await Promise.all(workers);
  return results;
}

async function scanProcSnapshot(): Promise<ProcSnapshot | null> {
  let entries: string[];
  try {
    entries = await fs.readdir('/proc');
  } catch {
    return null;
  }
  const pids: number[] = [];
  for (const entry of entries) {
    if (/^\d+$/.test(entry)) pids.push(Number(entry));
  }
  const stats = await mapWithConcurrency(pids, PROC_READ_CONCURRENCY, readProcStat);
  const list: ProcStat[] = [];
  const byPid = new Map<number, ProcStat>();
  for (const stat of stats) {
    if (stat === null) continue;
    list.push(stat);
    byPid.set(stat.pid, stat);
  }
  return { entries: list, byPid, createdAt: Date.now() };
}

async function getProcSnapshot(): Promise<ProcSnapshot | null> {
  const key = 'all';
  const cached = procSnapshotCache.get(key);
  if (cached !== undefined) {
    if (Date.now() - cached.createdAt <= PROC_SNAPSHOT_TTL_MS) return cached;
    procSnapshotCache.delete(key);
  }
  if (procSnapshotInFlight !== null && procSnapshotInFlightVersion === procSnapshotVersion) {
    return procSnapshotInFlight;
  }
  const version = procSnapshotVersion;
  const promise = scanProcSnapshot()
    .then(snapshot => {
      if (snapshot !== null && version === procSnapshotVersion) {
        if (procSnapshotCache.size >= PROC_SNAPSHOT_MAX_ENTRIES) {
          const oldest = procSnapshotCache.keys().next().value;
          if (oldest !== undefined) procSnapshotCache.delete(oldest);
        }
        procSnapshotCache.set(key, snapshot);
      }
      return snapshot;
    })
    .finally(() => {
      if (procSnapshotInFlight === promise) procSnapshotInFlight = null;
    });
  procSnapshotInFlight = promise;
  procSnapshotInFlightVersion = version;
  return promise;
}

async function isSetsidWrapper(pid: number): Promise<boolean> {
  try {
    return (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim() === 'setsid';
  } catch {
    return false;
  }
}

function refusal(code: string, message: string, retryable = false): SandboxTerminalResult {
  return { ok: false, code, message, retryable };
}

function waitForOpen(socket: WebSocket, timeoutMs: number): Promise<boolean> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = (opened: boolean) => {
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onFail);
      socket.removeEventListener('close', onFail);
      resolve(opened);
    };
    const onOpen = () => done(true);
    const onFail = () => done(false);
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onFail);
    socket.addEventListener('close', onFail);
  });
}

/**
 * The login shell argv. `setsid -c` makes the shell a session leader with the PTY as its
 * controlling terminal, which job control and Ctrl-C need; without it Bash reports no job
 * control. A host without `setsid` (not the sandbox image) runs the shell directly.
 */
function shellArgv(): { argv: string[]; usesSetsid: boolean } {
  const shell = fsSync.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const setsid = Bun.which('setsid');
  return setsid === null
    ? { argv: [shell, '-l'], usesSetsid: false }
    : { argv: [setsid, '-c', '-w', shell, '-l'], usesSetsid: true };
}

/**
 * Interactive PTY shells for the sandbox v1 terminal API. The wrapper owns every terminal: the
 * Sandbox DO only pairs one client socket with the dial-back socket this class opens. A terminal
 * outlives its connection; output written while no client is attached is kept (bounded) and
 * replayed on the next connect.
 */
export class SandboxTerminals {
  private readonly terminals = new Map<string, TerminalState>();
  private readonly limits: SandboxTerminalLimits;

  constructor(private readonly options: SandboxTerminalsOptions) {
    this.limits = { ...SANDBOX_TERMINAL_LIMITS, ...options.limits };
  }

  /** Terminals whose shell has not exited. */
  get live(): number {
    let count = 0;
    for (const terminal of this.terminals.values()) if (terminal.exit === null) count++;
    return count;
  }

  /** True when a live terminal had input or output within the activity window. */
  recentlyActive(now = Date.now()): boolean {
    for (const terminal of this.terminals.values()) {
      if (
        terminal.exit === null &&
        now - terminal.lastActivityAt < SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS
      )
        return true;
    }
    return false;
  }

  create(frame: ControlPlaneSandboxTerminalCreateFrame): SandboxTerminalResult {
    // A retried create for the same ID is the same terminal.
    if (this.terminals.has(frame.terminalId)) return { ok: true };
    if (this.live >= this.limits.maxLive) {
      return refusal('capacity', `At most ${this.limits.maxLive} terminals can run at once`);
    }
    const identity = this.options.workload;
    if (
      identity === null ||
      (!this.options.allowUnseparatedIdentityForTest && !separatesFromWrapper(identity))
    ) {
      this.options.log?.('sandbox_terminal_isolation_unavailable');
      return refusal('unavailable', 'Workload isolation is unavailable in this sandbox image');
    }
    let resolved: { cwd: string; close: () => void } | null;
    try {
      resolved = this.options.resolveCwd(frame.cwd);
    } catch {
      resolved = null;
    }
    if (resolved === null) return refusal('invalid_path', 'The working directory is not allowed');
    const env = workloadEnvironment(frame.env, process.env, identity.home);
    env.TERM ??= 'xterm-256color';
    env.USER = identity.user;
    env.LOGNAME = identity.user;
    let state: TerminalState | null = null;
    let pty: Bun.Terminal | null = null;
    let child: Subprocess;
    const shell = shellArgv();
    try {
      fsSync.mkdirSync(identity.home, { recursive: true, mode: 0o700 });
      // PTY data arrives on a later task, after `state` exists.
      pty = new Bun.Terminal({
        cols: frame.cols,
        rows: frame.rows,
        data: (_terminal, data) => {
          if (state !== null) this.output(state, data);
        },
      });
      child = Bun.spawn(shell.argv, {
        terminal: pty,
        cwd: resolved.cwd,
        env,
        uid: identity.uid,
        gid: identity.gid,
      });
    } catch {
      pty?.close();
      this.options.log?.('sandbox_terminal_spawn_failed');
      return refusal('unavailable', 'The terminal could not start', true);
    } finally {
      resolved.close();
    }
    const created: TerminalState = {
      id: frame.terminalId,
      pty,
      child,
      socket: null,
      connecting: null,
      pending: [],
      pendingBytes: 0,
      exit: null,
      ended: Promise.resolve(),
      lastActivityAt: Date.now(),
      closing: false,
      detachedTimer: null,
      lifetimeTimer: setTimeout(() => this.kill(created), this.limits.maxLifetimeMs),
      killTimer: null,
      signalRetryTimer: null,
      signalAttempts: 0,
      signalDeadline: 0,
      usesSetsid: shell.usesSetsid,
      shellSession: null,
      signalToken: 0,
    };
    state = created;
    invalidateProcSnapshots();
    this.terminals.set(created.id, created);
    this.armDetached(created);
    created.ended = this.awaitExit(created);
    this.options.log?.('sandbox_terminal_started');
    return { ok: true };
  }

  /**
   * Dials back to the Worker with the DO's single-use capability and attaches the socket. A
   * newer connect replaces the attached client. Replies only after the socket is open, so the
   * DO can pair it before it answers its own client.
   */
  async connect(frame: ControlPlaneSandboxTerminalConnectFrame): Promise<SandboxTerminalResult> {
    const state = this.terminals.get(frame.terminalId);
    if (state === undefined || (state.closing && state.exit === null)) {
      return refusal('not_found', 'The terminal does not exist');
    }
    const url = sandboxTerminalUrl(this.options.controlUrl, state.id);
    if (url === null) return refusal('unavailable', 'The terminal transport is unavailable');
    let socket: WebSocket;
    try {
      const WebSocketImpl = WebSocket as AuthenticatedWebSocketConstructor;
      socket = new WebSocketImpl(url, {
        headers: {
          Authorization: `Bearer ${this.options.credential}`,
          [SANDBOX_TERMINAL_CAPABILITY_HEADER]: frame.capability,
        },
        ...(this.options.proxyUrl === undefined ? {} : { proxy: this.options.proxyUrl }),
      });
    } catch {
      return refusal('unavailable', 'The terminal transport failed', true);
    }
    socket.binaryType = 'arraybuffer';
    if (state.connecting !== null && state.connecting !== socket) {
      closeQuietly(state.connecting, 1011, 'Terminal connection replaced');
    }
    state.connecting = socket;
    const opened = await waitForOpen(socket, this.options.connectTimeoutMs ?? 10_000);
    const current = state.connecting === socket;
    if (current) state.connecting = null;
    if (!opened || !current || this.terminals.get(state.id) !== state) {
      closeQuietly(socket, 1011, 'Terminal connection failed');
      return refusal('unavailable', 'The terminal transport failed', true);
    }
    this.attach(state, socket);
    return { ok: true };
  }

  /** Hangs up one terminal. The client, if attached, gets the exit message. */
  close(terminalId: string): SandboxTerminalResult {
    const state = this.terminals.get(terminalId);
    if (state === undefined) return refusal('not_found', 'The terminal does not exist');
    if (state.exit !== null) this.forget(state);
    else this.kill(state);
    return { ok: true };
  }

  /**
   * Hangs up every live terminal as `close` does, for a stop that captures the disk next. Resolves
   * once each shell has exited, so the next heartbeat no longer reports the workspace busy.
   */
  async closeAll(): Promise<void> {
    const ends: Promise<void>[] = [];
    for (const state of this.terminals.values()) {
      if (state.exit !== null) continue;
      this.kill(state);
      ends.push(state.ended);
    }
    await Promise.all(ends);
  }

  async abortAll(): Promise<void> {
    // End the shells with their exit frame first; only what stays live is closed with 1001.
    await this.closeAll();
    const exits: Promise<unknown>[] = [];
    for (const state of this.terminals.values()) {
      if (state.connecting !== null) {
        closeQuietly(state.connecting, 1001, 'Sandbox stopping');
        state.connecting = null;
      }
      if (state.socket !== null) closeQuietly(state.socket, 1001, 'Sandbox stopping');
      state.socket = null;
      if (state.exit === null) {
        this.signal(state, 'SIGKILL');
        exits.push(state.child.exited.catch(() => undefined));
      }
    }
    await Promise.all(exits);
    for (const state of [...this.terminals.values()]) this.forget(state);
  }

  private attach(state: TerminalState, socket: WebSocket): void {
    const previous = state.socket;
    state.socket = socket;
    if (previous !== null) {
      closeQuietly(previous, SANDBOX_TERMINAL_CLOSE.replaced, 'Terminal connection replaced');
    }
    if (state.detachedTimer !== null) clearTimeout(state.detachedTimer);
    state.detachedTimer = null;
    socket.onmessage = event => this.input(state, socket, event.data);
    socket.onclose = () => this.detach(state, socket);
    socket.onerror = () => this.detach(state, socket);
    for (const chunk of state.pending) socket.send(chunk);
    state.pending = [];
    state.pendingBytes = 0;
    if (state.exit !== null) this.finish(state, socket);
  }

  private detach(state: TerminalState, socket: WebSocket): void {
    if (state.socket !== socket) return;
    state.socket = null;
    if (this.terminals.get(state.id) === state) this.armDetached(state);
  }

  private armDetached(state: TerminalState): void {
    if (state.detachedTimer !== null) clearTimeout(state.detachedTimer);
    state.detachedTimer = setTimeout(() => {
      state.detachedTimer = null;
      if (state.socket !== null) return;
      if (state.exit !== null) this.forget(state);
      else this.kill(state);
    }, this.limits.detachedMs);
  }

  private input(state: TerminalState, socket: WebSocket, data: unknown): void {
    if (state.socket !== socket || state.exit !== null || state.closing) return;
    if (typeof data === 'string') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      const message = sandboxTerminalClientMessageSchema.safeParse(parsed);
      if (message.success) state.pty.resize(message.data.cols, message.data.rows);
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    state.lastActivityAt = Date.now();
    state.pty.write(new Uint8Array(data));
  }

  private output(state: TerminalState, data: Uint8Array<ArrayBuffer>): void {
    state.lastActivityAt = Date.now();
    const socket = state.socket;
    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount + data.byteLength > this.limits.bufferedBytes) {
        // The client cannot keep up. Detach it; the shell keeps running and the next
        // connect replays the newest output.
        closeQuietly(socket, 1013, 'Terminal client too slow');
        this.detach(state, socket);
      } else {
        socket.send(data);
        return;
      }
    }
    state.pending.push(data.slice());
    state.pendingBytes += data.byteLength;
    while (state.pendingBytes > this.limits.replayBytes) {
      const first = state.pending[0];
      if (first === undefined) break;
      const excess = state.pendingBytes - this.limits.replayBytes;
      if (first.byteLength <= excess) {
        state.pending.shift();
        state.pendingBytes -= first.byteLength;
      } else {
        state.pending[0] = first.subarray(excess);
        state.pendingBytes -= excess;
      }
    }
  }

  private async awaitExit(state: TerminalState): Promise<void> {
    let exitCode: number | null = null;
    try {
      await state.child.exited;
      exitCode = state.child.exitCode;
    } catch {
      exitCode = null;
    }
    // Invalidate pending signal attempts and clear retry timers once the shell has exited.
    state.signalToken += 1;
    if (state.signalRetryTimer !== null) clearTimeout(state.signalRetryTimer);
    state.signalRetryTimer = null;
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    state.killTimer = null;
    // Escalation and exit cleanup guarantee the whole terminal session is gone before closeAll
    // resolves, even when the shell spawned jobs in other process groups.
    if (state.closing) await this.killRemaining(state);
    // Let the PTY deliver the shell's last output before the exit message.
    await new Promise(resolve => setTimeout(resolve, SHELL_EXIT_DRAIN_MS));
    let signal = typeof state.child.signalCode === 'string' ? state.child.signalCode : null;
    if (state.closing && exitCode !== null) {
      if (signal === null && exitCode === 129) signal = 'SIGHUP';
      else if (signal === null && exitCode === 137) signal = 'SIGKILL';
      if (signal !== null) exitCode = null;
    }
    state.exit = { type: 'exit', exitCode, signal };
    clearTimeout(state.lifetimeTimer);
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    state.killTimer = null;
    if (state.signalRetryTimer !== null) clearTimeout(state.signalRetryTimer);
    state.signalRetryTimer = null;
    state.pty.close();
    this.options.log?.('sandbox_terminal_exited');
    if (this.terminals.get(state.id) !== state) return;
    if (state.socket !== null) {
      this.finish(state, state.socket);
      return;
    }
    // Move the entry to the end, so exited entries stay in exit order.
    this.terminals.delete(state.id);
    this.terminals.set(state.id, state);
    this.armDetached(state);
    const exited = [...this.terminals.values()].filter(terminal => terminal.exit !== null);
    const excess = Math.max(0, exited.length - this.limits.maxExited);
    for (const terminal of exited.slice(0, excess)) this.forget(terminal);
  }

  /** Delivers the exit to an attached client and forgets the terminal. */
  private finish(state: TerminalState, socket: WebSocket): void {
    try {
      socket.send(JSON.stringify(state.exit));
    } catch {
      // The client reconnects and gets not_found; the shell has exited either way.
    }
    state.socket = null;
    closeQuietly(socket, SANDBOX_TERMINAL_CLOSE.exited, 'Terminal exited');
    this.forget(state);
  }

  private forget(state: TerminalState): void {
    state.signalToken += 1;
    if (this.terminals.get(state.id) === state) this.terminals.delete(state.id);
    if (state.detachedTimer !== null) clearTimeout(state.detachedTimer);
    state.detachedTimer = null;
    clearTimeout(state.lifetimeTimer);
    if (state.killTimer !== null) clearTimeout(state.killTimer);
    state.killTimer = null;
    if (state.signalRetryTimer !== null) clearTimeout(state.signalRetryTimer);
    state.signalRetryTimer = null;
    if (state.connecting !== null) {
      closeQuietly(state.connecting, 1011, 'Terminal closed');
      state.connecting = null;
    }
    if (state.socket !== null) {
      closeQuietly(state.socket, SANDBOX_TERMINAL_CLOSE.notFound, 'Terminal closed');
      state.socket = null;
    }
  }

  /** SIGHUP to the shell's session, then SIGKILL after a grace period from that delivery. */
  private kill(state: TerminalState): void {
    if (state.exit !== null || state.closing) return;
    state.closing = true;
    // The hang-up can be deferred while `setsid` creates the shell session. The grace period
    // starts once the hang-up has actually been sent, so the escalation timer can never fire
    // before the shell was hung up.
    this.signal(state, 'SIGHUP', () => {
      if (state.exit !== null || state.killTimer !== null) return;
      state.killTimer = setTimeout(() => {
        state.killTimer = null;
        if (state.exit === null) this.signal(state, 'SIGKILL');
      }, this.options.killGraceMs ?? 2_000);
    });
  }

  private signal(state: TerminalState, signal: NodeJS.Signals, onSent?: () => void): void {
    if (state.signalRetryTimer !== null) {
      clearTimeout(state.signalRetryTimer);
      state.signalRetryTimer = null;
    }
    const token = ++state.signalToken;
    void this.runSignal(state, signal, onSent, token).catch(() => {
      this.options.log?.('sandbox_terminal_signal_failed');
    });
  }

  private signalStillAllowed(state: TerminalState, token: number | null): boolean {
    return state.exit === null && (token === null || state.signalToken === token);
  }

  private async runSignal(
    state: TerminalState,
    signal: NodeJS.Signals,
    onSent: (() => void) | undefined,
    token: number
  ): Promise<void> {
    if (!this.signalStillAllowed(state, token)) return;
    const session = state.shellSession ?? (await this.terminalSession(state));
    if (!this.signalStillAllowed(state, token)) return;
    if (session !== null) {
      state.shellSession = session;
      const outcome = await this.signalSession(state, session, signal, token);
      if (!this.signalStillAllowed(state, token)) return;
      if (outcome !== 'retry') {
        state.signalAttempts = 0;
        state.signalDeadline = 0;
        onSent?.();
        return;
      }
    }
    if (session !== null || (state.usesSetsid && HAS_PROC && signal !== 'SIGKILL')) {
      // A discovered session that could not be signalled (for example, a transient /proc read
      // failure) and `setsid` before it has created the shell session both retry within a
      // bounded budget. Signalling an unverified group would kill only the wrapper.
      const now = Date.now();
      if (state.signalDeadline === 0) {
        state.signalDeadline = now + SESSION_DISCOVERY_TIMEOUT_MS;
      }
      if (
        state.closing &&
        state.exit === null &&
        state.signalToken === token &&
        state.signalAttempts < SESSION_DISCOVERY_MAX_ATTEMPTS &&
        now < state.signalDeadline
      ) {
        state.signalAttempts += 1;
        const delay = Math.min(SESSION_DISCOVERY_POLL_MS, state.signalDeadline - now);
        state.signalRetryTimer = setTimeout(() => {
          state.signalRetryTimer = null;
          if (state.closing && state.exit === null) this.signal(state, signal, onSent);
        }, delay);
        state.signalRetryTimer.unref?.();
        return;
      }
    }
    await this.signalChild(state, signal, token);
    if (!this.signalStillAllowed(state, token)) return;
    onSent?.();
  }

  /**
   * Last-resort signal for a child whose session cannot be discovered. The process group is
   * only signalled when its id cannot match the wrapper's own pid, pgrp, or session.
   */
  private async signalChild(
    state: TerminalState,
    signal: NodeJS.Signals,
    token: number | null
  ): Promise<void> {
    const pid = state.child.pid;
    if (pid > 1 && pid !== process.pid) {
      const own = HAS_PROC ? await readProcStat(process.pid) : null;
      if (!this.signalStillAllowed(state, token)) return;
      if (own !== null && pid !== own.pid && pid !== own.pgrp && pid !== own.session) {
        try {
          process.kill(-pid, signal);
        } catch {
          // The process group may already be gone; signal the direct child below.
        }
      }
    }
    if (!this.signalStillAllowed(state, token)) return;
    try {
      state.child.kill(signal);
    } catch {
      // Already exited.
    }
  }

  /** SIGKILL anything left in the shell session after a wrapper-initiated close. */
  private async killRemaining(state: TerminalState): Promise<void> {
    const session = state.shellSession ?? (await this.terminalSession(state));
    if (session !== null) {
      state.shellSession = session;
      for (let attempt = 0; attempt < SESSION_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
        if (!this.signalStillAllowed(state, null)) return;
        if ((await this.signalSession(state, session, 'SIGKILL', null)) !== 'retry') return;
        await new Promise(resolve => setTimeout(resolve, SESSION_DISCOVERY_POLL_MS));
      }
      return;
    }
    if (state.usesSetsid && HAS_PROC) return;
    if (HAS_PROC) {
      await this.signalChild(state, 'SIGKILL', null);
      return;
    }
    try {
      process.kill(-state.child.pid, 'SIGKILL');
    } catch {
      try {
        state.child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }

  private async terminalSession(state: TerminalState): Promise<ProcIdentity | null> {
    if (!HAS_PROC) return null;
    const snapshot = await getProcSnapshot();
    if (snapshot === null) return null;
    const own = snapshot.byPid.get(process.pid);
    const child = snapshot.byPid.get(state.child.pid);
    if (own === undefined || child === undefined) return null;
    if (
      child.session === child.pid &&
      child.session !== own.session &&
      child.pid !== process.pid &&
      !(await isSetsidWrapper(child.pid))
    ) {
      return { pid: child.session, startTime: child.startTime };
    }
    if (!state.usesSetsid) return null;
    for (const stat of snapshot.entries) {
      if (
        stat.ppid === child.pid &&
        stat.session === stat.pid &&
        stat.session !== own.session &&
        stat.pid !== process.pid &&
        !(await isSetsidWrapper(stat.pid))
      ) {
        return { pid: stat.session, startTime: stat.startTime };
      }
    }
    return null;
  }

  private async signalSession(
    state: TerminalState,
    session: ProcIdentity,
    signal: NodeJS.Signals,
    token: number | null
  ): Promise<'sent' | 'empty' | 'retry'> {
    const own = HAS_PROC ? await readProcStat(process.pid) : null;
    if (!this.signalStillAllowed(state, token)) return 'retry';
    if (HAS_PROC && own === null) return 'retry';
    if (
      session.pid <= 1 ||
      session.pid === process.pid ||
      (own !== null && (session.pid === own.session || session.pid === own.pgrp))
    ) {
      return 'empty';
    }
    const leader = HAS_PROC ? await readProcStat(session.pid) : null;
    if (!this.signalStillAllowed(state, token)) return 'retry';
    let signaled = false;
    let groupSignaled = false;
    if (
      leader !== null &&
      leader.startTime === session.startTime &&
      leader.session === session.pid &&
      leader.pid !== process.pid &&
      leader.pid > 1
    ) {
      try {
        process.kill(-session.pid, signal);
        groupSignaled = true;
        signaled = true;
      } catch {
        // The process group may already be gone; signal any remaining session members below.
      }
    }
    if (!HAS_PROC) return signaled ? 'sent' : 'empty';
    const snapshot = await getProcSnapshot();
    if (!this.signalStillAllowed(state, token)) return 'retry';
    if (snapshot === null) return 'retry';
    for (const stat of snapshot.entries) {
      if (stat.session !== session.pid || stat.pid === process.pid || stat.pid <= 1) continue;
      if ((groupSignaled && stat.pgrp === session.pid) || stat.pgrp === own?.pgrp) continue;
      if (!this.signalStillAllowed(state, token)) return 'retry';
      const fresh = await readProcStat(stat.pid);
      if (!this.signalStillAllowed(state, token)) return 'retry';
      if (fresh === null || fresh.startTime !== stat.startTime) continue;
      if (fresh.pid <= 1 || fresh.pid === process.pid) continue;
      if (fresh.session !== session.pid) continue;
      if ((groupSignaled && fresh.pgrp === session.pid) || fresh.pgrp === own?.pgrp) continue;
      if (own !== null && (fresh.pid === own.pid || fresh.pgrp === own.pgrp)) continue;
      try {
        process.kill(fresh.pid, signal);
        signaled = true;
      } catch {
        // Already exited.
      }
    }
    return signaled ? 'sent' : 'empty';
  }
}
