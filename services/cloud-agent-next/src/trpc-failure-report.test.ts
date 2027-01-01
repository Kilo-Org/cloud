import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

const { loggerInfoMock, loggerWarnMock, loggerErrorMock, loggerWithFieldsMock, captureMock } =
  vi.hoisted(() => ({
    loggerInfoMock: vi.fn(),
    loggerWarnMock: vi.fn(),
    loggerErrorMock: vi.fn(),
    loggerWithFieldsMock: vi.fn(),
    captureMock: vi.fn(),
  }));

vi.mock('./logger.js', () => {
  const logger = {
    setTags: vi.fn(),
    info: loggerInfoMock,
    warn: loggerWarnMock,
    error: loggerErrorMock,
    withFields: loggerWithFieldsMock,
  };
  loggerWithFieldsMock.mockReturnValue(logger);
  return { logger };
});

vi.mock(import('./sentry.js'), async importOriginal => ({
  ...(await importOriginal()),
  captureCloudAgentException: captureMock,
}));

const { reportTrpcFailure } = await import('./trpc-failure-report.js');

beforeEach(() => {
  loggerInfoMock.mockClear();
  loggerWarnMock.mockClear();
  loggerErrorMock.mockClear();
  loggerWithFieldsMock.mockClear();
  captureMock.mockClear();
});

function expectErrorRecord(error: Error, errorCode: string, statusCode: number): void {
  reportTrpcFailure(error, 'send', { userId: 'user-1' });

  expect(loggerWithFieldsMock).toHaveBeenCalledWith({
    error: error.message,
    stack: expect.stringContaining(error.message),
    errorCode,
    statusCode,
    userId: 'user-1',
  });
  expect(loggerErrorMock).toHaveBeenCalledWith('tRPC error');
  expect(loggerWarnMock).not.toHaveBeenCalled();
  expect(captureMock).toHaveBeenCalledWith(error, expect.objectContaining({ operation: 'send' }));
}

describe('reportTrpcFailure', () => {
  it('logs a PRECONDITION_FAILED refusal at warn with its code and no stack', () => {
    const error = new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The sandbox is sleeping. Send a message to resume.',
    });

    reportTrpcFailure(error, 'createTerminal', { userId: 'user-1' });

    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      code: 'PRECONDITION_FAILED',
      error: error.message,
    });
    expect(loggerWithFieldsMock.mock.calls[0]?.[0]).not.toHaveProperty('stack');
    expect(loggerWarnMock).toHaveBeenCalledWith('tRPC request refused');
    expect(loggerErrorMock).not.toHaveBeenCalled();
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('keeps SERVICE_UNAVAILABLE at error with its stack', () => {
    expectErrorRecord(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Database is unavailable' }),
      'SERVICE_UNAVAILABLE',
      503
    );
  });

  it('keeps an INTERNAL_SERVER_ERROR with a lost-connection cause at error with its stack', () => {
    expectErrorRecord(
      new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Session state could not be read',
        cause: new Error('Network connection lost.'),
      }),
      'INTERNAL_SERVER_ERROR',
      500
    );
  });

  it('keeps a plain INTERNAL_SERVER_ERROR at error with its stack', () => {
    expectErrorRecord(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Unexpected failure' }),
      'INTERNAL_SERVER_ERROR',
      500
    );
  });

  it('keeps a non-tRPC failure at error', () => {
    const error = new TypeError('Unexpected bug');

    reportTrpcFailure(error, undefined);

    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      error: error.message,
      stack: error.stack,
      errorCode: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
    });
    expect(loggerErrorMock).toHaveBeenCalledWith('tRPC error');
    expect(loggerWarnMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(error, expect.objectContaining({ operation: 'trpc' }));
  });
});
