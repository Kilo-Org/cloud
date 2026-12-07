import 'server-only';

import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { sessionReadUnavailableMessage } from '@kilocode/app-shared/cloud-agent-error';
import {
  SessionReadUnavailableError,
  isSessionReadUnavailableError,
} from '@kilocode/web-shared/lib/trpc/session-read-unavailable';

const MAPPED_READ_UNAVAILABLE = Symbol.for('kilocode.session-read-unavailable.mapped');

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
  clientError?: { retryable?: unknown };
};

/** The worker error envelope, from `data` or the shape a serialized error keeps. */
function sessionTrpcErrorData(err: unknown): SessionTrpcErrorData | undefined {
  if (!(err instanceof TRPCClientError)) return undefined;
  const data = err.data as SessionTrpcErrorData | undefined;
  const shapeData = (err.shape as { data?: SessionTrpcErrorData } | undefined)?.data;
  if (data === undefined && shapeData === undefined) return undefined;
  return {
    code: data?.code ?? shapeData?.code,
    httpStatus: data?.httpStatus ?? shapeData?.httpStatus,
    clientError: data?.clientError ?? shapeData?.clientError,
  };
}

/**
 * Check if an error indicates the session was not found in the cloud-agent DO.
 * This is expected for legacy sessions created before the new DO-based system.
 */
export function isSessionNotFoundError(err: unknown): boolean {
  const errorData = sessionTrpcErrorData(err);
  return errorData?.code === 'NOT_FOUND' || errorData?.httpStatus === 404;
}

const TRANSIENT_TRPC_CODES = new Set(['SERVICE_UNAVAILABLE', 'TIMEOUT']);
const TRANSIENT_HTTP_STATUSES = new Set([503, 504]);
const TRANSPORT_ERROR_NAMES = new Set([
  'HeadersTimeoutError',
  'BodyTimeoutError',
  'ConnectTimeoutError',
  'AbortError',
  'TimeoutError',
]);

function isTransportFailure(cause: unknown, depth = 0): boolean {
  if (typeof cause !== 'object' || cause === null || depth > 3) return false;
  const name = 'name' in cause ? cause.name : undefined;
  const message = 'message' in cause ? cause.message : undefined;
  if (typeof name === 'string' && TRANSPORT_ERROR_NAMES.has(name)) return true;
  if (cause instanceof TypeError && message === 'fetch failed') return true;
  return isTransportFailure('cause' in cause ? cause.cause : undefined, depth + 1);
}

/** Worker outages, timeouts, and network failures that a later retry may resolve. */
export function isTransientRuntimeError(err: unknown): boolean {
  if (!(err instanceof TRPCClientError)) return false;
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
 * The bounded class of a retryable session read failure: a transport deadline,
 * another transport failure, or a worker answer that says the read is
 * unavailable. The walk stops on the first classification it finds, so a worker
 * envelope outranks the client deadline that delivered it.
 */
type SessionReadCauseClass = 'transport_timeout' | 'transport_failure' | 'worker_unavailable';

function sessionReadCauseClass(error: unknown): SessionReadCauseClass {
  let current: unknown = error;
  for (let depth = 0; depth <= 3; depth += 1) {
    if (current instanceof TRPCClientError && sessionTrpcErrorData(current) !== undefined) {
      return 'worker_unavailable';
    }
    if (current instanceof Error) {
      if (current.name === 'TimeoutError') return 'transport_timeout';
      if (TRANSPORT_ERROR_NAMES.has(current.name)) return 'transport_failure';
      if (current instanceof TypeError && current.message === 'fetch failed') {
        return 'transport_failure';
      }
    }
    if (typeof current !== 'object' || current === null || !('cause' in current)) break;
    current = current.cause;
  }
  return 'transport_failure';
}

/**
 * One line per retryable session read failure. It carries the procedure path,
 * the bounded cause class and the read's own elapsed time. No user, session,
 * header or input value is read.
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

/**
 * The tRPC error one cloud-agent worker failure on a session read becomes, or
 * undefined when the failure is unclassified and must surface unchanged.
 *
 * A session read shared by the CLI session and Cloud Agent routers uses this so
 * a worker that is down or missing the session answers with a code the client
 * already renders, instead of an opaque internal error.
 *
 * Every retryable mapping is a {@link SessionReadUnavailableError}, which the
 * server Sentry `beforeSend` drops, and writes one counted line when the caller
 * passes the read's path and start time. Unclassified failures keep their own
 * error, so a defect still reaches Sentry.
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
    countSessionReadFailure(record, sessionReadCauseClass(error));
    return new SessionReadUnavailableError(unavailable.message, error);
  }
  if (isSessionNotFoundError(error)) {
    return new TRPCError({ code: 'NOT_FOUND', message: messages.notFound, cause: error });
  }
  if (isTransientRuntimeError(error)) {
    countSessionReadFailure(record, sessionReadCauseClass(error));
    return new SessionReadUnavailableError(messages.unavailable, error);
  }
  return undefined;
}
