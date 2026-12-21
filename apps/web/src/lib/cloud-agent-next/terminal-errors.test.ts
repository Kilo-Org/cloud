import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { rethrowAsTerminalError } from './terminal-errors';

function clientError(message: string, data: Record<string, unknown>) {
  return new TRPCClientError(message, {
    result: {
      error: {
        code: -32603,
        message,
        data,
      },
    },
  } as never);
}

function caught(fn: () => never): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the terminal error to be rethrown');
}

describe('rethrowAsTerminalError', () => {
  it('preserves the typed terminal signal in the structured cause', () => {
    const error = clientError('Terminal unavailable until the workspace is prepared', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      error: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: true,
      clientError: {
        code: 'TERMINAL_WORKSPACE_NOT_READY',
        message: 'Terminal unavailable until the workspace is prepared',
        retryable: true,
      },
    });

    const thrown = caught(() => rethrowAsTerminalError(error));

    expect(thrown).toBeInstanceOf(TRPCError);
    expect(thrown).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Terminal unavailable until the workspace is prepared',
      cause: { error: 'TERMINAL_WORKSPACE_NOT_READY', retryable: true },
    });
  });

  it('keeps the legacy tRPC code when an older worker sent no typed fields', () => {
    const error = clientError('Terminal is only available after the workspace is prepared', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
    });

    const thrown = caught(() => rethrowAsTerminalError(error));

    expect(thrown).toBeInstanceOf(TRPCError);
    expect(thrown).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Terminal is only available after the workspace is prepared',
    });
    expect((thrown as { cause?: unknown }).cause).toBeUndefined();
  });

  it('preserves a non-retryable typed signal in the structured cause', () => {
    const error = clientError('Sandbox is stopped', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      error: 'TERMINAL_SANDBOX_SLEEPING',
      retryable: false,
    });

    const thrown = caught(() => rethrowAsTerminalError(error));

    expect(thrown).toBeInstanceOf(TRPCError);
    expect(thrown).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Sandbox is stopped',
      cause: { error: 'TERMINAL_SANDBOX_SLEEPING', retryable: false },
    });
  });

  it('falls back to the nested clientError signal when top-level typed fields are absent', () => {
    const error = clientError('Terminal access denied: nope', {
      code: 'FORBIDDEN',
      httpStatus: 403,
      clientError: {
        code: 'TERMINAL_ACCESS_DENIED',
        message: 'Terminal access denied: nope',
        retryable: false,
      },
    });

    const thrown = caught(() => rethrowAsTerminalError(error));

    expect(thrown).toBeInstanceOf(TRPCError);
    expect(thrown).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Terminal access denied: nope',
      cause: { error: 'TERMINAL_ACCESS_DENIED', retryable: false },
    });
  });

  it('omits the cause when only one typed signal field is present', () => {
    const onlyCode = clientError('Terminal unavailable', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      error: 'TERMINAL_WORKSPACE_NOT_READY',
    });
    const onlyRetryable = clientError('Terminal unavailable', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      retryable: true,
    });

    for (const error of [onlyCode, onlyRetryable]) {
      const thrown = caught(() => rethrowAsTerminalError(error));

      expect(thrown).toBeInstanceOf(TRPCError);
      expect(thrown).toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Terminal unavailable',
      });
      expect((thrown as { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it('omits the cause for non-canonical codes or non-boolean retryable values', () => {
    const unknownCode = clientError('Terminal unavailable', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      error: 'TERMINAL_NOT_A_CODE',
      retryable: true,
    });
    const nonBooleanRetryable = clientError('Terminal unavailable', {
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      error: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: 'yes',
    });

    for (const error of [unknownCode, nonBooleanRetryable]) {
      const thrown = caught(() => rethrowAsTerminalError(error));

      expect(thrown).toBeInstanceOf(TRPCError);
      expect(thrown).toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Terminal unavailable',
      });
      expect((thrown as { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it('does not rewrite errors outside the accepted terminal tRPC codes', () => {
    const error = clientError('Boom', { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 });

    expect(caught(() => rethrowAsTerminalError(error))).toBe(error);
  });
});
