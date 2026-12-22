import fs from 'node:fs';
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
  /** The shell's session id once discovered from /proc. */
  shellSession: number | null;
};

type ProcStat = { pid: number; ppid: number; pgrp: number; session: number };

const SHELL_EXIT_DRAIN_MS = 250;
const SESSION_DISCOVERY_POLL_MS = 10;
const SESSION_DISCOVERY_MAX_ATTEMPTS = 20;
const SESSION_DISCOVERY_TIMEOUT_MS = 200;
const HAS_PROC = fs.existsSync('/proc');

function readProcStat(pid: number): ProcStat | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const close = raw.lastIndexOf(')');
  if (close === -1) return null;
  const fields = raw.slice(close + 2).split(' ');
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !Number.isInteger(session)) {
    return null;
  }
  return { pid, ppid, pgrp, session };
}

function procStats(): ProcStat[] {
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  const stats: ProcStat[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readProcStat(Number(entry));
    if (stat !== null) stats.push(stat);
  }
  return stats;
}

function isSetsidWrapper(pid: number): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'setsid';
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

let resetHupPrefix: string[] | null | undefined;

/**
 * A supervisor can start the wrapper with SIGHUP blocked or ignored; child processes inherit
 * that state across exec, and an interactive shell then never exits on hangup, so teardown
 * always escalates to SIGKILL. GNU env's `--default-signal` resets the disposition and unblocks
 * the signal before exec. Probe once so a host without that option keeps the plain argv.
 */
function resetHupArgvPrefix(): string[] {
  if (resetHupPrefix !== undefined) return resetHupPrefix ?? [];
  const env = Bun.which('env');
  if (env === null) {
    resetHupPrefix = null;
    return [];
  }
  const probe = Bun.spawnSync([env, '--default-signal=HUP', '/bin/sh', '-c', 'true'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  resetHupPrefix = probe.exitCode === 0 ? [env, '--default-signal=HUP'] : null;
  return resetHupPrefix ?? [];
}

/**
 * The login shell argv. `setsid -c` makes the shell a session leader with the PTY as its
 * controlling terminal, which job control and Ctrl-C need; without it Bash reports no job
 * control. A host without `setsid` (not the sandbox image) runs the shell directly.
 */
function shellArgv(): { argv: string[]; usesSetsid: boolean } {
  const shell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const setsid = Bun.which('setsid');
  const resetHup = resetHupArgvPrefix();
  return setsid === null
    ? { argv: [...resetHup, shell, '-l'], usesSetsid: false }
    : { argv: [...resetHup, setsid, '-c', '-w', shell, '-l'], usesSetsid: true };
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
      fs.mkdirSync(identity.home, { recursive: true, mode: 0o700 });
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
    };
    state = created;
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
    // Escalation and exit cleanup guarantee the whole terminal session is gone before closeAll
    // resolves, even when the shell spawned jobs in other process groups.
    if (state.closing) this.killRemaining(state);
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
    if (state.socket !== null) this.finish(state, state.socket);
    else this.armDetached(state);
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

  /** SIGHUP to the shell's session, then SIGKILL after a grace period. */
  private kill(state: TerminalState): void {
    if (state.exit !== null || state.closing) return;
    state.closing = true;
    this.signal(state, 'SIGHUP');
    state.killTimer = setTimeout(
      () => this.signal(state, 'SIGKILL'),
      this.options.killGraceMs ?? 2_000
    );
  }

  private signal(state: TerminalState, signal: NodeJS.Signals): void {
    if (state.signalRetryTimer !== null) {
      clearTimeout(state.signalRetryTimer);
      state.signalRetryTimer = null;
    }
    const session = state.shellSession ?? this.terminalSession(state);
    if (session !== null) {
      state.shellSession = session;
      state.signalAttempts = 0;
      state.signalDeadline = 0;
      this.signalSession(session, signal);
      return;
    }
    if (state.usesSetsid && HAS_PROC && signal !== 'SIGKILL') {
      // `setsid` may not have created the shell session yet; signalling its group would kill
      // only the wrapper. Retry within a bounded budget, then fall back to the direct child.
      const now = Date.now();
      if (state.signalDeadline === 0) {
        state.signalDeadline = now + SESSION_DISCOVERY_TIMEOUT_MS;
      }
      if (
        state.closing &&
        state.exit === null &&
        state.signalAttempts < SESSION_DISCOVERY_MAX_ATTEMPTS &&
        now < state.signalDeadline
      ) {
        state.signalAttempts += 1;
        const delay = Math.min(SESSION_DISCOVERY_POLL_MS, state.signalDeadline - now);
        state.signalRetryTimer = setTimeout(() => {
          state.signalRetryTimer = null;
          if (state.closing && state.exit === null) this.signal(state, signal);
        }, delay);
        state.signalRetryTimer.unref?.();
        return;
      }
    }
    this.signalChild(state, signal);
  }

  /**
   * Last-resort signal for a child whose session cannot be discovered. The process group is
   * only signalled when its id cannot match the wrapper's own pid, pgrp, or session.
   */
  private signalChild(state: TerminalState, signal: NodeJS.Signals): void {
    const pid = state.child.pid;
    if (pid > 1 && pid !== process.pid) {
      const own = HAS_PROC ? readProcStat(process.pid) : null;
      if (own !== null && pid !== own.pid && pid !== own.pgrp && pid !== own.session) {
        try {
          process.kill(-pid, signal);
        } catch {
          // The process group may already be gone; signal the direct child below.
        }
      }
    }
    try {
      state.child.kill(signal);
    } catch {
      // Already exited.
    }
  }

  /** SIGKILL anything left in the shell session after a wrapper-initiated close. */
  private killRemaining(state: TerminalState): void {
    const session = state.shellSession ?? this.terminalSession(state);
    if (session !== null) {
      state.shellSession = session;
      this.signalSession(session, 'SIGKILL');
      return;
    }
    if (state.usesSetsid && HAS_PROC) return;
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

  private terminalSession(state: TerminalState): number | null {
    if (!HAS_PROC) return null;
    const own = readProcStat(process.pid);
    const child = readProcStat(state.child.pid);
    if (own === null || child === null) return null;
    if (
      child.session === child.pid &&
      child.session !== own.session &&
      child.pid !== process.pid &&
      !isSetsidWrapper(child.pid)
    ) {
      return child.session;
    }
    if (!state.usesSetsid) return null;
    for (const stat of procStats()) {
      if (
        stat.ppid === child.pid &&
        stat.session === stat.pid &&
        stat.session !== own.session &&
        stat.pid !== process.pid &&
        !isSetsidWrapper(stat.pid)
      ) {
        return stat.session;
      }
    }
    return null;
  }

  private signalSession(session: number, signal: NodeJS.Signals): void {
    const own = HAS_PROC ? readProcStat(process.pid) : null;
    if (
      session <= 1 ||
      session === process.pid ||
      (own !== null && (session === own.session || session === own.pgrp))
    ) {
      return;
    }
    try {
      process.kill(-session, signal);
    } catch {
      // The process group may already be gone; signal any remaining session members below.
    }
    for (const stat of procStats()) {
      if (stat.session !== session || stat.pid === process.pid || stat.pid <= 1) continue;
      if (stat.pgrp === session || stat.pgrp === own?.pgrp) continue;
      try {
        process.kill(stat.pid, signal);
      } catch {
        // Already exited.
      }
    }
  }
}
