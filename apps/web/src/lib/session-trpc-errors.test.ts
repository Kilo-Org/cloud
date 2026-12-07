import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { ControlPlaneReadBudgetExceededError } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { SessionReadUnavailableError } from '@kilocode/web-shared/lib/trpc/session-read-unavailable';
import { sessionReadTrpcError, sessionReadUnavailableError } from './session-trpc-errors';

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
