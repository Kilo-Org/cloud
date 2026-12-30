/* eslint-disable max-lines -- the briefing cache save/restore and membership-pruning cases share one mocked storage harness */
import { type BriefingPreferences, type BriefingReport } from '@kilocode/app-shared/agent-briefing';
import { QueryClient } from '@tanstack/react-query';
import {
  persistQueryClientRestore,
  persistQueryClientSave,
} from '@tanstack/react-query-persist-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { purgeInaccessibleBriefingCache } from './agent-briefing-cache';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  createReadCachePersister,
  readCacheScope,
  shouldPersistReadCacheQuery,
} from '@/lib/persist/read-cache';

const storage = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    getItem: vi.fn(async (scope: string, key: string) => {
      await Promise.resolve();
      return values.get(`${scope}/${key}`) ?? null;
    }),
    setItem: vi.fn(async (scope: string, key: string, value: string) => {
      values.set(`${scope}/${key}`, value);
      await Promise.resolve();
    }),
    removeItem: vi.fn(async (scope: string, key: string) => {
      values.delete(`${scope}/${key}`);
      await Promise.resolve();
    }),
    getItems: vi.fn(async (scope: string, keys: readonly string[]) => {
      await Promise.resolve();
      const found = new Map<string, string>();
      for (const key of keys) {
        const value = values.get(`${scope}/${key}`);
        if (value !== undefined) {
          found.set(key, value);
        }
      }
      return found;
    }),
    setItems: vi.fn(async (scope: string, items: readonly { k: string; value: string }[]) => {
      await Promise.resolve();
      for (const item of items) {
        values.set(`${scope}/${item.k}`, item.value);
      }
    }),
    removeItems: vi.fn(async (scope: string, keys: readonly string[]) => {
      await Promise.resolve();
      for (const key of keys) {
        values.delete(`${scope}/${key}`);
      }
    }),
    listEntries: vi.fn(async (scope: string) => {
      await Promise.resolve();
      const prefix = `${scope}/`;
      return [...values.keys()]
        .filter(key => key.startsWith(prefix))
        .map(key => ({ k: key.slice(prefix.length), updatedAt: 0 }));
    }),
    listKeysByPrefix: vi.fn(async (scope: string, prefix: string) => {
      await Promise.resolve();
      const scopePrefix = `${scope}/`;
      return [...values.keys()]
        .filter(key => key.startsWith(scopePrefix))
        .map(key => key.slice(scopePrefix.length))
        .filter(key => key.startsWith(prefix))
        .sort();
    }),
  };
});
vi.mock('@/lib/persist/encrypted-kv', () => storage);
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => {
    await Promise.resolve();
    return null;
  }),
  setItemAsync: vi.fn(async () => {
    await Promise.resolve();
  }),
  deleteItemAsync: vi.fn(async () => {
    await Promise.resolve();
  }),
}));

const userKey = [['user', 'getMe'], { type: 'query' }] as const;
const repositoriesKey = [['cliSessionsV2', 'recentRepositories'], { type: 'query' }] as const;
const listKey = [
  ['agentBriefing', 'list'],
  { type: 'query', input: { scope: 'all', currentOnly: true, limit: 30 } },
] as const;
const historyKey = [
  ['agentBriefing', 'list'],
  { type: 'infinite', input: { scope: 'all', currentOnly: false, limit: 30 } },
] as const;
const preferencesKey = [
  ['agentBriefing', 'preferences'],
  { type: 'query', input: { timezone: 'UTC' } },
] as const;
const deniedListKey = [
  ['agentBriefing', 'list'],
  {
    type: 'query',
    input: { scope: 'organization', organizationId: 'denied', currentOnly: true, limit: 1 },
  },
] as const;

function report(id: string, organizationId: string | null): BriefingReport {
  return {
    id,
    createdAt: '2026-10-15T08:00:00Z',
    capturedAt: '2026-10-15T08:00:00Z',
    truncated: false,
    timezone: 'UTC',
    context: {
      id: organizationId ?? 'personal',
      organizationId,
      name: organizationId ?? 'Personal',
    },
    localDate: '2026-10-15',
    nightStartAt: '2026-10-14T22:00:00Z',
    cutoffAt: '2026-10-15T08:00:00Z',
    morningEndAt: '2026-10-15T12:00:00Z',
    publishedAt: '2026-10-15T08:00:00Z',
    updatedAt: '2026-10-15T08:00:00Z',
    expiresAt: '2026-10-15T12:00:00Z',
    readAt: null,
    dismissedAt: null,
    scorecard: { sessions: 1, pullRequests: 0, blockers: 0 },
    coverage: {
      activity: 'partial',
      pullRequests: 'partial',
      blockers: 'partial',
    },
    sessions: [],
    sources: [],
    summary: {
      status: 'ready',
      text: `${id}-private-summary`,
      model: 'model',
      costMicrodollars: 1,
      chargeStatus: 'settled',
      estimatedCostMicrodollars: 1,
      startedAt: '2026-10-15T08:00:00Z',
      finishedAt: '2026-10-15T08:01:00Z',
      error: null,
    },
  };
}

function reportKey(reportId: string) {
  return [['agentBriefing', 'get'], { type: 'query', input: { reportId } }] as const;
}

function clientWithReports(reports: BriefingReport[]) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  client.setQueryData(userKey, { id: 'user-1' });
  client.setQueryData(repositoriesKey, [{ gitUrl: 'https://example.test/keep-this-repository' }]);
  client.setQueryData(listKey, { reports, nextCursor: null });
  client.setQueryData(historyKey, {
    pages: [{ reports, nextCursor: null }],
    pageParams: [undefined],
  });
  client.setQueryData<BriefingPreferences>(preferencesKey, {
    timezone: 'UTC',
    nightStart: '22:00',
    morningStart: '08:00',
    morningEnd: '12:00',
    language: 'en',
    notificationsEnabled: false,
    defaultModel: 'model',
    contexts: reports.map(item => ({
      context: item.context,
      enabled: false,
      model: 'model',
      maxDurationSeconds: 600,
      maxSpendMicrodollars: 2_000_000,
    })),
  });
  for (const item of reports) {
    client.setQueryData(reportKey(item.id), item);
  }
  return client;
}

describe('scoped briefing cache access loss', () => {
  beforeEach(() => {
    storage.values.clear();
    vi.clearAllMocks();
    setSignOutActive(false);
  });

  it('preserves Personal and unrelated cached data through encrypted save and restore', async () => {
    const personal = report('personal-report', null);
    const allowed = report('allowed-report', 'allowed');
    const denied = report('denied-report', 'denied');
    const client = clientWithReports([personal, denied, allowed]);
    client.setQueryData(deniedListKey, { reports: [], nextCursor: null });
    await expect(
      purgeInaccessibleBriefingCache(client, { userId: 'user-1', authEpoch: currentAuthEpoch() }, [
        'allowed',
      ])
    ).resolves.toBe(true);
    expect(client.getQueryData(reportKey(denied.id))).toBeUndefined();
    expect(client.getQueryData(deniedListKey)).toBeUndefined();
    expect(client.getQueryData(listKey)).toEqual({
      reports: [personal, allowed],
      nextCursor: null,
    });
    expect(client.getQueryData(historyKey)).toEqual({
      pages: [{ reports: [personal, allowed], nextCursor: null }],
      pageParams: [undefined],
    });
    expect(
      client
        .getQueryData<BriefingPreferences>(preferencesKey)
        ?.contexts.map(item => item.context.organizationId)
    ).toEqual([null, 'allowed']);
    const scopePrefix = `${readCacheScope('user-1')}/`;
    const persisted = [...storage.values.entries()]
      .filter(([key]) => key.startsWith(scopePrefix))
      .map(([, value]) => value)
      .join('\n');
    expect(persisted).toContain('personal-report-private-summary');
    expect(persisted).not.toContain('denied-report-private-summary');
    // An organization payload is read from the server after a cold start, so it
    // is never part of the restored snapshot.
    expect(persisted).not.toContain('allowed-report-private-summary');
    const restored = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    await persistQueryClientRestore({
      queryClient: restored,
      persister: createReadCachePersister({
        queryClient: restored,
        userId: 'user-1',
        epoch: currentAuthEpoch(),
      }),
    });
    expect(restored.getQueryData(reportKey(personal.id))).toEqual(personal);
    expect(restored.getQueryData(reportKey(allowed.id))).toBeUndefined();
    expect(restored.getQueryData(reportKey(denied.id))).toBeUndefined();
    expect(restored.getQueryData(repositoriesKey)).toEqual([
      { gitUrl: 'https://example.test/keep-this-repository' },
    ]);
    client.clear();
    restored.clear();
  });

  it('restores a saved snapshot whose briefing rows all belong to personal context', async () => {
    const personal = report('personal-report', null);
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    client.setQueryData(userKey, { id: 'user-1' });
    client.setQueryData(listKey, { reports: [personal], nextCursor: null });
    client.setQueryData(reportKey(personal.id), personal);
    client.setQueryData<BriefingPreferences>(preferencesKey, {
      timezone: 'UTC',
      nightStart: '22:00',
      morningStart: '08:00',
      morningEnd: '12:00',
      language: 'en',
      notificationsEnabled: false,
      defaultModel: 'model',
      contexts: [
        {
          context: personal.context,
          enabled: true,
          model: 'model',
          maxDurationSeconds: 600,
          maxSpendMicrodollars: 2_000_000,
        },
      ],
    });
    await persistQueryClientSave({
      queryClient: client,
      persister: createReadCachePersister({
        queryClient: client,
        userId: 'user-1',
        epoch: currentAuthEpoch(),
      }),
      dehydrateOptions: {
        shouldDehydrateQuery: shouldPersistReadCacheQuery,
        shouldDehydrateMutation: () => false,
      },
    });
    const restored = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    await persistQueryClientRestore({
      queryClient: restored,
      persister: createReadCachePersister({
        queryClient: restored,
        userId: 'user-1',
        epoch: currentAuthEpoch(),
      }),
    });
    expect(restored.getQueryData(listKey)).toEqual({ reports: [personal], nextCursor: null });
    expect(restored.getQueryData(reportKey(personal.id))).toEqual(personal);
    expect(
      restored
        .getQueryData<BriefingPreferences>(preferencesKey)
        ?.contexts.map(item => item.context.organizationId)
    ).toEqual([null]);
    client.clear();
    restored.clear();
  });

  it('does not rewrite or delete offline cache merely because an unrelated billing-only membership exists', async () => {
    const personal = report('personal-report', null);
    const allowed = report('allowed-report', 'allowed');
    const client = clientWithReports([personal, allowed]);
    const diskKey = `${readCacheScope('user-1')}/read-cache`;
    storage.values.set(diskKey, 'existing-offline-cache');
    await expect(
      purgeInaccessibleBriefingCache(client, { userId: 'user-1', authEpoch: currentAuthEpoch() }, [
        'allowed',
      ])
    ).resolves.toBe(false);
    expect(client.getQueryData(reportKey(personal.id))).toEqual(personal);
    expect(client.getQueryData(reportKey(allowed.id))).toEqual(allowed);
    expect(storage.values.get(diskKey)).toBe('existing-offline-cache');
    expect(storage.setItems).not.toHaveBeenCalled();
    expect(storage.removeItems).not.toHaveBeenCalled();
    client.clear();
  });

  it('does not publish a cache rewrite after logout begins', async () => {
    const client = clientWithReports([report('denied-report', 'denied')]);
    setSignOutActive(true);
    await expect(
      purgeInaccessibleBriefingCache(
        client,
        { userId: 'user-1', authEpoch: currentAuthEpoch() },
        []
      )
    ).resolves.toBe(false);
    expect(storage.setItems).not.toHaveBeenCalled();
    client.clear();
  });
});
