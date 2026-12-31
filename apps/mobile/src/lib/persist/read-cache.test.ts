/* eslint-disable max-lines -- cohesive unit suite for the read-cache allowlist, budget, fences, takeover, mismatch, and cleanup contract */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
import {
  type DehydratedState,
  hashKey,
  type Query,
  QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { type PersistedClient, persistQueryClientSave } from '@tanstack/react-query-persist-client';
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
    setItem: vi.fn(async (scope: string, k: string, v: string) => {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map<string, string>();
        scopes.set(scope, bucket);
      }
      bucket.set(k, v);
    }),
    removeItem: vi.fn(async (scope: string, k: string) => {
      scopes.get(scope)?.delete(k);
    }),
    removeItemIfValue: vi.fn(async (scope: string, k: string, v: string) => {
      const bucket = scopes.get(scope);
      if (bucket?.get(k) !== v) {
        return false;
      }
      bucket.delete(k);
      return true;
    }),
    getItems: vi.fn(async (scope: string, keys: readonly string[]) => {
      const bucket = scopes.get(scope);
      const found = new Map<string, string>();
      for (const key of keys) {
        const value = bucket?.get(key);
        if (value !== undefined) {
          found.set(key, value);
        }
      }
      return found;
    }),
    setItems: vi.fn(async (scope: string, items: readonly { k: string; value: string }[]) => {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map<string, string>();
        scopes.set(scope, bucket);
      }
      for (const item of items) {
        bucket.set(item.k, item.value);
      }
    }),
    removeItems: vi.fn(async (scope: string, keys: readonly string[]) => {
      const bucket = scopes.get(scope);
      if (!bucket) {
        return;
      }
      for (const key of keys) {
        bucket.delete(key);
      }
    }),
    listEntries: vi.fn(async (scope: string) =>
      [...(scopes.get(scope)?.keys() ?? [])].map(k => ({ k, updatedAt: 0 }))
    ),
    listKeysByPrefix: vi.fn(async (scope: string, prefix: string) =>
      [...(scopes.get(scope)?.keys() ?? [])].filter(k => k.startsWith(prefix)).sort()
    ),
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
  setItem: kvMock.setItem,
  removeItem: kvMock.removeItem,
  removeItemIfValue: kvMock.removeItemIfValue,
  getItems: kvMock.getItems,
  setItems: kvMock.setItems,
  removeItems: kvMock.removeItems,
  listEntries: kvMock.listEntries,
  listKeysByPrefix: kvMock.listKeysByPrefix,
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
  readCacheUserScopePrefix,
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

function entryKey(queryKey: QueryKey): string {
  return `read-cache:q:${hashKey(queryKey)}`;
}

function persistedEntryAt(
  queryKey: QueryKey,
  data: unknown,
  dataUpdatedAt: number
): PersistedEntry {
  return {
    queryHash: hashKey(queryKey),
    queryKey,
    dehydratedAt: dataUpdatedAt,
    state: { ...successState(data), dataUpdatedAt },
  };
}

function storedClient(queries: readonly PersistedEntry[], timestamp = Date.now()): PersistedClient {
  return { timestamp, buster: '', clientState: { mutations: [], queries: [...queries] } };
}

/** A manifest written by the persister for these entries. */
function storedManifest(queries: readonly PersistedEntry[], timestamp = Date.now()): string {
  const manifestQueries: Record<string, unknown> = {};
  for (const query of queries) {
    manifestQueries[query.queryHash] = {
      dataUpdatedAt: query.state.dataUpdatedAt,
      dataUpdateCount: query.state.dataUpdateCount,
      status: query.state.status,
      isInvalidated: query.state.isInvalidated,
      bytes: utf8ByteLength(JSON.stringify(query)),
    };
  }
  return JSON.stringify({
    format: 'read-cache-manifest-v1',
    timestamp,
    buster: '',
    queries: manifestQueries,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  resetReadCacheForTests();
});

describe('scope derivation', () => {
  it('derives one scope per user per schema version', () => {
    expect(readCacheUserScopePrefix('u1')).toBe('cache:u1:');
    expect(readCacheScope('u1')).toBe(`cache:u1:${SCHEMA_VERSION}`);
    expect(readCacheScope('u1')).toBe(`${readCacheUserScopePrefix('u1')}${SCHEMA_VERSION}`);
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

  it('revalidates each briefing validator when a payload mutates in place', () => {
    const listReport = { context: { organizationId: null as string | null } };
    const listData = { reports: [listReport] };
    const reportData = { context: { organizationId: null as string | null } };
    const preferencesContext = { context: { organizationId: null as string | null } };
    const preferencesData = { contexts: [preferencesContext] };
    const listQuery = queryLike({ status: 'success', data: listData }, briefingListKey);
    const reportQuery = queryLike({ status: 'success', data: reportData }, briefingReportKey);
    const preferencesQuery = queryLike(
      { status: 'success', data: preferencesData },
      briefingPreferencesKey
    );

    expect(shouldPersistReadCacheQuery(listQuery)).toBe(true);
    expect(shouldPersistReadCacheQuery(reportQuery)).toBe(true);
    expect(shouldPersistReadCacheQuery(preferencesQuery)).toBe(true);
    listReport.context.organizationId = 'org-1';
    reportData.context.organizationId = 'org-1';
    preferencesContext.context.organizationId = 'org-1';
    expect(shouldPersistReadCacheQuery(listQuery)).toBe(false);
    expect(shouldPersistReadCacheQuery(reportQuery)).toBe(false);
    expect(shouldPersistReadCacheQuery(preferencesQuery)).toBe(false);
  });

  it('keeps briefing validators separate and rejects non-object payloads', () => {
    // Shape passes the report validator (personal context) but fails the list
    // validator (one report names an organization).
    const shared = {
      context: { organizationId: null },
      reports: [{ context: { organizationId: 'org-1' } }],
    };
    expect(
      shouldPersistReadCacheQuery(queryLike({ status: 'success', data: shared }, briefingListKey))
    ).toBe(false);
    expect(
      shouldPersistReadCacheQuery(queryLike({ status: 'success', data: shared }, briefingReportKey))
    ).toBe(true);
    for (const data of [null, undefined, 42, 'briefing']) {
      expect(
        shouldPersistReadCacheQuery(queryLike({ status: 'success', data }, briefingListKey))
      ).toBe(false);
      expect(
        shouldPersistReadCacheQuery(queryLike({ status: 'success', data }, briefingReportKey))
      ).toBe(false);
      expect(
        shouldPersistReadCacheQuery(queryLike({ status: 'success', data }, briefingPreferencesKey))
      ).toBe(false);
    }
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
  it('writes the manifest and query entry in one batched write', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    await persister.persistClient(makePersistedClient({ id: 'u1' }));

    expect(kv.setItems).toHaveBeenCalledTimes(1);
    expect(kv.setItem).not.toHaveBeenCalled();
    const [scope, items] = vi.mocked(kv.setItems).mock.calls[0] ?? [];
    expect(scope).toBe(readCacheScope('u1'));
    const manifestItem = items?.find(item => item.k === 'read-cache');
    const entryItem = items?.find(item => item.k === entryKey(GET_ME_QUERY_KEY));
    expect(manifestItem).toBeDefined();
    expect(entryItem).toBeDefined();
    const manifest = JSON.parse(manifestItem?.value ?? '{}') as {
      format: string;
      buster: string;
      queries: Record<string, { status: string }>;
    };
    expect(manifest.format).toBe('read-cache-manifest-v1');
    expect(manifest.buster).toBe('');
    expect(manifest.queries[hashKey(GET_ME_QUERY_KEY)]?.status).toBe('success');
    expect(JSON.parse(entryItem?.value ?? '{}')).toMatchObject({
      queryKey: GET_ME_QUERY_KEY,
    });
    expect(scopes.get(readCacheScope('u1'))?.get('read-cache')).toBe(manifestItem?.value);
    expect(scopes.get(readCacheScope('u1'))?.get(entryKey(GET_ME_QUERY_KEY))).toBe(
      entryItem?.value
    );
  });

  it('drops an oversized sole query and removes the manifest and stale keys', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    scopes.set(readCacheScope('u1'), new Map([['read-cache', 'stale-blob']]));
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    const oversized = makePersistedClient({ payload: 'x'.repeat(READ_CACHE_MAX_BYTES) });
    await persister.persistClient(oversized);

    // Never written partially: the manifest is removed with any stale keys.
    expect(kv.setItems).not.toHaveBeenCalled();
    const removedKeys = vi.mocked(kv.removeItems).mock.calls.flatMap(([, keys]) => keys);
    expect(removedKeys).toContain('read-cache');
    expect(scopes.get(readCacheScope('u1'))?.has('read-cache')).toBe(false);
  });

  it('applies the 2 MB budget to UTF-8 bytes rather than UTF-16 code units', async () => {
    const { kv } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    // 2 UTF-8 bytes per code point: the UTF-16 length is under 2 MB, but the
    // serialized entry's UTF-8 length is over the budget.
    const oversized = makePersistedClient({
      payload: 'é'.repeat(READ_CACHE_MAX_BYTES / 2),
    });
    expect(JSON.stringify(oversized).length).toBeLessThan(READ_CACHE_MAX_BYTES);
    await persister.persistClient(oversized);

    expect(kv.setItems).not.toHaveBeenCalled();
    const removedKeys = vi.mocked(kv.removeItems).mock.calls.flatMap(([, keys]) => keys);
    expect(removedKeys).toContain('read-cache');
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
  it('serializes and writes once per throttle window, not once per cache change', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    // The query payload's `toJSON` observes every per-query serialization. That
    // is the work the un-throttled per-change path must not do; the write
    // count cannot see it, because only a throttled save reaches storage.
    let querySerializations = 0;
    const payload = {
      id: 'u1',
      toJSON: () => {
        querySerializations += 1;
        return { id: 'u1' };
      },
    };
    const burst: PersistedClient[] = Array.from({ length: 5 }, () => ({
      timestamp: Date.now(),
      buster: '',
      clientState: {
        mutations: [],
        queries: [
          {
            queryHash: hashKey(GET_ME_QUERY_KEY),
            queryKey: GET_ME_QUERY_KEY,
            dehydratedAt: Date.now(),
            state: successState(payload),
          },
        ],
      },
    }));
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    // Five query-cache changes inside one throttle window. Identity
    // serialize/deserialize keeps throttling in the library: the un-throttled
    // per-change path serializes no query at all.
    const inFlight = burst
      .map(client => persister.persistClient(client))
      .filter((pending): pending is Promise<void> => pending !== undefined);
    expect(querySerializations).toBe(0);

    await Promise.all(inFlight);

    // At most one serialization per save (one leading, one trailing), never one
    // per query-cache change.
    expect(querySerializations).toBeLessThanOrEqual(2);
    expect(kv.setItems).toHaveBeenCalledTimes(2);
    const scope = scopes.get(readCacheScope('u1'));
    const storedEntry = scope?.get(entryKey(GET_ME_QUERY_KEY));
    expect(JSON.parse(storedEntry ?? '{}')).toMatchObject({ queryKey: GET_ME_QUERY_KEY });
    const manifest = JSON.parse(scope?.get('read-cache') ?? '{}') as {
      queries: Record<string, unknown>;
    };
    expect(manifest.queries[hashKey(GET_ME_QUERY_KEY)]).toBeDefined();
  });

  it('incremental save: skips unchanged queries and writes only changed entries with the manifest', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const recentKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    let getMeSerializations = 0;
    let repoSerializations = 0;
    const getMeData = {
      id: 'u1',
      toJSON: () => {
        getMeSerializations += 1;
        return { id: 'u1' };
      },
    };
    const repoData = {
      repositories: [],
      toJSON: () => {
        repoSerializations += 1;
        return { repositories: [] };
      },
    };
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, getMeData, 1_000);
    const repoEntry = persistedEntryAt(recentKey, repoData, 1_000);

    await persister.persistClient(storedClient([getMeEntry, repoEntry]));
    expect(getMeSerializations).toBe(1);
    expect(repoSerializations).toBe(1);
    const firstItems = vi.mocked(kv.setItems).mock.calls[0]?.[1] ?? [];
    expect(firstItems.map(item => item.k).sort()).toEqual(
      ['read-cache', entryKey(GET_ME_QUERY_KEY), entryKey(recentKey)].sort()
    );

    getMeSerializations = 0;
    repoSerializations = 0;
    const changedRepoEntry: PersistedEntry = {
      ...repoEntry,
      state: { ...repoEntry.state, dataUpdatedAt: 2_000, dataUpdateCount: 1 },
    };
    await persister.persistClient(storedClient([getMeEntry, changedRepoEntry]));

    // The unchanged query was never serialized and never rewritten; the changed
    // query and manifest land together in one batched setItems call.
    expect(getMeSerializations).toBe(0);
    expect(repoSerializations).toBe(1);
    const secondItems = vi.mocked(kv.setItems).mock.calls[1]?.[1] ?? [];
    expect(secondItems.map(item => item.k).sort()).toEqual(
      ['read-cache', entryKey(recentKey)].sort()
    );
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
  });

  it('does not re-serialize an unchanged oversized query on every save', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const recentKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const payload = 'x'.repeat(READ_CACHE_MAX_BYTES);
    let oversizedSerializations = 0;
    const oversizedData = {
      payload,
      toJSON: () => {
        oversizedSerializations += 1;
        return { payload };
      },
    };
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 1_000);
    const oversizedEntry = persistedEntryAt(recentKey, oversizedData, 2_000);

    await persister.persistClient(storedClient([getMeEntry, oversizedEntry]));
    expect(oversizedSerializations).toBe(1);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(recentKey))).toBe(false);

    oversizedSerializations = 0;
    await persister.persistClient(storedClient([getMeEntry, oversizedEntry]));
    expect(oversizedSerializations).toBe(0);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(recentKey))).toBe(false);
  });

  it('does not re-serialize an unchanged query evicted by the aggregate budget', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const oldKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'old-report' } }];
    const midKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'mid-report' } }];
    const oldPayload = 'a'.repeat(1_200_000);
    let oldSerializations = 0;
    const oldData = {
      context: { organizationId: null },
      payload: oldPayload,
      toJSON: () => {
        oldSerializations += 1;
        return { context: { organizationId: null }, payload: oldPayload };
      },
    };
    const oldEntry = persistedEntryAt(oldKey, oldData, 1_000);
    const midEntry = persistedEntryAt(
      midKey,
      { context: { organizationId: null }, payload: 'b'.repeat(900_000) },
      2_000
    );
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 3_000);

    await persister.persistClient(storedClient([oldEntry, midEntry, getMeEntry]));
    expect(oldSerializations).toBe(1);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(oldKey))).toBe(false);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(midKey))).toBe(true);

    oldSerializations = 0;
    await persister.persistClient(storedClient([oldEntry, midEntry, getMeEntry]));
    expect(oldSerializations).toBe(0);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(oldKey))).toBe(false);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(midKey))).toBe(true);
  });

  it('persists an unchanged evicted query again once the budget frees up', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const oldKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'old-report' } }];
    const midKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'mid-report' } }];
    const oldPayload = 'a'.repeat(1_200_000);
    let oldSerializations = 0;
    const oldData = {
      context: { organizationId: null },
      payload: oldPayload,
      toJSON: () => {
        oldSerializations += 1;
        return { context: { organizationId: null }, payload: oldPayload };
      },
    };
    const oldEntry = persistedEntryAt(oldKey, oldData, 1_000);
    const midEntry = persistedEntryAt(
      midKey,
      { context: { organizationId: null }, payload: 'b'.repeat(900_000) },
      2_000
    );
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 3_000);

    await persister.persistClient(storedClient([oldEntry, midEntry, getMeEntry]));
    expect(oldSerializations).toBe(1);
    expect(scopes.get(readCacheScope('u1'))?.has(entryKey(oldKey))).toBe(false);

    // The query was evicted, not rejected: once the competing entry leaves and
    // the budget fits it again, it is serialized once and published.
    oldSerializations = 0;
    await persister.persistClient(storedClient([oldEntry, getMeEntry]));
    expect(oldSerializations).toBe(1);
    const scope = scopes.get(readCacheScope('u1'));
    expect(scope?.has(entryKey(oldKey))).toBe(true);
    const manifest = JSON.parse(scope?.get('read-cache') ?? '{}') as {
      queries: Record<string, unknown>;
    };
    expect(manifest.queries[hashKey(oldKey)]).toBeDefined();
  });

  it('drops a re-admitted evicted query whose new serialization exceeds the entry budget', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const oldKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'old-report' } }];
    const midKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'mid-report' } }];
    let oversized = false;
    const oldData = {
      context: { organizationId: null },
      payload: 'a'.repeat(1_200_000),
      toJSON: () => ({
        context: { organizationId: null },
        payload: oversized ? 'x'.repeat(READ_CACHE_MAX_BYTES) : 'a'.repeat(1_200_000),
      }),
    };
    const oldEntry = persistedEntryAt(oldKey, oldData, 1_000);
    const midEntry = persistedEntryAt(
      midKey,
      { context: { organizationId: null }, payload: 'b'.repeat(900_000) },
      2_000
    );
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 3_000);

    await persister.persistClient(storedClient([oldEntry, midEntry, getMeEntry]));
    const scope = scopes.get(readCacheScope('u1'));
    expect(scope?.has(entryKey(oldKey))).toBe(false);

    // Same snapshot fields, but a non-snapshot serialization detail now pushes
    // the entry over the entry budget. It must be dropped before publication,
    // not written through an unbounded raw JSON.stringify fallback.
    oversized = true;
    await persister.persistClient(storedClient([oldEntry, getMeEntry]));
    expect(scope?.has(entryKey(oldKey))).toBe(false);
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
    const manifest = JSON.parse(scope?.get('read-cache') ?? '{}') as {
      queries: Record<string, unknown>;
    };
    expect(manifest.queries[hashKey(oldKey)]).toBeUndefined();
    expect(manifest.queries[hashKey(GET_ME_QUERY_KEY)]).toBeDefined();
  });

  it('drops a re-admitted evicted query whose serialization throws without failing the save', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const oldKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'old-report' } }];
    const midKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'mid-report' } }];
    let shouldThrow = false;
    const oldData = {
      context: { organizationId: null },
      payload: 'a'.repeat(1_200_000),
      toJSON: () => {
        if (shouldThrow) {
          throw new Error('serialization failure');
        }
        return { context: { organizationId: null }, payload: 'a'.repeat(1_200_000) };
      },
    };
    const oldEntry = persistedEntryAt(oldKey, oldData, 1_000);
    const midEntry = persistedEntryAt(
      midKey,
      { context: { organizationId: null }, payload: 'b'.repeat(900_000) },
      2_000
    );
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 3_000);

    await persister.persistClient(storedClient([oldEntry, midEntry, getMeEntry]));
    const scope = scopes.get(readCacheScope('u1'));
    expect(scope?.has(entryKey(oldKey))).toBe(false);

    shouldThrow = true;
    await persister.persistClient(storedClient([oldEntry, getMeEntry]));
    expect(scope?.has(entryKey(oldKey))).toBe(false);
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
    const manifest = JSON.parse(scope?.get('read-cache') ?? '{}') as {
      queries: Record<string, unknown>;
    };
    expect(manifest.queries[hashKey(oldKey)]).toBeUndefined();
    expect(manifest.queries[hashKey(GET_ME_QUERY_KEY)]).toBeDefined();
  });

  it('oversized-entry isolation: drops an oversized query without evicting the rest of the cache', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const recentKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const normalEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 1_000);
    const smallEntry = persistedEntryAt(recentKey, { repositories: [] }, 1_000);

    await persister.persistClient(storedClient([normalEntry, smallEntry]));
    const scope = scopes.get(readCacheScope('u1'));
    expect(scope?.has(entryKey(recentKey))).toBe(true);
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);

    const oversizedEntry: PersistedEntry = {
      ...smallEntry,
      state: {
        ...smallEntry.state,
        data: { payload: 'x'.repeat(READ_CACHE_MAX_BYTES) },
        dataUpdatedAt: 2_000,
        dataUpdateCount: 1,
      },
    };
    await persister.persistClient(storedClient([normalEntry, oversizedEntry]));

    const removedKeys = vi.mocked(kv.removeItems).mock.calls.flatMap(([, keys]) => keys);
    expect(removedKeys).toContain(entryKey(recentKey));
    expect(scope?.has(entryKey(recentKey))).toBe(false);
    // The normal query stays cached and was not evicted by the oversized one.
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
    const manifest = JSON.parse(scope?.get('read-cache') ?? '{}') as {
      queries: Record<string, unknown>;
    };
    expect(manifest.queries[hashKey(GET_ME_QUERY_KEY)]).toBeDefined();
    expect(manifest.queries[hashKey(recentKey)]).toBeUndefined();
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

  it('re-checks the publication fence after the first-save manifest read yields', async () => {
    const { kv } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const epoch = currentAuthEpoch();
    const manifestRead = Promise.withResolvers<string | null>();
    kv.getItem.mockImplementationOnce(() => manifestRead.promise);
    const persister = createReadCachePersister({ queryClient, userId: 'u1', epoch });

    const save = persister.persistClient(makePersistedClient({ id: 'u1' }));
    await vi.waitFor(() => {
      expect(kv.getItem).toHaveBeenCalledWith(readCacheScope('u1'), 'read-cache');
    });
    bumpAuthEpoch();
    manifestRead.resolve(null);
    await save;

    expect(kv.setItems).not.toHaveBeenCalled();
  });

  it('does not sweep orphaned entry rows when the fence moves during the manifest read', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const epoch = currentAuthEpoch();
    const scope = readCacheScope('u1');
    const orphanKey = 'read-cache:q:orphaned-hash';
    scopes.set(
      scope,
      new Map([
        ['read-cache', storedManifest([])],
        [orphanKey, '{"orphan":true}'],
      ])
    );
    const listed = Promise.withResolvers<string[]>();
    kv.listKeysByPrefix.mockImplementationOnce(() => listed.promise);
    const persister = createReadCachePersister({ queryClient, userId: 'u1', epoch });

    const save = persister.persistClient(makePersistedClient({ id: 'u1' }));
    await vi.waitFor(() => {
      expect(kv.listKeysByPrefix).toHaveBeenCalledWith(scope, 'read-cache:q:');
    });
    bumpAuthEpoch();
    listed.resolve([orphanKey]);
    await save;

    expect(kv.listEntries).not.toHaveBeenCalled();
    expect(kv.removeItems).not.toHaveBeenCalled();
    expect(kv.setItems).not.toHaveBeenCalled();
    expect(scopes.get(scope)?.has(orphanKey)).toBe(true);
  });

  it('re-checks the publication fence after stale-entry deletion yields before publishing', async () => {
    const { kv, scopes } = createFakeKv();
    const oldKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const oldEntry = persistedEntryAt(oldKey, { repositories: [] }, 1_000);
    const scope = readCacheScope('u1');
    scopes.set(
      scope,
      new Map([
        ['read-cache', storedManifest([oldEntry])],
        [entryKey(oldKey), JSON.stringify(oldEntry)],
      ])
    );
    const deletion = Promise.withResolvers<undefined>();
    kv.removeItems.mockImplementationOnce(async (targetScope, keys) => {
      const bucket = scopes.get(targetScope);
      for (const key of keys) {
        bucket?.delete(key);
      }
      await deletion.promise;
    });
    const queryClient = makeAuthoritativeQueryClient('u1');
    const epoch = currentAuthEpoch();
    const persister = createReadCachePersister({ queryClient, userId: 'u1', epoch });

    const save = persister.persistClient(makePersistedClient({ id: 'u1' }));
    await vi.waitFor(() => {
      expect(kv.removeItems).toHaveBeenCalled();
    });
    bumpAuthEpoch();
    deletion.resolve(undefined);
    await save;

    expect(kv.setItems).not.toHaveBeenCalled();
    expect(scopes.get(scope)?.has(entryKey(oldKey))).toBe(false);
    expect(scopes.get(scope)?.has(entryKey(GET_ME_QUERY_KEY))).toBe(false);
  });
});

describe('manifest layout', () => {
  it('evicts the oldest entries when combined bytes exceed the budget and preserves getMe', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const oldKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'old-report' } }];
    const midKey = [['agentBriefing', 'get'], { type: 'query', input: { reportId: 'mid-report' } }];
    const oldEntry = persistedEntryAt(
      oldKey,
      { context: { organizationId: null }, blob: 'a'.repeat(1_200_000) },
      1_000
    );
    const midEntry = persistedEntryAt(
      midKey,
      { context: { organizationId: null }, blob: 'b'.repeat(900_000) },
      2_000
    );
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 3_000);

    await persister.persistClient(storedClient([oldEntry, midEntry, getMeEntry]));

    const scope = scopes.get(readCacheScope('u1'));
    const manifest = JSON.parse(scope?.get('read-cache') ?? '{}') as {
      queries: Record<string, unknown>;
    };
    expect(manifest.queries[hashKey(GET_ME_QUERY_KEY)]).toBeDefined();
    expect(manifest.queries[hashKey(midKey)]).toBeDefined();
    expect(manifest.queries[hashKey(oldKey)]).toBeUndefined();
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
    expect(scope?.has(entryKey(midKey))).toBe(true);
    expect(scope?.has(entryKey(oldKey))).toBe(false);
  });

  it('removes stale entry keys from an existing manifest before publishing the new manifest', async () => {
    const { kv, scopes } = createFakeKv();
    const oldKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const oldEntry = persistedEntryAt(oldKey, { repositories: [] }, 1_000);
    const scope = readCacheScope('u1');
    scopes.set(
      scope,
      new Map([
        ['read-cache', storedManifest([oldEntry])],
        [entryKey(oldKey), JSON.stringify(oldEntry)],
      ])
    );
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    await persister.persistClient(makePersistedClient({ id: 'u1' }));

    const removedKeys = vi.mocked(kv.removeItems).mock.calls.flatMap(([, keys]) => keys);
    expect(removedKeys).toContain(entryKey(oldKey));
    expect(scopes.get(scope)?.has(entryKey(oldKey))).toBe(false);
    expect(scopes.get(scope)?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
    const removeOrder = vi.mocked(kv.removeItems).mock.invocationCallOrder[0] ?? 0;
    const setOrder = vi.mocked(kv.setItems).mock.invocationCallOrder[0] ?? 0;
    expect(removeOrder).toBeLessThan(setOrder);
  });

  it('leaves the manifest unloaded when the first manifest read fails and retries on the next save', async () => {
    const { kv, scopes } = createFakeKv();
    const oldKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const oldEntry = persistedEntryAt(oldKey, { repositories: [] }, 1_000);
    const scope = readCacheScope('u1');
    scopes.set(
      scope,
      new Map([
        ['read-cache', storedManifest([oldEntry])],
        [entryKey(oldKey), JSON.stringify(oldEntry)],
      ])
    );
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    kv.getItem.mockRejectedValueOnce(new Error('transient open failure'));

    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kv.setItems).not.toHaveBeenCalled();
    expect(scopes.get(scope)?.has(entryKey(oldKey))).toBe(true);

    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kv.setItems).toHaveBeenCalledTimes(1);
    expect(scopes.get(scope)?.has(entryKey(oldKey))).toBe(false);
    expect(scopes.get(scope)?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
  });

  it('sweeps orphaned prefixed rows before replacing an unparseable manifest', async () => {
    const { kv, scopes } = createFakeKv();
    const orphanKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const scope = readCacheScope('u1');
    const orphanEntry = persistedEntryAt(orphanKey, { repositories: [] }, 1_000);
    scopes.set(
      scope,
      new Map([
        ['read-cache', 'not-json'],
        [entryKey(orphanKey), JSON.stringify(orphanEntry)],
      ])
    );
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    await persister.persistClient(makePersistedClient({ id: 'u1' }));

    expect(scopes.get(scope)?.has(entryKey(orphanKey))).toBe(false);
    expect(scopes.get(scope)?.get('read-cache')).toContain('read-cache-manifest-v1');
    expect(scopes.get(scope)?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);
    expect(kv.listKeysByPrefix).toHaveBeenCalledWith(scope, 'read-cache:q:');
    expect(kv.listEntries).not.toHaveBeenCalled();
  });

  it('restores manifest entries in one batched read and skips corrupt or missing entries', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const recentKey = [
      ['cliSessionsV2', 'recentRepositories'],
      { type: 'query', input: { organizationId: null } },
    ];
    const missingKey = [
      ['agentBriefing', 'get'],
      { type: 'query', input: { reportId: 'missing-report' } },
    ];
    const getMeEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 1_000);
    const corruptEntry = persistedEntryAt(recentKey, { repositories: [] }, 1_000);
    const missingEntry = persistedEntryAt(missingKey, { context: { organizationId: null } }, 1_000);
    const scope = readCacheScope('u1');
    scopes.set(
      scope,
      new Map([
        ['read-cache', storedManifest([getMeEntry, corruptEntry, missingEntry])],
        [entryKey(GET_ME_QUERY_KEY), JSON.stringify(getMeEntry)],
        [entryKey(recentKey), '{not-json'],
      ])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toEqual({ id: 'u1' });
    expect(queryClient.getQueryData(recentKey)).toBeUndefined();
    expect(kv.getItems).toHaveBeenCalledTimes(1);
    const [scopeArg, keys] = vi.mocked(kv.getItems).mock.calls[0] ?? [];
    expect(scopeArg).toBe(scope);
    expect(keys).toContain(entryKey(GET_ME_QUERY_KEY));
    expect(keys).toContain(entryKey(recentKey));
    expect(keys).toContain(entryKey(missingKey));
  });

  it('rejects an expired manifest before reading or parsing any entry', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const entry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 1_000);
    const scope = readCacheScope('u1');
    scopes.set(
      scope,
      new Map([
        ['read-cache', storedManifest([entry], Date.now() - READ_CACHE_MAX_AGE_MS - 1)],
        [entryKey(GET_ME_QUERY_KEY), JSON.stringify(entry)],
        ['other', 'keep'],
      ])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(kv.getItems).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toBeUndefined();
    expect(scopes.get(scope)?.has('read-cache')).toBe(false);
    expect(scopes.get(scope)?.has(entryKey(GET_ME_QUERY_KEY))).toBe(false);
    expect(scopes.get(scope)?.has('other')).toBe(true);
  });

  it('does not delete a newer manifest or its entries when cold-start takeover races expired cleanup', async () => {
    const { kv, scopes } = createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const oldEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 1_000);
    const scope = readCacheScope('u1');
    const expiredRaw = storedManifest([oldEntry], Date.now() - READ_CACHE_MAX_AGE_MS - 1);
    const freshEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, Date.now());
    const freshRaw = storedManifest([freshEntry], Date.now());
    scopes.set(
      scope,
      new Map([
        ['read-cache', expiredRaw],
        [entryKey(GET_ME_QUERY_KEY), JSON.stringify(oldEntry)],
      ])
    );
    const manifestRead = Promise.withResolvers<string | null>();
    kv.getItem.mockImplementationOnce(() => manifestRead.promise);
    const queryClient = new QueryClient();

    const restore = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(kv.getItem).toHaveBeenCalledWith(scope, 'read-cache');
    });
    // The authenticated mount takes over and publishes a fresh snapshot before
    // the old read's cleanup runs.
    takeOverColdStartRestore();
    scopes.set(
      scope,
      new Map([
        ['read-cache', freshRaw],
        [entryKey(GET_ME_QUERY_KEY), JSON.stringify(freshEntry)],
      ])
    );
    manifestRead.resolve(expiredRaw);
    await restore;

    expect(scopes.get(scope)?.get('read-cache')).toBe(freshRaw);
    expect(scopes.get(scope)?.get(entryKey(GET_ME_QUERY_KEY))).toBe(JSON.stringify(freshEntry));
  });

  it('keeps a manifest replaced while an expired read is in flight and its entries', async () => {
    const { kv, scopes } = createFakeKv();
    const oldEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, 1_000);
    const freshEntry = persistedEntryAt(GET_ME_QUERY_KEY, { id: 'u1' }, Date.now());
    const scope = readCacheScope('u1');
    const expiredRaw = storedManifest([oldEntry], Date.now() - READ_CACHE_MAX_AGE_MS - 1);
    const freshRaw = storedManifest([freshEntry], Date.now());
    scopes.set(
      scope,
      new Map([
        ['read-cache', expiredRaw],
        [entryKey(GET_ME_QUERY_KEY), JSON.stringify(oldEntry)],
      ])
    );
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    const manifestRead = Promise.withResolvers<string | null>();
    kv.getItem.mockImplementationOnce(() => manifestRead.promise);

    const restore = persister.restoreClient();
    await vi.waitFor(() => {
      expect(kv.getItem).toHaveBeenCalledWith(scope, 'read-cache');
    });
    scopes.set(
      scope,
      new Map([
        ['read-cache', freshRaw],
        [entryKey(GET_ME_QUERY_KEY), JSON.stringify(freshEntry)],
      ])
    );
    manifestRead.resolve(expiredRaw);
    await restore;

    expect(scopes.get(scope)?.get('read-cache')).toBe(freshRaw);
    expect(scopes.get(scope)?.get(entryKey(GET_ME_QUERY_KEY))).toBe(JSON.stringify(freshEntry));
  });

  it('still restores a legacy single-blob value on upgrade', async () => {
    createFakeKv();
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const scope = readCacheScope('u1');
    // Legacy layout from an earlier build: one whole PersistedClient JSON blob
    // under `read-cache` with no per-query entries.
    kvMock.scopes.set(
      scope,
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const queryClient = new QueryClient();

    await restorePersistedCacheOnColdStart(queryClient);

    expect(queryClient.getQueryData(GET_ME_QUERY_KEY)).toEqual({ id: 'u1' });
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });

  it('removes the manifest and every referenced entry on removeClient', async () => {
    const { scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    const scope = scopes.get(readCacheScope('u1'));
    expect(scope?.has('read-cache')).toBe(true);
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(true);

    await persister.removeClient();

    expect(scope?.has('read-cache')).toBe(false);
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(false);
  });

  it('sweeps orphaned prefixed rows on removeClient even when a valid manifest exists', async () => {
    const { kv, scopes } = createFakeKv();
    const queryClient = makeAuthoritativeQueryClient('u1');
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    const scope = scopes.get(readCacheScope('u1'));
    const orphanKey = 'read-cache:q:orphaned-hash';
    const unrelatedKey = 'other';
    scope?.set(orphanKey, '{"orphan":true}');
    scope?.set(unrelatedKey, 'keep');

    await persister.removeClient();

    expect(scope?.has('read-cache')).toBe(false);
    expect(scope?.has(entryKey(GET_ME_QUERY_KEY))).toBe(false);
    expect(scope?.has(orphanKey)).toBe(false);
    expect(scope?.has(unrelatedKey)).toBe(true);
    expect(kv.listKeysByPrefix).toHaveBeenCalledWith(readCacheScope('u1'), 'read-cache:q:');
    expect(kv.listEntries).not.toHaveBeenCalled();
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
    expect(kv.removeItem).toHaveBeenCalledWith(readCacheScope('u1'), 'read-cache');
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

    expect(kv.removeItem).toHaveBeenCalledWith(readCacheScope('u1'), 'read-cache');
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
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const restoreRead: { resolve: ((value: string | null) => void) | null } = { resolve: null };
    kv.getItem.mockImplementationOnce(
      async () =>
        new Promise<string | null>(resolve => {
          restoreRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(kv.getItem).toHaveBeenCalled();
    });
    // The mount takes over while the KV read is still in flight: the restore
    // must not hydrate after the authoritative identity has taken over, but the
    // hint account it already read is still reported so its data can be cleared.
    expect(takeOverColdStartRestore()).toBeNull();
    expect(takeOverColdStartHint()).toEqual({ kind: 'resolved', userId: 'u1' });
    restoreRead.resolve?.(JSON.stringify(makePersistedClient({ id: 'u1' })));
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
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const restoreRead: { resolve: ((value: string | null) => void) | null } = { resolve: null };
    kv.getItem.mockImplementationOnce(
      async () =>
        new Promise<string | null>(resolve => {
          restoreRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(kv.getItem).toHaveBeenCalled();
    });
    // A sign-out (or sign-in) bumps the epoch while the KV read is in flight,
    // before the authenticated mount takes over: the restore must not hydrate
    // the hint account into the query client.
    bumpAuthEpoch();
    restoreRead.resolve?.(JSON.stringify(makePersistedClient({ id: 'u1' })));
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
    scopes.set(
      readCacheScope('u1'),
      new Map([['read-cache', JSON.stringify(makePersistedClient({ id: 'u1' }))]])
    );
    const restoreRead: { resolve: ((value: string | null) => void) | null } = { resolve: null };
    kv.getItem.mockImplementationOnce(
      async () =>
        new Promise<string | null>(resolve => {
          restoreRead.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();

    const restorePromise = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(kv.getItem).toHaveBeenCalled();
    });

    await clearCacheScopeForSignOut('u1');
    restoreRead.resolve?.(JSON.stringify(makePersistedClient({ id: 'u1' })));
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
