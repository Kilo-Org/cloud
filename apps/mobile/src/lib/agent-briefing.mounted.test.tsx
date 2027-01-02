/* eslint-disable max-lines -- the invalidation prune and polling suites share one mounted harness and query mock. */
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type BriefingReport,
  useBriefingDismissals,
  useBriefingInvalidation,
  useBriefings,
} from '@/lib/agent-briefing';
import { BRIEFING_DISMISSALS_KEY } from '@/lib/agent-briefing-dismissals';
import { readCacheScope } from '@/lib/persist/cache-scope';
import { act, TestRenderer } from '@/test/renderer';

// The prune is best-effort and runs off-render, so the only things to observe
// are the query cache and the one persisted read-cache blob: the suite mounts a
// probe over a real QueryClient and asserts on both.
const USER_ID = 'user-1';
// Mounted tests run without a DOM, so TanStack Query treats this project as a
// server and never schedules refetch intervals unless the suite opts out.
const isServerAtImport = environmentManager.isServer();

type Membership = { organizationId: string; role: string };
type MembershipsRead = { isSuccess: boolean; data: Membership[] | undefined };

const announceForAccessibility = vi.hoisted(() => vi.fn());
const sonnerToast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

const state = vi.hoisted(() => {
  const memberships: MembershipsRead = {
    isSuccess: true,
    data: [{ organizationId: 'allowed', role: 'member' }],
  };
  return {
    memberships,
    routeFocused: true,
    listRequest: vi.fn<() => Promise<unknown>>(),
  };
});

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
vi.mock('sonner-native', () => ({ toast: sonnerToast }));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/auth/auth-context', () => ({
  // The epoch the app starts at, which is the one the publication fence accepts.
  useAuth: () => ({ authEpoch: 0, hasSession: true, isSigningOut: false }),
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => state.memberships,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));
vi.mock('@/lib/navigation/route-focus', () => ({
  useRouteFocused: () => state.routeFocused,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      pathKey: () => ['agentBriefing'],
      list: {
        queryOptions: (input: unknown) => ({
          queryKey: [['agentBriefing', 'list'], { type: 'query', input }],
          queryFn: state.listRequest,
        }),
      },
    },
  }),
}));

const USER_KEY = [['user', 'getMe'], { type: 'query' }] as const;
const LIST_KEY = [
  ['agentBriefing', 'list'],
  { type: 'query', input: { scope: 'all', currentOnly: true, limit: 30 } },
] as const;
const ALLOWED_LIST_KEY = [
  ['agentBriefing', 'list'],
  {
    type: 'query',
    input: { scope: 'organization', organizationId: 'allowed', currentOnly: true, limit: 1 },
  },
] as const;
const DENIED_LIST_KEY = [
  ['agentBriefing', 'list'],
  {
    type: 'query',
    input: { scope: 'organization', organizationId: 'denied', currentOnly: true, limit: 1 },
  },
] as const;
const PERSONAL_REPORT_KEY = [
  ['agentBriefing', 'get'],
  { type: 'query', input: { reportId: 'personal-report' } },
] as const;

// Only the fields the prune and the restore allowlist read: the context an entry
// belongs to, and the summary text a persisted snapshot must keep.
const PERSONAL_REPORT = {
  id: 'personal-report',
  context: { organizationId: null },
  summary: { text: 'personal-report-private-summary' },
};
const ALLOWED_REPORT = {
  id: 'allowed-report',
  context: { organizationId: 'allowed' },
  summary: { text: 'allowed-report-private-summary' },
};
const DENIED_REPORT = {
  id: 'denied-report',
  context: { organizationId: 'denied' },
  summary: { text: 'denied-report-private-summary' },
};

const seededList = { reports: [PERSONAL_REPORT, ALLOWED_REPORT], nextCursor: null };
const seededAllowedList = { reports: [ALLOWED_REPORT], nextCursor: null };
const seededDeniedList = { reports: [DENIED_REPORT], nextCursor: null };

function seededClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  // `purgeInaccessibleBriefingCache` reads the owner from this cached identity.
  client.setQueryData(USER_KEY, { id: USER_ID });
  client.setQueryData(LIST_KEY, seededList);
  client.setQueryData(ALLOWED_LIST_KEY, seededAllowedList);
  client.setQueryData(DENIED_LIST_KEY, seededDeniedList);
  client.setQueryData(PERSONAL_REPORT_KEY, PERSONAL_REPORT);
  return client;
}

function InvalidationProbe({ error }: { error: unknown }) {
  useBriefingInvalidation(error);
  return null;
}

type Mounted = { unmount: () => void };

async function mount(client: QueryClient, error: unknown): Promise<Mounted> {
  const pending: { renderer: TestRenderer.ReactTestRenderer | undefined } = {
    renderer: undefined,
  };
  await act(async () => {
    pending.renderer = TestRenderer.create(
      createElement(QueryClientProvider, { client }, createElement(InvalidationProbe, { error }))
    );
    await Promise.resolve();
  });
  const renderer = pending.renderer;
  if (!renderer) {
    throw new Error('The probe did not mount');
  }
  return {
    unmount: () => {
      act(() => {
        renderer.unmount();
      });
      client.clear();
    },
  };
}

/** Flush the effect's best-effort continuation before asserting on it. */
async function flushEffect(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

const forbidden = { data: { code: 'FORBIDDEN' } };

function briefingReport(status: string, organizationId: string | null = null) {
  return {
    id: `report-${status}`,
    context: { organizationId },
    summary: { status },
  };
}

function BriefingsProbe({ organizationId }: { organizationId: string | null }) {
  useBriefings(organizationId);
  return null;
}

async function mountBriefings(client: QueryClient, organizationId: string | null = null) {
  const element = () =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(BriefingsProbe, { organizationId })
    );
  const pending: { renderer: TestRenderer.ReactTestRenderer | undefined } = {
    renderer: undefined,
  };
  await act(async () => {
    pending.renderer = TestRenderer.create(element());
    await Promise.resolve();
  });
  const renderer = pending.renderer;
  if (!renderer) {
    throw new Error('The briefings probe did not mount');
  }
  return {
    update: async () => {
      await act(async () => {
        renderer.update(element());
        await Promise.resolve();
      });
    },
    unmount: () => {
      act(() => {
        renderer.unmount();
      });
      client.clear();
    },
  };
}

async function advanceBy(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useBriefingInvalidation', () => {
  beforeEach(() => {
    storage.values.clear();
    vi.clearAllMocks();
    state.memberships = {
      isSuccess: true,
      data: [{ organizationId: 'allowed', role: 'member' }],
    };
  });

  it('drops only the denied organization and keeps every readable briefing entry', async () => {
    const client = seededClient();
    const mounted = await mount(client, forbidden);

    await flushEffect();
    expect(storage.removeItems).not.toHaveBeenCalled();
    // A prune that changes anything re-persists the remaining snapshot, which is
    // how the hook's off-render work announces it finished.
    await vi.waitFor(() => {
      expect(storage.setItems).toHaveBeenCalled();
    });

    expect(client.getQueryData(LIST_KEY)).toEqual(seededList);
    expect(client.getQueryData(PERSONAL_REPORT_KEY)).toEqual(PERSONAL_REPORT);
    expect(client.getQueryData(ALLOWED_LIST_KEY)).toEqual(seededAllowedList);
    expect(client.getQueryData(DENIED_LIST_KEY)).toBeUndefined();
    const scopePrefix = `${readCacheScope(USER_ID)}/`;
    const persisted = [...storage.values.entries()]
      .filter(([key]) => key.startsWith(scopePrefix))
      .map(([, value]) => value)
      .join('\n');
    expect(persisted).toContain('personal-report-private-summary');
    mounted.unmount();
  });

  it('prunes nothing while the membership list has not settled', async () => {
    state.memberships = { isSuccess: false, data: undefined };
    const client = seededClient();
    const mounted = await mount(client, forbidden);

    // An unsettled list would make every organization look inaccessible, so the
    // hook must wait for it rather than guess.
    await flushEffect();

    expect(client.getQueryData(LIST_KEY)).toEqual(seededList);
    expect(client.getQueryData(PERSONAL_REPORT_KEY)).toEqual(PERSONAL_REPORT);
    expect(client.getQueryData(ALLOWED_LIST_KEY)).toEqual(seededAllowedList);
    expect(client.getQueryData(DENIED_LIST_KEY)).toEqual(seededDeniedList);
    expect(storage.removeItems).not.toHaveBeenCalled();
    expect(storage.setItems).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('prunes nothing for an error that is not an access denial', async () => {
    const client = seededClient();
    const mounted = await mount(client, {
      data: { code: 'INTERNAL_SERVER_ERROR' },
    });

    await flushEffect();

    expect(client.getQueryData(LIST_KEY)).toEqual(seededList);
    expect(client.getQueryData(PERSONAL_REPORT_KEY)).toEqual(PERSONAL_REPORT);
    expect(client.getQueryData(ALLOWED_LIST_KEY)).toEqual(seededAllowedList);
    expect(client.getQueryData(DENIED_LIST_KEY)).toEqual(seededDeniedList);
    expect(storage.removeItems).not.toHaveBeenCalled();
    expect(storage.setItems).not.toHaveBeenCalled();
    mounted.unmount();
  });
});

function freshClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

type DismissalsHandle = ReturnType<typeof useBriefingDismissals>;
const dismissalsHandles: DismissalsHandle[] = [];

function DismissalsProbe({ index }: { index: number }) {
  dismissalsHandles[index] = useBriefingDismissals();
  return null;
}

async function mountDismissals(client: QueryClient): Promise<Mounted> {
  const element = () =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(DismissalsProbe, { index: 0 }),
      createElement(DismissalsProbe, { index: 1 })
    );
  const pending: { renderer: TestRenderer.ReactTestRenderer | undefined } = {
    renderer: undefined,
  };
  await act(async () => {
    pending.renderer = TestRenderer.create(element());
    await Promise.resolve();
  });
  const renderer = pending.renderer;
  if (!renderer) {
    throw new Error('The dismissals probe did not mount');
  }
  return {
    unmount: () => {
      act(() => {
        renderer.unmount();
      });
      client.clear();
    },
  };
}

function dismissibleReport(reportId: string): BriefingReport {
  return {
    id: reportId,
    context: { organizationId: null },
    morningEndAt: new Date(Date.now() + 3_600_000).toISOString(),
  } as unknown as BriefingReport;
}

function dismissalsClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  });
}

describe('useBriefingDismissals write serialization', () => {
  beforeEach(() => {
    storage.values.clear();
    vi.clearAllMocks();
    storage.setItem.mockReset();
    storage.setItem.mockImplementation(async (scope, key, value) => {
      storage.values.set(`${scope}/${key}`, value);
      await Promise.resolve();
    });
    dismissalsHandles.length = 0;
  });

  it('does not overwrite the persisted journal before it has loaded', async () => {
    const client = dismissalsClient();
    const existing = {
      reportId: 'report-existing',
      organizationId: null,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      synced: false,
    };
    const releaseRead: { current: (() => void) | undefined } = { current: undefined };
    storage.getItem.mockImplementationOnce(
      () =>
        new Promise<string | null>(resolve => {
          releaseRead.current = () => {
            resolve(JSON.stringify([existing]));
          };
        })
    );
    const mounted = await mountDismissals(client);
    const first = dismissalsHandles[0];
    if (!first) {
      throw new Error('The dismissals hook did not mount');
    }
    await vi.waitFor(() => {
      expect(releaseRead.current).toBeDefined();
    });

    first.dismiss(dismissibleReport('report-new'));
    await act(async () => {
      for (let tick = 0; tick < 32; tick += 1) {
        // eslint-disable-next-line no-await-in-loop -- let a skipped write settle
        await Promise.resolve();
      }
    });
    // The journal read is still in flight; a dismissal must not replace the
    // stored journal with a lone optimistic entry.
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(client.getQueryData(['agent-briefing-dismissals', USER_ID])).toBeUndefined();

    releaseRead.current?.();
    await vi.waitFor(() => {
      expect(
        client.getQueryData<{ reportId: string }[]>(['agent-briefing-dismissals', USER_ID])
      ).toEqual([existing]);
    });
    expect(storage.setItem).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('serializes writes across hook instances and applies each to the latest journal', async () => {
    const client = dismissalsClient();
    client.setQueryData(['agent-briefing-dismissals', USER_ID], []);
    const releases: (() => void)[] = [];
    storage.setItem.mockImplementation(async (scope, key, value) => {
      await new Promise<void>(resolve => {
        releases.push(() => {
          storage.values.set(`${scope}/${key}`, value);
          resolve();
        });
      });
    });
    const mounted = await mountDismissals(client);
    const first = dismissalsHandles[0];
    const second = dismissalsHandles[1];
    if (!first || !second) {
      throw new Error('The dismissals hooks did not mount');
    }

    first.dismiss(dismissibleReport('report-A'));
    await vi.waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledTimes(1);
    });
    second.dismiss(dismissibleReport('report-B'));
    await flushEffect();
    // The second hook waits behind the first write for this account.
    expect(storage.setItem).toHaveBeenCalledTimes(1);

    releases.shift()?.();
    await vi.waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledTimes(2);
    });
    releases.shift()?.();
    await vi.waitFor(() => {
      const stored = JSON.parse(
        storage.values.get(`${readCacheScope(USER_ID)}/${BRIEFING_DISMISSALS_KEY}`) ?? '[]'
      ) as { reportId: string }[];
      expect(stored.map(entry => entry.reportId)).toEqual(['report-A', 'report-B']);
    });
    mounted.unmount();
  });

  it('does not persist a later optimistic dismissal from an older in-flight write', async () => {
    const client = dismissalsClient();
    client.setQueryData(['agent-briefing-dismissals', USER_ID], []);
    const writes: string[] = [];
    const releaseFirst: { current: (() => void) | undefined } = { current: undefined };
    storage.setItem.mockImplementation(async (scope, key, value) => {
      writes.push(value);
      if (writes.length === 1) {
        await new Promise<void>(resolve => {
          releaseFirst.current = () => {
            storage.values.set(`${scope}/${key}`, value);
            resolve();
          };
        });
        return;
      }
      if (writes.length === 2) {
        throw new Error('second journal write failed');
      }
      storage.values.set(`${scope}/${key}`, value);
    });
    const mounted = await mountDismissals(client);
    const first = dismissalsHandles[0];
    const second = dismissalsHandles[1];
    if (!first || !second) {
      throw new Error('The dismissals hooks did not mount');
    }

    // Both dismissals are issued before either write settles.
    first.dismiss(dismissibleReport('report-A'));
    second.dismiss(dismissibleReport('report-B'));
    await vi.waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledTimes(1);
    });
    // The second optimistic entry must not leak into the first write's snapshot.
    expect(JSON.parse(writes[0] ?? '[]')).toHaveLength(1);

    releaseFirst.current?.();
    await vi.waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      const cached = client.getQueryData<{ reportId: string }[]>([
        'agent-briefing-dismissals',
        USER_ID,
      ]);
      expect(cached?.map(entry => entry.reportId)).toEqual(['report-A']);
    });

    // The second write failed and rolled back its optimistic entry; the disk
    // journal must still contain only the durable first dismissal.
    const stored = JSON.parse(
      storage.values.get(`${readCacheScope(USER_ID)}/${BRIEFING_DISMISSALS_KEY}`) ?? '[]'
    ) as { reportId: string }[];
    expect(stored.map(entry => entry.reportId)).toEqual(['report-A']);
    expect(
      writes.map(value => (JSON.parse(value) as { reportId: string }[]).map(e => e.reportId))
    ).toEqual([['report-A'], ['report-A', 'report-B']]);
    mounted.unmount();
  });

  it('announces a failed dismissal save and rolls back the optimistic entry', async () => {
    const client = dismissalsClient();
    client.setQueryData(['agent-briefing-dismissals', USER_ID], []);
    storage.setItem.mockRejectedValueOnce(new Error('journal write failed'));
    const mounted = await mountDismissals(client);
    const first = dismissalsHandles[0];
    if (!first) {
      throw new Error('The dismissals hook did not mount');
    }

    first.dismiss(dismissibleReport('report-A'));
    await vi.waitFor(() => {
      expect(sonnerToast.error).toHaveBeenCalledTimes(1);
    });

    expect(sonnerToast.error.mock.calls[0]?.[0]).toBe('common.couldNotSaveSetting');
    expect(announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(announceForAccessibility).toHaveBeenCalledWith('common.couldNotSaveSetting');
    expect(
      client.getQueryData<{ reportId: string }[]>(['agent-briefing-dismissals', USER_ID])
    ).toEqual([]);
    mounted.unmount();
  });

  it('does not let a failed older write roll back a later dismissal', async () => {
    const client = dismissalsClient();
    client.setQueryData(['agent-briefing-dismissals', USER_ID], []);
    const rejectFirst: { current: ((error: Error) => void) | undefined } = { current: undefined };
    storage.setItem.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst.current = reject;
        })
    );
    const mounted = await mountDismissals(client);
    const first = dismissalsHandles[0];
    const second = dismissalsHandles[1];
    if (!first || !second) {
      throw new Error('The dismissals hooks did not mount');
    }

    first.dismiss(dismissibleReport('report-A'));
    await vi.waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledTimes(1);
    });
    second.dismiss(dismissibleReport('report-B'));
    await flushEffect();
    expect(storage.setItem).toHaveBeenCalledTimes(1);

    rejectFirst.current?.(new Error('journal write failed'));
    await vi.waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      const stored = JSON.parse(
        storage.values.get(`${readCacheScope(USER_ID)}/${BRIEFING_DISMISSALS_KEY}`) ?? '[]'
      ) as { reportId: string }[];
      expect(stored.map(entry => entry.reportId)).toEqual(['report-B']);
    });
    const cached = client.getQueryData<{ reportId: string }[]>([
      'agent-briefing-dismissals',
      USER_ID,
    ]);
    expect(cached?.map(entry => entry.reportId)).toEqual(['report-B']);
    mounted.unmount();
  });
});

describe('useBriefings polling', () => {
  beforeEach(() => {
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers();
    storage.values.clear();
    vi.clearAllMocks();
    state.memberships = {
      isSuccess: true,
      data: [{ organizationId: 'allowed', role: 'member' }],
    };
    state.routeFocused = true;
    state.listRequest.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    environmentManager.setIsServer(() => isServerAtImport);
  });

  it('polls every 30 seconds while a summary is in flight and stops once ready', async () => {
    state.listRequest
      .mockResolvedValueOnce({ reports: [briefingReport('pending')], nextCursor: null })
      .mockResolvedValueOnce({ reports: [briefingReport('running')], nextCursor: null })
      .mockResolvedValueOnce({ reports: [briefingReport('ready')], nextCursor: null });
    const mounted = await mountBriefings(freshClient());

    await advanceBy(0);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    await advanceBy(29_999);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    await advanceBy(1);
    expect(state.listRequest).toHaveBeenCalledTimes(2);
    await advanceBy(30_000);
    expect(state.listRequest).toHaveBeenCalledTimes(3);
    await advanceBy(60_000);
    expect(state.listRequest).toHaveBeenCalledTimes(3);
    mounted.unmount();
  });

  it.each(['ready', 'failed', 'unavailable', 'disabled'] as const)(
    'does not poll once the summary is %s',
    async status => {
      state.listRequest.mockResolvedValue({
        reports: [briefingReport(status)],
        nextCursor: null,
      });
      const mounted = await mountBriefings(freshClient());

      await advanceBy(0);
      expect(state.listRequest).toHaveBeenCalledTimes(1);
      await advanceBy(60_000);
      expect(state.listRequest).toHaveBeenCalledTimes(1);
      mounted.unmount();
    }
  );

  it('does not poll when no current reports are returned', async () => {
    state.listRequest.mockResolvedValue({ reports: [], nextCursor: null });
    const mounted = await mountBriefings(freshClient());

    await advanceBy(0);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    await advanceBy(60_000);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    mounted.unmount();
  });

  it('does not poll before the list data is available', async () => {
    state.listRequest.mockReturnValue(new Promise(() => undefined));
    const mounted = await mountBriefings(freshClient());

    await advanceBy(0);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    await advanceBy(60_000);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    mounted.unmount();
  });

  it('stops polling when the route loses focus', async () => {
    state.listRequest.mockResolvedValue({
      reports: [briefingReport('pending')],
      nextCursor: null,
    });
    const mounted = await mountBriefings(freshClient());

    await advanceBy(0);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    await advanceBy(30_000);
    expect(state.listRequest).toHaveBeenCalledTimes(2);

    state.routeFocused = false;
    await mounted.update();
    await advanceBy(60_000);
    expect(state.listRequest).toHaveBeenCalledTimes(2);
    mounted.unmount();
  });

  it('does not poll while the route is unfocused', async () => {
    state.routeFocused = false;
    state.listRequest.mockResolvedValue({
      reports: [briefingReport('pending')],
      nextCursor: null,
    });
    const mounted = await mountBriefings(freshClient());

    await advanceBy(0);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    await advanceBy(60_000);
    expect(state.listRequest).toHaveBeenCalledTimes(1);
    mounted.unmount();
  });
});
