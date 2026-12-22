import { RETRYABLE_WRAPPER_MESSAGES } from '@kilocode/app-shared/cloud-agent-error';
import { SANDBOX_STATUS_DETAIL_MESSAGES } from './sandbox-status';

/**
 * Canonical terminal failure codes shared by the Session DO, the tRPC router,
 * and the web terminal client. The mapping from each code to its tRPC status,
 * retryability, and client connection decision lives here so none of those
 * surfaces re-derive it from message wording.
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
  if (message === SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped) {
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
  return asRecord(root.data) ?? asRecord(asRecord(root.shape)?.data);
}

export function readTerminalErrorTrpcCode(error: unknown): string | undefined {
  const code = readErrorData(error)?.code;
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
  const clientError = asRecord(data.clientError);
  const directCode = data.error;
  const clientCode = clientError?.code;
  const code = isTerminalErrorCode(directCode)
    ? directCode
    : isTerminalErrorCode(clientCode)
      ? clientCode
      : undefined;
  const retryable =
    typeof data.retryable === 'boolean'
      ? data.retryable
      : typeof clientError?.retryable === 'boolean'
        ? clientError.retryable
        : undefined;
  const signal: TerminalErrorSignal = {};
  if (code !== undefined) signal.code = code;
  if (retryable !== undefined) signal.retryable = retryable;
  return signal;
}
