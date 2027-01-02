import { RequestDeadlineError } from '@kilocode/event-service';
import { describe, expect, it, vi } from 'vitest';

import {
  canConnectAnyProvider,
  classifyConfigBody,
  classifyPermission,
  classifyProviderError,
  classifyProviderErrorCode,
  classifyProviderState,
} from './code-reviewer-status';

describe('classifyProviderErrorCode', () => {
  it('treats FORBIDDEN and UNAUTHORIZED as a permanent permission error (no retry)', () => {
    for (const code of ['FORBIDDEN', 'UNAUTHORIZED']) {
      expect(classifyProviderErrorCode(code)).toEqual({ permanent: true, variant: 'permission' });
    }
  });

  it('treats NOT_FOUND as a permanent not-found error', () => {
    expect(classifyProviderErrorCode('NOT_FOUND')).toEqual({
      permanent: true,
      variant: 'not-found',
    });
  });

  it('treats other/unknown codes as a transient, retriable server error', () => {
    expect(classifyProviderErrorCode('INTERNAL_SERVER_ERROR')).toEqual({
      permanent: false,
      variant: 'server',
    });
    expect(classifyProviderErrorCode(undefined)).toEqual({ permanent: false, variant: 'server' });
  });

  it.each(['BAD_REQUEST', 'CONFLICT', 'UNPROCESSABLE_CONTENT'])(
    'treats terminal %s as a permanent unavailable error',
    code => {
      expect(classifyProviderErrorCode(code)).toEqual({ permanent: true, variant: 'not-found' });
    }
  );
});

describe('classifyProviderError', () => {
  it.each(['BAD_REQUEST', 'CONFLICT', 'UNPROCESSABLE_CONTENT'])(
    'maps terminal %s to a permanent unavailable state',
    code => {
      expect(classifyProviderError({ data: { code } })).toEqual({
        permanent: true,
        variant: 'not-found',
      });
    }
  );

  it('maps a server-shaped terminal code the same way', () => {
    expect(classifyProviderError({ shape: { data: { code: 'CONFLICT' } } })).toEqual({
      permanent: true,
      variant: 'not-found',
    });
  });

  it('keeps access refusals in the permission state', () => {
    expect(classifyProviderError({ data: { code: 'FORBIDDEN' } })).toEqual({
      permanent: true,
      variant: 'permission',
    });
  });

  it('keeps retryable failures on the server state', () => {
    expect(classifyProviderError({ data: { code: 'INTERNAL_SERVER_ERROR' } })).toEqual({
      permanent: false,
      variant: 'server',
    });
  });

  it('keeps a deadline abort on the retryable timeout state', () => {
    expect(classifyProviderError(new RequestDeadlineError(15_000))).toEqual({
      permanent: false,
      variant: 'timeout',
    });
  });
});

describe('classifyProviderState', () => {
  const state = (overrides: Partial<Parameters<typeof classifyProviderState>[0]> = {}) =>
    classifyProviderState({
      isLoading: false,
      isError: false,
      isFetching: false,
      connected: undefined,
      hasData: false,
      refetch: vi.fn<() => void>(),
      ...overrides,
    });

  it('is loading while the query is loading', () => {
    expect(state({ isLoading: true, isFetching: true })).toEqual({ status: 'loading' });
  });

  it('is an error on initial-load failure (no cached data)', () => {
    const refetch = vi.fn<() => void>();
    const result = state({ isError: true, refetch });
    expect(result).toMatchObject({ status: 'error', permanent: false, variant: 'server' });
    if (result.status === 'error') {
      result.refetch();
      expect(refetch).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    { label: 'direct', error: { data: { code: 'NOT_FOUND' } } },
    { label: 'server-shaped', error: { shape: { data: { code: 'NOT_FOUND' } } } },
  ])('classifies a $label NOT_FOUND envelope as permanent not-found', ({ error }) => {
    expect(state({ isError: true, error })).toMatchObject({
      status: 'error',
      permanent: true,
      variant: 'not-found',
    });
  });

  it('classifies a terminal BAD_REQUEST envelope as a permanent unavailable error', () => {
    expect(state({ isError: true, error: { data: { code: 'BAD_REQUEST' } } })).toMatchObject({
      status: 'error',
      permanent: true,
      variant: 'not-found',
    });
  });

  it('classifies a deadline abort as a retryable timeout', () => {
    expect(state({ isError: true, error: new RequestDeadlineError(15_000) })).toMatchObject({
      status: 'error',
      permanent: false,
      variant: 'timeout',
    });
  });

  it('regression: a query error never renders Connect (never disconnected)', () => {
    // A failed connect-state query must surface as an error, not fall through
    // to `disconnected`, which is the state that renders the Connect card.
    const result = state({ isError: true, connected: false });
    expect(result.status).toBe('error');
    expect(result.status).not.toBe('disconnected');
  });

  it('does not error when a refetch fails but stale data is still present', () => {
    expect(state({ isError: true, connected: true, hasData: true })).toEqual({
      status: 'connected',
    });
  });

  it('is connected when the query resolves connected: true', () => {
    expect(state({ connected: true, hasData: true })).toEqual({ status: 'connected' });
  });

  it('is disconnected when the query resolves connected: false', () => {
    expect(state({ connected: false, hasData: true })).toEqual({ status: 'disconnected' });
  });

  it('is loading (not disconnected) when the query is paused with no data yet', () => {
    // A paused query (offline/unknown connectivity, empty cache) is pending
    // but not fetching, so isLoading is false while data is still undefined.
    // It must not fall through to disconnected (which renders the Connect
    // card) on a cold launch.
    expect(state()).toEqual({ status: 'loading' });
  });
});

describe('canConnectAnyProvider', () => {
  it('is true for an owner/admin, who can connect GitHub', () => {
    expect(canConnectAnyProvider({ canEdit: true, canManage: true })).toBe(true);
  });

  it('is true for a billing manager, who can connect GitLab', () => {
    expect(canConnectAnyProvider({ canEdit: true, canManage: false })).toBe(true);
  });

  it('is false for a plain member, who can connect neither platform', () => {
    expect(canConnectAnyProvider({ canEdit: false, canManage: false })).toBe(false);
  });
});

describe('classifyConfigBody', () => {
  const base = {
    hasData: false,
    isError: false,
    isFetching: false,
    fetchStatus: 'fetching' as const,
    connectivityKnown: true,
    refetch: vi.fn<() => void>(),
  };

  it('treats a pending, idle read as loading, and marks it idle', () => {
    // A cancelled first fetch reverts to exactly this state: pending, nothing
    // in flight, no data, no error. It matched none of the screen's separate
    // tests and painted a header over an empty body.
    expect(classifyConfigBody({ ...base, fetchStatus: 'idle' })).toEqual({
      status: 'loading',
      idle: true,
    });
  });

  it('treats an in-flight first read as loading, not idle', () => {
    expect(classifyConfigBody({ ...base, fetchStatus: 'fetching', isFetching: true })).toEqual({
      status: 'loading',
      idle: false,
    });
  });

  it('reports a failed first read as a server error with retry', () => {
    const refetch = vi.fn<() => void>();
    const result = classifyConfigBody({ ...base, isError: true, refetch });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.variant).toBe('server');
      result.refetch();
      expect(refetch).toHaveBeenCalledTimes(1);
    }
  });

  it('reports a paused read as offline once connectivity is known', () => {
    const result = classifyConfigBody({ ...base, fetchStatus: 'paused' });
    expect(result).toEqual({
      status: 'error',
      variant: 'offline',
      isRetrying: false,
      refetch: base.refetch,
    });
  });

  it('keeps an unsettled pause on the loading surface', () => {
    // Connectivity is still `unknown`: the pause may clear by itself, so the
    // screen keeps the skeleton instead of claiming the user is offline.
    expect(
      classifyConfigBody({ ...base, fetchStatus: 'paused', connectivityKnown: false })
    ).toEqual({ status: 'loading', idle: false });
  });

  it('keeps cached config on the rows through a failed background refetch', () => {
    expect(
      classifyConfigBody({ ...base, hasData: true, isError: true, isFetching: false })
    ).toEqual({ status: 'ready' });
  });

  it('is ready for cached config', () => {
    expect(classifyConfigBody({ ...base, hasData: true, fetchStatus: 'idle' })).toEqual({
      status: 'ready',
    });
  });
});

describe('classifyPermission', () => {
  const base = {
    isPersonal: false,
    isLoading: false,
    isError: false,
    isFetching: false,
    hasData: true,
    role: undefined,
    refetch: vi.fn<() => void>(),
  };

  it('is always ready+editable for a personal scope, regardless of query state', () => {
    expect(
      classifyPermission({ ...base, isPersonal: true, isLoading: true, isError: true })
    ).toEqual({ status: 'ready', canEdit: true, canManage: true });
  });

  it('is loading while the org list query is loading', () => {
    expect(classifyPermission({ ...base, isLoading: true, isFetching: true })).toEqual({
      status: 'loading',
    });
  });

  it('is an error when the org list query fails with no cached list', () => {
    const refetch = vi.fn<() => void>();
    const result = classifyPermission({ ...base, isError: true, hasData: false, refetch });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      result.refetch();
      expect(refetch).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps the cached role through a failed background refetch', () => {
    // A refetch that fails over a cached list is not a reason to blank the
    // screen: the cached role still says what the caller may do.
    expect(classifyPermission({ ...base, isError: true, role: 'admin' })).toEqual({
      status: 'ready',
      canEdit: true,
      canManage: true,
    });
  });

  it('is an error when a failed refetch leaves a cached list without this scope', () => {
    // A cached list that lacks this scope carries no role, so the only honest
    // answer is the retryable failure, not a silent "neither capability".
    const refetch = vi.fn<() => void>();
    const result = classifyPermission({
      ...base,
      isError: true,
      hasData: true,
      role: undefined,
      refetch,
    });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      result.refetch();
      expect(refetch).toHaveBeenCalledTimes(1);
    }
  });

  it('grants edit for owner and billing_manager roles once loaded', () => {
    for (const role of ['owner', 'billing_manager'] as const) {
      expect(classifyPermission({ ...base, role })).toEqual({
        status: 'ready',
        canEdit: true,
        canManage: role === 'owner',
      });
    }
  });

  it('grants manage (provider app install) to owner and admin only', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(classifyPermission({ ...base, role })).toEqual({
        status: 'ready',
        canEdit: true,
        canManage: true,
      });
    }
    for (const role of ['billing_manager', 'member'] as const) {
      expect(classifyPermission({ ...base, role })).toMatchObject({
        status: 'ready',
        canManage: false,
      });
    }
  });

  it('denies edit for a member role', () => {
    expect(classifyPermission({ ...base, role: 'member' })).toEqual({
      status: 'ready',
      canEdit: false,
      canManage: false,
    });
  });
});
