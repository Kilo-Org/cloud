import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { ControlPlaneReadBudgetExceededError } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { SessionReadUnavailableError } from '@kilocode/web-shared/lib/trpc/session-read-unavailable';
import {
  isTransientRuntimeError,
  sessionReadNotRegisteredError,
  sessionReadTrpcError,
  sessionReadUnavailableError,
  sessionTrpcErrorCode,
  throwIfCallerAborted,
} from './session-trpc-errors';

const MESSAGES = {
  notFound: 'Session not found',
  unavailable: 'Session state is temporarily unavailable. Try again.',
};
const WORKER_COPY = 'Session state is temporarily unavailable';
const SESSION_VALUE = 'workspace_00000000-0000-4000-8000-000000000000';
const PATH = 'cloudAgentNext.getSession';

const logLines: string[] = [];

beforeEach(() => {
  logLines.length = 0;
  jest.spyOn(console, 'log').mockImplementation((line?: unknown) => {
    logLines.push(String(line));
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function record(startedAt = performance.now()) {
  return { path: PATH, startedAt };
}

function countedLine(): Record<string, unknown> {
  expect(logLines).toHaveLength(1);
  return JSON.parse(logLines[0]) as Record<string, unknown>;
}

function transportClientError(name: string, message: string) {
  const cause = new Error(message);
  cause.name = name;
  return TRPCClientError.from(cause);
}

function workerClientError(message: string, data: Record<string, unknown>) {
  return new TRPCClientError(message, {
    result: { error: { code: -32603, message, data } },
  });
}

function fetchFailedClientError(cause: Error) {
  const failure = new TypeError('fetch failed');
  Object.assign(failure, { cause });
  return TRPCClientError.from(failure);
}

function codedError(code: string, message = 'transport failed') {
  return Object.assign(new Error(message), { code });
}

function namedError(name: string) {
  const error = new Error(name);
  error.name = name;
  return error;
}

describe('sessionReadTrpcError', () => {
  it('answers a transport deadline with the typed retryable error and counts it once', () => {
    jest.useFakeTimers();
    const startedAt = performance.now();
    jest.advanceTimersByTime(1_234);

    const mapped = sessionReadTrpcError(
      transportClientError('TimeoutError', 'The operation was aborted due to timeout'),
      MESSAGES,
      record(startedAt)
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(mapped).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: MESSAGES.unavailable });
    expect(mapped?.cause).toMatchObject({ name: 'TRPCClientError' });

    const line = countedLine();
    expect(line).toEqual({
      type: 'session_read_unavailable',
      path: PATH,
      causeClass: 'transport_timeout',
      elapsedMs: 1_234,
    });
    expect(JSON.stringify(line)).not.toContain(SESSION_VALUE);
  });

  it('counts another transport failure without claiming a deadline', () => {
    const mapped = sessionReadTrpcError(
      transportClientError('AbortError', 'This operation was aborted'),
      MESSAGES,
      record()
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(countedLine()).toMatchObject({ causeClass: 'transport_failure' });
  });

  it('answers a permanent certificate failure retryably but keeps it reportable', () => {
    const mapped = sessionReadTrpcError(
      fetchFailedClientError(codedError('CERT_HAS_EXPIRED', 'certificate has expired')),
      MESSAGES,
      record()
    );

    expect(mapped).toBeInstanceOf(TRPCError);
    expect(mapped).not.toBeInstanceOf(SessionReadUnavailableError);
    expect(mapped).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: MESSAGES.unavailable });
    expect(countedLine()).toMatchObject({ causeClass: 'transport_unexpected' });
  });

  it('classifies a timeout nested under a fetch failure as a deadline', () => {
    const mapped = sessionReadTrpcError(
      fetchFailedClientError(namedError('ConnectTimeoutError')),
      MESSAGES,
      record()
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(countedLine()).toMatchObject({ causeClass: 'transport_timeout' });
  });

  it('treats a reset connection as a transient transport failure', () => {
    const mapped = sessionReadTrpcError(
      fetchFailedClientError(codedError('ECONNRESET', 'read ECONNRESET')),
      MESSAGES,
      record()
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(countedLine()).toMatchObject({ causeClass: 'transport_failure' });
  });

  it('keeps the worker copy for a worker-declared retryable read', () => {
    const mapped = sessionReadTrpcError(
      workerClientError(WORKER_COPY, { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 }),
      MESSAGES,
      record()
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(mapped).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: WORKER_COPY });
    expect(countedLine()).toMatchObject({ causeClass: 'worker_unavailable' });
  });

  it('uses the fixed copy for a transient worker code that has no read copy', () => {
    const mapped = sessionReadTrpcError(
      workerClientError('Worker is busy', { code: 'SERVICE_UNAVAILABLE' }),
      MESSAGES,
      record()
    );

    expect(mapped).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: MESSAGES.unavailable });
    expect(countedLine()).toMatchObject({ causeClass: 'worker_unavailable' });
  });

  it('recognizes a worker copy the client already wrapped before the router', () => {
    const raw = workerClientError(WORKER_COPY, {
      code: 'SERVICE_UNAVAILABLE',
      httpStatus: 503,
    });
    const wrapped = sessionReadUnavailableError(raw);
    expect(wrapped).toBeDefined();

    const mapped = sessionReadTrpcError(wrapped, MESSAGES, record());

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(mapped).toMatchObject({ message: WORKER_COPY });
    expect(countedLine()).toMatchObject({ causeClass: 'worker_unavailable' });
  });

  it('returns the typed answer it already produced without counting it twice', () => {
    const typed = new SessionReadUnavailableError(MESSAGES.unavailable);

    expect(sessionReadTrpcError(typed, MESSAGES, record())).toBe(typed);
    expect(logLines).toHaveLength(0);
  });

  it('keeps the not-found answer unchanged and uncounted', () => {
    const mapped = sessionReadTrpcError(
      workerClientError('Session is gone', { code: 'NOT_FOUND', httpStatus: 404 }),
      MESSAGES,
      record()
    );

    expect(mapped).toBeInstanceOf(TRPCError);
    expect(mapped).not.toBeInstanceOf(SessionReadUnavailableError);
    expect(mapped).toMatchObject({ code: 'NOT_FOUND', message: MESSAGES.notFound });
    expect(logLines).toHaveLength(0);
  });

  it('leaves an unexpected failure unchanged and uncounted', () => {
    const failure = new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'broken' });

    expect(sessionReadTrpcError(failure, MESSAGES, record())).toBeUndefined();
    expect(logLines).toHaveLength(0);
  });

  it('does not count a read-budget expiry a second time', () => {
    const expiry = new ControlPlaneReadBudgetExceededError(MESSAGES.unavailable);

    expect(sessionReadTrpcError(expiry, MESSAGES, record())).toBeUndefined();
    expect(logLines).toHaveLength(0);
  });

  it('maps without counting for a caller that has no read record', () => {
    const mapped = sessionReadTrpcError(
      transportClientError('TimeoutError', 'The operation was aborted due to timeout'),
      MESSAGES
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(logLines).toHaveLength(0);
  });
});

describe('throwIfCallerAborted', () => {
  it('answers a closed caller with CLIENT_CLOSED_REQUEST and keeps the abort as cause', () => {
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const controller = new AbortController();
    controller.abort(abort);

    let caught: unknown;
    try {
      throwIfCallerAborted(controller.signal);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect((caught as TRPCError).cause).toBe(abort);
  });

  it('keeps the caught failure as cause when a resolver catch sees the caller abort', () => {
    const controller = new AbortController();
    const cause = new Error('fetch aborted');
    controller.abort(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));

    let caught: unknown;
    try {
      throwIfCallerAborted(controller.signal, cause);
    } catch (error) {
      caught = error;
    }

    expect((caught as TRPCError).cause).toBe(cause);
  });

  it('does nothing when the caller signal is live or absent', () => {
    expect(() => throwIfCallerAborted(undefined)).not.toThrow();
    expect(() => throwIfCallerAborted(new AbortController().signal)).not.toThrow();
  });
});

describe('sessionTrpcErrorData', () => {
  it('ignores wrong-typed worker envelope fields', () => {
    const malformed = workerClientError('busy', {
      code: 503,
      httpStatus: '503',
    });

    expect(sessionTrpcErrorCode(malformed)).toBeUndefined();
    expect(isTransientRuntimeError(malformed)).toBe(false);
  });

  it('does not trust retryability carried beside a numeric code', () => {
    const malformed = workerClientError('busy', {
      code: 503,
      clientError: { retryable: true },
    });

    expect(isTransientRuntimeError(malformed)).toBe(false);
  });

  it('ignores a malformed clientError that is not an object', () => {
    const malformed = workerClientError('busy', {
      code: 'PRECONDITION_FAILED',
      clientError: 'retryable',
    });

    expect(isTransientRuntimeError(malformed)).toBe(false);
    expect(sessionTrpcErrorCode(malformed)).toBe('PRECONDITION_FAILED');
  });

  it('returns no envelope for a non-client error or one without data', () => {
    expect(sessionTrpcErrorCode(new Error('plain'))).toBeUndefined();
    expect(sessionTrpcErrorCode(TRPCClientError.from(new Error('transport')))).toBeUndefined();
  });
});

describe('sessionReadNotRegisteredError', () => {
  it('answers a not-registered worker not-found retryably and counts it once', () => {
    const mapped = sessionReadNotRegisteredError(
      workerClientError('Session not found', { code: 'NOT_FOUND', httpStatus: 404 }),
      WORKER_COPY,
      record()
    );

    expect(mapped).toBeInstanceOf(SessionReadUnavailableError);
    expect(mapped).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: WORKER_COPY });
    expect(countedLine()).toMatchObject({
      type: 'session_read_unavailable',
      causeClass: 'worker_unavailable',
    });
  });

  it('leaves another worker answer to the generic mapping', () => {
    expect(
      sessionReadNotRegisteredError(
        workerClientError(WORKER_COPY, { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 }),
        WORKER_COPY,
        record()
      )
    ).toBeUndefined();
    expect(logLines).toHaveLength(0);
  });

  it('maps only the named worker session-absence message when a caller narrows it', () => {
    const options = { workerMessage: 'Session not found' };

    expect(
      sessionReadNotRegisteredError(
        workerClientError('Workspace artifact not found', {
          code: 'NOT_FOUND',
          httpStatus: 404,
        }),
        WORKER_COPY,
        record(),
        options
      )
    ).toBeUndefined();
    expect(logLines).toHaveLength(0);

    expect(
      sessionReadNotRegisteredError(
        workerClientError('Session not found', { code: 'NOT_FOUND', httpStatus: 404 }),
        WORKER_COPY,
        record(),
        options
      )
    ).toBeInstanceOf(SessionReadUnavailableError);
    expect(logLines).toHaveLength(1);
  });
});
