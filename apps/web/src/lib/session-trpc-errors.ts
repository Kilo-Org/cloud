import 'server-only';

import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import {
  readCloudAgentErrorFields,
  sessionReadUnavailableMessage,
  WRAPPER_SOCKET_LOSS_ERROR_CODE,
} from '@kilocode/app-shared/cloud-agent-error';
import {
  SessionReadUnavailableError,
  isSessionReadUnavailableError,
} from '@kilocode/web-shared/lib/trpc/session-read-unavailable';

const MAPPED_READ_UNAVAILABLE = Symbol.for('kilocode.session-read-unavailable.mapped');

/**
 * Retryable copy for a cloud-agent read that did not settle inside the mobile
 * procedure budget. Fixed text: never the worker's own message.
 */
export const CLOUD_AGENT_READ_ERRORS = {
  sessionState: 'Session state is temporarily unavailable. Try again.',
  sessionMessages: 'Session messages are temporarily unavailable. Try again.',
  workspaceArtifacts: 'Workspace artifacts are temporarily unavailable. Try again.',
  branchListing: 'Repository branches took too long to load. Try again.',
  messageResult: 'Message result is temporarily unavailable. Try again.',
  hostedWorkspaceData: 'Hosted workspace data is temporarily unavailable. Try again.',
  sandboxStatus: 'Sandbox status is temporarily unavailable. Try again.',
};

/**
 * The tRPC answer for a resolver whose caller already closed the request.
 *
 * A caller that gave up is not a defect in this control plane. tRPC wraps a
 * non-TRPCError throw as INTERNAL_SERVER_ERROR, and the server Sentry
 * `beforeSend` only drops 4xx codes, so a raw AbortError would file a defect
 * on every cancelled read. `CLIENT_CLOSED_REQUEST` is the 4xx code for a
 * closed caller, so there it stays filtered while the abort remains attached
 * as the cause for local diagnostics.
 */
export function throwIfCallerAborted(signal: AbortSignal | undefined, cause?: unknown): void {
  if (signal?.aborted !== true) return;
  throw new TRPCError({
    code: 'CLIENT_CLOSED_REQUEST',
    message: 'Request cancelled by the caller',
    cause: cause ?? signal.reason,
  });
}

export function sessionReadUnavailableError(error: unknown): TRPCError | undefined {
  if (!(error instanceof TRPCClientError)) return undefined;
  const message = sessionReadUnavailableMessage(error);
  if (message === undefined) return undefined;
  const mapped = new TRPCError({ code: 'SERVICE_UNAVAILABLE', message, cause: error });
  // The router receives this wrapper in a different bundle from the read that
  // produced it, so the marker is a global symbol, not module state.
  Object.defineProperty(mapped, MAPPED_READ_UNAVAILABLE, { value: true });
  return mapped;
}

/**
 * The fields a cloud-agent worker puts in a tRPC client error: the worker's
 * own code, the HTTP status it answered with, and its retryability hint.
 */
type SessionTrpcErrorData = {
  code?: string;
  httpStatus?: number;
  clientError?: { code?: unknown; retryable?: unknown };
};

function readProperty(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  return (source as Record<string, unknown>)[key];
}

function readClientErrorField(source: unknown): SessionTrpcErrorData['clientError'] {
  const clientError = readProperty(source, 'clientError');
  if (typeof clientError !== 'object' || clientError === null) return undefined;
  const result: NonNullable<SessionTrpcErrorData['clientError']> = {};
  const code = readProperty(clientError, 'code');
  const retryable = readProperty(clientError, 'retryable');
  if (code !== undefined) result.code = code;
  if (retryable !== undefined) result.retryable = retryable;
  return result;
}

/** The worker error envelope, from `data` or the shape a serialized error keeps. */
function sessionTrpcErrorData(err: unknown): SessionTrpcErrorData | undefined {
  if (!(err instanceof TRPCClientError)) return undefined;
  const data = readProperty(err, 'data');
  const shape = readProperty(err, 'shape');
  const shapeData = readProperty(shape, 'data');
  if (data === undefined && shapeData === undefined) return undefined;
  const fields = readCloudAgentErrorFields(err);
  return {
    code: fields.code,
    httpStatus: fields.httpStatus,
    clientError: readClientErrorField(data) ?? readClientErrorField(shapeData),
  };
}

/**
 * Check if an error carries a worker NOT_FOUND code or HTTP 404 status.
 * Callers decide what the absence means: the session is missing from the
 * cloud-agent DO (as with legacy sessions) or a requested item is gone.
 */
export function isSessionNotFoundError(err: unknown): boolean {
  const errorData = sessionTrpcErrorData(err);
  return errorData?.code === 'NOT_FOUND' || errorData?.httpStatus === 404;
}

const TRANSIENT_TRPC_CODES = new Set(['SERVICE_UNAVAILABLE', 'TIMEOUT']);
const TRANSIENT_HTTP_STATUSES = new Set([503, 504]);

const TIMEOUT_ERROR_NAMES = new Set([
  'TimeoutError',
  'ConnectTimeoutError',
  'HeadersTimeoutError',
  'BodyTimeoutError',
]);
const TRANSPORT_ERROR_NAMES = new Set([...TIMEOUT_ERROR_NAMES, 'AbortError']);

/**
 * Network codes that make one fetch failure transient. An allowlist keeps a
 * certificate or configuration failure out of the retryable answer class: those
 * answers keep their Sentry report.
 */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);

function isTransportFailure(cause: unknown, depth = 0): boolean {
  if (typeof cause !== 'object' || cause === null || depth > 3) return false;
  const name = 'name' in cause ? cause.name : undefined;
  const message = 'message' in cause ? cause.message : undefined;
  const code = 'code' in cause ? cause.code : undefined;
  if (typeof name === 'string' && TRANSPORT_ERROR_NAMES.has(name)) return true;
  if (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) return true;
  if (cause instanceof TypeError && message === 'fetch failed') return true;
  return isTransportFailure('cause' in cause ? cause.cause : undefined, depth + 1);
}

/** Worker outages, timeouts, and network failures that a later retry may resolve. */
export function isTransientRuntimeError(err: unknown): boolean {
  if (!(err instanceof TRPCClientError)) return isTransportFailure(err);
  const errorData = sessionTrpcErrorData(err);
  if (errorData === undefined) return isTransportFailure(err.cause);
  if (errorData.code && TRANSIENT_TRPC_CODES.has(errorData.code)) return true;
  if (errorData.httpStatus && TRANSIENT_HTTP_STATUSES.has(errorData.httpStatus)) return true;
  const retryable = errorData.clientError?.retryable === true;
  // Internal errors stay defects even when a Worker envelope marks them retryable.
  return retryable && errorData.code !== undefined && errorData.code !== 'INTERNAL_SERVER_ERROR';
}

/** The worker code a session read failure carried, for callers with their own mapping. */
export function sessionTrpcErrorCode(err: unknown): string | undefined {
  return sessionTrpcErrorData(err)?.code;
}

/** Where one retryable session read failure is counted. */
export type SessionReadFailureRecord = {
  /** The procedure path from the context; never a query string or an input value. */
  path: string | undefined;
  /** `performance.now()` when the read started, so the line carries its own duration. */
  startedAt: number;
};

/**
 * The bounded class of a retryable session read answer. A worker answer, a
 * transport deadline, another transient transport failure, and a transport
 * failure that is not known to be transient (a certificate or configuration
 * problem) are separate classes.
 */
type SessionReadCauseClass =
  | 'transport_timeout'
  | 'transport_failure'
  | 'transport_unexpected'
  | 'worker_unavailable';

type SessionReadCause = {
  causeClass: SessionReadCauseClass;
  /** True when a retry may resolve the failure, so its report is expected noise. */
  transient: boolean;
};

/**
 * Classify one session read failure from the whole cause chain. The order is
 * deliberate: a worker envelope outranks everything, and a timeout anywhere in
 * the chain outranks the generic `fetch failed` wrapper that carries it. A
 * transport failure that matches neither an abort nor a known transient network
 * code is permanent, so its answer keeps its Sentry report.
 */
function sessionReadCause(error: unknown): SessionReadCause {
  let workerEnvelope = false;
  let timeout = false;
  let abort = false;
  let transientNetworkCode = false;

  let current: unknown = error;
  for (let depth = 0; depth <= 3; depth += 1) {
    if (current instanceof TRPCClientError && sessionTrpcErrorData(current) !== undefined) {
      workerEnvelope = true;
    }
    if (current instanceof Error) {
      if (TIMEOUT_ERROR_NAMES.has(current.name)) timeout = true;
      else if (current.name === 'AbortError') abort = true;
    }
    if (typeof current === 'object' && current !== null) {
      const code = 'code' in current ? current.code : undefined;
      if (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) {
        transientNetworkCode = true;
      }
    }
    if (typeof current !== 'object' || current === null || !('cause' in current)) break;
    current = current.cause;
  }

  if (workerEnvelope) return { causeClass: 'worker_unavailable', transient: true };
  if (timeout) return { causeClass: 'transport_timeout', transient: true };
  if (abort || transientNetworkCode) {
    return { causeClass: 'transport_failure', transient: true };
  }
  return { causeClass: 'transport_unexpected', transient: false };
}

/**
 * One line per retryable session read answer, including a transport failure
 * that is not known to be transient and therefore still reports to Sentry. It
 * carries the procedure path, the bounded cause class and the read's own
 * elapsed time. No user, session, header or input value is read.
 */
function countSessionReadFailure(
  record: SessionReadFailureRecord | undefined,
  causeClass: SessionReadCauseClass
): void {
  if (record === undefined) return;
  try {
    console.log(
      JSON.stringify({
        type: 'session_read_unavailable',
        path: record.path,
        causeClass,
        elapsedMs: Math.round(performance.now() - record.startedAt),
      })
    );
  } catch {
    // Logging must never throw into the request path.
  }
}

/**
 * A session read failure the Cloud Agent client already mapped to the worker's
 * own retryable copy. It is the wrapper {@link sessionReadUnavailableError}
 * returns, recognized by the marker it sets because the wrapper has no worker
 * envelope left.
 */
function mappedReadUnavailable(error: unknown): TRPCError | undefined {
  if (!(error instanceof TRPCError)) return undefined;
  return MAPPED_READ_UNAVAILABLE in error ? error : undefined;
}

export type SessionReadErrorMessages = {
  /** The session has no state in the worker (a legacy session, or one that was removed). */
  notFound: string;
  /** A worker outage, timeout, or network failure a later retry may resolve. */
  unavailable: string;
};

function isUnmarkedWorkerServiceUnavailable(error: unknown): boolean {
  const errorData = sessionTrpcErrorData(error);
  if (errorData?.code !== 'SERVICE_UNAVAILABLE') return false;
  const clientError = errorData.clientError;
  const clientCode =
    typeof clientError === 'object' && clientError !== null && 'code' in clientError
      ? clientError.code
      : undefined;
  return clientCode !== WRAPPER_SOCKET_LOSS_ERROR_CODE;
}

/**
 * The retryable answer for a Worker PRECONDITION_FAILED session read.
 * Every mapped read failure is counted once, and stays a plain TRPCError so
 * non-noise precondition failures (`invalid_data`, `native_failed`, etc.)
 * remain reportable in Sentry.
 */
export function sessionReadPreconditionTrpcError(
  error: unknown,
  message: string,
  record?: SessionReadFailureRecord
): TRPCError | undefined {
  if (sessionTrpcErrorCode(error) !== 'PRECONDITION_FAILED') return undefined;
  countSessionReadFailure(record, 'worker_unavailable');
  return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message, cause: error });
}

/**
 * The retryable answer for a passive Session Durable Object read.
 *
 * A marked wrapper socket loss is expected retryable noise and becomes a
 * {@link SessionReadUnavailableError}, which the server Sentry `beforeSend`
 * drops. An unmarked Worker SERVICE_UNAVAILABLE (thrown Session DO RPC
 * failure), an unexpected transport error, and Worker PRECONDITION_FAILED all
 * answer HTTP 503 as plain TRPCErrors so Sentry keeps reporting them.
 */
export function passiveSessionReadTrpcError(
  error: unknown,
  messages: SessionReadErrorMessages,
  record?: SessionReadFailureRecord
): TRPCError | undefined {
  const mapped = sessionReadTrpcError(error, messages, record);
  if (mapped === undefined) {
    return sessionReadPreconditionTrpcError(error, messages.unavailable, record);
  }
  if (mapped.code === 'SERVICE_UNAVAILABLE' && isUnmarkedWorkerServiceUnavailable(error)) {
    return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: mapped.message, cause: error });
  }
  return mapped;
}

/**
 * The tRPC error one cloud-agent worker failure on a session read becomes, or
 * undefined when the failure is unclassified and must surface unchanged.
 *
 * A session read shared by the CLI session and Cloud Agent routers uses this so
 * a worker that is down or missing the session answers with a code the client
 * already renders, instead of an opaque internal error.
 *
 * A failure a later retry may resolve maps to {@link SessionReadUnavailableError},
 * which the server Sentry `beforeSend` drops. A transport failure that is not
 * known to be transient answers the same retryable copy as a plain error, so
 * its report stays visible. A retryable mapped answer is counted once when the
 * caller passes the read's record; an already-wrapped answer and the permanent
 * NOT_FOUND answer return without counting. Unclassified failures keep their
 * own error, so a defect still reaches Sentry.
 */
export function sessionReadTrpcError(
  error: unknown,
  messages: SessionReadErrorMessages,
  record?: SessionReadFailureRecord
): TRPCError | undefined {
  // Already this mapping's answer: it has its line, so a second call must not
  // count or wrap it again.
  if (isSessionReadUnavailableError(error)) return error as TRPCError;

  const unavailable = sessionReadUnavailableError(error) ?? mappedReadUnavailable(error);
  if (unavailable) {
    countSessionReadFailure(record, 'worker_unavailable');
    return new SessionReadUnavailableError(unavailable.message, error);
  }
  if (isSessionNotFoundError(error)) {
    return new TRPCError({ code: 'NOT_FOUND', message: messages.notFound, cause: error });
  }
  if (isTransientRuntimeError(error)) {
    const cause = sessionReadCause(error);
    countSessionReadFailure(record, cause.causeClass);
    if (cause.transient) {
      return new SessionReadUnavailableError(messages.unavailable, error);
    }
    return new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: messages.unavailable,
      cause: error,
    });
  }
  return undefined;
}

/**
 * The retryable answer for a read of a session that exists in the database but
 * is not registered in its Session Durable Object yet. Web and Worker deploy
 * independently: an older Worker answers NOT_FOUND for that state, while the
 * new Worker answers it retryably. Both answers must stay retryable, so a
 * caller that has already proven access maps the NOT_FOUND here instead of the
 * permanent not-found answer. Every answer is counted once like the other
 * mapped session read failures.
 *
 * A procedure whose NOT_FOUND also means "the requested item is gone" passes
 * `workerMessage` so only the Worker's session-absence refusal is mapped here.
 */
export function sessionReadNotRegisteredError(
  error: unknown,
  message: string,
  record?: SessionReadFailureRecord,
  options?: { workerMessage?: string }
): SessionReadUnavailableError | undefined {
  if (!isSessionNotFoundError(error)) return undefined;
  const workerMessage = options?.workerMessage;
  if (workerMessage !== undefined && !(error instanceof Error && error.message === workerMessage)) {
    return undefined;
  }
  countSessionReadFailure(record, 'worker_unavailable');
  return new SessionReadUnavailableError(message, error);
}

/**
 * The permanent answer for a Worker NOT_FOUND that is not the session-absence
 * state: a missing item or an unavailable workspace keeps the Worker's own
 * message with a 404, so callers can tell "this file is gone" from "artifacts
 * are unavailable".
 */
export function sessionItemNotFoundError(error: unknown): TRPCError | undefined {
  if (!isSessionNotFoundError(error)) return undefined;
  const message = error instanceof Error && error.message.length > 0 ? error.message : 'Not found';
  return new TRPCError({ code: 'NOT_FOUND', message, cause: error });
}
