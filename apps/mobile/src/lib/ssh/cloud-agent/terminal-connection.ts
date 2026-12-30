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

/** Window for coalescing output frames into one JS-to-native delivery. */
const DATA_COALESCE_MS = 16;

const TEXT_ENCODER = new TextEncoder();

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
  onState: (state: TerminalState) => void;
  /** Bytes the pty printed. */
  onData: (bytes: Uint8Array) => void;
  /** The pty ended; the terminal view shows its last output beside this. */
  onClosed: (notice: { exitStatus: number | null; error: string | null }) => void;
};

/**
 * One terminal over one pty.
 *
 * The pty outlives the socket, so a lost socket is retried with a fresh ticket
 * for the same pty; a pty that is gone (a sleeping sandbox) takes the terminal
 * back to `stopped`, where the screen offers a retry that creates a new pty.
 * Every asynchronous step re-checks `stoppedBy` because the screen can unmount,
 * or the sandbox can sleep, while a create is still in flight.
 */
export class TerminalConnection {
  private readonly options: TerminalConnectionOptions;
  private readonly socketFor: (url: string) => TerminalSocket;

  private socket: TerminalSocket | null = null;
  private ptyId: string | null = null;
  private size: TerminalSize | null = null;
  private attempt = 0;
  private consecutiveHandshakeCloses = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private dataTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingData: (string | Uint8Array)[] = [];
  private lastResized: { ptyId: string; cols: number; rows: number } | null = null;
  private stoppedBy: 'unmount' | 'sleep' | null = null;
  private socketOpen = false;
  private generation = 0;

  constructor(options: TerminalConnectionOptions) {
    this.options = options;
    this.socketFor = options.socketFor ?? openTerminalSocket;
  }

  start(): void {
    this.attempt = 0;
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

  private async connectOrCreate(): Promise<void> {
    const ptyId = this.ptyId;
    if (ptyId === null) {
      await this.createAndConnect();
      return;
    }

    this.generation += 1;
    const generation = this.generation;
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
          this.applyFailure(error);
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
      this.applyFailure(error);
    }
  }

  private async createAndConnect(): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    this.publish({ kind: 'connecting' });
    try {
      const result = await this.options.operations.create({ ...this.size });
      if (this.stoppedBy !== null) {
        this.options.operations.close({ ptyId: result.ptyId });
        return;
      }
      if (this.generation !== generation) {
        this.options.operations.close({ ptyId: result.ptyId });
        return;
      }
      this.ptyId = result.ptyId;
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

    this.socketOpen = false;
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
      this.resizePtyOnOpen();
    });

    socket.onMessage(frame => {
      if (this.socket !== socket || isPtyControlFrame(frame)) {
        return;
      }
      this.pendingData.push(frame.kind === 'text' ? frame.text : new Uint8Array(frame.data));
      this.dataTimer ??= setTimeout(() => {
        this.flushData();
      }, DATA_COALESCE_MS);
    });

    socket.onError(() => {
      if (this.socket !== socket) {
        return;
      }
      this.flushData();
      if (!this.socketOpen) {
        this.publish({ kind: 'reconnecting', attempt: this.attempt });
      }
    });

    socket.onClose(event => {
      if (this.socket !== socket) {
        return;
      }
      this.flushData();
      const wasOpen = this.socketOpen;
      this.socket = null;
      this.socketOpen = false;
      if (this.stoppedBy !== null) {
        return;
      }
      this.handleSocketClose(event, wasOpen);
    });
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
      this.scheduleReconnect();
      return;
    }

    this.clearReconnect();

    if (outcome.kind === 'replaced') {
      // A newer connection owns the pty now: release our claim without closing
      // it or reopening a socket that would displace the newer connection.
      this.attempt = 0;
      this.releasePty();
      this.publish({ kind: 'failed', reason: 'disconnected' });
      this.options.onClosed({ exitStatus: null, error: null });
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

  private applyFailure(error: unknown): void {
    if (this.stoppedBy !== null) {
      return;
    }
    const failure = classifyTerminalFailure(error);
    if (failure.kind === 'retry') {
      this.scheduleReconnect();
      return;
    }
    if (failure.kind === 'stopped') {
      this.enterSleeping();
      return;
    }
    this.closePty();
    this.publish({ kind: 'failed', reason: failure.reason });
  }

  private enterSleeping(): void {
    this.flushData();
    this.clearReconnect();
    this.attempt = 0;
    this.releasePty();
    this.closeSocket('Terminal sleeping');
    this.publish({ kind: 'stopped' });
  }

  private resizePty(): void {
    const ptyId = this.ptyId;
    const size = this.size;
    if (ptyId === null || size === null) {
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

  private flushData(): void {
    if (this.dataTimer !== null) {
      clearTimeout(this.dataTimer);
      this.dataTimer = null;
    }
    const chunks = this.pendingData;
    if (chunks.length === 0) {
      return;
    }
    this.pendingData = [];
    if (chunks.length === 1) {
      const only = chunks[0] as string | Uint8Array;
      this.options.onData(only instanceof Uint8Array ? only : TEXT_ENCODER.encode(only));
      return;
    }
    let hasBinary = false;
    for (const chunk of chunks) {
      if (chunk instanceof Uint8Array) {
        hasBinary = true;
        break;
      }
    }
    if (!hasBinary) {
      this.options.onData(TEXT_ENCODER.encode(chunks.join('')));
      return;
    }
    const parts: Uint8Array[] = [];
    let textParts: string[] = [];
    let total = 0;
    const flushText = () => {
      if (textParts.length === 0) {
        return;
      }
      const text = textParts.length === 1 ? (textParts[0] as string) : textParts.join('');
      textParts = [];
      const encoded = TEXT_ENCODER.encode(text);
      parts.push(encoded);
      total += encoded.length;
    };
    for (const chunk of chunks) {
      if (chunk instanceof Uint8Array) {
        flushText();
        parts.push(chunk);
        total += chunk.length;
      } else {
        textParts.push(chunk);
      }
    }
    flushText();
    if (parts.length === 1) {
      this.options.onData(parts[0] as Uint8Array);
      return;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    this.options.onData(bytes);
  }

  private discardPendingData(): void {
    if (this.dataTimer !== null) {
      clearTimeout(this.dataTimer);
      this.dataTimer = null;
    }
    this.pendingData = [];
  }

  private closeSocket(reason: string): void {
    const socket = this.socket;
    this.socket = null;
    this.socketOpen = false;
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
    this.consecutiveHandshakeCloses = 0;
    this.resetResizeState();
  }

  private closePty(): void {
    const ptyId = this.ptyId;
    this.releasePty();
    if (ptyId !== null) {
      this.options.operations.close({ ptyId });
    }
  }

  private teardown(): void {
    this.discardPendingData();
    this.clearReconnect();
    this.closeSocket('Terminal closed');
    this.closePty();
    this.attempt = 0;
  }
}
