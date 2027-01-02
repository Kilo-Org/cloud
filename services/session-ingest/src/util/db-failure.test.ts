import { describe, expect, it, vi } from 'vitest';
import {
  RETHROW_UNTOUCHED,
  describeDbFailure,
  isConnectionFailure,
  isRetryableTransportFailure,
  retryDbOperation,
  type DbFailureReason,
} from './db-failure';

/** A failure shaped like Drizzle's wrapper: the driver error is the cause. */
function drizzleFailure(cause: unknown): Error {
  return Object.assign(new Error('Failed query: select 1\nparams: user-1,ses_abc'), { cause });
}

function reasonOf(error: unknown): DbFailureReason {
  return describeDbFailure(error).reason;
}

describe('describeDbFailure', () => {
  it('reports a SQLSTATE connection failure as retryable', () => {
    const error = drizzleFailure({ code: '08006' });
    expect(describeDbFailure(error)).toEqual({
      errorClass: 'Error',
      sqlState: '08006',
      reason: 'connection_lost',
    });
    expect(isConnectionFailure(error)).toBe(true);
  });

  it('reports a dropped socket as a connection loss with no SQLSTATE', () => {
    const error = drizzleFailure({ code: 'ECONNRESET' });
    expect(describeDbFailure(error)).toEqual({
      errorClass: 'Error',
      sqlState: null,
      reason: 'connection_lost',
    });
    expect(isConnectionFailure(error)).toBe(true);
  });

  it('separates the connection fault labels', () => {
    expect(reasonOf(drizzleFailure({ code: 'ETIMEDOUT' }))).toBe('connection_timeout');
    expect(reasonOf(drizzleFailure({ code: 'ECONNREFUSED' }))).toBe('cannot_connect');
    expect(reasonOf(drizzleFailure({ code: '53300' }))).toBe('connection_limit');
    expect(reasonOf(drizzleFailure({ code: '57P01' }))).toBe('server_shutdown');
    expect(reasonOf(drizzleFailure({ code: '57P03' }))).toBe('cannot_connect');
  });

  it('reports the query faults that must not be retried', () => {
    expect(reasonOf(drizzleFailure({ code: '57014' }))).toBe('statement_timeout');
    expect(reasonOf(drizzleFailure({ code: '55P03' }))).toBe('lock_timeout');
    expect(reasonOf(drizzleFailure({ code: '40P01' }))).toBe('deadlock');
    expect(reasonOf(drizzleFailure({ code: '42501' }))).toBe('driver_error');
    for (const code of ['57014', '55P03', '40P01', '42501']) {
      expect(isConnectionFailure(drizzleFailure({ code }))).toBe(false);
    }
  });

  it('recognizes the driver messages that carry no SQLSTATE', () => {
    const lost = drizzleFailure(new Error('Connection terminated unexpectedly'));
    expect(reasonOf(lost)).toBe('connection_lost');
    expect(isConnectionFailure(lost)).toBe(true);

    const timedOut = drizzleFailure(new Error('timeout exceeded when trying to connect'));
    expect(reasonOf(timedOut)).toBe('connection_timeout');
    expect(isConnectionFailure(timedOut)).toBe(true);

    const readReset = drizzleFailure(new Error('read ECONNRESET'));
    expect(reasonOf(readReset)).toBe('connection_lost');
    expect(isConnectionFailure(readReset)).toBe(true);
  });

  it('gives a message-only errno the same reason as the coded errno', () => {
    expect(reasonOf(drizzleFailure(new Error('read ECONNREFUSED')))).toBe('cannot_connect');
    expect(reasonOf(drizzleFailure(new Error('read EAI_AGAIN')))).toBe('cannot_connect');
    expect(reasonOf(drizzleFailure(new Error('read ETIMEDOUT')))).toBe('connection_timeout');
    for (const errno of ['ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT']) {
      expect(isConnectionFailure(drizzleFailure(new Error(`read ${errno}`)))).toBe(true);
    }
  });

  it('keeps a recognized socket errno out of the SQLSTATE field', () => {
    const error = drizzleFailure({ code: 'EPIPE' });
    expect(describeDbFailure(error)).toEqual({
      errorClass: 'Error',
      sqlState: null,
      reason: 'connection_lost',
    });
    expect(isConnectionFailure(error)).toBe(true);
  });

  it('never reports a five-character errno as a SQLSTATE or a driver error', () => {
    for (const errno of ['EBADF', 'EPERM', 'ELOOP', 'ENXIO', 'EINTR']) {
      const error = drizzleFailure({ code: errno });
      expect(describeDbFailure(error)).toEqual({
        errorClass: 'Error',
        sqlState: null,
        reason: 'unknown',
      });
      expect(isConnectionFailure(error)).toBe(false);
    }
  });

  it('finds the SQLSTATE below an outer wrapper code', () => {
    const error = drizzleFailure({ code: 'APP_ERROR', cause: { code: '57014' } });
    expect(describeDbFailure(error)).toEqual({
      errorClass: 'Error',
      sqlState: '57014',
      reason: 'statement_timeout',
    });
    expect(isConnectionFailure(error)).toBe(false);
  });

  it('falls through to originalError when the cause is not usable', () => {
    for (const cause of [undefined, null, 'not an object']) {
      const error = Object.assign(new Error('Failed query: select 1'), {
        cause,
        originalError: { code: '08006' },
      });
      expect(describeDbFailure(error)).toEqual({
        errorClass: 'Error',
        sqlState: '08006',
        reason: 'connection_lost',
      });
      expect(isConnectionFailure(error)).toBe(true);
    }
  });

  it('reports an unknown failure without retrying it', () => {
    expect(describeDbFailure(new Error('boom'))).toEqual({
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });
    expect(isConnectionFailure(new Error('boom'))).toBe(false);
    expect(isConnectionFailure('not an error')).toBe(false);
  });

  it('names the error class of the wrapper without reading its message', () => {
    const error = Object.assign(new Error('Failed query: select 1'), {
      name: 'DrizzleQueryError',
      cause: { code: '08006' },
    });
    expect(describeDbFailure(error).errorClass).toBe('DrizzleQueryError');
    expect(describeDbFailure(error).sqlState).toBe('08006');
  });
});

describe('isRetryableTransportFailure', () => {
  it('repeats a connection fault that fails fast', () => {
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', '57P01', '08006']) {
      expect(isRetryableTransportFailure(drizzleFailure({ code }))).toBe(true);
    }
  });

  it('does not repeat a connect timeout, which already spent the connection budget', () => {
    expect(isRetryableTransportFailure(drizzleFailure({ code: 'ETIMEDOUT' }))).toBe(false);
    expect(isRetryableTransportFailure(drizzleFailure(new Error('read ETIMEDOUT')))).toBe(false);
    expect(
      isRetryableTransportFailure(
        drizzleFailure(new Error('timeout exceeded when trying to connect'))
      )
    ).toBe(false);
  });

  it('does not repeat a query fault', () => {
    expect(isRetryableTransportFailure(drizzleFailure({ code: '57014' }))).toBe(false);
    expect(isRetryableTransportFailure(new Error('boom'))).toBe(false);
  });

  it('repeats the connection layer code, which stays a driver error in the report', () => {
    const error = drizzleFailure({ code: '58000', message: 'Failed to acquire a connection' });
    expect(isRetryableTransportFailure(error)).toBe(true);
    expect(isConnectionFailure(error)).toBe(false);
    expect(describeDbFailure(error)).toEqual({
      errorClass: 'Error',
      sqlState: '58000',
      reason: 'driver_error',
    });
  });

  it('finds the connection layer code below an outer wrapper code', () => {
    const error = drizzleFailure({ code: 'APP_ERROR', cause: { code: '58000' } });
    expect(isRetryableTransportFailure(error)).toBe(true);
    expect(describeDbFailure(error).sqlState).toBe('58000');
  });
});

describe('retryDbOperation', () => {
  it('hands a thrown null to onFinalFailure instead of treating it as untouched', async () => {
    const onFinalFailure = vi.fn(() => 'fallback');
    const result = await retryDbOperation('relay_lineage_read', {
      attempts: 2,
      run: async () => {
        throw null;
      },
      onFinalFailure,
    });

    expect(result).toBe('fallback');
    expect(onFinalFailure).toHaveBeenCalledWith(null, 1);
  });

  it('treats a mapped null failure as a failure rather than the untouched sentinel', async () => {
    const onFinalFailure = vi.fn(() => 'fallback');
    const result = await retryDbOperation('session_retirement_read', {
      attempts: 2,
      run: async () => {
        throw new Error('masked by rollback');
      },
      failureOf: () => null,
      onFinalFailure,
    });

    expect(result).toBe('fallback');
    expect(onFinalFailure).toHaveBeenCalledWith(null, 1);
  });

  it('rethrows the thrown error untouched when failureOf returns the sentinel', async () => {
    const original = new Error('transaction boundary failed');
    const onFinalFailure = vi.fn();
    await expect(
      retryDbOperation('session_retirement_read', {
        attempts: 2,
        run: async () => {
          throw original;
        },
        failureOf: () => RETHROW_UNTOUCHED,
        onFinalFailure,
      })
    ).rejects.toBe(original);
    expect(onFinalFailure).not.toHaveBeenCalled();
  });
});
