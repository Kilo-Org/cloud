import { z } from 'zod';

/**
 * The sandbox v1 interactive terminal. The wrapper owns each PTY; the Sandbox DO only pairs one
 * client socket with the wrapper's dial-back socket. Binary frames carry terminal bytes in both
 * directions; text frames carry the JSON control messages below.
 */

/** Worker path the wrapper dials back to: `<prefix><sandboxId>/<terminalId>`. */
export const SANDBOX_TERMINAL_PATH_PREFIX = '/sandbox-v1-terminal/';
/**
 * The wrapper's dial-back carries its signed launch credential as `Authorization`, which the
 * Worker checks, and the single-use capability for one connect in this header, which the
 * Sandbox DO checks.
 */
export const SANDBOX_TERMINAL_CAPABILITY_HEADER = 'x-kilo-terminal-capability';

export const sandboxTerminalIdSchema = z.uuid();

export const SANDBOX_TERMINAL_LIMITS = {
  /** Live terminals one sandbox runs at once. */
  maxLive: 4,
  /** Exited terminals kept so a detached client can still read the exit; the oldest goes first. */
  maxExited: 16,
  /** A terminal is closed this long after it starts, attached or not. */
  maxLifetimeMs: 24 * 60 * 60_000,
  /** A terminal with no client attached is closed after this long. */
  detachedMs: 10 * 60_000,
  /** Output kept while no client is attached and replayed on the next connect. */
  replayBytes: 64 * 1024,
  /** Largest single frame the relay forwards. */
  frameBytes: 256 * 1024,
  /** A client that has this much unsent output is too slow and is disconnected. */
  bufferedBytes: 1024 * 1024,
  maxCols: 1000,
  maxRows: 500,
} as const;

/** Terminal I/O within this window counts as sandbox activity for the idle timeout. */
export const SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS = 30_000;

/**
 * Close codes a terminal client acts on. Any close without an `exit` message may
 * reconnect. This mirrors the canonical `TERMINAL_CLOSE_CODES` in
 * `@kilocode/app-shared/control-plane`; the isolated wrapper build copies only
 * `wrapper` and `src/shared`, so `terminal-contract.parity.test.ts` holds the
 * definitions equal.
 */
export const SANDBOX_TERMINAL_CLOSE = {
  /** The shell exited; an `exit` message came first. Do not reconnect. */
  exited: 1000,
  /** A newer connection to the same terminal replaced this one. Do not reconnect. */
  replaced: 4000,
  /** The credential expired or was revoked. Reconnect only with a new credential. */
  reauthenticate: 4001,
  /** The terminal does not exist (closed, exited and reported, or the sandbox restarted). */
  notFound: 4004,
} as const;

export const sandboxTerminalSizeSchema = z.strictObject({
  cols: z.number().int().min(1).max(SANDBOX_TERMINAL_LIMITS.maxCols),
  rows: z.number().int().min(1).max(SANDBOX_TERMINAL_LIMITS.maxRows),
});

/** Client to sandbox text message. */
export const sandboxTerminalClientMessageSchema = z.discriminatedUnion('type', [
  sandboxTerminalSizeSchema.extend({ type: z.literal('resize') }),
]);

/** Sandbox to client text message: sent once, right before the socket closes with 1000. */
export const sandboxTerminalExitMessageSchema = z.strictObject({
  type: z.literal('exit'),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
});

export type SandboxTerminalExitMessage = z.infer<typeof sandboxTerminalExitMessageSchema>;

/**
 * The dial-back URL for one terminal, derived from the wrapper's control URL
 * `<origin>/sandbox-control/<sandboxId>`. Null when the control URL has another shape.
 */
export function sandboxTerminalUrl(controlUrl: string, terminalId: string): string | null {
  let url: URL;
  try {
    url = new URL(controlUrl);
  } catch {
    return null;
  }
  const match = /^(.*)\/sandbox-control\/([^/]+)$/.exec(url.pathname);
  if (match === null) return null;
  url.pathname = `${match[1]}${SANDBOX_TERMINAL_PATH_PREFIX}${match[2]}/${encodeURIComponent(terminalId)}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}
