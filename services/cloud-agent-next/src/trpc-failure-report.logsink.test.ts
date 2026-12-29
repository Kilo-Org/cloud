import { TRPCError } from '@trpc/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn() }));

vi.mock('./sentry.js', () => ({ captureCloudAgentException: captureMock }));

const { reportTrpcFailure } = await import('./trpc-failure-report.js');

type LogRecord = Record<string, unknown>;

function captureLogSink() {
  const records: LogRecord[] = [];
  const capture = (...args: unknown[]) => {
    const first = args[0];
    if (first && typeof first === 'object') {
      records.push(first as LogRecord);
      return;
    }
    if (typeof first !== 'string') return;
    try {
      const parsed: unknown = JSON.parse(first);
      if (parsed && typeof parsed === 'object') records.push(parsed as LogRecord);
    } catch {
      // Ignore unrelated non-JSON console output.
    }
  };
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(capture),
    vi.spyOn(console, 'warn').mockImplementation(capture),
    vi.spyOn(console, 'error').mockImplementation(capture),
  ];
  return {
    records,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  captureMock.mockClear();
});

describe('reportTrpcFailure log sink record', () => {
  it('emits bounded error code, status, and request scope for a 5xx tRPC failure', () => {
    const error = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Database is unavailable',
    });
    const sink = captureLogSink();
    try {
      reportTrpcFailure(error, 'send', {
        userId: 'user-1',
        validatedSessionAccess: {
          kiloUserId: 'user-1',
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId: '22222222-2222-4222-8222-222222222222',
        },
      } as Parameters<typeof reportTrpcFailure>[2]);
    } finally {
      sink.restore();
    }

    const record = sink.records.find(candidate => candidate.message === 'tRPC error');
    expect(record).toMatchObject({
      level: 'error',
      message: 'tRPC error',
      error: 'Database is unavailable',
      stack: expect.any(String),
      errorCode: 'SERVICE_UNAVAILABLE',
      statusCode: 503,
      userId: 'user-1',
      orgId: '22222222-2222-4222-8222-222222222222',
      sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    });
    expect(captureMock).toHaveBeenCalledWith(error, {
      operation: 'send',
      userId: 'user-1',
      sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      orgId: '22222222-2222-4222-8222-222222222222',
    });
  });

  it('uses the personal organization sentinel and preserves the session scope', () => {
    const error = new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Session state could not be read',
    });
    const sink = captureLogSink();
    try {
      reportTrpcFailure(error, 'getSession', {
        userId: 'user-2',
        validatedSessionAccess: {
          kiloUserId: 'user-2',
          cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
          organizationId: null,
        },
      } as Parameters<typeof reportTrpcFailure>[2]);
    } finally {
      sink.restore();
    }

    expect(sink.records.find(candidate => candidate.message === 'tRPC error')).toMatchObject({
      level: 'error',
      errorCode: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
      userId: 'user-2',
      orgId: '(personal)',
      sessionId: 'workspace_33333333-3333-4333-8333-333333333333',
    });
  });

  it('falls back to INTERNAL_SERVER_ERROR and omits absent scope for non-tRPC failures', () => {
    const error = Object.assign(new TypeError('Unexpected bug'), {
      code: 'UNTRUSTED_CODE',
      statusCode: 418,
    });
    const sink = captureLogSink();
    try {
      reportTrpcFailure(error, undefined);
    } finally {
      sink.restore();
    }

    const record = sink.records.find(candidate => candidate.message === 'tRPC error');
    expect(record).toMatchObject({
      level: 'error',
      message: 'tRPC error',
      error: 'Unexpected bug',
      errorCode: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
    });
    expect(record).not.toHaveProperty('userId');
    expect(record).not.toHaveProperty('orgId');
    expect(record).not.toHaveProperty('sessionId');
  });

  it('keeps client refusals at warn without stack or Sentry capture', () => {
    const error = new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The sandbox is sleeping.',
    });
    const sink = captureLogSink();
    try {
      reportTrpcFailure(error, 'createTerminal', { userId: 'user-1' });
    } finally {
      sink.restore();
    }

    const record = sink.records.find(candidate => candidate.message === 'tRPC request refused');
    expect(record).toMatchObject({
      level: 'warn',
      code: 'PRECONDITION_FAILED',
      error: 'The sandbox is sleeping.',
    });
    expect(record).not.toHaveProperty('stack');
    expect(captureMock).not.toHaveBeenCalled();
  });
});
