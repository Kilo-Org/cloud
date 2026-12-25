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

const RESIZE_DEBOUNCE_MS = 150;

const sameSize = (a: TerminalSize | null, b: TerminalSize | null): boolean =>
  a !== null && b !== null && a.cols === b.cols && a.rows === b.rows;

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
  private appliedSize: TerminalSize | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private consecutiveHandshakeCloses = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stoppedBy: 'unmount' | 'sleep' | null = null;
  private socketOpen = false;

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
    if (this.size?.cols === cols && this.size.rows === rows) {
      return;
    }
    this.size = { cols, rows };
    if (!this.socketOpen || this.ptyId === null || sameSize(this.appliedSize, this.size)) {
      this.clearResize();
      return;
    }
    this.clearResize();
    this.resizeTimer = setTimeout(() => {
      this.flushResize();
    }, RESIZE_DEBOUNCE_MS);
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

    if (this.consecutiveHandshakeCloses >= 3 && this.options.operations.verifySession) {
      this.consecutiveHandshakeCloses = 0;
      try {
        await this.options.operations.verifySession();
      } catch (error) {
        const failure = classifyTerminalFailure(error);
        if (
          failure.kind === 'final' &&
          (failure.reason === 'forbidden' || failure.reason === 'not-found')
        ) {
          this.applyFailure(error);
          return;
        }
      }
      if (this.stoppedBy !== null) {
        return;
      }
    }

    try {
      const result = await this.options.operations.refreshTicket({ ptyId });
      if (this.stoppedBy !== null) {
        return;
      }
      this.connectSocket(result.wsUrl);
    } catch (error) {
      this.applyFailure(error);
    }
  }

  private async createAndConnect(): Promise<void> {
    this.publish({ kind: 'connecting' });
    const createSize = this.size;
    try {
      const result = await this.options.operations.create({ ...createSize });
      if (this.stoppedBy !== null) {
        this.options.operations.close({ ptyId: result.ptyId });
        return;
      }
      this.ptyId = result.ptyId;
      this.appliedSize = createSize;
      this.connectSocket(result.wsUrl);
    } catch (error) {
      this.applyFailure(error);
    }
  }

  private connectSocket(wsUrl: string): void {
    const url = this.resolveUrl(wsUrl);
    if (url === null) {
      return;
    }

    this.socketOpen = false;
    this.clearResize();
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
      this.flushResize();
    });

    socket.onMessage(frame => {
      if (this.socket !== socket || isPtyControlFrame(frame)) {
        return;
      }
      this.options.onData(
        frame.kind === 'text' ? new TextEncoder().encode(frame.text) : new Uint8Array(frame.data)
      );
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
      this.clearResize();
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

    this.closePty();

    if (outcome.kind === 'exited') {
      this.publish({ kind: 'exited' });
      this.options.onClosed({ exitStatus: 0, error: null });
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
    this.clearReconnect();
    this.attempt = 0;
    this.consecutiveHandshakeCloses = 0;
    this.ptyId = null;
    this.appliedSize = null;
    this.closeSocket('Terminal sleeping');
    this.publish({ kind: 'stopped' });
  }

  private flushResize(): void {
    this.clearResize();
    const { ptyId, size } = this;
    if (!this.socketOpen || ptyId === null || size === null || sameSize(this.appliedSize, size)) {
      return;
    }
    this.options.operations.resize({ ptyId, cols: size.cols, rows: size.rows });
    this.appliedSize = size;
  }

  private clearResize(): void {
    clearTimeout(this.resizeTimer ?? undefined);
    this.resizeTimer = null;
  }

  private closeSocket(reason: string): void {
    const socket = this.socket;
    this.socket = null;
    this.socketOpen = false;
    this.clearResize();
    socket?.close(1000, reason);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closePty(): void {
    if (this.ptyId !== null) {
      this.options.operations.close({ ptyId: this.ptyId });
    }
    this.ptyId = null;
    this.appliedSize = null;
    this.clearResize();
    this.consecutiveHandshakeCloses = 0;
  }

  private teardown(): void {
    this.clearReconnect();
    this.closeSocket('Terminal closed');
    this.closePty();
    this.attempt = 0;
  }
}
