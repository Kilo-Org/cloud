/* oxlint-disable max-lines -- one query-client suite; the cache-behavior and app-error-reporting cases share the client scaffold */
import { GUARDRAILS_UNAVAILABLE_MESSAGE } from '@kilocode/app-shared/organizations';
import { CancelledError, type QueryClient, QueryObserver } from '@tanstack/react-query';

import {
  deferred,
  flushQueryUpdates,
  makeTestQueryClient as makeClient,
  QUERY_KEY,
} from './active-sessions-live-sync.test-helpers';
import {
  createKiloAppQueryClient,
  getActiveSessionsQueryMetadata,
  hasActiveSessionsServerOutcome,
  subscribeActiveSessionsQueryMetadata,
} from './query-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setTrpcUnauthorizedHandler } from '@/lib/auth/trpc-unauthorized';
import {
  isBlockedAccountActive,
  setBlockedAccountExplanation,
} from '@/lib/auth/blocked-account-state';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { tagDispatchSession } from '@/lib/auth/dispatch-epoch';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

describe('createKiloAppQueryClient', () => {
  it.each([
    { data: { authRequired: true, httpStatus: 401 } },
    { shape: { data: { authRequired: true, httpStatus: 401 } } },
  ])('runs the unauthorized handler for mutation errors shaped as %j', async metadata => {
    let signedIn = true;
    const clear = setTrpcUnauthorizedHandler(() => {
      signedIn = false;
    });
    const client = createKiloAppQueryClient();
    const error = Object.assign(new Error('unauthorized'), metadata);
    const mutation = client.getMutationCache().build(client, {
      mutationFn: async () => {
        await Promise.resolve();
        throw error;
      },
    });
    await expect(mutation.execute(undefined)).rejects.toBe(error);
    expect(signedIn).toBe(false);
    clear();
  });

  it.each([
    {
      label: 'query',
      fail: async (client: QueryClient) => {
        const refusal = Object.assign(new Error('Access denied'), {
          data: { code: 'FORBIDDEN', accountBlocked: true },
        });
        // The link tags the error at dispatch; the raise requires it.
        tagDispatchSession(refusal);
        try {
          await client
            .getQueryCache()
            .build(client, {
              queryKey: ['blocked', 'probe'],
              queryFn: () => Promise.reject(refusal),
            })
            .fetch();
        } catch {
          // The refusal is the input; the rejection is expected.
        }
      },
    },
    {
      label: 'mutation',
      fail: async (client: QueryClient) => {
        const refusal = Object.assign(new Error('Access denied'), {
          data: { code: 'FORBIDDEN', accountBlocked: true },
        });
        tagDispatchSession(refusal);
        try {
          await client
            .getMutationCache()
            .build(client, {
              mutationFn: async () => {
                await Promise.resolve();
                throw refusal;
              },
            })
            .execute(undefined);
        } catch {
          // The refusal is the input; the rejection is expected.
        }
      },
    },
  ])('raises the blocked-account explanation from a failed $label refusal', async ({ fail }) => {
    setBlockedAccountExplanation(null);
    const client = createKiloAppQueryClient();
    await fail(client);

    expect(isBlockedAccountActive()).toBe(true);
    setBlockedAccountExplanation(null);
  });

  it.each([
    {
      label: 'query',
      fail: async (client: QueryClient, refusal: Error) => {
        try {
          await client
            .getQueryCache()
            .build(client, {
              queryKey: ['blocked', 'probe-stale'],
              queryFn: () => Promise.reject(refusal),
            })
            .fetch();
        } catch {
          // The refusal is the input; the rejection is expected.
        }
      },
    },
    {
      label: 'mutation',
      fail: async (client: QueryClient, refusal: Error) => {
        try {
          await client
            .getMutationCache()
            .build(client, {
              mutationFn: async () => {
                await Promise.resolve();
                throw refusal;
              },
            })
            .execute(undefined);
        } catch {
          // The refusal is the input; the rejection is expected.
        }
      },
    },
  ])(
    'does not raise the explanation from a $label refusal dispatched by a previous session',
    async ({ fail }) => {
      setBlockedAccountExplanation(null);
      const client = createKiloAppQueryClient();
      const refusal = Object.assign(new Error('Access denied'), {
        data: { code: 'FORBIDDEN', accountBlocked: true },
      });
      // Tagged by the session that dispatched the call; the sign-in that follows
      // bumps the epoch and opens both boolean fences before the refusal settles.
      tagDispatchSession(refusal);
      bumpAuthEpoch();

      await fail(client, refusal);

      expect(isBlockedAccountActive()).toBe(false);
      setBlockedAccountExplanation(null);
    }
  );

  it('does not raise the explanation for an unrelated failure', async () => {
    setBlockedAccountExplanation(null);
    const client = createKiloAppQueryClient();
    try {
      await client
        .getQueryCache()
        .build(client, {
          queryKey: ['blocked', 'probe-other'],
          queryFn: () => Promise.reject(new Error('network')),
        })
        .fetch();
    } catch {
      // The failure is the input; the rejection is expected.
    }

    expect(isBlockedAccountActive()).toBe(false);
  });
});

describe('query retry policy', () => {
  it.each([
    { code: 'UNPROCESSABLE_CONTENT', expectedAttempts: 1 },
    { code: 'INTERNAL_SERVER_ERROR', expectedAttempts: 3 },
    { code: 'SERVICE_UNAVAILABLE', expectedAttempts: 3 },
  ])(
    'invokes the query function $expectedAttempts time(s) for $code',
    async ({ code, expectedAttempts }) => {
      const queryClient = createKiloAppQueryClient();
      const error = Object.assign(new Error(code), { data: { code } });
      let attempts = 0;

      await expect(
        queryClient.query({
          queryKey: ['session', 'retry-policy', code],
          retryDelay: 0,
          queryFn: () => {
            attempts += 1;
            throw error;
          },
        })
      ).rejects.toBe(error);

      expect(attempts).toBe(expectedAttempts);
    }
  );

  // A tRPC client error carries `data.code`, while a server-shaped one carries
  // it under `shape.data`. Reading only the first shape retried a validation
  // failure the server answers identically every time, so the same request went
  // out three times before the screen showed anything.
  it.each([
    { code: 'BAD_REQUEST', expectedAttempts: 1 },
    { code: 'INTERNAL_SERVER_ERROR', expectedAttempts: 3 },
  ])(
    'invokes the query function $expectedAttempts time(s) for a server-shaped $code',
    async ({ code, expectedAttempts }) => {
      const queryClient = createKiloAppQueryClient();
      const error = Object.assign(new Error(code), { shape: { data: { code } } });
      let attempts = 0;

      await expect(
        queryClient.query({
          queryKey: ['session', 'retry-policy', 'shaped', code],
          retryDelay: 0,
          queryFn: () => {
            attempts += 1;
            throw error;
          },
        })
      ).rejects.toBe(error);

      expect(attempts).toBe(expectedAttempts);
    }
  );

  it('retries a non-tRPC error that carries only a top-level code', async () => {
    const queryClient = createKiloAppQueryClient();
    const error = Object.assign(new Error('native refusal'), { code: 'UNAUTHORIZED' });
    let attempts = 0;

    await expect(
      queryClient.query({
        queryKey: ['session', 'retry-policy', 'top-level'],
        retryDelay: 0,
        queryFn: () => {
          attempts += 1;
          throw error;
        },
      })
    ).rejects.toBe(error);

    expect(attempts).toBe(3);
  });
});

describe('permission-denied query removal', () => {
  it('removes an org-scoped query on FORBIDDEN and keeps the user signed in', async () => {
    const signOut = vi.fn();
    const clear = setTrpcUnauthorizedHandler(signOut);
    const queryClient = createKiloAppQueryClient();

    const org1Key: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-1' } },
    ];
    const org2Key: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-2' } },
    ];
    queryClient.setQueryData(org1Key, { members: ['a'] });
    queryClient.setQueryData(org2Key, { members: ['b'] });

    const error = Object.assign(new Error('forbidden'), {
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });

    await expect(
      queryClient.query({
        queryKey: org1Key,
        staleTime: 0,
        queryFn: () => {
          throw error;
        },
      })
    ).rejects.toBe(error);

    expect(queryClient.getQueryData(org1Key)).toBeUndefined();
    expect(queryClient.getQueryData(org2Key)).toEqual({ members: ['b'] });
    expect(signOut).not.toHaveBeenCalled();
    clear();
  });

  it('removes a procedure UNAUTHORIZED without authRequired and keeps the user signed in', async () => {
    const signOut = vi.fn();
    const clear = setTrpcUnauthorizedHandler(signOut);
    const queryClient = createKiloAppQueryClient();

    const key: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-1' } },
    ];
    queryClient.setQueryData(key, { members: ['a'] });

    const error = Object.assign(new Error('unauthorized'), {
      data: { code: 'UNAUTHORIZED', httpStatus: 401 },
    });

    await expect(
      queryClient.query({
        queryKey: key,
        staleTime: 0,
        queryFn: () => {
          throw error;
        },
      })
    ).rejects.toBe(error);

    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(signOut).not.toHaveBeenCalled();
    clear();
  });

  it('drops the payload of an actively-observed org query on FORBIDDEN without rebuilding it', async () => {
    const signOut = vi.fn();
    const clear = setTrpcUnauthorizedHandler(signOut);
    const queryClient = createKiloAppQueryClient();

    const key: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-1' } },
    ];
    queryClient.setQueryData(key, { members: ['a'] });

    const error = Object.assign(new Error('forbidden'), {
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });

    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () => {
        throw error;
      },
      retry: false,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);

    // The observer keeps the query in the cache (removal would rebuild it and
    // loop), but its payload is gone so nothing denied keeps rendering.
    await observer.refetch().catch(() => undefined);

    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBeDefined();
    expect(signOut).not.toHaveBeenCalled();
    unsubscribe();
    clear();
  });

  it('clears every unobserved sibling variant of a denied org query', async () => {
    const signOut = vi.fn();
    const clear = setTrpcUnauthorizedHandler(signOut);
    const queryClient = createKiloAppQueryClient();

    const observedKey: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-1', limit: 10 } },
    ];
    const idleSiblingKey: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-1', limit: 100 } },
    ];
    const otherOrgKey: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-2', limit: 10 } },
    ];
    queryClient.setQueryData(observedKey, { members: ['a'] });
    queryClient.setQueryData(idleSiblingKey, { members: ['a'] });
    queryClient.setQueryData(otherOrgKey, { members: ['b'] });

    const error = Object.assign(new Error('forbidden'), {
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: observedKey,
      queryFn: () => {
        throw error;
      },
      retry: false,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch().catch(() => undefined);

    expect(queryClient.getQueryData(idleSiblingKey)).toBeUndefined();
    expect(
      queryClient.getQueryCache().find({ queryKey: idleSiblingKey, exact: true })
    ).toBeUndefined();
    expect(queryClient.getQueryData(observedKey)).toBeUndefined();
    expect(queryClient.getQueryCache().find({ queryKey: observedKey, exact: true })).toBeDefined();
    expect(queryClient.getQueryData(otherOrgKey)).toEqual({ members: ['b'] });
    expect(signOut).not.toHaveBeenCalled();
    unsubscribe();
    clear();
  });

  it('keeps the payload of an actively-observed non-org query on FORBIDDEN', async () => {
    const signOut = vi.fn();
    const clear = setTrpcUnauthorizedHandler(signOut);
    const queryClient = createKiloAppQueryClient();

    const key: readonly unknown[] = [['cliSessionsV2', 'byId'], { type: 'query' }];
    queryClient.setQueryData(key, { session: 'open' });

    const error = Object.assign(new Error('forbidden'), {
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });

    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () => {
        throw error;
      },
      retry: false,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);

    await observer.refetch().catch(() => undefined);

    expect(queryClient.getQueryData(key)).toEqual({ session: 'open' });
    expect(signOut).not.toHaveBeenCalled();
    unsubscribe();
    clear();
  });

  it('keeps a non-permission query error in the cache', async () => {
    const signOut = vi.fn();
    const clear = setTrpcUnauthorizedHandler(signOut);
    const queryClient = createKiloAppQueryClient();

    const key: readonly unknown[] = [
      ['organizations', 'withMembers'],
      { type: 'query', input: { organizationId: 'org-1' } },
    ];
    queryClient.setQueryData(key, { members: ['a'] });

    const error = Object.assign(new Error('not found'), {
      data: { code: 'NOT_FOUND', httpStatus: 404 },
    });

    await expect(
      queryClient.query({
        queryKey: key,
        staleTime: 0,
        queryFn: () => {
          throw error;
        },
      })
    ).rejects.toBe(error);

    expect(queryClient.getQueryData(key)).toEqual({ members: ['a'] });
    expect(signOut).not.toHaveBeenCalled();
    clear();
  });
});

const LIST_KEY: readonly unknown[] = [['organizations', 'list'], { type: 'query' }];
const makeOrgKey = (id: string): readonly unknown[] => [
  ['organizations', 'withMembers'],
  { type: 'query', input: { organizationId: id } },
];
const forbidden = () =>
  Object.assign(new Error('forbidden'), {
    data: { code: 'FORBIDDEN', httpStatus: 403 },
  });

describe('organizations.list refresh on permission loss', () => {
  it('refetches the shared list once an org-scoped FORBIDDEN lands', async () => {
    const queryClient = createKiloAppQueryClient();
    const listFn = vi.fn<() => Promise<{ organizationId: string }[]>>();
    queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);

    const observer = new QueryObserver(queryClient, {
      queryKey: makeOrgKey('org-1'),
      queryFn: () => {
        throw forbidden();
      },
      retry: false,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch().catch(() => undefined);
    unsubscribe();

    // The denial scheduled the shared list's refresh: the fresh payload is now
    // marked stale, so the next observer mount refetches it.
    expect(queryClient.getQueryState(LIST_KEY)?.isInvalidated).toBe(true);

    const pending = Promise.withResolvers<{ organizationId: string }[]>();
    let gated = false;
    listFn.mockImplementation(async () => {
      // The initial mount fires one refetch (the invalidation marked the query
      // stale); gate it so the resolution order is observable. Any further
      // call answers immediately.
      if (gated) {
        await Promise.resolve();
        return [];
      }
      gated = true;
      const settled = await pending.promise;
      return settled;
    });
    const listObserver = new QueryObserver(queryClient, {
      queryKey: LIST_KEY,
      queryFn: listFn,
      retry: false,
      staleTime: Infinity,
    });
    const unsubList = listObserver.subscribe(() => undefined);
    await flushQueryUpdates();
    // The mount's refetch arrived at the gated queryFn.
    expect(listFn).toHaveBeenCalledTimes(1);
    pending.resolve([{ organizationId: 'org-2' }]);
    await flushQueryUpdates();
    expect(listObserver.getCurrentResult().data).toEqual([{ organizationId: 'org-2' }]);
    unsubList();
  });

  it('does not treat the guardrails feature-gating FORBIDDEN as permission loss', async () => {
    const queryClient = createKiloAppQueryClient();
    queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
    const guardrailsKey: readonly unknown[] = [
      ['organizations', 'guardrails', 'get'],
      { type: 'query', input: { organizationId: 'org-1' } },
    ];
    const error = Object.assign(new Error(GUARDRAILS_UNAVAILABLE_MESSAGE), {
      data: {
        code: 'FORBIDDEN',
        httpStatus: 403,
        path: 'organizations.guardrails.get',
      },
    });

    await expect(
      queryClient.query({
        queryKey: guardrailsKey,
        staleTime: 0,
        queryFn: () => {
          throw error;
        },
      })
    ).rejects.toBe(error);

    expect(queryClient.getQueryState(LIST_KEY)?.isInvalidated).toBe(false);
    expect(
      queryClient.getQueryCache().find({ queryKey: guardrailsKey, exact: true })
    ).toBeDefined();
  });

  it('still refreshes the list for another FORBIDDEN on the guardrails procedure', async () => {
    const queryClient = createKiloAppQueryClient();
    queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
    const guardrailsKey: readonly unknown[] = [
      ['organizations', 'guardrails', 'get'],
      { type: 'query', input: { organizationId: 'org-1' } },
    ];
    const error = Object.assign(new Error('denied'), {
      data: {
        code: 'FORBIDDEN',
        httpStatus: 403,
        path: 'organizations.guardrails.get',
      },
    });

    await expect(
      queryClient.query({
        queryKey: guardrailsKey,
        staleTime: 0,
        queryFn: () => {
          throw error;
        },
      })
    ).rejects.toBe(error);

    expect(queryClient.getQueryState(LIST_KEY)?.isInvalidated).toBe(true);
  });

  it('coalesces staggered denials for the same organization', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const queryClient = createKiloAppQueryClient();
      queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
      const listFn = vi.fn(() => Promise.resolve([{ organizationId: 'org-1' }]));
      const listObserver = new QueryObserver(queryClient, {
        queryKey: LIST_KEY,
        queryFn: listFn,
        retry: false,
        staleTime: Infinity,
      });
      const unsubscribe = listObserver.subscribe(() => undefined);
      await flushQueryUpdates();
      expect(listFn).not.toHaveBeenCalled();

      const denyProcedure = async (procedure: string, timestamp: number) => {
        await expect(
          queryClient.query({
            queryKey: [
              ['organizations', procedure],
              { type: 'query', input: { organizationId: 'org-1' } },
            ],
            staleTime: 0,
            queryFn: () => {
              throw forbidden();
            },
          })
        ).rejects.toBeInstanceOf(Error);
        await flushQueryUpdates();
        now.mockReturnValue(timestamp);
      };

      await denyProcedure('withMembers', 1_001_000);
      await denyProcedure('get', 1_002_000);
      await denyProcedure('members', 1_003_000);

      expect(listFn).toHaveBeenCalledTimes(1);
      unsubscribe();
    } finally {
      now.mockRestore();
    }
  });

  it('coalesces denials independently per organization', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    try {
      const queryClient = createKiloAppQueryClient();
      queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
      const listFn = vi.fn(() => Promise.resolve([{ organizationId: 'org-1' }]));
      const listObserver = new QueryObserver(queryClient, {
        queryKey: LIST_KEY,
        queryFn: listFn,
        retry: false,
        staleTime: Infinity,
      });
      const unsubscribe = listObserver.subscribe(() => undefined);
      await flushQueryUpdates();
      expect(listFn).not.toHaveBeenCalled();

      const denyOrg = async (organizationId: string) => {
        await expect(
          queryClient.query({
            queryKey: makeOrgKey(organizationId),
            staleTime: 0,
            queryFn: () => {
              throw forbidden();
            },
          })
        ).rejects.toBeInstanceOf(Error);
        await flushQueryUpdates();
      };

      await denyOrg('org-1');
      await denyOrg('org-2');

      expect(listFn).toHaveBeenCalledTimes(2);
      unsubscribe();
    } finally {
      now.mockRestore();
    }
  });

  it('refreshes again after the coalescing window expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
    try {
      const queryClient = createKiloAppQueryClient();
      queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
      const listFn = vi.fn(() => Promise.resolve([{ organizationId: 'org-1' }]));
      const listObserver = new QueryObserver(queryClient, {
        queryKey: LIST_KEY,
        queryFn: listFn,
        retry: false,
        staleTime: Infinity,
      });
      const unsubscribe = listObserver.subscribe(() => undefined);
      await flushQueryUpdates();
      expect(listFn).not.toHaveBeenCalled();

      const deny = async () => {
        await expect(
          queryClient.query({
            queryKey: makeOrgKey('org-1'),
            staleTime: 0,
            queryFn: () => {
              throw forbidden();
            },
          })
        ).rejects.toBeInstanceOf(Error);
        await flushQueryUpdates();
      };

      await deny();
      expect(listFn).toHaveBeenCalledTimes(1);

      now.mockReturnValue(3_010_001);
      await deny();
      expect(listFn).toHaveBeenCalledTimes(2);

      unsubscribe();
    } finally {
      now.mockRestore();
    }
  });

  it('isolates coalescing state per query client', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(4_000_000);
    try {
      const first = createKiloAppQueryClient();
      const second = createKiloAppQueryClient();
      first.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
      second.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);
      const firstList = vi.fn(() => Promise.resolve([{ organizationId: 'org-1' }]));
      const secondList = vi.fn(() => Promise.resolve([{ organizationId: 'org-1' }]));
      const firstObserver = new QueryObserver(first, {
        queryKey: LIST_KEY,
        queryFn: firstList,
        retry: false,
        staleTime: Infinity,
      });
      const secondObserver = new QueryObserver(second, {
        queryKey: LIST_KEY,
        queryFn: secondList,
        retry: false,
        staleTime: Infinity,
      });
      const unsubscribeFirst = firstObserver.subscribe(() => undefined);
      const unsubscribeSecond = secondObserver.subscribe(() => undefined);
      await flushQueryUpdates();
      expect(firstList).not.toHaveBeenCalled();
      expect(secondList).not.toHaveBeenCalled();

      const denyOrg = async (queryClient: QueryClient) => {
        await expect(
          queryClient.query({
            queryKey: makeOrgKey('org-1'),
            staleTime: 0,
            queryFn: () => {
              throw forbidden();
            },
          })
        ).rejects.toBeInstanceOf(Error);
        await flushQueryUpdates();
      };

      await denyOrg(first);
      expect(firstList).toHaveBeenCalledTimes(1);
      expect(secondList).not.toHaveBeenCalled();

      await denyOrg(second);
      expect(firstList).toHaveBeenCalledTimes(1);
      expect(secondList).toHaveBeenCalledTimes(1);
      unsubscribeFirst();
      unsubscribeSecond();
    } finally {
      now.mockRestore();
    }
  });

  it('does not refresh the list for a non-org FORBIDDEN', async () => {
    const queryClient = createKiloAppQueryClient();
    queryClient.setQueryData(LIST_KEY, [{ organizationId: 'org-1' }]);

    const error = forbidden();
    await expect(
      queryClient.query({
        queryKey: [['user', 'getMe'], { type: 'query' }],
        staleTime: 0,
        queryFn: () => {
          throw error;
        },
      })
    ).rejects.toBe(error);

    // No observer was attached to the list, no invalidation was scheduled: the
    // cached payload stays fresh and unmarked, so a later mount refetches
    // nothing.
    expect(queryClient.getQueryState(LIST_KEY)?.dataUpdatedAt).toBeGreaterThan(0);
    expect(queryClient.getQueryState(LIST_KEY)?.isInvalidated).toBe(false);
  });
});

const emptyResult = { sessions: [] };

describe('accepted active-session outcomes', () => {
  it('does not accept manual empty data, timestamps, or generic success as a server result', async () => {
    const client = makeClient();
    const absent = getActiveSessionsQueryMetadata(undefined);
    client.setQueryData(QUERY_KEY, emptyResult);
    const query = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    query?.setState({ status: 'success', dataUpdatedAt: Date.now() - 1 });
    expect(getActiveSessionsQueryMetadata(query)).toBe(absent);
    await client.query({ queryKey: QUERY_KEY, queryFn: () => emptyResult, staleTime: 0 });
    const accepted = getActiveSessionsQueryMetadata(query);
    expect(accepted.acceptedRevision).toBe(1);
    client.setQueryData(QUERY_KEY, emptyResult);
    expect(getActiveSessionsQueryMetadata(query)).toBe(accepted);
  });

  it.each([
    ['retryable', new Error('offline')],
    [
      'non-retryable',
      Object.assign(new Error('denied'), { shape: { data: { code: 'FORBIDDEN' } } }),
    ],
  ] as const)(
    'retains the original %s failure through manual writes, retry, and cancellation',
    async (kind, error) => {
      const client = makeClient();
      const observer = new QueryObserver(client, {
        queryKey: QUERY_KEY,
        enabled: false,
        retry: false,
        queryFn: () => {
          throw error;
        },
      });
      const unsubscribe = observer.subscribe(() => undefined);
      // An enabled observer keeps permission failures in the cache.
      observer.setOptions({ ...observer.options, enabled: true });
      await observer.refetch();
      const query = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
      const failed = getActiveSessionsQueryMetadata(query);
      expect(failed.terminalError).toEqual({ error, kind });
      expect(failed.terminalError?.error).toBe(error);
      expect(failed.acceptedRevision).toBe(0);
      client.setQueryData(QUERY_KEY, { sessions: [{ id: 'live', title: 'socket' }] });
      const recovery = deferred<typeof emptyResult>();
      const retry = client.query({
        queryKey: QUERY_KEY,
        staleTime: 0,
        queryFn: async () => {
          const result = await recovery.promise;
          return result;
        },
      });
      expect(getActiveSessionsQueryMetadata(query)).toBe(failed);
      await client.cancelQueries({ queryKey: QUERY_KEY, exact: true });
      await retry;
      expect(getActiveSessionsQueryMetadata(query)).toBe(failed);
      recovery.resolve(emptyResult);
      await client.query({ queryKey: QUERY_KEY, staleTime: 0, queryFn: () => emptyResult });
      expect(getActiveSessionsQueryMetadata(query)).toEqual({
        acceptedRevision: 1,
        acceptedSessionIds: new Set(),
        terminalError: null,
      });
      unsubscribe();
    }
  );

  it('ignores retry attempts and a terminal cancellation error', async () => {
    const client = makeClient();
    const result = deferred<typeof emptyResult>();
    let attempts = 0;
    const pending = client.query({
      queryKey: QUERY_KEY,
      retry: 1,
      retryDelay: 0,
      queryFn: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('retry attempt');
        }
        const accepted = await result.promise;
        return accepted;
      },
    });
    const query = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    await vi.waitFor(() => {
      expect(attempts).toBe(2);
    });
    expect(getActiveSessionsQueryMetadata(query)).toBe(getActiveSessionsQueryMetadata(undefined));
    result.reject(new CancelledError());
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
    expect(getActiveSessionsQueryMetadata(query).terminalError).toBeNull();
  });

  it.each(['remove', 'clear'] as const)(
    'preserves provenance across remounts but resets it after %s',
    async removal => {
      const client = makeClient();
      await client.query({ queryKey: QUERY_KEY, queryFn: () => emptyResult });
      const query = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
      const accepted = getActiveSessionsQueryMetadata(query);
      const observer = new QueryObserver(client, { queryKey: QUERY_KEY, staleTime: Infinity });
      observer.subscribe(() => undefined)();
      const unsubscribe = observer.subscribe(() => undefined);
      expect(getActiveSessionsQueryMetadata(query)).toBe(accepted);
      unsubscribe();
      const published: number[] = [];
      subscribeActiveSessionsQueryMetadata(query, () => {
        published.push(getActiveSessionsQueryMetadata(query).acceptedRevision);
      });
      if (removal === 'clear') {
        client.clear();
      } else {
        client.removeQueries({ queryKey: QUERY_KEY, exact: true });
      }
      expect(published).toEqual([0]);
      expect(getActiveSessionsQueryMetadata(query)).toBe(getActiveSessionsQueryMetadata(undefined));
      client.setQueryData(QUERY_KEY, emptyResult);
      const recreated = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
      expect(recreated).not.toBe(query);
      expect(getActiveSessionsQueryMetadata(recreated).acceptedRevision).toBe(0);
      await client.query({ queryKey: QUERY_KEY, staleTime: 0, queryFn: () => emptyResult });
      expect(getActiveSessionsQueryMetadata(recreated).acceptedRevision).toBe(1);
      expect(published).toEqual([0]);
    }
  );

  it.each([
    ['an accepted empty result', () => emptyResult],
    [
      'a terminal failure',
      () => {
        throw Object.assign(new Error('gone'), { shape: { data: { code: 'NOT_FOUND' } } });
      },
    ],
  ] as const)('drops the provenance of %s when the query is reset', async (_outcome, queryFn) => {
    const client = makeClient();
    try {
      await client.query({ queryKey: QUERY_KEY, queryFn });
    } catch {
      // The failure case settles as the query's error; the metadata records it.
    }
    const query = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    expect(hasActiveSessionsServerOutcome(client, QUERY_KEY)).toBe(true);
    const published: number[] = [];
    subscribeActiveSessionsQueryMetadata(query, () => {
      published.push(getActiveSessionsQueryMetadata(query).acceptedRevision);
    });

    await client.resetQueries({ queryKey: QUERY_KEY, exact: true });

    // The reset keeps the same query object: it now holds no server answer.
    expect(client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true })).toBe(query);
    expect(getActiveSessionsQueryMetadata(query)).toBe(getActiveSessionsQueryMetadata(undefined));
    expect(hasActiveSessionsServerOutcome(client, QUERY_KEY)).toBe(false);
    expect(published).toEqual([0]);
  });

  it.each([
    { otherKey: [['activeSessions', 'list', 'detail'], { type: 'query' }] },
    { otherKey: [['activeSessions', 'list'], { type: 'infinite' }] },
    { otherKey: [['cliSessionsV2', 'list'], { type: 'query' }] },
    { otherKey: [['activeSessions', 'list'], { type: 'query' }, 'extra'] },
    { otherKey: ['activeSessions', 'list'] },
  ])('isolates clients and subscriptions and excludes $otherKey', async ({ otherKey }) => {
    const client = makeClient();
    const otherClient = makeClient();
    client.setQueryData(QUERY_KEY, emptyResult);
    otherClient.setQueryData(QUERY_KEY, emptyResult);
    const query = client.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    const otherQuery = otherClient.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    const published: number[] = [];
    const otherPublished: number[] = [];
    subscribeActiveSessionsQueryMetadata(query, () => {
      published.push(getActiveSessionsQueryMetadata(query).acceptedRevision);
    });
    subscribeActiveSessionsQueryMetadata(otherQuery, () => {
      otherPublished.push(getActiveSessionsQueryMetadata(otherQuery).acceptedRevision);
    });
    await client.query({ queryKey: otherKey, queryFn: () => emptyResult });
    expect(
      getActiveSessionsQueryMetadata(client.getQueryCache().find({ queryKey: otherKey }))
        .acceptedRevision
    ).toBe(0);
    expect(published).toEqual([]);
    await client.query({ queryKey: QUERY_KEY, staleTime: 0, queryFn: () => emptyResult });
    expect(published).toEqual([1]);
    client.setQueryData(QUERY_KEY, emptyResult);
    expect(published).toEqual([1]);
    await client.query({ queryKey: QUERY_KEY, staleTime: 0, queryFn: () => emptyResult });
    expect(published).toEqual([1, 2]);
    expect(otherPublished).toEqual([]);
    expect(getActiveSessionsQueryMetadata(otherQuery).acceptedRevision).toBe(0);
  });

  it('does not inspect the query key for cache events that cannot change provenance', () => {
    const client = makeClient();
    const path = ['activeSessions', 'list'];
    const key = [path, { type: 'query' }];
    const query = client.getQueryCache().build(client, { queryKey: key });
    let reads = 0;
    const countingPath = new Proxy(path, {
      get(target, property, receiver) {
        reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const countingKey = new Proxy([countingPath, { type: 'query' }], {
      get(target, property, receiver) {
        // The available-models catalog observer reads only the path segment
        // (`queryKey[0]`) of every event; count accesses beyond that shape.
        if (property !== '0') {
          reads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    Object.defineProperty(query, 'queryKey', { value: countingKey, configurable: true });
    reads = 0;
    client.setQueryData(key, emptyResult);
    query.setState({});
    expect(reads).toBe(0);
  });
});

describe('app error reporting', () => {
  afterEach(() => {
    setTelemetrySink(null);
  });

  it('reports a generic query error once and skips a tRPC-shaped query error', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const queryClient = createKiloAppQueryClient();

    const generic = new Error('generic query failure');
    await expect(
      queryClient.query({
        queryKey: ['session', 'generic'],
        queryFn: () => {
          throw generic;
        },
        retry: false,
      })
    ).rejects.toBe(generic);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      error: generic,
      tags: { 'error.subsystem': 'app', 'error.source': 'query' },
    });
    expect(events[0]?.extra).toEqual({ queryKey: JSON.stringify(['session', 'generic']) });

    const trpcError = Object.assign(new Error('trpc query failure'), {
      data: { code: 'INTERNAL_SERVER_ERROR' },
    });
    await expect(
      queryClient.query({
        queryKey: ['session', 'trpc'],
        queryFn: () => {
          throw trpcError;
        },
        retry: false,
      })
    ).rejects.toBe(trpcError);

    // The tRPC error is already reported by the network layer: no second event.
    expect(events).toHaveLength(1);
  });

  it('reports a generic mutation error once', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const queryClient = createKiloAppQueryClient();

    const error = new Error('generic mutation failure');
    const mutation = queryClient.getMutationCache().build(queryClient, {
      mutationFn: async () => {
        await Promise.resolve();
        throw error;
      },
    });

    await expect(mutation.execute(undefined)).rejects.toBe(error);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      error,
      tags: { 'error.subsystem': 'app', 'error.source': 'mutation' },
    });
  });
});

describe('default query stale time', () => {
  // Deliberately one microtask deep so a refetch is observable, mirroring the
  // shared makeQueryFn helper.
  const makeResolvingQueryFn = () =>
    vi.fn(async () => {
      const result = await Promise.resolve({ ok: true });
      return result;
    });

  it('serves a fresh query from cache on remount without calling the query function again', async () => {
    const client = createKiloAppQueryClient();
    const queryKey = ['session', 'stale-time-default'];
    const queryFn = makeResolvingQueryFn();

    const first = new QueryObserver(client, { queryKey, queryFn });
    const unsubscribeFirst = first.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(first.getCurrentResult().data).toEqual({ ok: true });
    });
    expect(queryFn).toHaveBeenCalledTimes(1);
    unsubscribeFirst();

    const second = new QueryObserver(client, { queryKey, queryFn });
    const unsubscribeSecond = second.subscribe(() => undefined);
    await flushQueryUpdates();
    // The cached payload is still fresh, so remounting must not refetch it.
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(second.getCurrentResult().data).toEqual({ ok: true });
    unsubscribeSecond();
  });

  it('still refetches on remount when the query overrides staleTime with 0', async () => {
    const client = createKiloAppQueryClient();
    const queryKey = ['session', 'stale-time-zero'];
    const queryFn = makeResolvingQueryFn();

    const first = new QueryObserver(client, { queryKey, queryFn, staleTime: 0 });
    const unsubscribeFirst = first.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(first.getCurrentResult().data).toEqual({ ok: true });
    });
    expect(queryFn).toHaveBeenCalledTimes(1);
    unsubscribeFirst();

    const second = new QueryObserver(client, { queryKey, queryFn, staleTime: 0 });
    const unsubscribeSecond = second.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(2);
    });
    unsubscribeSecond();
  });

  it('still refetches a fresh query when it is invalidated', async () => {
    const client = createKiloAppQueryClient();
    const queryKey = ['session', 'stale-time-invalidate'];
    const queryFn = makeResolvingQueryFn();

    const observer = new QueryObserver(client, { queryKey, queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ ok: true });
    });
    expect(queryFn).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({ queryKey });
    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(2);
    });
    unsubscribe();
  });
});
