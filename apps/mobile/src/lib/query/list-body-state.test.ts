import { describe, expect, it, vi } from 'vitest';

import { classifyConfigBody } from '@/lib/code-reviewer-status';
import { classifyListBody } from '@/lib/query/list-body-state';

const base = {
  rowCount: 0,
  hasDeliveredData: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as const,
  connectivityKnown: true,
};

describe('classifyListBody', () => {
  it('renders rows from delivered data', () => {
    expect(classifyListBody({ ...base, rowCount: 2, hasDeliveredData: true })).toEqual({
      status: 'rows',
    });
  });

  it('keeps rows while a background refetch runs', () => {
    expect(
      classifyListBody({
        ...base,
        rowCount: 2,
        hasDeliveredData: true,
        isFetching: true,
        fetchStatus: 'fetching',
      })
    ).toEqual({ status: 'rows' });
  });

  it('keeps rows when a later page failed, so its inline Retry stays reachable', () => {
    expect(classifyListBody({ ...base, hasInlineError: true, isError: true })).toEqual({
      status: 'rows',
    });
  });

  it('reports a failed read with no rows as a failure', () => {
    expect(classifyListBody({ ...base, isError: true, isFetching: true })).toEqual({
      status: 'error',
      cause: 'failed',
      isRetrying: true,
    });
  });

  it('claims empty only for a delivered empty result', () => {
    expect(classifyListBody({ ...base, hasDeliveredData: true })).toEqual({ status: 'empty' });
  });

  it('names the connection when the read is paused and connectivity is known', () => {
    expect(
      classifyListBody({
        ...base,
        hasDeliveredData: false,
        fetchStatus: 'paused',
        isFetching: false,
      })
    ).toEqual({ status: 'error', cause: 'offline', isRetrying: false });
  });

  it('keeps loading while the paused read cannot be attributed yet', () => {
    expect(classifyListBody({ ...base, fetchStatus: 'paused', connectivityKnown: false })).toEqual({
      status: 'loading',
    });
  });

  it('never treats a reset cache as an empty result', () => {
    // A query whose pages were cleared holds no rows and is neither loading
    // nor errored; only `hasDeliveredData` decides, so it stays loading.
    expect(classifyListBody({ ...base, rowCount: 0, hasDeliveredData: false })).toEqual({
      status: 'loading',
    });
  });

  it('prefers a failure over an undelivered empty cache', () => {
    expect(classifyListBody({ ...base, isError: true })).toEqual({
      status: 'error',
      cause: 'failed',
      isRetrying: false,
    });
  });
});

function normalizeListBody(
  state: ReturnType<typeof classifyListBody>,
  fetchStatus: 'fetching' | 'paused' | 'idle'
) {
  if (state.status === 'rows') {
    return { status: 'content' as const };
  }
  if (state.status === 'empty') {
    return { status: 'empty' as const };
  }
  if (state.status === 'error') {
    const variant = state.cause === 'offline' ? ('offline' as const) : ('server' as const);
    return { status: 'error' as const, variant, isRetrying: state.isRetrying };
  }
  return { status: 'loading' as const, idle: fetchStatus === 'idle' };
}

function normalizeConfigBody(state: ReturnType<typeof classifyConfigBody>) {
  if (state.status === 'ready') {
    return { status: 'content' as const };
  }
  if (state.status === 'error') {
    return {
      status: 'error' as const,
      variant: state.variant,
      isRetrying: state.isRetrying,
    };
  }
  return { status: 'loading' as const, idle: state.idle };
}

const sharedCases = [
  {
    name: 'content',
    hasContent: true,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as const,
    connectivityKnown: true,
  },
  {
    name: 'background failure over content',
    hasContent: true,
    isError: true,
    isFetching: true,
    fetchStatus: 'fetching' as const,
    connectivityKnown: true,
  },
  {
    name: 'failed first read',
    hasContent: false,
    isError: true,
    isFetching: true,
    fetchStatus: 'fetching' as const,
    connectivityKnown: true,
  },
  {
    name: 'confirmed offline pause',
    hasContent: false,
    isError: false,
    isFetching: false,
    fetchStatus: 'paused' as const,
    connectivityKnown: true,
  },
  {
    name: 'unsettled offline pause',
    hasContent: false,
    isError: false,
    isFetching: false,
    fetchStatus: 'paused' as const,
    connectivityKnown: false,
  },
  {
    name: 'idle first read',
    hasContent: false,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as const,
    connectivityKnown: true,
  },
];

describe('shared query body precedence', () => {
  it.each(sharedCases)('keeps list and config bodies in sync for $name', input => {
    const refetch = vi.fn<() => void>();
    const list = classifyListBody({
      rowCount: input.hasContent ? 1 : 0,
      hasDeliveredData: input.hasContent,
      isError: input.isError,
      isFetching: input.isFetching,
      fetchStatus: input.fetchStatus,
      connectivityKnown: input.connectivityKnown,
    });
    const config = classifyConfigBody({
      hasData: input.hasContent,
      isError: input.isError,
      isFetching: input.isFetching,
      fetchStatus: input.fetchStatus,
      connectivityKnown: input.connectivityKnown,
      refetch,
    });
    expect(normalizeListBody(list, input.fetchStatus)).toEqual(normalizeConfigBody(config));
  });
});
