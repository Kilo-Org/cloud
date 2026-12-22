import { describe, expect, it } from 'vitest';
import { SANDBOX_STATUS_DETAIL_MESSAGES } from './sandbox-status.js';
import {
  TERMINAL_ERROR_CODES,
  classifyTerminalErrorMessage,
  classifyTerminalLegacyError,
  isTerminalErrorCode,
  readTerminalErrorSignal,
  readTerminalErrorTrpcCode,
  terminalErrorCause,
  terminalErrorMetadata,
} from './terminal-errors.js';

describe('terminal error metadata', () => {
  it('keeps workspace-not-ready retryable with the existing precondition status', () => {
    expect(terminalErrorMetadata(TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY)).toEqual({
      trpcCode: 'PRECONDITION_FAILED',
      retryable: true,
      connection: 'retry',
    });
    expect(terminalErrorCause(TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY)).toEqual({
      error: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: true,
    });
  });

  it('keeps sleeping sandboxes non-retryable and distinct', () => {
    expect(terminalErrorMetadata(TERMINAL_ERROR_CODES.SANDBOX_SLEEPING)).toEqual({
      trpcCode: 'PRECONDITION_FAILED',
      retryable: false,
      connection: 'sleeping',
    });
  });

  it('keeps access, not-found, protocol, and permanent failures final', () => {
    for (const code of [
      TERMINAL_ERROR_CODES.ACCESS_DENIED,
      TERMINAL_ERROR_CODES.SESSION_NOT_FOUND,
      TERMINAL_ERROR_CODES.PROTOCOL_ERROR,
      TERMINAL_ERROR_CODES.REQUEST_FAILED,
    ]) {
      expect(terminalErrorMetadata(code)).toMatchObject({
        retryable: false,
        connection: 'final-error',
      });
    }
    expect(terminalErrorMetadata(TERMINAL_ERROR_CODES.ACCESS_DENIED).trpcCode).toBe('FORBIDDEN');
    expect(terminalErrorMetadata(TERMINAL_ERROR_CODES.SESSION_NOT_FOUND).trpcCode).toBe(
      'NOT_FOUND'
    );
    expect(terminalErrorMetadata(TERMINAL_ERROR_CODES.PROTOCOL_ERROR).trpcCode).toBe(
      'SERVICE_UNAVAILABLE'
    );
  });
});

describe('legacy terminal error fallback', () => {
  it('classifies the drifted workspace and wrapper messages', () => {
    expect(
      classifyTerminalLegacyError({
        message: 'Terminal is only available after the workspace is prepared',
        trpcCode: 'PRECONDITION_FAILED',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY);

    expect(
      classifyTerminalLegacyError({
        message: 'Terminal unavailable because the session wrapper is not running',
        trpcCode: 'PRECONDITION_FAILED',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.WRAPPER_NOT_READY);

    expect(
      classifyTerminalLegacyError({
        message: 'Terminal is unavailable because the session wrapper is not healthy',
        trpcCode: 'SERVICE_UNAVAILABLE',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.UNAVAILABLE);

    expect(
      classifyTerminalLegacyError({
        message: 'Wrapper disconnected',
        trpcCode: 'SERVICE_UNAVAILABLE',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.UNAVAILABLE);
  });

  it('classifies the sleeping sandbox and access/session refusals', () => {
    expect(classifyTerminalErrorMessage(SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped)).toBe(
      TERMINAL_ERROR_CODES.SANDBOX_SLEEPING
    );
    expect(classifyTerminalErrorMessage('Session not found')).toBe(
      TERMINAL_ERROR_CODES.SESSION_NOT_FOUND
    );
    expect(classifyTerminalErrorMessage('Terminal access denied: nope')).toBe(
      TERMINAL_ERROR_CODES.ACCESS_DENIED
    );
  });

  it('prioritizes permanent tRPC codes over retryable message wording', () => {
    expect(
      classifyTerminalLegacyError({
        message: 'Terminal is unavailable',
        trpcCode: 'FORBIDDEN',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.ACCESS_DENIED);
    expect(
      classifyTerminalLegacyError({
        message: 'Sandbox is not available',
        trpcCode: 'NOT_FOUND',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.SESSION_NOT_FOUND);
    expect(
      classifyTerminalLegacyError({
        message: 'Terminal is only available after the workspace is prepared',
        trpcCode: 'PRECONDITION_FAILED',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY);
  });

  it('leaves an unknown transport error unclassified so the client retries', () => {
    expect(
      classifyTerminalLegacyError({
        message: 'Failed to fetch',
        answeredByServer: false,
      })
    ).toBeUndefined();
    expect(
      classifyTerminalLegacyError({
        message: 'PTY allocation failed',
        trpcCode: 'SERVICE_UNAVAILABLE',
        answeredByServer: true,
      })
    ).toBe(TERMINAL_ERROR_CODES.REQUEST_FAILED);
  });

  it('maps legacy NOT_FOUND and FORBIDDEN codes regardless of message or server state', () => {
    expect(
      classifyTerminalLegacyError({
        message: 'unrecognized failure',
        trpcCode: 'NOT_FOUND',
        answeredByServer: false,
      })
    ).toBe(TERMINAL_ERROR_CODES.SESSION_NOT_FOUND);
    expect(
      classifyTerminalLegacyError({
        message: 'unrecognized failure',
        trpcCode: 'FORBIDDEN',
        answeredByServer: false,
      })
    ).toBe(TERMINAL_ERROR_CODES.ACCESS_DENIED);
  });
});

describe('typed terminal error envelope signals', () => {
  it('reads validated error and retryable fields from the data bag', () => {
    const error = {
      data: {
        code: 'PRECONDITION_FAILED',
        error: 'TERMINAL_WORKSPACE_NOT_READY',
        retryable: true,
        clientError: {
          code: 'TERMINAL_WORKSPACE_NOT_READY',
          message: 'Terminal unavailable until the workspace is prepared',
          retryable: true,
        },
      },
      message: 'Terminal unavailable until the workspace is prepared',
    };
    expect(readTerminalErrorTrpcCode(error)).toBe('PRECONDITION_FAILED');
    expect(readTerminalErrorSignal(error)).toEqual({
      code: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: true,
    });
  });

  it('accepts the clientError fallback and ignores malformed values', () => {
    expect(
      readTerminalErrorSignal({
        data: {
          clientError: { code: 'TERMINAL_SANDBOX_SLEEPING', retryable: false },
        },
      })
    ).toEqual({ code: 'TERMINAL_SANDBOX_SLEEPING', retryable: false });

    expect(
      readTerminalErrorSignal({
        data: { error: 'lowercase_code', retryable: 'yes', clientError: { code: 42 } },
      })
    ).toEqual({});
  });

  it('falls back to shape.data when the top-level data bag is absent or not an object', () => {
    expect(
      readTerminalErrorTrpcCode({
        shape: {
          data: {
            code: 'NOT_FOUND',
            error: 'TERMINAL_SESSION_NOT_FOUND',
            retryable: false,
          },
        },
      })
    ).toBe('NOT_FOUND');
    expect(
      readTerminalErrorSignal({
        shape: {
          data: {
            code: 'NOT_FOUND',
            error: 'TERMINAL_SESSION_NOT_FOUND',
            retryable: false,
          },
        },
      })
    ).toEqual({ code: 'TERMINAL_SESSION_NOT_FOUND', retryable: false });

    expect(
      readTerminalErrorTrpcCode({
        data: 'not an object',
        shape: { data: { code: 'FORBIDDEN' } },
      })
    ).toBe('FORBIDDEN');
    expect(
      readTerminalErrorSignal({
        data: 'not an object',
        shape: { data: { error: 'TERMINAL_ACCESS_DENIED' } },
      })
    ).toEqual({ code: 'TERMINAL_ACCESS_DENIED' });
  });

  it('prefers an object top-level data bag over shape.data', () => {
    const error = {
      data: { code: 'SERVICE_UNAVAILABLE', error: 'TERMINAL_UNAVAILABLE', retryable: true },
      shape: {
        data: { code: 'NOT_FOUND', error: 'TERMINAL_SESSION_NOT_FOUND', retryable: false },
      },
    };
    expect(readTerminalErrorTrpcCode(error)).toBe('SERVICE_UNAVAILABLE');
    expect(readTerminalErrorSignal(error)).toEqual({
      code: 'TERMINAL_UNAVAILABLE',
      retryable: true,
    });
  });

  it('returns no trpc code or signal for non-object errors and non-string codes', () => {
    expect(readTerminalErrorTrpcCode(null)).toBeUndefined();
    expect(readTerminalErrorTrpcCode('error')).toBeUndefined();
    expect(readTerminalErrorTrpcCode({ data: { code: 404 } })).toBeUndefined();
    expect(readTerminalErrorTrpcCode({ shape: { data: { code: false } } })).toBeUndefined();
    expect(readTerminalErrorSignal(null)).toEqual({});
    expect(readTerminalErrorSignal('error')).toEqual({});
    expect(readTerminalErrorSignal({ data: null, shape: { data: 'nope' } })).toEqual({});
  });

  it('preserves an explicit top-level retryable false over a retryable clientError', () => {
    expect(
      readTerminalErrorSignal({
        data: {
          retryable: false,
          clientError: { code: 'TERMINAL_UNAVAILABLE', retryable: true },
        },
      })
    ).toEqual({ code: 'TERMINAL_UNAVAILABLE', retryable: false });
    expect(
      readTerminalErrorSignal({
        shape: {
          data: {
            error: 'TERMINAL_WORKSPACE_NOT_READY',
            retryable: false,
            clientError: { retryable: true },
          },
        },
      })
    ).toEqual({ code: 'TERMINAL_WORKSPACE_NOT_READY', retryable: false });
  });

  it('prefers a valid top-level error code and falls back to clientError when invalid', () => {
    expect(
      readTerminalErrorSignal({
        data: {
          error: 'TERMINAL_ACCESS_DENIED',
          clientError: { code: 'TERMINAL_SESSION_NOT_FOUND' },
        },
      })
    ).toEqual({ code: 'TERMINAL_ACCESS_DENIED' });
    expect(
      readTerminalErrorSignal({
        data: {
          error: 'not_a_terminal_code',
          clientError: { code: 'TERMINAL_SESSION_NOT_FOUND' },
        },
      })
    ).toEqual({ code: 'TERMINAL_SESSION_NOT_FOUND' });
  });

  it('rejects inherited Object.prototype names as terminal error codes', () => {
    for (const inherited of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(isTerminalErrorCode(inherited)).toBe(false);
      expect(readTerminalErrorSignal({ data: { error: inherited } })).toEqual({});
      expect(readTerminalErrorSignal({ data: { clientError: { code: inherited } } })).toEqual({});
    }
  });
});
