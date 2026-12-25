/* eslint-disable max-lines -- cohesive unit suite for the read-cache allowlist, budget, fences, takeover, mismatch, and cleanup contract */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
import {
  type DehydratedState,
  hashKey,
  type Query,
  QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import {
  type PersistedClient,
  persistQueryClientSave,
  persistQueryClientSubscribe,
} from '@tanstack/react-query-persist-client';
import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import { utf8ByteLength } from '@/lib/utf8-utils';

// The read cache calls the encrypted-kv module directly; the mock below is an
// in-memory per-scope store with the real map semantics, and it also keeps the
// native SQLCipher chain out of this node suite.
const kvMock = vi.hoisted(() => {
  const scopes = new Map<string, Map<string, string>>();
  return {
    scopes,
    getItem: vi.fn<(scope: string, k: string) => Promise<string | null>>(
      async (scope, k) => scopes.get(scope)?.get(k) ?? null
    ),
    getItems: vi.fn(async (scope: string, keys: string[]) => {
      const found = new Map<string, string>();
      const bucket = scopes.get(scope);
      if (bucket) {
        for (const key of new Set(keys)) {
          const value = bucket.get(key);
          if (value !== undefined) {
            found.set(key, value);
          }
        }
      }
      return found;
    }),
    setItem: vi.fn(async (scope: string, k: string, v: string) => {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map<string, string>();
        scopes.set(scope, bucket);
      }
      bucket.set(k, v);
    }),
    setItems: vi.fn(async (scope: string, items: { k: string; value: string }[]) => {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map<string, string>();
        scopes.set(scope, bucket);
      }
      for (const item of items) {
        bucket.set(item.k, item.value);
      }
    }),
    removeItem: vi.fn(async (scope: string, k: string) => {
      scopes.get(scope)?.delete(k);
    }),
    removeItems: vi.fn(async (scope: string, keys: string[]) => {
      const bucket = scopes.get(scope);
      if (bucket) {
        for (const key of new Set(keys)) {
          bucket.delete(key);
        }
      }
    }),
    listEntries: vi.fn(async (scope: string) => {
      const bucket = scopes.get(scope);
      return bucket ? [...bucket.keys()].map(k => ({ k, updatedAt: 0 })) : [];
    }),
    clearScope: vi.fn(async (scope: string) => {
      scopes.delete(scope);
    }),
    clearScopePrefix: vi.fn(async (prefix: string) => {
      for (const scope of scopes.keys()) {
        if (scope.startsWith(prefix)) {
          scopes.delete(scope);
        }
      }
    }),
  };
});

vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: kvMock.getItem,
  getItems: kvMock.getItems,
  setItem: kvMock.setItem,
  setItems: kvMock.setItems,
  removeItem: kvMock.removeItem,
  removeItems: kvMock.removeItems,
  listEntries: kvMock.listEntries,
  clearScope: kvMock.clearScope,
  clearScopePrefix: kvMock.clearScopePrefix,
}));

const store = new Map<string, string>();

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
  }),
}));

/* eslint-disable import/first */
import {
  clearCacheScopeForAccount,
  clearCacheScopeForSignOut,
  COLD_START_HINT_TIMEOUT_MS,
  createReadCachePersister,
  isReadCacheAllowedKey,
  READ_CACHE_MAX_AGE_MS,
  READ_CACHE_MAX_BYTES,
  readCachedUserId,
  readCacheScope,
  recordActiveReadCacheUser,
  resetReadCacheForTests,
  restorePersistedCacheOnColdStart,
  SCHEMA_VERSION,
  shouldPersistReadCacheQuery,
  takeOverColdStartHint,
  takeOverColdStartRestore,
} from './read-cache';
import { GET_ME_QUERY_KEY, makePersistedClient } from './test-fixtures';
/* eslint-enable import/first */

// The flat application key that must be denied without throwing.
const FLAT_APPLICATION_KEY: readonly unknown[] = ['org-default-model', 'model-1'];

/** The shared encrypted-kv mock, with an empty store for one test. */
function createFakeKv(): { kv: typeof kvMock; scopes: Map<string, Map<string, string>> } {
  kvMock.scopes.clear();
  return { kv: kvMock, scopes: kvMock.scopes };
}

function queryLike(state: Partial<Query['state']>, queryKey: unknown): Query {
  return { state, queryKey } as unknown as Query;
}

function makeAuthoritativeQueryClient(userId: string): QueryClient {
  const queryClient = new QueryClient();
  queryClient.setQueryData(GET_ME_QUERY_KEY, { id: userId });
  return queryClient;
}

/** One dehydrated query in a persisted blob fixture. */
type PersistedEntry = DehydratedState['queries'][number];

/** A successful dehydrated query state for a persisted blob fixture. */
function successState(data: unknown) {
  return {
    data,
    dataUpdateCount: 0,
    dataUpdatedAt: Date.now(),
    error: null,
    errorUpdateCount: 0,
    errorUpdatedAt: 0,
    fetchFailureCount: 0,
    fetchFailureReason: null,
    fetchMeta: null,
    isInvalidated: false,
    status: 'success' as const,
    fetchStatus: 'idle' as const,
  };
}

function persistedEntry(queryKey: QueryKey, data: unknown): PersistedEntry {
  return {
    queryHash: hashKey(queryKey),
    queryKey,
    dehydratedAt: Date.now(),
    state: successState(data),
  };
}

/** A stored blob, serialized the way the persister writes it. */
function storedBlob(queries: readonly PersistedEntry[]): string {
  return JSON.stringify({
    timestamp: Date.now(),
    buster: '',
    clientState: { mutations: [], queries },
  });
}

const READ_CACHE_META_KEY = 'read-cache:meta';
// Mirrors the persister's default throttle window.
const READ_CACHE_SAVE_THROTTLE_MS = 1000;

function queryRowKey(queryKey: QueryKey): string {
  return `read-cache:q:${hashKey(queryKey)}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  resetReadCacheForTests();
});

describe('scope derivation', () => {
  it('derives one scope per user per schema version', () => {
    expect(readCacheScope('u1')).toBe(`cache:u1:${SCHEMA_VERSION}`);
    expect(readCacheScope('u2')).not.toBe(readCacheScope('u1'));
  });
});

describe('allowlist filter', () => {
  it('persists bounded briefing lists and viewed details, but not paid estimates or cursor variants', () => {
    expect(
      isReadCacheAllowedKey([
        ['agentBriefing', 'list'],
        {
          type: 'query',
          input: { currentOnly: true, limit: 100 },
        },
      ])
    ).toBe(true);
    expect(
      isReadCacheAllowedKey([
        ['agentBriefing', 'get'],
        {
          type: 'query',
          input: { reportId: 'report-1' },
        },
      ])
    ).toBe(true);
    // A key that names an organization is not cached in any scope: those rows
    // come from the server, so the key denies the scope itself.
    expect(
      isReadCacheAllowedKey([
        ['agentBriefing', 'list'],
        {
          type: 'query',
          input: { scope: 'organization', organizationId: 'org-1', currentOnly: true, limit: 30 },
        },
      ])
    ).toBe(false);
    // The personal caller passes `organizationId` as an own undefined key, which
    // the strict input object must still accept.
    expect(
      isReadCacheAllowedKey([
        ['agentBriefing', 'list'],
        {
          type: 'query',
          input: { scope: 'personal', organizationId: undefined, currentOnly: true, limit: 30 },
        },
      ])
    ).toBe(true);
    expect(
      isReadCacheAllowedKey([
        ['agentBriefing', 'list'],
        {
          type: 'query',
          input: { currentOnly: false, limit: 30, cursor: 'next-page' },
        },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['agentBriefing', 'estimateSummary'],
        {
          type: 'query',
          input: {},
        },
      ])
    ).toBe(false);
  });

  it('allows the default no-input procedures', () => {
    expect(isReadCacheAllowedKey([['user', 'getMe'], { type: 'query' }])).toBe(true);
    expect(isReadCacheAllowedKey([['organizations', 'list'], { type: 'query' }])).toBe(true);
    expect(
      isReadCacheAllowedKey([['cliSessionsV2', 'recentRepositories'], { type: 'query' }])
    ).toBe(true);
  });

  it('denies a no-input cliSessionsV2.list key: the default always carries input', () => {
    // The real list key always carries the default input object from
    // `buildAgentSessionListInput`, so a bare `{ type: 'query' }` shape is not
    // the approved snapshot shape.
    expect(isReadCacheAllowedKey([['cliSessionsV2', 'list'], { type: 'query' }])).toBe(false);
  });

  it('allows the default personal-context list input with an omitted organization', () => {
    // A caller that omits the organization option still builds the personal
    // default: `organizationId` is then `undefined`, which is not an
    // organization-scoped variant.
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        {
          type: 'query',
          input: {
            limit: 30,
            orderBy: 'updated_at',
            includeChildren: false,
            createdOnPlatform: undefined,
            gitUrl: undefined,
            organizationId: undefined,
          },
        },
      ])
    ).toBe(true);
  });

  it('allows the serialized form of the default list input', () => {
    // A restored key has been through serialization, which drops the fields the
    // default builder left `undefined`.
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        {
          type: 'infinite',
          input: { limit: 30, orderBy: 'updated_at', includeChildren: false, organizationId: null },
        },
      ])
    ).toBe(true);
  });

  it('denies partial, empty, and cursor-bearing list inputs', () => {
    // A partial input is not the default shape the app builds: an empty
    // input, a bare cursor, or an unrelated field all diverge from it.
    expect(isReadCacheAllowedKey([['cliSessionsV2', 'list'], { type: 'query', input: {} }])).toBe(
      false
    );
    expect(
      isReadCacheAllowedKey([['cliSessionsV2', 'list'], { type: 'query', input: { cursor: null } }])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([['cliSessionsV2', 'list'], { type: 'query', input: { pageSize: 20 } }])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([['cliSessionsV2', 'list'], { type: 'query', input: { limit: 30 } }])
    ).toBe(false);
  });

  it('allows the default personal-context recentRepositories variant', () => {
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'recentRepositories'],
        { type: 'query', input: { organizationId: null } },
      ])
    ).toBe(true);
  });

  it('allows the real infinite cliSessionsV2.list first-page key the app builds', () => {
    // `useStoredSessions` builds exactly this key via
    // `trpc.cliSessionsV2.list.infiniteQueryOptions(buildAgentSessionListInput(...))`:
    // the library stores the input without a cursor and marks the meta segment
    // `type: 'infinite'`.
    const realFirstPageKey: readonly unknown[] = [
      ['cliSessionsV2', 'list'],
      {
        input: {
          limit: 30,
          orderBy: 'updated_at',
          includeChildren: false,
          createdOnPlatform: undefined,
          gitUrl: undefined,
          organizationId: null,
        },
        type: 'infinite',
      },
    ];
    expect(isReadCacheAllowedKey(realFirstPageKey)).toBe(true);
  });

  it('allows the real recentRepositories key the app builds', () => {
    // `useRecentAgentRepositories` always passes `updatedSince`; only the
    // personal-context variant (no organizationId) persists.
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'recentRepositories'],
        {
          type: 'query',
          input: { organizationId: null, updatedSince: '2026-07-07T00:00:00.000Z' },
        },
      ])
    ).toBe(true);
  });

  it('denies organization, repo, platform, sort, extra-field, and cursor list variants', () => {
    const defaultInput = {
      limit: 30,
      orderBy: 'updated_at',
      includeChildren: false,
      createdOnPlatform: undefined,
      gitUrl: undefined,
      organizationId: null,
    };
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, organizationId: 'org-1' } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, gitUrl: 'https://github.com/foo/bar' } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, createdOnPlatform: 'cli' } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, orderBy: 'created_at' } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, version: 2 } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, fetchReviewDecision: true } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, cursor: 'abc' } },
      ])
    ).toBe(false);
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'list'],
        { type: 'query', input: { ...defaultInput, cursor: 20 } },
      ])
    ).toBe(false);
  });

  it('denies organization-scoped recentRepositories variants', () => {
    expect(
      isReadCacheAllowedKey([
        ['cliSessionsV2', 'recentRepositories'],
        { type: 'query', input: { organizationId: 'org-1' } },
      ])
    ).toBe(false);
  });

  it('denies getMe with any input', () => {
    expect(
      isReadCacheAllowedKey([['user', 'getMe'], { type: 'query', input: { fields: ['id'] } }])
    ).toBe(false);
  });

  it('denies unknown, flat, and malformed shapes without throwing', () => {
    expect(isReadCacheAllowedKey([['unknown', 'procedure'], { type: 'query' }])).toBe(false);
    // Every sensitive path is off the allowlist, so it is denied for that
    // reason alone: transcripts, patches, diffs, tokens and secrets.
    expect(
      isReadCacheAllowedKey([['cliSessionsV2', 'getSessionMessagesPage'], { type: 'query' }])
    ).toBe(false);
    expect(isReadCacheAllowedKey([['git', 'getPatch'], { type: 'query' }])).toBe(false);
    expect(isReadCacheAllowedKey([['auth', 'getToken'], { type: 'query' }])).toBe(false);
    expect(isReadCacheAllowedKey(FLAT_APPLICATION_KEY)).toBe(false);
    expect(isReadCacheAllowedKey('flat-key')).toBe(false);
    expect(isReadCacheAllowedKey(null)).toBe(false);
    expect(isReadCacheAllowedKey(undefined)).toBe(false);
    expect(isReadCacheAllowedKey({})).toBe(false);
    expect(isReadCacheAllowedKey([])).toBe(false);
    expect(isReadCacheAllowedKey([['user', 'getMe']])).toBe(false);
    expect(isReadCacheAllowedKey([[], { type: 'query' }])).toBe(false);
  });
});

describe('dehydration filter', () => {
  const briefingReport = (organizationId: string | null) => ({ context: { organizationId } });
  const personalReport = briefingReport(null);
  const organizationReport = briefingReport('org-1');
  const briefingListKey: readonly unknown[] = [
    ['agentBriefing', 'list'],
    { type: 'query', input: { scope: 'all', currentOnly: true, limit: 30 } },
  ];
  const briefingHistoryKey: readonly unknown[] = [
    ['agentBriefing', 'list'],
    { type: 'infinite', input: { scope: 'all', currentOnly: false, limit: 30 } },
  ];
  const briefingOrganizationListKey: readonly unknown[] = [
    ['agentBriefing', 'list'],
    {
      type: 'query',
      input: { scope: 'organization', organizationId: 'org-1', currentOnly: true, limit: 30 },
    },
  ];
  const briefingReportKey: readonly unknown[] = [
    ['agentBriefing', 'get'],
    { type: 'query', input: { reportId: 'report-1' } },
  ];
  const briefingPreferencesKey: readonly unknown[] = [
    ['agentBriefing', 'preferences'],
    { type: 'query', input: { timezone: 'UTC' } },
  ];

  it('persists only successful queries on allowlisted shapes', () => {
    expect(shouldPersistReadCacheQuery(queryLike({ status: 'success' }, GET_ME_QUERY_KEY))).toBe(
      true
    );
    expect(shouldPersistReadCacheQuery(queryLike({ status: 'pending' }, GET_ME_QUERY_KEY))).toBe(
      false
    );
    expect(shouldPersistReadCacheQuery(queryLike({ status: 'error' }, GET_ME_QUERY_KEY))).toBe(
      false
    );
    expect(
      shouldPersistReadCacheQuery(queryLike({ status: 'success' }, FLAT_APPLICATION_KEY))
    ).toBe(false);
  });

  it('persists only the first page of an allowlisted infinite query', () => {
    const infiniteListKey: readonly unknown[] = [
      ['cliSessionsV2', 'list'],
      {
        input: {
          limit: 30,
          orderBy: 'updated_at',
          includeChildren: false,
          createdOnPlatform: undefined,
          gitUrl: undefined,
          organizationId: null,
        },
        type: 'infinite',
      },
    ];
    // First page only: the one-page snapshot may persist.
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          { status: 'success', data: { pages: [{ cliSessions: [] }], pageParams: [undefined] } },
          infiniteListKey
        )
      )
    ).toBe(true);
    // A later loaded page shares the same key (the tRPC adapter strips the
    // cursor from infinite-query keys), so the loaded page count must deny
    // the multi-page snapshot.
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          {
            status: 'success',
            data: {
              pages: [{ cliSessions: [] }, { cliSessions: [] }],
              pageParams: [undefined, 'cursor-1'],
            },
          },
          infiniteListKey
        )
      )
    ).toBe(false);
  });

  it('persists a briefing list only when every report names no organization', () => {
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          { status: 'success', data: { reports: [personalReport], nextCursor: null } },
          briefingListKey
        )
      )
    ).toBe(true);
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          {
            status: 'success',
            data: { reports: [personalReport, organizationReport], nextCursor: null },
          },
          briefingListKey
        )
      )
    ).toBe(false);
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          {
            status: 'success',
            data: {
              pages: [{ reports: [personalReport], nextCursor: null }],
              pageParams: [undefined],
            },
          },
          briefingHistoryKey
        )
      )
    ).toBe(true);
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          {
            status: 'success',
            data: {
              pages: [{ reports: [organizationReport], nextCursor: null }],
              pageParams: [undefined],
            },
          },
          briefingHistoryKey
        )
      )
    ).toBe(false);
    // An empty organization page names no organization in its content, so the
    // key must deny it: nothing else in the snapshot can.
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          { status: 'success', data: { reports: [], nextCursor: null } },
          briefingOrganizationListKey
        )
      )
    ).toBe(false);
  });

  it('persists a briefing report and its preferences only in personal context', () => {
    expect(
      shouldPersistReadCacheQuery(
        queryLike({ status: 'success', data: personalReport }, briefingReportKey)
      )
    ).toBe(true);
    expect(
      shouldPersistReadCacheQuery(
        queryLike({ status: 'success', data: organizationReport }, briefingReportKey)
      )
    ).toBe(false);
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          { status: 'success', data: { contexts: [personalReport] } },
          briefingPreferencesKey
        )
      )
    ).toBe(true);
    expect(
      shouldPersistReadCacheQuery(
        queryLike(
          { status: 'success', data: { contexts: [personalReport, organizationReport] } },
          briefingPreferencesKey
        )
      )
    ).toBe(false);
  });

  it('persists no briefing payload whose shape does not name its own context', () => {
    // A shape the filter cannot read is not restored: the server answer decides
    // what a briefing surface paints.
    expect(
      shouldPersistReadCacheQuery(queryLike({ status: 'success', data: {} }, briefingListKey))
    ).toBe(false);
    expect(
      shouldPersistReadCacheQuery(queryLike({ status: 'success', data: {} }, briefingReportKey))
    ).toBe(false);
    expect(
      shouldPersistReadCacheQuery(
        queryLike({ status: 'success', data: {} }, briefingPreferencesKey)
      )
    ).toBe(false);
  });
});

describe('readCachedUserId', () => {
  it('reads the authoritative user id from the cached getMe result', () => {
    expect(readCachedUserId(makeAuthoritativeQueryClient('u1'))).toBe('u1');
  });

  it('returns null when getMe is absent or carries no non-empty string id', () => {
    expect(readCachedUserId(new QueryClient())).toBeNull();
    const noId = new QueryClient();
    noId.setQueryData(GET_ME_QUERY_KEY, { email: 'a@b.c' });
    expect(readCachedUserId(noId)).toBeNull();
    const emptyId = new QueryClient();
    emptyId.setQueryData(GET_ME_QUERY_KEY, { id: '' });
    expect(readCachedUserId(emptyId)).toBeNull();
  });
});

describe('publication budget', () => {
  it('writes per-query rows plus metadata within the 2 MB budget', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const client = makePersistedClient({ id: 'u1' });

    await persister.persistClient(client);

    expect(kv.setItems).toHaveBeenCalledTimes(1);
    const [scope, items] = vi.mocked(kv.setItems).mock.calls[0] ?? [];
    expect(scope).toBe(readCacheScope('u1'));
    expect(items).toHaveLength(2);
    const metaItem = items?.find(item => item.k === READ_CACHE_META_KEY);
    const queryItem = items?.find(item => item.k === queryRowKey(GET_ME_QUERY_KEY));
    expect(metaItem).toBeDefined();
    expect(queryItem).toBeDefined();
    expect(JSON.parse(metaItem?.value ?? '{}')).toEqual({
      timestamp: client.timestamp,
      buster: '',
      queryHashes: [hashKey(GET_ME_QUERY_KEY)],
    });
    expect(JSON.parse(queryItem?.value ?? '{}')).toMatchObject({
      queryHash: hashKey(GET_ME_QUERY_KEY),
      queryKey: GET_ME_QUERY_KEY,
    });
    expect(kv.removeItems).not.toHaveBeenCalled();
    expect(scopes.get(readCacheScope('u1'))?.has('read-cache')).toBe(false);
  });

  it('drops a cache over 2 MB and removes every read-cache row for the scope', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    scopes.set(
      readCacheScope('u1'),
      new Map([
        ['read-cache', 'stale-blob'],
        [READ_CACHE_META_KEY, 'stale-meta'],
        [queryRowKey(GET_ME_QUERY_KEY), 'stale-query'],
        ['pending-send:keep', 'sibling'],
      ])
    );
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    const oversized = makePersistedClient({ payload: 'x'.repeat(READ_CACHE_MAX_BYTES) });
    await persister.persistClient(oversized);

    // Never written partially: every read-cache row for the scope is removed,
    // while a sibling key family in the same scope stays intact.
    expect(kv.setItems).not.toHaveBeenCalled();
    expect(kv.removeItems).toHaveBeenCalledWith(
      readCacheScope('u1'),
      expect.arrayContaining(['read-cache', READ_CACHE_META_KEY, queryRowKey(GET_ME_QUERY_KEY)])
    );
    expect(scopes.get(readCacheScope('u1'))?.has('read-cache')).toBe(false);
    expect(scopes.get(readCacheScope('u1'))?.has(READ_CACHE_META_KEY)).toBe(false);
    expect(scopes.get(readCacheScope('u1'))?.has(queryRowKey(GET_ME_QUERY_KEY))).toBe(false);
    expect(scopes.get(readCacheScope('u1'))?.get('pending-send:keep')).toBe('sibling');
  });

  it('applies the 2 MB budget to UTF-8 bytes across metadata and query rows', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const base = makePersistedClient({ payload: '' });
    const baseQuery = base.clientState.queries[0];
    if (!baseQuery) {
      throw new Error('fixture query missing');
    }
    const metaJson = JSON.stringify({
      timestamp: base.timestamp,
      buster: base.buster,
      queryHashes: [baseQuery.queryHash],
    });
    const metaBytes = utf8ByteLength(metaJson);
    const baseRowJson = JSON.stringify(baseQuery);
    const baseRowBytes = utf8ByteLength(baseRowJson);
    const remaining = READ_CACHE_MAX_BYTES - metaBytes - baseRowBytes;
    const filler = 'é'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2);
    const exact = makePersistedClient({ payload: filler });
    const exactQuery = exact.clientState.queries[0];
    if (!exactQuery) {
      throw new Error('fixture query missing');
    }
    exact.timestamp = base.timestamp;
    exactQuery.dehydratedAt = baseQuery.dehydratedAt;
    exactQuery.state = { ...baseQuery.state, data: { payload: filler } };
    const exactMetaJson = JSON.stringify({
      timestamp: exact.timestamp,
      buster: exact.buster,
      queryHashes: [exactQuery.queryHash],
    });
    const totalBytes = utf8ByteLength(exactMetaJson) + utf8ByteLength(JSON.stringify(exactQuery));
    expect(totalBytes).toBe(READ_CACHE_MAX_BYTES);

    await createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    }).persistClient(exact);
    expect(kv.setItems).toHaveBeenCalledTimes(1);
    expect(scopes.get(readCacheScope('u1'))?.has(READ_CACHE_META_KEY)).toBe(true);
    expect(scopes.get(readCacheScope('u1'))?.has(queryRowKey(GET_ME_QUERY_KEY))).toBe(true);

    vi.mocked(kv.setItems).mockClear();
    vi.mocked(kv.removeItems).mockClear();
    const oversized = makePersistedClient({ payload: `${filler}a` });
    await createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    }).persistClient(oversized);
    expect(kv.setItems).not.toHaveBeenCalled();
    expect(kv.removeItems).toHaveBeenCalled();
    const remainingKeys = scopes.get(readCacheScope('u1'));
    expect(remainingKeys?.has(READ_CACHE_META_KEY)).toBe(false);
    expect(remainingKeys?.has(queryRowKey(GET_ME_QUERY_KEY))).toBe(false);
  });

  it('restores from the scope even when the publication fence would block a write', async () => {
    const { scopes } = createFakeKv();
    const queryClient = new QueryClient();
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    bumpAuthEpoch();

    const restored = await persister.restoreClient();
    expect(restored?.clientState.queries[0]?.state.data).toEqual({ id: 'u1' });
  });
});

describe('bounded serialization', () => {
  it('serializes and writes once per throttle window, not per cache change', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const queryClient = makeAuthoritativeQueryClient('u1');
      // Each burst entry carries this payload, so serializing its query row
      // reaches `toJSON`. That observes the per-change work the un-throttled
      // path must not do; only a throttled save reaches the storage.
      let querySerializations = 0;
      const burst: PersistedClient[] = Array.from({ length: 5 }, () =>
        makePersistedClient({
          id: 'u1',
          toJSON: () => {
            querySerializations += 1;
            return { id: 'u1' };
          },
        })
      );
      const persister = createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      });

      // Five query-cache changes inside one throttle window. The leading save
      // serializes exactly once synchronously for the whole burst.
      const inFlight = burst.map(client => Promise.resolve(persister.persistClient(client)));
      expect(querySerializations).toBe(1);

      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all(inFlight);

      // The coalesced trailing save serializes at most once more, so the count
      // is bounded by the throttle window, never by the number of changes.
      expect(querySerializations).toBeLessThanOrEqual(2);
      expect(kv.setItems).toHaveBeenCalledTimes(2);
      const storedQuery = scopes.get(readCacheScope('u1'))?.get(queryRowKey(GET_ME_QUERY_KEY));
      expect(JSON.parse(storedQuery ?? '{}')).toMatchObject({ queryKey: GET_ME_QUERY_KEY });
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes overlapping saves and commits the newest snapshot last', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const queryClient = makeAuthoritativeQueryClient('u1');
      const first = makePersistedClient({ id: 'u1', version: 'first' });
      const firstQuery = first.clientState.queries[0];
      if (!firstQuery) {
        throw new Error('fixture query missing');
      }
      const second: PersistedClient = {
        ...first,
        timestamp: first.timestamp + 1,
        clientState: {
          mutations: [],
          queries: [
            {
              ...firstQuery,
              dehydratedAt: firstQuery.dehydratedAt + 1,
              state: { ...firstQuery.state, data: { id: 'u1', version: 'second' } },
            },
          ],
        },
      };
      const firstWrite = Promise.withResolvers<undefined>();
      vi.mocked(kv.setItems).mockImplementationOnce(async (scope, items) => {
        await firstWrite.promise;
        let bucket = scopes.get(scope);
        if (!bucket) {
          bucket = new Map();
          scopes.set(scope, bucket);
        }
        for (const item of items) {
          bucket.set(item.k, item.value);
        }
      });
      const persister = createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      });

      const leading = persister.persistClient(first);
      await vi.advanceTimersByTimeAsync(0);
      expect(kv.setItems).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const trailing = persister.persistClient(second);
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      // The overlapping save waits for the earlier write instead of racing it.
      expect(kv.setItems).toHaveBeenCalledTimes(1);

      firstWrite.resolve(undefined);
      await Promise.all([leading, trailing]);

      expect(kv.setItems).toHaveBeenCalledTimes(2);
      const storedQuery = scopes.get(readCacheScope('u1'))?.get(queryRowKey(GET_ME_QUERY_KEY));
      expect(JSON.parse(storedQuery ?? '{}')).toMatchObject({
        state: { data: { version: 'second' } },
      });
      const storedMeta = JSON.parse(
        scopes.get(readCacheScope('u1'))?.get(READ_CACHE_META_KEY) ?? '{}'
      ) as { timestamp?: number };
      expect(storedMeta.timestamp).toBe(second.timestamp);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a queued save before removing rows and waits for the in-flight write', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const queryClient = makeAuthoritativeQueryClient('u1');
      const first = makePersistedClient({ id: 'u1' });
      const firstQuery = first.clientState.queries[0];
      if (!firstQuery) {
        throw new Error('fixture query missing');
      }
      const second: PersistedClient = {
        ...first,
        timestamp: first.timestamp + 1,
        clientState: {
          mutations: [],
          queries: [
            {
              ...firstQuery,
              state: { ...firstQuery.state, data: { id: 'u1', version: 'stale' } },
            },
          ],
        },
      };
      scopes.set(
        readCacheScope('u1'),
        new Map([
          [READ_CACHE_META_KEY, 'stale-meta'],
          [queryRowKey(GET_ME_QUERY_KEY), 'stale-query'],
          ['pending-send:keep', 'sibling'],
        ])
      );
      const firstWrite = Promise.withResolvers<undefined>();
      vi.mocked(kv.setItems).mockImplementationOnce(async (scope, items) => {
        await firstWrite.promise;
        let bucket = scopes.get(scope);
        if (!bucket) {
          bucket = new Map();
          scopes.set(scope, bucket);
        }
        for (const item of items) {
          bucket.set(item.k, item.value);
        }
      });
      const persister = createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      });

      const leading = persister.persistClient(first);
      await vi.advanceTimersByTimeAsync(0);
      expect(kv.setItems).toHaveBeenCalledTimes(1);

      const trailing = persister.persistClient(second);
      const removal = persister.removeClient();
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS + 1);
      // The queued snapshot is canceled and the removal waits for the write.
      expect(kv.setItems).toHaveBeenCalledTimes(1);
      expect(kv.removeItems).not.toHaveBeenCalled();

      firstWrite.resolve(undefined);
      await Promise.all([leading, trailing, removal]);

      const bucket = scopes.get(readCacheScope('u1'));
      expect(bucket?.has('read-cache')).toBe(false);
      expect(bucket?.has(READ_CACHE_META_KEY)).toBe(false);
      expect(bucket?.has(queryRowKey(GET_ME_QUERY_KEY))).toBe(false);
      expect(bucket?.get('pending-send:keep')).toBe('sibling');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('delta writes', () => {
  it('writes only changed queries, skips no-op saves, and removes deleted query rows', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const queryClient = makeAuthoritativeQueryClient('u1');
      const secondKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'r1' } }];
      let firstSerializations = 0;
      const firstEntry: PersistedEntry = {
        queryHash: hashKey(GET_ME_QUERY_KEY),
        queryKey: [...GET_ME_QUERY_KEY],
        dehydratedAt: 1,
        state: successState({
          id: 'u1',
          toJSON: () => {
            firstSerializations += 1;
            return { id: 'u1' };
          },
        }),
      };
      const secondEntry: PersistedEntry = {
        queryHash: hashKey(secondKey),
        queryKey: secondKey,
        dehydratedAt: 1,
        state: successState({ context: { organizationId: null }, summary: { text: 'one' } }),
      };
      const clientOne: PersistedClient = {
        timestamp: 1000,
        buster: '',
        clientState: { mutations: [], queries: [firstEntry, secondEntry] },
      };
      const persister = createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      });
      const persist = async (client: PersistedClient) => {
        const pending = persister.persistClient(client);
        await vi.advanceTimersByTimeAsync(1000);
        await pending;
      };

      await persist(clientOne);
      expect(kv.setItems).toHaveBeenCalledTimes(1);
      expect(firstSerializations).toBe(1);
      firstSerializations = 0;
      vi.mocked(kv.setItems).mockClear();
      vi.mocked(kv.removeItems).mockClear();

      // Same states through fresh state objects: scalar comparison must see no
      // change, perform no write, and never re-serialize the unchanged query.
      const clientSame: PersistedClient = {
        timestamp: 2000,
        buster: '',
        clientState: {
          mutations: [],
          queries: [
            { ...firstEntry, dehydratedAt: 2, state: { ...firstEntry.state } },
            { ...secondEntry, dehydratedAt: 2, state: { ...secondEntry.state } },
          ],
        },
      };
      await persist(clientSame);
      expect(kv.setItems).not.toHaveBeenCalled();
      expect(kv.removeItems).not.toHaveBeenCalled();
      expect(firstSerializations).toBe(0);

      // Only the second query changed, so only its row plus metadata is written.
      const secondChanged: PersistedEntry = {
        ...secondEntry,
        state: {
          ...secondEntry.state,
          data: { context: { organizationId: null }, summary: { text: 'two' } },
        },
      };
      const clientChanged: PersistedClient = {
        timestamp: 3000,
        buster: '',
        clientState: {
          mutations: [],
          queries: [
            { ...firstEntry, dehydratedAt: 3, state: { ...firstEntry.state } },
            secondChanged,
          ],
        },
      };
      await persist(clientChanged);
      expect(kv.setItems).toHaveBeenCalledTimes(1);
      expect(firstSerializations).toBe(0);
      const [, writtenItems] = vi.mocked(kv.setItems).mock.calls[0] ?? [];
      const writtenKeys = (writtenItems ?? []).map(item => item.k);
      expect(writtenKeys).toContain(READ_CACHE_META_KEY);
      expect(writtenKeys).toContain(queryRowKey(secondKey));
      expect(writtenKeys).not.toContain(queryRowKey(GET_ME_QUERY_KEY));
      expect(writtenKeys).toHaveLength(2);
      expect(scopes.get(readCacheScope('u1'))?.get(queryRowKey(secondKey))).toContain('"two"');

      // Removing the second query deletes only its row and rewrites metadata.
      vi.mocked(kv.setItems).mockClear();
      vi.mocked(kv.removeItems).mockClear();
      const clientRemoved: PersistedClient = {
        timestamp: 4000,
        buster: '',
        clientState: {
          mutations: [],
          queries: [{ ...firstEntry, dehydratedAt: 4, state: { ...firstEntry.state } }],
        },
      };
      await persist(clientRemoved);
      expect(kv.removeItems).toHaveBeenCalledWith(
        readCacheScope('u1'),
        expect.arrayContaining([queryRowKey(secondKey)])
      );
      expect(kv.setItems).toHaveBeenCalledTimes(1);
      const [, metaOnlyItems] = vi.mocked(kv.setItems).mock.calls[0] ?? [];
      expect(metaOnlyItems?.map(item => item.k)).toEqual([READ_CACHE_META_KEY]);
      const storedMeta = JSON.parse(
        scopes.get(readCacheScope('u1'))?.get(READ_CACHE_META_KEY) ?? '{}'
      ) as { queryHashes?: string[] };
      expect(storedMeta.queryHashes).toEqual([hashKey(GET_ME_QUERY_KEY)]);
      expect(scopes.get(readCacheScope('u1'))?.has(queryRowKey(secondKey))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores per-query rows and falls back to a legacy single-blob entry', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const client = makePersistedClient({ id: 'u1' });
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    await persister.persistClient(client);

    const restored = await createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    }).restoreClient();
    expect(restored?.timestamp).toBe(client.timestamp);
    expect(restored?.clientState.queries[0]?.state.data).toEqual({ id: 'u1' });

    scopes.set(
      readCacheScope('u2'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u2' }))]])
    );
    const legacyRestored = await createReadCachePersister({
      queryClient: makeAuthoritativeQueryClient('u2'),
      userId: 'u2',
      epoch: currentAuthEpoch(),
    }).restoreClient();
    expect(legacyRestored?.clientState.queries[0]?.state.data).toEqual({ id: 'u2' });
  });

  it('preserves optional dehydrated query fields when restoring a query row', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const client = makePersistedClient({ id: 'u1' });
    const query = client.clientState.queries[0];
    if (!query) {
      throw new Error('fixture query missing');
    }
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          READ_CACHE_META_KEY,
          JSON.stringify({
            timestamp: client.timestamp,
            buster: client.buster,
            queryHashes: [query.queryHash],
          }),
        ],
        [queryRowKey(GET_ME_QUERY_KEY), JSON.stringify({ ...query, meta: { label: 'keep-me' } })],
      ])
    );

    const restored = await createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    }).restoreClient();

    expect(restored?.clientState.queries[0]?.meta).toEqual({ label: 'keep-me' });
  });

  it('updates metadata when the buster changes without a query change', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const queryClient = makeAuthoritativeQueryClient('u1');
      const persister = createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      });
      const client = makePersistedClient({ id: 'u1' }, 'buster-1');
      await persister.persistClient(client);
      vi.mocked(kv.setItems).mockClear();

      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      await persister.persistClient({
        ...client,
        timestamp: client.timestamp + 1,
        buster: 'buster-2',
      });

      expect(kv.setItems).toHaveBeenCalledTimes(1);
      const [, items] = vi.mocked(kv.setItems).mock.calls[0] ?? [];
      expect(items?.map(item => item.k)).toEqual([READ_CACHE_META_KEY]);
      const storedMeta = JSON.parse(
        scopes.get(readCacheScope('u1'))?.get(READ_CACHE_META_KEY) ?? '{}'
      ) as { buster?: string; timestamp?: number };
      expect(storedMeta).toEqual({
        timestamp: client.timestamp + 1,
        buster: 'buster-2',
        queryHashes: [hashKey(GET_ME_QUERY_KEY)],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('coordinates writes and dirty-row baselines across two persisters on the same scope', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const userId = '00000000-0000-4000-8000-000000000001';
      const queryClient = makeAuthoritativeQueryClient(userId);
      const secondKey: QueryKey = [
        ['agentBriefing', 'get'],
        { type: 'query', input: { reportId: 'report-1' } },
      ];
      let firstSerializations = 0;
      const entryX: PersistedEntry = {
        queryHash: hashKey(GET_ME_QUERY_KEY),
        queryKey: [...GET_ME_QUERY_KEY],
        dehydratedAt: 1,
        state: successState({
          id: userId,
          toJSON: () => {
            firstSerializations += 1;
            return { id: userId };
          },
        }),
      };
      const entryY: PersistedEntry = {
        queryHash: hashKey(secondKey),
        queryKey: secondKey,
        dehydratedAt: 1,
        state: successState({ context: { organizationId: null }, summary: { text: 'keep-y' } }),
      };

      const persisterA = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });
      const persisterB = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });

      // Persister A writes X and Y.
      await persisterA.persistClient({
        timestamp: 1000,
        buster: '',
        clientState: { mutations: [], queries: [entryX, entryY] },
      });
      expect(firstSerializations).toBe(1);
      firstSerializations = 0;

      // Persister B removes Y while keeping X unchanged.
      await persisterB.persistClient({
        timestamp: 2000,
        buster: '',
        clientState: { mutations: [], queries: [{ ...entryX, state: { ...entryX.state } }] },
      });
      expect(firstSerializations).toBe(0);
      expect(scopes.get(readCacheScope(userId))?.has(queryRowKey(secondKey))).toBe(false);

      // Persister A now saves changed X alongside the same Y state reference
      // it originally wrote: it must rewrite the deleted Y row rather than
      // trusting its older local baseline.
      vi.mocked(kv.setItems).mockClear();
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const entryXUpdated: PersistedEntry = {
        ...entryX,
        dehydratedAt: 3,
        state: { ...entryX.state, data: { id: userId, revision: 2 } },
      };
      await persisterA.persistClient({
        timestamp: 3000,
        buster: '',
        clientState: {
          mutations: [],
          queries: [entryXUpdated, { ...entryY, state: { ...entryY.state } }],
        },
      });

      const [, writtenItems] = vi.mocked(kv.setItems).mock.calls[0] ?? [];
      const writtenKeys = (writtenItems ?? []).map(item => item.k);
      expect(writtenKeys).toContain(READ_CACHE_META_KEY);
      expect(writtenKeys).toContain(queryRowKey(GET_ME_QUERY_KEY));
      expect(writtenKeys).toContain(queryRowKey(secondKey));

      const restored = await createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      }).restoreClient();
      expect(restored?.timestamp).toBe(3000);
      expect(restored?.clientState.queries.map(query => query.queryHash)).toEqual([
        entryX.queryHash,
        entryY.queryHash,
      ]);
      expect(restored?.clientState.queries[0]?.state.data).toEqual({ id: userId, revision: 2 });
      expect(restored?.clientState.queries[1]?.state.data).toEqual({
        context: { organizationId: null },
        summary: { text: 'keep-y' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the last submitted snapshot and accurate byte budget across concurrent persisters', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const userId = '00000000-0000-4000-8000-000000000002';
      const queryClient = makeAuthoritativeQueryClient(userId);
      const secondKey: QueryKey = [
        ['agentBriefing', 'get'],
        { type: 'query', input: { reportId: 'report-2' } },
      ];
      const entryX = persistedEntry(GET_ME_QUERY_KEY, { id: userId, version: 'v1' });
      const entryY = persistedEntry(secondKey, {
        context: { organizationId: null },
        text: 'initial-y',
      });

      const persisterA = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });
      const persisterB = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });

      const firstWrite = Promise.withResolvers<undefined>();
      vi.mocked(kv.setItems).mockImplementationOnce(async (scope, items) => {
        await firstWrite.promise;
        let bucket = scopes.get(scope);
        if (!bucket) {
          bucket = new Map();
          scopes.set(scope, bucket);
        }
        for (const item of items) {
          bucket.set(item.k, item.value);
        }
      });

      // Persister A starts a slow leading save with X and Y, then queues a
      // trailing save that still carries Y. Before A's trailing timer fires,
      // persister B submits a newer pruned snapshot without Y.
      const saveA1 = persisterA.persistClient({
        timestamp: 1000,
        buster: '',
        clientState: { mutations: [], queries: [entryX, entryY] },
      });
      await vi.advanceTimersByTimeAsync(0);
      const entryX2: PersistedEntry = {
        ...entryX,
        state: { ...entryX.state, data: { id: userId, version: 'v2' } },
      };
      const saveA2 = persisterA.persistClient({
        timestamp: 1100,
        buster: '',
        clientState: { mutations: [], queries: [entryX2, entryY] },
      });
      const saveB = persisterB.persistClient({
        timestamp: 1200,
        buster: '',
        clientState: { mutations: [], queries: [entryX2] },
      });

      firstWrite.resolve(undefined);
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS + 1);
      await Promise.all([saveA1, saveA2, saveB]);

      const restoredAfterConcurrent = await createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      }).restoreClient();
      expect(restoredAfterConcurrent?.clientState.queries.map(query => query.queryHash)).toEqual([
        entryX.queryHash,
      ]);
      expect(scopes.get(readCacheScope(userId))?.has(queryRowKey(secondKey))).toBe(false);

      // Persister B replaces Y with a large row; persister A's subsequent save
      // uses B's updated byte count when checking the 2 MB budget.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const largeY = persistedEntry(secondKey, {
        context: { organizationId: null },
        text: 'y'.repeat(1_500_000),
      });
      await persisterB.persistClient({
        timestamp: 3000,
        buster: '',
        clientState: { mutations: [], queries: [entryX2, largeY] },
      });

      vi.mocked(kv.setItems).mockClear();
      vi.mocked(kv.removeItems).mockClear();
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const largeX: PersistedEntry = {
        ...entryX2,
        state: { ...entryX2.state, data: { id: userId, text: 'x'.repeat(700_000) } },
      };
      await persisterA.persistClient({
        timestamp: 4000,
        buster: '',
        clientState: {
          mutations: [],
          queries: [largeX, { ...largeY, state: { ...largeY.state } }],
        },
      });

      expect(kv.setItems).not.toHaveBeenCalled();
      expect(kv.removeItems).toHaveBeenCalled();
      expect(scopes.get(readCacheScope(userId))?.has(READ_CACHE_META_KEY)).toBe(false);
      expect(scopes.get(readCacheScope(userId))?.has(queryRowKey(secondKey))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles actual scope keys after a failed deletion and preserves sibling keys', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const userId = '00000000-0000-4000-8000-000000000003';
      const scope = readCacheScope(userId);
      const queryClient = makeAuthoritativeQueryClient(userId);
      const prunedKey: QueryKey = [
        ['agentBriefing', 'get'],
        { type: 'query', input: { reportId: 'private-report' } },
      ];
      const entryX = persistedEntry(GET_ME_QUERY_KEY, { id: userId });
      const entryPruned = persistedEntry(prunedKey, {
        context: { organizationId: null },
        summary: { text: 'private-report-text' },
      });

      scopes.set(
        scope,
        new Map([
          ['pending-send:keep', 'sibling-send'],
          ['transcript:keep', 'sibling-transcript'],
        ])
      );

      const firstPersister = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });
      await firstPersister.persistClient({
        timestamp: 1000,
        buster: '',
        clientState: { mutations: [], queries: [entryX, entryPruned] },
      });
      expect(scopes.get(scope)?.has(queryRowKey(prunedKey))).toBe(true);

      // Fail the deletion when pruning the report, then also simulate metadata
      // already omitting the pruned hash to prove reconciliation scans actual
      // scope keys rather than relying on metadata alone.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      vi.mocked(kv.removeItems).mockRejectedValueOnce(new Error('sqlite delete failed'));
      await expect(
        firstPersister.persistClient({
          timestamp: 2000,
          buster: '',
          clientState: { mutations: [], queries: [entryX] },
        })
      ).resolves.toBeUndefined();
      expect(scopes.get(scope)?.has(queryRowKey(prunedKey))).toBe(true);
      // Metadata was not updated ahead of the failed deletion, so the obsolete
      // hash remained discoverable there as well.
      const metaAfterFailedDelete = JSON.parse(
        scopes.get(scope)?.get(READ_CACHE_META_KEY) ?? '{}'
      ) as { queryHashes?: string[] };
      expect(metaAfterFailedDelete.queryHashes).toContain(entryPruned.queryHash);

      scopes.get(scope)?.set(
        READ_CACHE_META_KEY,
        JSON.stringify({
          timestamp: 2000,
          buster: '',
          queryHashes: [entryX.queryHash],
        })
      );
      scopes.get(scope)?.set('read-cache', 'legacy-stale-blob');

      const freshPersister = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });
      await freshPersister.persistClient({
        timestamp: 3000,
        buster: '',
        clientState: { mutations: [], queries: [entryX] },
      });

      const bucket = scopes.get(scope);
      expect(bucket?.has(queryRowKey(prunedKey))).toBe(false);
      expect(bucket?.has('read-cache')).toBe(false);
      expect(bucket?.has(READ_CACHE_META_KEY)).toBe(true);
      expect(bucket?.has(queryRowKey(GET_ME_QUERY_KEY))).toBe(true);
      expect(bucket?.get('pending-send:keep')).toBe('sibling-send');
      expect(bucket?.get('transcript:keep')).toBe('sibling-transcript');

      const restored = await createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      }).restoreClient();
      expect(restored?.clientState.queries.map(query => query.queryHash)).toEqual([
        entryX.queryHash,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the baseline after failed init or partial commit so the next save recovers', async () => {
    vi.useFakeTimers();
    try {
      const { kv, scopes } = createFakeKv();
      const userId = '00000000-0000-4000-8000-000000000004';
      const scope = readCacheScope(userId);
      const queryClient = makeAuthoritativeQueryClient(userId);
      const orphanKey: QueryKey = [
        ['agentBriefing', 'get'],
        { type: 'query', input: { reportId: 'orphan-report' } },
      ];
      const entryX = persistedEntry(GET_ME_QUERY_KEY, { id: userId, version: 1 });
      const entryOrphan = persistedEntry(orphanKey, {
        context: { organizationId: null },
        summary: { text: 'orphan' },
      });

      scopes.set(
        scope,
        new Map([
          [queryRowKey(orphanKey), JSON.stringify(entryOrphan)],
          ['pending-send:keep', 'sibling'],
        ])
      );

      const persister = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });

      // A failed scope listing during first reconciliation must not treat the
      // cache as empty and orphan existing rows.
      vi.mocked(kv.listEntries).mockRejectedValueOnce(new Error('listEntries unavailable'));
      await expect(
        persister.persistClient({
          timestamp: 1000,
          buster: '',
          clientState: { mutations: [], queries: [entryX] },
        })
      ).resolves.toBeUndefined();
      expect(kv.setItems).not.toHaveBeenCalled();

      // The next save retries reconciliation and deletes the orphaned row.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      await persister.persistClient({
        timestamp: 2000,
        buster: '',
        clientState: { mutations: [], queries: [entryX] },
      });
      expect(scopes.get(scope)?.has(queryRowKey(orphanKey))).toBe(false);
      expect(scopes.get(scope)?.get('pending-send:keep')).toBe('sibling');

      // Seed a second row, then fail setItems after removeItems succeeds.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      await persister.persistClient({
        timestamp: 3000,
        buster: '',
        clientState: { mutations: [], queries: [entryX, entryOrphan] },
      });

      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const entryX2: PersistedEntry = {
        ...entryX,
        state: { ...entryX.state, data: { id: userId, version: 2 } },
      };
      vi.mocked(kv.setItems).mockRejectedValueOnce(new Error('partial write failed'));
      await expect(
        persister.persistClient({
          timestamp: 4000,
          buster: '',
          clientState: { mutations: [], queries: [entryX2] },
        })
      ).resolves.toBeUndefined();
      // The removed row was already deleted before the write failure.
      expect(scopes.get(scope)?.has(queryRowKey(orphanKey))).toBe(false);

      // Retrying the exact same snapshot commits cleanly because the baseline
      // was invalidated after the partial commit.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      await persister.persistClient({
        timestamp: 4000,
        buster: '',
        clientState: { mutations: [], queries: [entryX2] },
      });
      const restored = await createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      }).restoreClient();
      expect(restored?.clientState.queries.map(query => query.state.data)).toEqual([
        { id: userId, version: 2 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('contains leading and trailing save failures without unhandled rejections and retries cleanly', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const { kv } = createFakeKv();
      const userId = '00000000-0000-4000-8000-000000000005';
      const queryClient = makeAuthoritativeQueryClient(userId);
      const persister = createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      });

      // Leading KV failure resolves instead of rejecting, and the same
      // snapshot retries cleanly on the next save.
      const snapshot1 = makePersistedClient({ id: userId, step: 1 });
      vi.mocked(kv.setItems).mockRejectedValueOnce(new Error('leading kv failure'));
      await expect(persister.persistClient(snapshot1)).resolves.toBeUndefined();

      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      await expect(persister.persistClient(snapshot1)).resolves.toBeUndefined();

      // Trailing KV failure inside the throttle window also resolves cleanly,
      // and a subsequent snapshot persists.
      const snapshot2 = makePersistedClient({ id: userId, step: 2 });
      vi.mocked(kv.setItems).mockRejectedValueOnce(new Error('trailing kv failure'));
      const trailing = persister.persistClient(snapshot2);
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS + 1);
      await expect(trailing).resolves.toBeUndefined();

      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      await expect(persister.persistClient(snapshot2)).resolves.toBeUndefined();

      // Serialization failure resolves cleanly and does not break later saves.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const unserializable = makePersistedClient({
        id: userId,
        toJSON: () => {
          throw new Error('cannot serialize');
        },
      });
      await expect(persister.persistClient(unserializable)).resolves.toBeUndefined();

      // Real TanStack subscription invokes persistQueryClientSave without
      // awaiting or catching it: neither leading nor trailing KV failures may
      // surface as unhandled rejections.
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
      const subClient = makeAuthoritativeQueryClient(userId);
      const subPersister = createReadCachePersister({
        queryClient: subClient,
        userId,
        epoch: currentAuthEpoch(),
      });
      const unsubscribe = persistQueryClientSubscribe({
        queryClient: subClient,
        persister: subPersister,
        dehydrateOptions: {
          shouldDehydrateQuery: shouldPersistReadCacheQuery,
          shouldDehydrateMutation: () => false,
        },
      });
      try {
        vi.mocked(kv.setItems).mockRejectedValueOnce(new Error('subscription leading failure'));
        subClient.setQueryData(GET_ME_QUERY_KEY, { id: userId, subStep: 1 });
        await vi.advanceTimersByTimeAsync(0);

        vi.mocked(kv.setItems).mockRejectedValueOnce(new Error('subscription trailing failure'));
        subClient.setQueryData(GET_ME_QUERY_KEY, { id: userId, subStep: 2 });
        await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS + 1);

        await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS);
        subClient.setQueryData(GET_ME_QUERY_KEY, { id: userId, subStep: 3 });
        await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS + 1);
      } finally {
        unsubscribe();
        subClient.clear();
      }

      const restored = await createReadCachePersister({
        queryClient,
        userId,
        epoch: currentAuthEpoch(),
      }).restoreClient();
      expect(restored?.clientState.queries[0]?.state.data).toEqual({ id: userId, subStep: 3 });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      vi.useRealTimers();
    }
  });
});

describe('publication fence', () => {
  it('skips publication when the auth epoch moved after persister creation', async () => {
    const { kv } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const epoch = currentAuthEpoch();
    const persister = createReadCachePersister({ queryClient, userId: 'u1', epoch });

    bumpAuthEpoch();
    await persister.persistClient(makePersistedClient({ id: 'u1' }));

    expect(kv.setItems).not.toHaveBeenCalled();
  });

  it('skips publication when the cached authoritative user differs from the persister user', async () => {
    const { kv } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u2');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    await persister.persistClient(makePersistedClient({ id: 'u1' }));

    expect(kv.setItems).not.toHaveBeenCalled();
  });

  it('refuses publication while sign-out is active, even at the current epoch with a matching user', async () => {
    const { kv } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const epoch = currentAuthEpoch();
    const persister = createReadCachePersister({ queryClient, userId: 'u1', epoch });

    // Sign-out flips the fence while the epoch and the cached user id still
    // look current — the exact window in which the old mount resubscribed and
    // rewrote the old user's blob before the cleanup finished.
    setSignOutActive(true);
    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kv.setItems).not.toHaveBeenCalled();

    // A sign-in that published its credentials clears the fence.
    setSignOutActive(false);
    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kv.setItems).toHaveBeenCalledTimes(1);
  });

  it('does not serialize or write a trailing snapshot after sign-out begins', async () => {
    vi.useFakeTimers();
    try {
      const { kv } = createFakeKv();
      const queryClient = makeAuthoritativeQueryClient('u1');
      const persister = createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      });
      await persister.persistClient(makePersistedClient({ id: 'u1' }));
      vi.mocked(kv.setItems).mockClear();

      let serializations = 0;
      const queued = makePersistedClient({
        id: 'u1',
        version: 'trailing',
        toJSON: () => {
          serializations += 1;
          return { id: 'u1', version: 'trailing' };
        },
      });
      const pending = persister.persistClient(queued);
      setSignOutActive(true);
      await vi.advanceTimersByTimeAsync(READ_CACHE_SAVE_THROTTLE_MS + 1);
      await pending;

      expect(serializations).toBe(0);
      expect(kv.setItems).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cold-start restore and takeover', () => {
  it('restores the hint user scope and reports it to the authenticated mount', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    // The allowlisted getMe query was hydrated from the hint account's scope.
    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toEqual({ id: 'u1' });
    expect(takeOverColdStartRestore()).toBe(readCacheScope('u1'));
    // A completed restore is reported exactly once.
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('drops a briefing entry an earlier blob holds but the current rule never restores', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const briefingKey = (reportId: string) => [
      ['agentBriefing', 'get'],
      { type: 'query', input: { reportId } },
    ];
    const personalKey = briefingKey('personal-report');
    const organizationKey = briefingKey('organization-report');
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          'read-cache',
          storedBlob([
            persistedEntry(GET_ME_QUERY_KEY, { id: 'u1' }),
            persistedEntry(personalKey, { context: { organizationId: null } }),
            persistedEntry(organizationKey, { context: { organizationId: 'org-1' } }),
          ]),
        ],
      ])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(personalKey)).toEqual({ context: { organizationId: null } });
    expect(queryClient.getQueryData(organizationKey)).toBeUndefined();
  });

  it('drops a stored organization list even when its first page is empty', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const personalListKey = [
      ['agentBriefing', 'list'],
      { type: 'query', input: { scope: 'personal', currentOnly: true, limit: 30 } },
    ];
    const organizationListKey = [
      ['agentBriefing', 'list'],
      {
        type: 'query',
        input: { scope: 'organization', organizationId: 'org-1', currentOnly: true, limit: 30 },
      },
    ];
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          'read-cache',
          storedBlob([
            persistedEntry(GET_ME_QUERY_KEY, { id: 'u1' }),
            persistedEntry(personalListKey, { reports: [], nextCursor: null }),
            persistedEntry(organizationListKey, { reports: [], nextCursor: null }),
          ]),
        ],
      ])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    // An empty organization page carries no report that names the organization,
    // so the key is the only evidence for its scope and must deny it.
    expect(queryClient.getQueryData(organizationListKey)).toBeUndefined();
    expect(queryClient.getQueryData(personalListKey)).toEqual({ reports: [], nextCursor: null });
  });

  it('hydrates a stored session-list snapshot from its path and payload', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const writtenKey = [
      ['cliSessionsV2', 'list'],
      {
        type: 'infinite',
        input: {
          limit: 30,
          orderBy: 'updated_at',
          includeChildren: false,
          createdOnPlatform: undefined,
          gitUrl: undefined,
          organizationId: null,
        },
      },
    ];
    // Serialization drops the two `undefined` fields, so the restored key has
    // four input fields instead of the six the persister wrote.
    const restoredKey = [
      ['cliSessionsV2', 'list'],
      {
        type: 'infinite',
        input: { limit: 30, orderBy: 'updated_at', includeChildren: false, organizationId: null },
      },
    ];
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          'read-cache',
          storedBlob([
            persistedEntry(GET_ME_QUERY_KEY, { id: 'u1' }),
            persistedEntry(writtenKey, { pages: [{ cliSessions: [] }], pageParams: [undefined] }),
          ]),
        ],
      ])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(restoredKey)).toEqual({
      pages: [{ cliSessions: [] }],
      pageParams: [null],
    });

    // The restored key keeps its four-field input, so the next save must accept
    // it and write the snapshot again: a cold start after that save still
    // paints the list.
    await persistQueryClientSave({
      queryClient,
      persister: createReadCachePersister({
        queryClient,
        userId: 'u1',
        epoch: currentAuthEpoch(),
      }),
      dehydrateOptions: {
        shouldDehydrateQuery: shouldPersistReadCacheQuery,
        shouldDehydrateMutation: () => false,
      },
    });
    const resaved = new QueryClient();
    await restorePersistedCacheOnColdStart(resaved);
    expect(resaved.getQueryData(restoredKey)).toEqual({
      pages: [{ cliSessions: [] }],
      pageParams: [null],
    });
  });

  it('retries a rejected identity-hint read and still hydrates the cache', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    // The keychain read can reject transiently; the restore must retry it
    // rather than abandoning the whole cold-start restore.
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toEqual({ id: 'u1' });
    expect(takeOverColdStartRestore()).toBe(readCacheScope('u1'));
  });

  it('drops an expired blob instead of hydrating it', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const expired = makePersistedClient({ id: 'u1' });
    expired.timestamp = Date.now() - READ_CACHE_MAX_AGE_MS - 1;
    scopes.set(readCacheScope('u1'), new Map([['read-cache', JSON.stringify(expired)]]));
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(kv.removeItems).toHaveBeenCalledWith(
      readCacheScope('u1'),
      expect.arrayContaining(['read-cache'])
    );
    expect(takeOverColdStartRestore()).toBe(readCacheScope('u1'));
  });

  it('never restores a blob written by an older schema: it lives in another scope', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    // The previous schema version wrote into its own scope, so the old blob is
    // never read and never hydrated.
    const oldSchemaBlob = JSON.stringify(makePersistedClient({ id: 'u1' }));
    scopes.set(`cache:u1:${SCHEMA_VERSION - 1}`, new Map([['read-cache', oldSchemaBlob]]));
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(kv.getItem).toHaveBeenCalledWith(readCacheScope('u1'), 'read-cache');
    expect(kv.getItem).not.toHaveBeenCalledWith(`cache:u1:${SCHEMA_VERSION - 1}`, 'read-cache');
  });

  it('is best effort: a corrupt blob never blocks startup and is discarded', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    scopes.set(readCacheScope('u1'), new Map([['read-cache', 'not-json']]));
    const queryClient = new QueryClient();

    await expect(restorePersistedCacheOnColdStart(queryClient)).resolves.toBeUndefined();

    expect(kv.removeItems).toHaveBeenCalledWith(
      readCacheScope('u1'),
      expect.arrayContaining(['read-cache'])
    );
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('abandons a still-pending restore once the authenticated mount takes over', async () => {
    createFakeKv();
    const hintRead: { resolve: ((value: string | null) => void) | null } = { resolve: null };
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(
      async () =>
        new Promise<string | null>(resolve => {
          hintRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(SecureStore.getItemAsync).toHaveBeenCalled();
    });
    // The mount takes over while the hint read is still in flight.
    expect(takeOverColdStartRestore()).toBeNull();
    expect(hintRead.resolve).not.toBeNull();
    hintRead.resolve?.('u1');
    await restorePromise;

    // The late restore never claimed a scope.
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('never hydrates when the mount takes over while the restore read is in flight', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const client = makePersistedClient({ id: 'u1' });
    const query = client.clientState.queries[0];
    if (!query) {
      throw new Error('fixture query missing');
    }
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          READ_CACHE_META_KEY,
          JSON.stringify({
            timestamp: client.timestamp,
            buster: client.buster,
            queryHashes: [query.queryHash],
          }),
        ],
      ])
    );
    const restoreRead: { resolve: ((value: Map<string, string>) => void) | null } = {
      resolve: null,
    };
    kv.getItems.mockImplementationOnce(
      async () =>
        new Promise<Map<string, string>>(resolve => {
          restoreRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(restoreRead.resolve).not.toBeNull();
    });
    // The mount takes over while the KV read is still in flight: the restore
    // must not hydrate after the authoritative identity has taken over, but the
    // hint account it already read is still reported so its data can be cleared.
    expect(takeOverColdStartRestore()).toBeNull();
    expect(takeOverColdStartHint()).toEqual({ kind: 'resolved', userId: 'u1' });
    restoreRead.resolve?.(new Map([[queryRowKey(GET_ME_QUERY_KEY), JSON.stringify(query)]]));
    await restorePromise;

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('regression: preserves an in-flight identity-hint read across takeover without hydrating', async () => {
    const { kv } = createFakeKv();
    const hintRead = Promise.withResolvers<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => hintRead.promise);
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(SecureStore.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    });

    // The mount takes over while SecureStore.getItemAsync is still pending:
    // the KV restore is abandoned, but the pending hint lookup stays available
    // so the mount can resolve ownership before allowing hydration or writes.
    expect(takeOverColdStartRestore()).toBeNull();
    const hint = takeOverColdStartHint();
    expect(hint.kind).toBe('pending');
    expect(takeOverColdStartHint()).toEqual({ kind: 'none' });

    hintRead.resolve('00000000-0000-4000-8000-000000000001');
    if (hint.kind !== 'pending') {
      throw new Error('Expected a pending cold-start hint lookup');
    }
    await expect(hint.promise).resolves.toEqual({
      kind: 'resolved',
      userId: '00000000-0000-4000-8000-000000000001',
    });
    await restorePromise;

    expect(kv.getItem).not.toHaveBeenCalled();
    expect(takeOverColdStartRestore()).toBeNull();
    expect(takeOverColdStartHint()).toEqual({ kind: 'none' });
  });

  it('regression: sign-out filters the cleared account out of a pending hint read', async () => {
    createFakeKv();
    const hintRead = Promise.withResolvers<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => hintRead.promise);
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(SecureStore.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    });

    const hint = takeOverColdStartHint();
    expect(hint.kind).toBe('pending');
    await clearCacheScopeForSignOut('00000000-0000-4000-8000-000000000001');

    hintRead.resolve('00000000-0000-4000-8000-000000000001');
    if (hint.kind !== 'pending') {
      throw new Error('Expected a pending cold-start hint lookup');
    }
    await expect(hint.promise).resolves.toEqual({ kind: 'resolved', userId: null });
    await restorePromise;
    expect(takeOverColdStartHint()).toEqual({ kind: 'none' });
  });

  it('regression: treats a hung identity-hint read as unresolved after the timeout bound', async () => {
    vi.useFakeTimers();
    try {
      createFakeKv();
      const hintRead = Promise.withResolvers<string | null>();
      vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => hintRead.promise);
      const queryClient = new QueryClient();

      const restore = restorePersistedCacheOnColdStart(queryClient);
      expect(SecureStore.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
      await vi.advanceTimersByTimeAsync(COLD_START_HINT_TIMEOUT_MS + 1);
      await expect(restore).resolves.toBeUndefined();

      expect(kvMock.getItem).not.toHaveBeenCalled();
      expect(takeOverColdStartRestore()).toBeNull();
      expect(takeOverColdStartHint()).toEqual({ kind: 'unresolved' });

      // A late resolution after the bound is ignored: ownership already
      // settled as unresolved and the restore must not start hydrating.
      hintRead.resolve('u1');
      await vi.advanceTimersByTimeAsync(0);
      expect(kvMock.getItem).not.toHaveBeenCalled();
      expect(takeOverColdStartRestore()).toBeNull();
      expect(takeOverColdStartHint()).toEqual({ kind: 'none' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never hydrates when the auth epoch changes while the restore read is in flight', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const client = makePersistedClient({ id: 'u1' });
    const query = client.clientState.queries[0];
    if (!query) {
      throw new Error('fixture query missing');
    }
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          READ_CACHE_META_KEY,
          JSON.stringify({
            timestamp: client.timestamp,
            buster: client.buster,
            queryHashes: [query.queryHash],
          }),
        ],
      ])
    );
    const restoreRead: { resolve: ((value: Map<string, string>) => void) | null } = {
      resolve: null,
    };
    kv.getItems.mockImplementationOnce(
      async () =>
        new Promise<Map<string, string>>(resolve => {
          restoreRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(restoreRead.resolve).not.toBeNull();
    });
    // A sign-out (or sign-in) bumps the epoch while the KV read is in flight,
    // before the authenticated mount takes over: the restore must not hydrate
    // the hint account into the query client.
    bumpAuthEpoch();
    restoreRead.resolve?.(new Map([[queryRowKey(GET_ME_QUERY_KEY), JSON.stringify(query)]]));
    await restorePromise;

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('takes back what it hydrated when the auth epoch changes during hydration', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const queryClient = new QueryClient();
    let hydrated = false;
    // The last fence has answered by the time the library writes the blob.
    const unsubscribe = queryClient.getQueryCache().subscribe(event => {
      if (event.type === 'added' && !hydrated) {
        hydrated = true;
        bumpAuthEpoch();
      }
    });

    await restorePersistedCacheOnColdStart(queryClient);
    unsubscribe();

    expect(hydrated).toBe(true);
    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('never restores when the auth epoch changes while the hint read is in flight', async () => {
    const { kv } = createFakeKv();
    const hintRead: { resolve: ((value: string | null) => void) | null } = { resolve: null };
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(
      async () =>
        new Promise<string | null>(resolve => {
          hintRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(SecureStore.getItemAsync).toHaveBeenCalled();
    });
    // The epoch moved before the hint read settled: the restore is abandoned
    // before it can even read the cache.
    bumpAuthEpoch();
    expect(hintRead.resolve).not.toBeNull();
    hintRead.resolve?.('u1');
    await restorePromise;

    expect(kv.getItem).not.toHaveBeenCalled();
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('does nothing when the identity hint is absent', async () => {
    const { kv } = createFakeKv();
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(kv.getItem).not.toHaveBeenCalled();
    expect(takeOverColdStartRestore()).toBeNull();
  });
});

// The restored-scope mismatch now lives inline in the mount; the match,
// mismatch, and no-restore cases are asserted in cache-persistence-mount.test.

describe('sign-out cleanup', () => {
  it('regression: a direct-switch scope clear keeps the active identity tracked', async () => {
    const { kv } = createFakeKv();
    recordActiveReadCacheUser('u1');

    await clearCacheScopeForAccount('u1');

    expect(kv.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
    expect(recordActiveReadCacheUser('u2')).toBe('u1');
  });

  it('clears the active identity tracking on sign-out cleanup', async () => {
    recordActiveReadCacheUser('u1');

    await clearCacheScopeForSignOut('u1');

    expect(recordActiveReadCacheUser('u2')).toBeNull();
  });

  it('regression: sign-out cleanup drops the completed restore scope of the signed-out user', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);
    await clearCacheScopeForSignOut('u1');

    expect(takeOverColdStartRestore()).toBeNull();
    expect(takeOverColdStartHint()).toEqual({ kind: 'none' });
  });

  it('regression: sign-out cleanup abandons an in-flight restore for the signed-out user', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const client = makePersistedClient({ id: 'u1' });
    const query = client.clientState.queries[0];
    if (!query) {
      throw new Error('fixture query missing');
    }
    scopes.set(
      readCacheScope('u1'),
      new Map([
        [
          READ_CACHE_META_KEY,
          JSON.stringify({
            timestamp: client.timestamp,
            buster: client.buster,
            queryHashes: [query.queryHash],
          }),
        ],
      ])
    );
    const restoreRead: { resolve: ((value: Map<string, string>) => void) | null } = {
      resolve: null,
    };
    kv.getItems.mockImplementationOnce(
      async () =>
        new Promise<Map<string, string>>(resolve => {
          restoreRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(restoreRead.resolve).not.toBeNull();
    });

    await clearCacheScopeForSignOut('u1');
    restoreRead.resolve?.(new Map([[queryRowKey(GET_ME_QUERY_KEY), JSON.stringify(query)]]));
    await restorePromise;

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('keeps another account restored scope when a different user signs out', async () => {
    const { scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);
    await clearCacheScopeForSignOut('u2');
    expect(takeOverColdStartRestore()).toBe(readCacheScope('u1'));

    await restorePersistedCacheOnColdStart(queryClient);
    await clearCacheScopeForSignOut(null);
    expect(takeOverColdStartRestore()).toBeNull();
  });

  it('clears every schema version of the known user cache scope on sign-out', async () => {
    const { kv } = createFakeKv();

    await clearCacheScopeForSignOut('u1');

    // The user prefix, not the current version's scope: a schema bump must not
    // leave the previous version's blob on the device after sign-out.
    expect(kv.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
    expect(kv.clearScope).not.toHaveBeenCalled();
  });

  it('keeps the other account cache and every draft when one user signs out', async () => {
    const { scopes } = createFakeKv();
    scopes.set(`cache:u1:${SCHEMA_VERSION - 1}`, new Map([['read-cache', 'u1-previous-schema']]));
    scopes.set(readCacheScope('u1'), new Map([['read-cache', 'u1-current-schema']]));
    scopes.set(readCacheScope('u12'), new Map([['read-cache', 'other-user']]));
    scopes.set('draft:u1', new Map([['agent-composer:new', '"unsent text"']]));

    await clearCacheScopeForSignOut('u1');

    expect(scopes.has(`cache:u1:${SCHEMA_VERSION - 1}`)).toBe(false);
    expect(scopes.has(readCacheScope('u1'))).toBe(false);
    expect(scopes.get(readCacheScope('u12'))?.get('read-cache')).toBe('other-user');
    expect(scopes.get('draft:u1')?.get('agent-composer:new')).toBe('"unsent text"');
  });

  it('clears every cache scope when the user id is unknown (privacy wins)', async () => {
    const { kv } = createFakeKv();

    await clearCacheScopeForSignOut(null);

    expect(kv.clearScopePrefix).toHaveBeenCalledWith('cache:');
    expect(kv.clearScope).not.toHaveBeenCalled();
  });

  it('is best effort: a failing scope clear never rejects sign-out cleanup', async () => {
    const { kv } = createFakeKv();
    kv.clearScopePrefix.mockRejectedValueOnce(new Error('kv down'));

    await expect(clearCacheScopeForSignOut('u1')).resolves.toBeUndefined();
    expect(kv.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
  });

  it('is best effort when clearing every scope fails', async () => {
    const { kv } = createFakeKv();
    kv.clearScopePrefix.mockRejectedValueOnce(new Error('kv down'));

    await expect(clearCacheScopeForSignOut(null)).resolves.toBeUndefined();
    expect(kv.clearScopePrefix).toHaveBeenCalledWith('cache:');
  });
});
