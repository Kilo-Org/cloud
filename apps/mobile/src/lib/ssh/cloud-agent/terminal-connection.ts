/* eslint-disable max-lines -- the persistent PTY stream and the restored-session lifecycle share one connection state. */
import {
  createPersistentTerminalProtocol,
  isPersistentTerminalGreeting,
  type PersistentTerminalEffect,
  type PersistentTerminalFailureCode,
  type PersistentTerminalProtocol,
} from './persistent-terminal-protocol';
import {
  classifyTerminalClose,
  classifyTerminalFailure,
  isPtyControlFrame,
  resolveTerminalWsUrl,
  terminalReconnectDelayMs,
} from './terminal-protocol';
import { openTerminalSocket, type TerminalSocket } from './terminal-socket';

export { type TerminalSocket } from './terminal-socket';

/**
 * The terminal's own state. It is what the strip above the terminal says, and
 * each state exists because a socket and a pty can end in different ways:
 * `stopped` is a sleeping sandbox (retryable), `failed` is a refusal this
 * screen cannot retry, `exited` is the shell ending on its own.
 */
export type TerminalFailureReason = 'not-found' | 'forbidden' | 'unavailable' | 'disconnected';

export type TerminalState =
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'reconnecting'; attempt: number }
  | { kind: 'stopped' }
  | { kind: 'exited' }
  | { kind: 'failed'; reason: TerminalFailureReason };

type TerminalSize = { cols: number; rows: number };

/** Leading-edge cooldown window for coalescing rapid geometry bursts. */
const RESIZE_COALESCE_MS = 100;

/** How long a persistent attachment may take to replay before failing. */
const PERSISTENT_REPLAY_TIMEOUT_MS = 10_000;

/** A restored PTY that never attached gets one automatic retry. */
const MAX_RESTORED_PTY_RETRIES = 1;

/** The control-plane calls a terminal is made of, scoped by the caller. */
export type TerminalOperations = {
  create: (size: { cols?: number; rows?: number }) => Promise<{ ptyId: string; wsUrl: string }>;
  refreshTicket: (input: { ptyId: string }) => Promise<{ wsUrl: string }>;
  /** Read-only access check after repeated pre-open closes; never kills a live pty. */
  verifySession?: () => Promise<void>;
  resize: (input: { ptyId: string; cols: number; rows: number }) => void;
  close: (input: { ptyId: string }) => void;
};

export type TerminalConnectionOptions = {
  /** The Worker base the ticket's path is resolved against. */
  baseUrl: string;
  operations: TerminalOperations;
  socketFor?: (url: string) => TerminalSocket;
  /** A PTY saved from an earlier screen, attached before creating one. */
  restoredPtyId?: string | null;
  /** Reports the active PTY identity, or null once it is retired. */
  onPtyIdChange?: (ptyId: string | null) => void;
  onState: (state: TerminalState) => void;
  /** Bytes the pty printed; persistent replay output suppresses emulator replies. */
  onData: (bytes: Uint8Array, suppressResponses?: boolean) => void;
  /** The pty ended; the terminal view shows its last output beside this. */
  onClosed: (notice: { exitStatus: number | null; error: string | null }) => void;
};

/**
 * One terminal over one pty.
 *
 * The pty outlives the socket and the screen: a lost socket is retried with a
 * fresh ticket for the same pty, a reopened screen attaches to the saved pty
 * before considering creation, and closing the screen detaches only its socket.
 * A pty that is gone (a sleeping sandbox, a definitive exit) retires the saved
 * identity; a restored pty that is definitively unavailable is replaced by one
 * new pty. Every asynchronous step re-checks `stoppedBy` and the connection
 * generation because the screen can unmount, or the sandbox can sleep, while a
 * create or ticket refresh is still in flight.
 */
export class TerminalConnection {
  private readonly options: TerminalConnectionOptions;
  private readonly socketFor: (url: string) => TerminalSocket;

  private socket: TerminalSocket | null = null;
  private ptyId: string | null = null;
  private restoredPtyId: string | null = null;
  private restoredReached = false;
  private size: TerminalSize | null = null;
  private attempt = 0;
  private consecutiveHandshakeCloses = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private replayTimer: ReturnType<typeof setTimeout> | null = null;
  private lastResized: { ptyId: string; cols: number; rows: number } | null = null;
  private stoppedBy: 'unmount' | 'sleep' | null = null;
  private socketOpen = false;
  private generation = 0;
  private mode: 'pending' | 'raw' | 'persistent' = 'pending';
  private protocol: PersistentTerminalProtocol | null = null;

  constructor(options: TerminalConnectionOptions) {
    this.options = options;
    this.socketFor = options.socketFor ?? openTerminalSocket;
  }

  start(): void {
    this.attempt = 0;
    const restoredPtyId = this.options.restoredPtyId ?? null;
    if (restoredPtyId !== null && restoredPtyId !== '') {
      this.restoredPtyId = restoredPtyId;
      this.restoredReached = false;
      this.ptyId = restoredPtyId;
      this.publish({ kind: 'connecting' });
      void this.connectOrCreate();
      return;
    }
    void this.createAndConnect();
  }

  /** The screen's Retry, and its resume after a sleeping sandbox. */
  retry(): void {
    this.clearReconnect();
    this.attempt = 0;
    this.stoppedBy = null;
    if (this.ptyId === null) {
      void this.createAndConnect();
      return;
    }
    this.publish({ kind: 'reconnecting', attempt: 0 });
    void this.connectOrCreate();
  }

  /** Bytes from the terminal view; a closed socket drops them, as a closed pty would. */
  send(bytes: Uint8Array): void {
    if (!this.socketOpen) {
      return;
    }
    if (this.mode === 'persistent') {
      const socket = this.socket;
      const protocol = this.protocol;
      if (socket === null || protocol === null) {
        return;
      }
      this.applyEffects(protocol.input(bytes), socket);
      return;
    }
    this.socket?.send(bytes);
  }

  /** The view reported a new geometry; a pty that exists follows it. */
  setSize(cols: number, rows: number): void {
    const size = this.size;
    if (size === null) {
      this.size = { cols, rows };
    } else {
      if (size.cols === cols && size.rows === rows) {
        return;
      }
      size.cols = cols;
      size.rows = rows;
    }
    this.resizePty();
  }

  stop(): void {
    if (this.stoppedBy === 'unmount') {
      return;
    }
    this.stoppedBy = 'unmount';
    this.teardown();
  }

  private publish(state: TerminalState): void {
    if (this.stoppedBy === null) {
      this.options.onState(state);
    }
  }

  private isUnreachedRestoredPty(): boolean {
    return (
      this.restoredPtyId !== null && this.ptyId === this.restoredPtyId && !this.restoredReached
    );
  }

  private canRetryConnection(): boolean {
    return !this.isUnreachedRestoredPty() || this.attempt < MAX_RESTORED_PTY_RETRIES;
  }

  private async connectOrCreate(): Promise<void> {
    const ptyId = this.ptyId;
    if (ptyId === null) {
      await this.createAndConnect();
      return;
    }

    this.generation += 1;
    const generation = this.generation;
    const unreachedRestored = this.isUnreachedRestoredPty();
    const ownsPty = () =>
      this.stoppedBy === null && this.ptyId === ptyId && this.generation === generation;

    if (this.consecutiveHandshakeCloses >= 3 && this.options.operations.verifySession) {
      this.consecutiveHandshakeCloses = 0;
      try {
        await this.options.operations.verifySession();
      } catch (error) {
        if (!ownsPty()) {
          return;
        }
        const failure = classifyTerminalFailure(error);
        if (
          failure.kind === 'final' &&
          (failure.reason === 'forbidden' || failure.reason === 'not-found')
        ) {
          this.applyFailure(error, { unreachedRestored });
          return;
        }
      }
      if (!ownsPty()) {
        return;
      }
    }

    try {
      const result = await this.options.operations.refreshTicket({ ptyId });
      if (!ownsPty()) {
        return;
      }
      this.connectSocket(result.wsUrl);
    } catch (error) {
      if (!ownsPty()) {
        return;
      }
      const failure = classifyTerminalFailure(error);
      if (unreachedRestored && failure.kind === 'final' && failure.reason === 'not-found') {
        this.discardUnavailableRestoredPty();
        await this.createAndConnect();
        return;
      }
      this.applyFailure(error, { unreachedRestored });
    }
  }

  private async createAndConnect(): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    this.publish({ kind: 'connecting' });
    try {
      const result = await this.options.operations.create({ ...this.size });
      if (this.stoppedBy !== null || this.generation !== generation) {
        this.options.operations.close({ ptyId: result.ptyId });
        return;
      }
      this.ptyId = result.ptyId;
      this.restoredPtyId = null;
      this.restoredReached = false;
      this.options.onPtyIdChange?.(result.ptyId);
      this.connectSocket(result.wsUrl);
    } catch (error) {
      if (this.generation !== generation) {
        return;
      }
      this.applyFailure(error);
    }
  }

  private connectSocket(wsUrl: string): void {
    const url = this.resolveUrl(wsUrl);
    if (url === null) {
      return;
    }

    this.clearReplayTimer();
    this.socketOpen = false;
    this.mode = 'pending';
    this.protocol = null;
    const socket = this.socketFor(url);
    this.socket = socket;

    socket.onOpen(() => {
      if (this.socket !== socket) {
        return;
      }
      this.socketOpen = true;
      this.attempt = 0;
      this.consecutiveHandshakeCloses = 0;
      this.publish({ kind: 'connected' });
      if (!this.isUnreachedRestoredPty()) {
        this.resizePtyOnOpen();
      }
    });

    socket.onMessage(frame => {
      if (this.socket !== socket) {
        return;
      }
      this.handleFrame(frame, socket);
    });

    socket.onError(() => {
      if (this.socket === socket && !this.socketOpen) {
        this.publish({ kind: 'reconnecting', attempt: this.attempt });
      }
    });

    socket.onClose(event => {
      if (this.socket !== socket) {
        return;
      }
      const wasOpen = this.socketOpen;
      this.socket = null;
      this.socketOpen = false;
      if (this.stoppedBy !== null) {
        return;
      }
      this.handleSocketClose(event, wasOpen);
    });
  }

  private handleFrame(
    frame: { kind: 'binary'; data: ArrayBuffer } | { kind: 'text'; text: string },
    socket: TerminalSocket
  ): void {
    if (this.mode === 'pending') {
      const wasUnreachedRestored = this.isUnreachedRestoredPty();
      this.restoredReached = true;
      const raw = frame.kind === 'binary' ? frame.data : frame.text;
      if (isPersistentTerminalGreeting(raw)) {
        this.mode = 'persistent';
        this.clearResizeTimer();
        const protocol = createPersistentTerminalProtocol();
        this.protocol = protocol;
        if (this.size !== null) {
          this.applyEffects(protocol.size(this.size), socket);
        }
        if (frame.kind === 'text') {
          this.applyEffects(protocol.message(frame.text), socket);
        }
        if (this.socket === socket && protocol.awaitsReplay()) {
          this.armReplayTimeout(socket);
        }
        return;
      }
      this.mode = 'raw';
      if (wasUnreachedRestored) {
        this.resizePtyOnOpen();
      }
    }

    if (this.mode === 'persistent') {
      const protocol = this.protocol;
      if (protocol === null) {
        return;
      }
      if (frame.kind === 'text') {
        this.applyEffects(protocol.message(frame.text), socket);
        if (!protocol.awaitsReplay()) {
          this.clearReplayTimer();
        }
      } else if (protocol.acceptsOutput()) {
        this.options.onData(new Uint8Array(frame.data), true);
      }
      return;
    }

    if (isPtyControlFrame(frame)) {
      return;
    }
    this.options.onData(
      frame.kind === 'text' ? new TextEncoder().encode(frame.text) : new Uint8Array(frame.data)
    );
  }

  private applyEffects(effects: PersistentTerminalEffect[], socket: TerminalSocket): void {
    for (const effect of effects) {
      if (this.socket !== socket || this.stoppedBy !== null) {
        return;
      }
      if (effect.type === 'write') {
        this.options.onData(effect.data, true);
      } else if (effect.type === 'send') {
        if (this.socketOpen) {
          socket.send(effect.frame);
        }
      } else if (effect.type === 'exited') {
        this.finishProtocolExit();
      } else if (effect.type === 'failure') {
        this.finishProtocolFailure(effect.code);
      }
    }
  }

  private finishProtocolExit(): void {
    this.clearReconnect();
    this.closeSocket('Terminal exited');
    this.closePty();
    this.publish({ kind: 'exited' });
    this.options.onClosed({ exitStatus: 0, error: null });
  }

  private finishProtocolFailure(code: PersistentTerminalFailureCode): void {
    this.clearReconnect();
    this.closeSocket('Terminal failed');
    this.closePty();
    this.publish({
      kind: 'failed',
      reason: code === 'protocol_replay_timeout' ? 'disconnected' : 'unavailable',
    });
  }

  private armReplayTimeout(socket: TerminalSocket): void {
    this.clearReplayTimer();
    this.replayTimer = setTimeout(() => {
      this.replayTimer = null;
      if (this.socket !== socket) {
        return;
      }
      const protocol = this.protocol;
      if (protocol === null || !protocol.awaitsReplay()) {
        return;
      }
      this.applyEffects(protocol.replayTimeout(), socket);
    }, PERSISTENT_REPLAY_TIMEOUT_MS);
  }

  private clearReplayTimer(): void {
    if (this.replayTimer !== null) {
      clearTimeout(this.replayTimer);
      this.replayTimer = null;
    }
  }

  private resolveUrl(wsUrl: string): string | null {
    try {
      return resolveTerminalWsUrl(wsUrl, this.options.baseUrl);
    } catch (error) {
      this.applyFailure(error);
      return null;
    }
  }

  private handleSocketClose(event: { code: number; reason: string }, wasOpen: boolean): void {
    const outcome = classifyTerminalClose(event);
    if (outcome.kind === 'retry') {
      this.consecutiveHandshakeCloses =
        !wasOpen && this.ptyId !== null ? this.consecutiveHandshakeCloses + 1 : 0;
      if (this.canRetryConnection()) {
        this.scheduleReconnect();
      } else {
        this.clearReconnect();
        this.publish({ kind: 'failed', reason: 'disconnected' });
      }
      return;
    }

    this.clearReconnect();
    this.clearReplayTimer();

    if (outcome.kind === 'replaced') {
      // A newer connection owns the pty now: release our claim without closing
      // it or reopening a socket that would displace the newer connection.
      this.attempt = 0;
      this.releasePty();
      this.publish({ kind: 'failed', reason: 'disconnected' });
      this.options.onClosed({ exitStatus: null, error: null });
      return;
    }

    if (
      this.isUnreachedRestoredPty() &&
      (outcome.kind === 'not-found' || outcome.kind === 'exited')
    ) {
      this.discardUnavailableRestoredPty();
      void this.createAndConnect();
      return;
    }

    this.closePty();

    if (outcome.kind === 'exited') {
      this.publish({ kind: 'exited' });
      this.options.onClosed({ exitStatus: 0, error: null });
      return;
    }

    if (outcome.kind === 'not-found') {
      this.publish({ kind: 'failed', reason: 'not-found' });
      this.options.onClosed({ exitStatus: null, error: null });
      return;
    }

    this.publish({ kind: 'failed', reason: 'disconnected' });
    this.options.onClosed({ exitStatus: null, error: null });
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    const delay = terminalReconnectDelayMs(this.attempt);
    this.attempt += 1;
    this.publish({ kind: 'reconnecting', attempt: this.attempt });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOrCreate();
    }, delay);
  }

  private applyFailure(error: unknown, context: { unreachedRestored?: boolean } = {}): void {
    if (this.stoppedBy !== null) {
      return;
    }
    const failure = classifyTerminalFailure(error);
    if (failure.kind === 'retry') {
      if (!this.canRetryConnection()) {
        this.clearReconnect();
        this.publish({ kind: 'failed', reason: 'disconnected' });
        return;
      }
      this.scheduleReconnect();
      return;
    }
    if (failure.kind === 'stopped') {
      this.enterSleeping();
      return;
    }
    if (context.unreachedRestored) {
      // The saved PTY may still exist; keep its identity so a later retry can
      // attach instead of starting a duplicate shell.
      this.publish({ kind: 'failed', reason: failure.reason });
      return;
    }
    this.closePty();
    this.publish({ kind: 'failed', reason: failure.reason });
  }

  private enterSleeping(): void {
    this.clearReconnect();
    this.attempt = 0;
    const ptyId = this.ptyId;
    this.releasePty();
    if (ptyId !== null) {
      this.options.onPtyIdChange?.(null);
    }
    this.closeSocket('Terminal sleeping');
    this.publish({ kind: 'stopped' });
  }

  private resizePty(): void {
    const ptyId = this.ptyId;
    const size = this.size;
    if (ptyId === null || size === null || this.isUnreachedRestoredPty()) {
      return;
    }
    if (this.mode === 'persistent') {
      const protocol = this.protocol;
      const socket = this.socket;
      if (protocol !== null && socket !== null) {
        this.applyEffects(protocol.size(size), socket);
      }
      return;
    }
    if (this.resizeTimer !== null) {
      return;
    }
    if (this.matchesLastResized(ptyId, size)) {
      return;
    }
    this.sendResize(ptyId, size);
    this.armResizeTimer();
  }

  private resizePtyOnOpen(): void {
    this.clearResizeTimer();
    const ptyId = this.ptyId;
    const size = this.size;
    if (ptyId === null || size === null) {
      return;
    }
    // A resize is fire-and-forget, so a send that failed or was dropped around
    // the previous socket's loss is only corrected by resending on every open.
    this.sendResize(ptyId, size);
  }

  private flushResize(): void {
    this.resizeTimer = null;
    const ptyId = this.ptyId;
    const size = this.size;
    if (ptyId === null || size === null) {
      return;
    }
    if (this.mode === 'persistent') {
      const protocol = this.protocol;
      const socket = this.socket;
      if (protocol !== null && socket !== null) {
        this.applyEffects(protocol.size(size), socket);
      }
      return;
    }
    if (this.matchesLastResized(ptyId, size)) {
      return;
    }
    this.sendResize(ptyId, size);
    this.armResizeTimer();
  }

  private matchesLastResized(ptyId: string, size: TerminalSize): boolean {
    const last = this.lastResized;
    return last?.ptyId === ptyId && last.cols === size.cols && last.rows === size.rows;
  }

  private sendResize(ptyId: string, size: TerminalSize): void {
    this.options.operations.resize({ ptyId, cols: size.cols, rows: size.rows });
    this.lastResized = { ptyId, cols: size.cols, rows: size.rows };
  }

  private armResizeTimer(): void {
    this.resizeTimer = setTimeout(() => {
      this.flushResize();
    }, RESIZE_COALESCE_MS);
  }

  private clearResizeTimer(): void {
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
  }

  private resetResizeState(): void {
    this.clearResizeTimer();
    this.lastResized = null;
  }

  private closeSocket(reason: string): void {
    this.clearReplayTimer();
    const socket = this.socket;
    this.socket = null;
    this.socketOpen = false;
    this.mode = 'pending';
    this.protocol = null;
    socket?.close(1000, reason);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private releasePty(): void {
    this.generation += 1;
    this.ptyId = null;
    this.restoredPtyId = null;
    this.restoredReached = false;
    this.consecutiveHandshakeCloses = 0;
    this.resetResizeState();
    this.clearReplayTimer();
  }

  private closePty(): void {
    const ptyId = this.ptyId;
    this.releasePty();
    if (ptyId !== null) {
      this.options.operations.close({ ptyId });
      this.options.onPtyIdChange?.(null);
    }
  }

  private discardUnavailableRestoredPty(): void {
    const ptyId = this.ptyId;
    this.releasePty();
    if (ptyId !== null) {
      this.options.onPtyIdChange?.(null);
    }
  }

  private teardown(): void {
    this.clearReconnect();
    this.closeSocket('Terminal closed');
    this.releasePty();
    this.attempt = 0;
  }
}
