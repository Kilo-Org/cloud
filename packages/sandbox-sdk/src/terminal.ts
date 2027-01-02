import { z } from 'zod';
import { routes } from './endpoints.js';
import {
  SandboxError,
  validateInput,
  within,
  type Operation,
  type Transport,
} from './transport.js';
import type { RequestOptions, WebSocketLike, WriteOptions } from './types.js';

/** Mirrors SANDBOX_TERMINAL_LIMITS in services/cloud-agent-next/src/shared/sandbox-terminal-protocol.ts. */
export const TERMINAL_LIMITS = {
  /** Largest single frame the relay forwards. */
  frameBytes: 256 * 1024,
  maxCols: 1000,
  maxRows: 500,
} as const;

/** Mirrors SANDBOX_TERMINAL_CLOSE in services/cloud-agent-next/src/shared/sandbox-terminal-protocol.ts. */
export const TERMINAL_CLOSE_CODES = {
  exited: 1000,
  replaced: 4000,
  reauthenticate: 4001,
  notFound: 4004,
} as const;

const size = {
  cols: z.number().int().min(1).max(TERMINAL_LIMITS.maxCols),
  rows: z.number().int().min(1).max(TERMINAL_LIMITS.maxRows),
};
const terminalInput = z.object({ ...size, cwd: z.string().min(1).max(1024).optional() });
const terminalInfo = z.object({ terminalId: z.uuid(), connectPath: z.string() });
/** Mirrors sandboxTerminalExitMessageSchema in the Worker terminal protocol. */
export const terminalExitFrameSchema = z.strictObject({
  type: z.literal('exit'),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
});

export type TerminalInput = z.input<typeof terminalInput>;
export type TerminalExit = { exitCode: number | null; signal: string | null };

/**
 * How a terminal connection ended. Only `exited` ends the terminal; `reauthenticate` needs a new
 * credential, `replaced` means another client took the terminal over, and `disconnected` can
 * reconnect to the same terminal.
 */
export type TerminalClosed =
  | { kind: 'exited'; exit: TerminalExit }
  | { kind: 'replaced' }
  | { kind: 'reauthenticate' }
  | { kind: 'not_found' }
  | { kind: 'disconnected'; code: number; reason: string };

export type TerminalConnection = {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Settles once, when the connection ends. */
  readonly closed: Promise<TerminalClosed>;
  close(): void;
};

export type ConnectOptions = RequestOptions & {
  /** Terminal output; output written while no client was attached arrives first. */
  onData: (data: Uint8Array) => void;
};

const encoder = new TextEncoder();

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function closedAs(code: number, reason: string, exit: TerminalExit | null): TerminalClosed {
  if (exit !== null) return { kind: 'exited', exit };
  if (code === TERMINAL_CLOSE_CODES.replaced) return { kind: 'replaced' };
  if (code === TERMINAL_CLOSE_CODES.reauthenticate) return { kind: 'reauthenticate' };
  if (code === TERMINAL_CLOSE_CODES.notFound) return { kind: 'not_found' };
  return { kind: 'disconnected', code, reason };
}

function attach(socket: WebSocketLike, op: Operation, onData: ConnectOptions['onData']) {
  socket.binaryType = 'arraybuffer';
  let exit: TerminalExit | null = null;
  let resolveClosed!: (closed: TerminalClosed) => void;
  const closed = new Promise<TerminalClosed>(resolve => {
    resolveClosed = resolve;
  });
  const opened = new Promise<void>((resolve, reject) => {
    const refuse = () =>
      reject(
        new SandboxError(
          'The terminal connection was refused or failed.',
          'Unavailable',
          'terminal_connect_failed',
          null,
          true
        )
      );
    // A socket factory may hand over a socket that already opened or failed.
    if (socket.readyState === 1) resolve();
    else if (socket.readyState > 1) refuse();
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', refuse);
    socket.addEventListener('close', refuse);
    op.signal.addEventListener('abort', () => socket.close(1000, 'Cancelled'), { once: true });
  });
  // A connect that timed out first still settles this; the caller already has the timeout.
  opened.catch(() => undefined);
  socket.addEventListener('message', event => {
    const bytes = bytesOf(event.data);
    if (bytes !== null) {
      onData(bytes);
      return;
    }
    if (typeof event.data !== 'string') return;
    try {
      const frame = terminalExitFrameSchema.safeParse(JSON.parse(event.data));
      if (frame.success) exit = { exitCode: frame.data.exitCode, signal: frame.data.signal };
    } catch {
      // Not a control frame.
    }
  });
  socket.addEventListener('close', event =>
    resolveClosed(closedAs(event.code, event.reason, exit))
  );
  const connection: TerminalConnection = {
    write(data) {
      if (socket.readyState !== 1) return;
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      for (let offset = 0; offset < bytes.byteLength; offset += TERMINAL_LIMITS.frameBytes) {
        socket.send(
          bytes.subarray(offset, Math.min(offset + TERMINAL_LIMITS.frameBytes, bytes.byteLength))
        );
      }
    },
    resize(cols, rows) {
      const parsed = z.object(size).safeParse({ cols, rows });
      if (!parsed.success || socket.readyState !== 1) return;
      socket.send(JSON.stringify({ type: 'resize', ...parsed.data }));
    },
    closed,
    close() {
      socket.close(1000, 'Client closed');
    },
  };
  return { opened, connection };
}

export function terminalHandle(transport: Transport, sandboxId: string, terminalId: string) {
  const params = { sandboxId, terminalId };
  return {
    id: terminalId,
    /** Attaches to the terminal. A newer connection replaces this one. */
    connect(options: ConnectOptions): Promise<TerminalConnection> {
      return within(
        options,
        async op => {
          const socket = await transport.socket(op, routes.terminalConnect, { params });
          const { opened, connection } = attach(socket, op, options.onData);
          await op.run(() => opened);
          return connection;
        },
        30_000
      );
    },
    /** Hangs the terminal up; an attached client gets its exit. */
    close(options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.terminalDelete, z.object({ closed: z.literal(true) }), {
          params,
        })
      );
    },
  };
}

export type Terminal = ReturnType<typeof terminalHandle>;

export function terminalCollection(
  transport: Transport,
  sandboxId: string,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
) {
  return {
    /** Opens one interactive login shell on a pseudo-terminal; it wakes a stopped sandbox. */
    async create(body: TerminalInput, options: WriteOptions = {}): Promise<Terminal> {
      const json = validateInput(terminalInput, body);
      const idempotencyKey =
        options.idempotencyKey ??
        (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto.randomUUID();
      const created = await within(options, op =>
        ready(op, () =>
          transport.json(op, routes.terminalCreate, terminalInfo, {
            params: { sandboxId },
            json,
            idempotencyKey,
          })
        )
      );
      return terminalHandle(transport, sandboxId, created.terminalId);
    },
    /** A handle to a terminal created earlier. */
    get: (terminalId: string): Terminal => terminalHandle(transport, sandboxId, terminalId),
  };
}
