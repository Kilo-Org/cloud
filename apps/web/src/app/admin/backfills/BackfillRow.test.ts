import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { BackfillRow } from './BackfillRow';

jest.mock('@tanstack/react-query', () => ({
  useQuery: jest.fn(),
  useMutation: jest.fn(),
  useQueryClient: jest.fn(),
}));
jest.mock('@/lib/admin/admin-fetch', () => ({ adminFetch: jest.fn() }));

Object.assign(globalThis, { React });

const mockUseQuery = jest.mocked(useQuery);
const mockUseMutation = jest.mocked(useMutation);

function mockCounts(missing: number) {
  mockUseQuery.mockReturnValue({
    data: { missing },
    isLoading: false,
    error: null,
  } as ReturnType<typeof useQuery>);
}

function render() {
  return renderToStaticMarkup(
    React.createElement(BackfillRow, {
      job: 'safety-identifiers',
      title: 'Safety identifiers',
      children: 'Fill missing identifiers.',
    })
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCounts(1_234);
  mockUseMutation.mockReturnValue({
    mutate: jest.fn(),
    isPending: false,
    isError: false,
  } as unknown as ReturnType<typeof useMutation>);
  jest.mocked(useQueryClient).mockReturnValue({
    invalidateQueries: jest.fn(),
  } as unknown as ReturnType<typeof useQueryClient>);
});

it('shows the missing count and enables the backfill button', () => {
  const html = render();

  expect(html).toContain(`${(1_234).toLocaleString()} missing`);
  expect(html).toContain('Run batch');
  expect(html).not.toContain('disabled=""');
});

it('disables the button when every identifier is filled', () => {
  mockCounts(0);

  const html = render();

  expect(html).toContain('All filled');
  expect(html).toContain('disabled=""');
});

it('uses the unblocked count and an explicit action for domain blocking', () => {
  mockUseQuery.mockReturnValue({
    data: { unblocked: 42 },
    isLoading: false,
    error: null,
  } as ReturnType<typeof useQuery>);

  const html = renderToStaticMarkup(
    React.createElement(BackfillRow, {
      job: 'block-blacklisted-domains',
      title: 'Blacklisted domains',
      children: 'Block matching users.',
    })
  );

  expect(html).toContain('42 unblocked');
  expect(html).toContain('Block users');
  expect(html).not.toContain('disabled=""');
});

it('shows status errors instead of a misleading missing count', () => {
  mockUseQuery.mockReturnValue({
    data: undefined,
    isLoading: false,
    error: new Error('Could not load backfill status (HTTP 503)'),
  } as ReturnType<typeof useQuery>);

  const html = render();

  expect(html).toContain('Status unavailable');
  expect(html).toContain('Could not load backfill status (HTTP 503)');
  expect(html).not.toContain('missing</');
  expect(html).toContain('disabled=""');
});

it('shows the backfill request error', () => {
  mockUseMutation.mockReturnValue({
    mutate: jest.fn(),
    isPending: false,
    isError: true,
    error: new Error('OPENROUTER_ORG_ID is not configured on this server'),
  } as unknown as ReturnType<typeof useMutation>);

  expect(render()).toContain('OPENROUTER_ORG_ID is not configured on this server');
});

it('rejects failed status requests', async () => {
  render();
  jest.mocked(adminFetch).mockResolvedValue(new Response(null, { status: 503 }));
  const queryFn = mockUseQuery.mock.calls[0][0].queryFn;
  if (typeof queryFn !== 'function') throw new Error('Expected a status query function');

  await expect(queryFn({} as Parameters<typeof queryFn>[0])).rejects.toThrow(
    'Could not load backfill status (HTTP 503)'
  );
  expect(adminFetch).toHaveBeenCalledWith('/admin/api/backfills/counts');
});

it('deduplicates the five missing-row status requests into one shared query', async () => {
  const jobs = [
    'normalized-email',
    'email-domain',
    'blocked-at',
    'blocked-user-pepper',
    'safety-identifiers',
  ] as const;
  const sharedCounts = {
    'normalized-email': 11,
    'email-domain': 22,
    'blocked-at': 33,
    'blocked-user-pepper': 44,
    'safety-identifiers': 55,
  };
  mockUseQuery.mockReturnValue({
    data: { missing: 1 },
    isLoading: false,
    error: null,
  } as ReturnType<typeof useQuery>);

  renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      jobs.map(job =>
        React.createElement(BackfillRow, {
          key: job,
          job,
          title: job,
          children: 'Fill missing values.',
        })
      )
    )
  );

  const calls = mockUseQuery.mock.calls.map(([options]) => options);
  expect(calls).toHaveLength(5);
  for (const [index, options] of calls.entries()) {
    expect(options.queryKey).toEqual(['backfill-counts']);
    const select = options.select as
      | ((data: typeof sharedCounts) => { missing: number })
      | undefined;
    if (!select) throw new Error('Expected a per-row select function');
    expect(select(sharedCounts)).toEqual({ missing: sharedCounts[jobs[index]] });
  }

  jest
    .mocked(adminFetch)
    .mockResolvedValue(new Response(JSON.stringify(sharedCounts), { status: 200 }));
  const queryFn = calls[0].queryFn;
  if (typeof queryFn !== 'function') throw new Error('Expected a status query function');
  await expect(queryFn({} as Parameters<typeof queryFn>[0])).resolves.toEqual(sharedCounts);
  expect(adminFetch).toHaveBeenCalledTimes(1);
  expect(adminFetch).toHaveBeenCalledWith('/admin/api/backfills/counts');
});

it('invalidates the shared counts query after a missing-row batch completes', async () => {
  const invalidateQueries = jest.fn();
  jest.mocked(useQueryClient).mockReturnValue({
    invalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);
  mockUseQuery.mockReturnValue({
    data: { missing: 1 },
    isLoading: false,
    error: null,
  } as ReturnType<typeof useQuery>);

  renderToStaticMarkup(
    React.createElement(BackfillRow, {
      job: 'blocked-at',
      title: 'Block timestamp',
      children: 'Fill missing blocked_at.',
    })
  );

  const mutationOptions = mockUseMutation.mock.calls[0][0];
  if (!mutationOptions.onSuccess) throw new Error('Expected a mutation success handler');
  const onSuccess = mutationOptions.onSuccess as unknown as (data: {
    processed: number;
    remaining: boolean;
  }) => Promise<void>;
  await onSuccess({ processed: 1, remaining: false });
  expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['backfill-counts'] });
});

it('keeps blacklisted domain counts on their own query and endpoint', async () => {
  mockUseQuery.mockReturnValue({
    data: { unblocked: 3 },
    isLoading: false,
    error: null,
  } as ReturnType<typeof useQuery>);

  renderToStaticMarkup(
    React.createElement(BackfillRow, {
      job: 'block-blacklisted-domains',
      title: 'Blacklisted domains',
      children: 'Block matching users.',
    })
  );

  const options = mockUseQuery.mock.calls[0][0];
  expect(options.queryKey).toEqual(['block-blacklisted-domains-counts']);
  const select = options.select as
    | ((data: { unblocked: number }) => { unblocked: number })
    | undefined;
  if (!select) throw new Error('Expected a domain-row select function');
  expect(select({ unblocked: 3 })).toEqual({ unblocked: 3 });
  jest.mocked(adminFetch).mockResolvedValue(new Response(JSON.stringify({ unblocked: 3 })));
  const queryFn = options.queryFn;
  if (typeof queryFn !== 'function') throw new Error('Expected a status query function');
  await queryFn({} as Parameters<typeof queryFn>[0]);
  expect(adminFetch).toHaveBeenCalledWith('/admin/api/backfills/block-blacklisted-domains');
});

it('invalidates the blacklisted domain counts query after a batch completes', async () => {
  const invalidateQueries = jest.fn();
  jest.mocked(useQueryClient).mockReturnValue({
    invalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);
  mockUseQuery.mockReturnValue({
    data: { unblocked: 3 },
    isLoading: false,
    error: null,
  } as ReturnType<typeof useQuery>);

  renderToStaticMarkup(
    React.createElement(BackfillRow, {
      job: 'block-blacklisted-domains',
      title: 'Blacklisted domains',
      children: 'Block matching users.',
    })
  );

  const mutationOptions = mockUseMutation.mock.calls[0][0];
  if (!mutationOptions.onSuccess) throw new Error('Expected a mutation success handler');
  const onSuccess = mutationOptions.onSuccess as unknown as (data: {
    processed: number;
    remaining: boolean;
  }) => Promise<void>;
  await onSuccess({ processed: 1, remaining: false });
  expect(invalidateQueries).toHaveBeenCalledWith({
    queryKey: ['block-blacklisted-domains-counts'],
  });
});
