import { RETRYABLE_WRAPPER_MESSAGES } from './cloud-agent-error';

/**
 * The Cloud Agent terminal wire contract shared by the Worker, web, and mobile.
 *
 * The error codes, their metadata, the legacy message fallback, the structured
 * signal readers, the close codes, and the close classifier live here so no
 * client re-derives terminal behavior from message wording. This module is
 * runtime-neutral: it depends only on plain JavaScript and sibling app-shared
 * modules.
 */
export const TERMINAL_ERROR_CODES = {
  ACCESS_DENIED: 'TERMINAL_ACCESS_DENIED',
  SESSION_NOT_FOUND: 'TERMINAL_SESSION_NOT_FOUND',
  WORKSPACE_NOT_READY: 'TERMINAL_WORKSPACE_NOT_READY',
  WRAPPER_NOT_READY: 'TERMINAL_WRAPPER_NOT_READY',
  SANDBOX_SLEEPING: 'TERMINAL_SANDBOX_SLEEPING',
  PROTOCOL_ERROR: 'TERMINAL_PROTOCOL_ERROR',
  REQUEST_FAILED: 'TERMINAL_REQUEST_FAILED',
  UNAVAILABLE: 'TERMINAL_UNAVAILABLE',
} as const;

export type TerminalErrorCode = (typeof TERMINAL_ERROR_CODES)[keyof typeof TERMINAL_ERROR_CODES];

export type TerminalTrpcCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'PRECONDITION_FAILED'
  | 'SERVICE_UNAVAILABLE';

export type TerminalConnectionKind = 'retry' | 'final-error' | 'sleeping';

export type TerminalErrorMetadata = {
  trpcCode: TerminalTrpcCode;
  retryable: boolean;
  connection: TerminalConnectionKind;
};

export const TERMINAL_ERROR_METADATA = {
  [TERMINAL_ERROR_CODES.ACCESS_DENIED]: {
    trpcCode: 'FORBIDDEN',
    retryable: false,
    connection: 'final-error',
  },
  [TERMINAL_ERROR_CODES.SESSION_NOT_FOUND]: {
    trpcCode: 'NOT_FOUND',
    retryable: false,
    connection: 'final-error',
  },
  [TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY]: {
    trpcCode: 'PRECONDITION_FAILED',
    retryable: true,
    connection: 'retry',
  },
  [TERMINAL_ERROR_CODES.WRAPPER_NOT_READY]: {
    trpcCode: 'PRECONDITION_FAILED',
    retryable: true,
    connection: 'retry',
  },
  [TERMINAL_ERROR_CODES.SANDBOX_SLEEPING]: {
    trpcCode: 'PRECONDITION_FAILED',
    retryable: false,
    connection: 'sleeping',
  },
  [TERMINAL_ERROR_CODES.PROTOCOL_ERROR]: {
    trpcCode: 'SERVICE_UNAVAILABLE',
    retryable: false,
    connection: 'final-error',
  },
  [TERMINAL_ERROR_CODES.REQUEST_FAILED]: {
    trpcCode: 'SERVICE_UNAVAILABLE',
    retryable: false,
    connection: 'final-error',
  },
  [TERMINAL_ERROR_CODES.UNAVAILABLE]: {
    trpcCode: 'SERVICE_UNAVAILABLE',
    retryable: true,
    connection: 'retry',
  },
} satisfies Record<TerminalErrorCode, TerminalErrorMetadata>;

export const TERMINAL_WORKSPACE_NOT_READY_MESSAGE =
  'Terminal unavailable until the workspace is prepared';
export const TERMINAL_SESSION_NOT_FOUND_MESSAGE = 'Session not found';
export const TERMINAL_SANDBOX_SLEEPING_MESSAGE =
  'The sandbox is sleeping. Send a message to resume.';

export const TERMINAL_ACCESS_DENIED_PREFIX = 'Terminal access denied:';
export const TERMINAL_INTERACTIVE_SESSION_FRAGMENT = 'interactive Cloud Agent';
export const TERMINAL_WORKSPACE_PREPARED_FRAGMENT = 'workspace is prepared';
export const TERMINAL_WRAPPER_NOT_RUNNING_FRAGMENT = 'session wrapper is not running';

const RETRYABLE_TERMINAL_MESSAGES: readonly string[] = [
  'Terminal unavailable until the workspace is prepared',
  'Terminal is only available after the workspace is prepared',
  'Terminal is unavailable because the session wrapper is not healthy',
  'Terminal is unavailable',
  'Sandbox is not available',
  ...RETRYABLE_WRAPPER_MESSAGES,
];

/**
 * Close codes a terminal client acts on. Close 1000 is a shell exit only when
 * the Worker reported `PTY session ended`; close 4001 and transient closes are
 * retried with a fresh credential or ticket.
 */
export const TERMINAL_CLOSE_CODES = {
  exited: 1000,
  replaced: 4000,
  reauthenticate: 4001,
  notFound: 4004,
} as const;

/**
 * Resolve a terminal socket URL handed back by the control plane: relative
 * ticket paths resolve against the Worker base and HTTP schemes become the
 * WebSocket one. An empty URL is refused rather than connecting to the base.
 */
export function resolveTerminalWsUrl(wsUrl: string, baseUrl: string): string {
  if (wsUrl.length === 0) {
    throw new Error('Terminal WebSocket URL is missing');
  }

  const url = /^(wss?|https?):\/\//i.test(wsUrl) ? new URL(wsUrl) : new URL(wsUrl, baseUrl);

  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';

  return url.toString();
}

function isTerminalCursorControlPayload(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'cursor') return false;
  const cursor = (value as { cursor: unknown }).cursor;
  return typeof cursor === 'number' || typeof cursor === 'string';
}

/**
 * A socket frame that carries terminal state rather than bytes: the Worker
 * prefixes its control payloads with a NUL byte, and a cursor update arrives
 * as a single-key JSON object. Writing one into the terminal would paint it.
 */
export function isTerminalControlFrame(data: string | ArrayBuffer): boolean {
  if (data instanceof ArrayBuffer) {
    const bytes = new Uint8Array(data);
    return bytes.length > 0 && bytes[0] === 0x00;
  }

  if (data.length > 0 && data.charCodeAt(0) === 0) return true;
  if (!data.startsWith('{')) return false;

  try {
    return isTerminalCursorControlPayload(JSON.parse(data));
  } catch {
    return false;
  }
}

/** Backoff for a lost terminal socket: one second, doubling, capped at five. */
export function terminalReconnectDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const normalizedAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(baseDelayMs * Math.pow(2, normalizedAttempt), maxDelayMs);
}

export type TerminalCloseOutcome =
  | { kind: 'exited' }
  | { kind: 'replaced' }
  | { kind: 'not-found' }
  | { kind: 'disconnected' }
  | { kind: 'retry' };

export function isTerminalErrorCode(value: unknown): value is TerminalErrorCode {
  return typeof value === 'string' && Object.hasOwn(TERMINAL_ERROR_METADATA, value);
}

export function terminalErrorMetadata(code: TerminalErrorCode): TerminalErrorMetadata {
  return TERMINAL_ERROR_METADATA[code];
}

export function terminalErrorRetryable(code: TerminalErrorCode): boolean {
  return TERMINAL_ERROR_METADATA[code].retryable;
}

export function terminalErrorTrpcCode(code: TerminalErrorCode): TerminalTrpcCode {
  return TERMINAL_ERROR_METADATA[code].trpcCode;
}

/** The structured TRPCError cause the worker and web formatters project. */
export function terminalErrorCause(code: TerminalErrorCode): {
  error: TerminalErrorCode;
  retryable: boolean;
} {
  return { error: code, retryable: TERMINAL_ERROR_METADATA[code].retryable };
}

/**
 * The legacy message matcher: the single fallback for actor results produced
 * before typed error codes existed. Returns undefined when the message carries
 * no terminal classification; callers decide whether an unknown server answer
 * is a final request failure or a transport retry.
 */
export function classifyTerminalErrorMessage(message: string): TerminalErrorCode | undefined {
  if (message === TERMINAL_SANDBOX_SLEEPING_MESSAGE) {
    return TERMINAL_ERROR_CODES.SANDBOX_SLEEPING;
  }
  if (message === TERMINAL_SESSION_NOT_FOUND_MESSAGE) {
    return TERMINAL_ERROR_CODES.SESSION_NOT_FOUND;
  }
  if (
    message.startsWith(TERMINAL_ACCESS_DENIED_PREFIX) ||
    message.includes(TERMINAL_INTERACTIVE_SESSION_FRAGMENT)
  ) {
    return TERMINAL_ERROR_CODES.ACCESS_DENIED;
  }
  if (message.includes(TERMINAL_WORKSPACE_PREPARED_FRAGMENT)) {
    return TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY;
  }
  if (message.includes(TERMINAL_WRAPPER_NOT_RUNNING_FRAGMENT)) {
    return TERMINAL_ERROR_CODES.WRAPPER_NOT_READY;
  }
  if (RETRYABLE_TERMINAL_MESSAGES.includes(message)) {
    return TERMINAL_ERROR_CODES.UNAVAILABLE;
  }
  return undefined;
}

export type TerminalLegacyErrorInput = {
  message: string;
  trpcCode?: string;
  /** True when the failure came from a server answer rather than a transport error. */
  answeredByServer: boolean;
};

/**
 * Classify an error envelope that carries no typed terminal code. An old actor
 * result has a message and (once through the router) a tRPC code; a client
 * transport failure has neither and returns undefined so the client retries.
 */
export function classifyTerminalLegacyError(
  input: TerminalLegacyErrorInput
): TerminalErrorCode | undefined {
  if (input.trpcCode === 'NOT_FOUND') return TERMINAL_ERROR_CODES.SESSION_NOT_FOUND;
  if (input.trpcCode === 'FORBIDDEN') return TERMINAL_ERROR_CODES.ACCESS_DENIED;
  const messageCode = classifyTerminalErrorMessage(input.message);
  if (messageCode !== undefined) return messageCode;
  return input.answeredByServer ? TERMINAL_ERROR_CODES.REQUEST_FAILED : undefined;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' ? (value as UnknownRecord) : undefined;
}

/** Read the tRPC data bag from either the client error or its raw shape. */
function readErrorData(error: unknown): UnknownRecord | undefined {
  const root = asRecord(error);
  if (root === undefined) return undefined;
  return asRecord(root['data']) ?? asRecord(asRecord(root['shape'])?.['data']);
}

export function readTerminalErrorTrpcCode(error: unknown): string | undefined {
  const code = readErrorData(error)?.['code'];
  return typeof code === 'string' ? code : undefined;
}

export type TerminalErrorSignal = {
  code?: TerminalErrorCode;
  retryable?: boolean;
};

/**
 * Read the additive typed fields an error formatter projects (`error`,
 * `retryable`, and their `clientError` counterparts). Only canonical terminal
 * codes and real booleans are accepted; arbitrary error shapes are ignored.
 */
export function readTerminalErrorSignal(error: unknown): TerminalErrorSignal {
  const data = readErrorData(error);
  if (data === undefined) return {};
  const clientError = asRecord(data['clientError']);
  const directCode = data['error'];
  const clientCode = clientError?.['code'];
  const code = isTerminalErrorCode(directCode)
    ? directCode
    : isTerminalErrorCode(clientCode)
      ? clientCode
      : undefined;
  const retryable =
    typeof data['retryable'] === 'boolean'
      ? data['retryable']
      : typeof clientError?.['retryable'] === 'boolean'
        ? clientError['retryable']
        : undefined;
  const signal: TerminalErrorSignal = {};
  if (code !== undefined) signal.code = code;
  if (retryable !== undefined) signal.retryable = retryable;
  return signal;
}

export function readTerminalErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = asRecord(error)?.['message'];
  return typeof message === 'string' ? message : '';
}

export type TerminalErrorClassification =
  | { kind: 'retry'; waitingForWorkspace: boolean; code?: TerminalErrorCode }
  | { kind: 'sleeping'; code: TerminalErrorCode }
  | { kind: 'final'; reason: 'not-found' | 'forbidden' | 'unavailable'; code: TerminalErrorCode };

function classifyTerminalErrorCode(
  code: TerminalErrorCode,
  retryableOverride?: boolean
): TerminalErrorClassification {
  const metadata = TERMINAL_ERROR_METADATA[code];
  if (metadata.connection === 'sleeping') {
    return { kind: 'sleeping', code };
  }
  const retryable = retryableOverride ?? metadata.retryable;
  if (retryable) {
    return {
      kind: 'retry',
      waitingForWorkspace: code === TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY,
      code,
    };
  }
  if (code === TERMINAL_ERROR_CODES.SESSION_NOT_FOUND) {
    return { kind: 'final', reason: 'not-found', code };
  }
  if (code === TERMINAL_ERROR_CODES.ACCESS_DENIED) {
    return { kind: 'final', reason: 'forbidden', code };
  }
  return { kind: 'final', reason: 'unavailable', code };
}

/**
 * Classify a terminal create or ticket refresh failure. Structured typed
 * signals win over message wording; older Workers without them fall back to
 * the tRPC code and legacy message rules.
 */
export function classifyTerminalError(error: unknown): TerminalErrorClassification {
  const message = readTerminalErrorMessage(error);
  const signal = readTerminalErrorSignal(error);
  if (signal.code !== undefined) {
    return classifyTerminalErrorCode(signal.code, signal.retryable);
  }

  const trpcCode = readTerminalErrorTrpcCode(error);
  const code = classifyTerminalLegacyError({
    message,
    ...(trpcCode === undefined ? {} : { trpcCode }),
    answeredByServer: trpcCode !== undefined,
  });
  if (code === undefined) {
    return { kind: 'retry', waitingForWorkspace: false };
  }
  return classifyTerminalErrorCode(code);
}

/** Classify a terminal WebSocket close from its code and reason. */
export function classifyTerminalClose(event: {
  code: number;
  reason: string;
}): TerminalCloseOutcome {
  if (event.code === TERMINAL_CLOSE_CODES.replaced) {
    return { kind: 'replaced' };
  }
  if (event.code === TERMINAL_CLOSE_CODES.notFound) {
    return { kind: 'not-found' };
  }
  if (event.code === TERMINAL_CLOSE_CODES.exited) {
    return event.reason.includes('PTY session ended')
      ? { kind: 'exited' }
      : { kind: 'disconnected' };
  }
  return { kind: 'retry' };
}
