/* eslint-disable max-lines -- the drain ladder, batching, and concurrency suites share one mounted harness. */
import { InfiniteQueryObserver, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { createElement, useState } from 'react';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BriefingSyncMount } from './briefing-sync-mount';
import { purgeInaccessibleBriefingCache } from '@/lib/agent-briefing-cache';
import { briefingDismissalsQueryKey } from '@/lib/agent-briefing-dismissals';
import { renderWithProviders } from '@/test/render-with-providers';

// The dismissal journal drains bounded batches with one mutation per batch and
// backs off on failure. These cases walk the ladder, partial settlements, and
// concurrent edits with fake timers.
type JournalEntry = {
  readonly reportId: string;
  readonly organizationId: string | null;
  readonly expiresAt: string;
  readonly synced: boolean;
};

type JournalUpdate = readonly JournalEntry[] | ((current: JournalEntry[]) => JournalEntry[]);
type BatchResult = {
  readonly dismissedIds: string[];
  readonly missingIds: string[];
  readonly forbiddenIds: string[];
};

function settledBatch(reportIds: readonly string[]): BatchResult {
  return { dismissedIds: [...reportIds], missingIds: [], forbiddenIds: [] };
}

function resolveJournalUpdate(update: JournalUpdate, current: JournalEntry[]): JournalEntry[] {
  return typeof update === 'function' ? update(current) : [...update];
}

function journalEntry(reportId: string, overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    reportId,
    organizationId: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    synced: false,
    ...overrides,
  };
}

const state = vi.hoisted(() => ({
  dismissals: [] as JournalEntry[],
  client: null as QueryClient | null,
  dismissBatch: vi.fn<(input: { reportIds: string[] }) => Promise<BatchResult>>(),
  saveJournal: vi.fn<(update: JournalUpdate) => Promise<unknown>>(),
  briefingPreferences: vi.fn(() => ({ error: null })),
  briefingInvalidation: vi.fn(),
  journalFails: 0,
  authEpoch: 1,
  signOut: false,
  offline: false,
  isActive: true,
  toastError: vi.fn(),
}));

vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/lib/agent-briefing', () => ({
  useBriefingPreferences: state.briefingPreferences,
  useBriefingInvalidation: state.briefingInvalidation,
  useBriefingDismissals: () => ({
    data: state.dismissals,
    save: { mutateAsync: state.saveJournal, mutate: state.saveJournal, isPending: false },
  }),
}));
vi.mock('@/lib/agent-briefing-cache', () => ({
  purgeInaccessibleBriefingCache: vi.fn<() => Promise<void>>(),
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ authEpoch: state.authEpoch, isSigningOut: false }),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  isCurrentAuthEpoch: (epoch: number) => epoch === state.authEpoch,
}));
vi.mock('@/lib/auth/sign-out-state', () => ({
  isSignOutActive: () => state.signOut,
}));
vi.mock('@/lib/hooks/use-app-lifecycle', () => ({
  useAppLifecycle: () => ({ isActive: state.isActive }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => state.offline,
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    isSuccess: true,
    data: [{ organizationId: 'org-1', role: 'admin' }],
  }),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    agentBriefing: {
      dismissBatch: {
        mutationOptions: (options: { onError?: () => void }) => ({
          mutationFn: state.dismissBatch,
          onError: options.onError,
        }),
      },
      list: {
        pathFilter: () => ({ queryKey: ['agentBriefing', 'list'] }),
        pathKey: () => ['agentBriefing', 'list'],
      },
      summaryStatus: {
        pathFilter: () => ({ queryKey: ['agentBriefing', 'summaryStatus'] }),
      },
      pathKey: () => ['agentBriefing'],
    },
  };
  return { useTRPC: () => trpc };
});

const DISMISSALS_KEY = ['agent-briefing-dismissals', 'user-1'];

let rerenderMount = (): void => undefined;

function MountHarness() {
  const [, setTick] = useState(0);
  rerenderMount = () => {
    setTick(tick => tick + 1);
  };
  return createElement(BriefingSyncMount);
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function rerender(): Promise<void> {
  await act(async () => {
    rerenderMount();
    await Promise.resolve();
  });
}

function mountedClient(): QueryClient {
  const client = state.client;
  if (!client) {
    throw new Error('The sync mount did not provide a query client');
  }
  return client;
}

describe('BriefingSyncMount dismissal drain', () => {
  it('keeps the drain journal key aligned with the shared dismissal cache key', () => {
    expect(briefingDismissalsQueryKey('user-1')).toEqual(DISMISSALS_KEY);
    expect(briefingDismissalsQueryKey(undefined)).toEqual(['agent-briefing-dismissals', undefined]);
  });

  it('does not observe briefing preferences at the app root', () => {
    expect(state.briefingPreferences).not.toHaveBeenCalled();
    expect(state.briefingInvalidation).not.toHaveBeenCalled();
  });

  let unmount: () => void = () => undefined;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    state.journalFails = 0;
    state.authEpoch = 1;
    state.signOut = false;
    state.offline = false;
    state.isActive = true;
    state.dismissBatch.mockReset();
    state.dismissBatch.mockImplementation(({ reportIds }) =>
      Promise.resolve(settledBatch(reportIds))
    );
    state.saveJournal.mockReset();
    const entry = journalEntry('report-1');
    state.dismissals = [entry];
    state.saveJournal.mockImplementation(update => {
      if (state.journalFails > 0) {
        state.journalFails -= 1;
        return Promise.reject(new Error('journal write failed'));
      }
      // The real mutation applies the update to the latest journal and writes it
      // back into the cache and into the list the effect reads.
      const entries = resolveJournalUpdate(update, state.dismissals);
      state.dismissals = entries;
      state.client?.setQueryData(DISMISSALS_KEY, entries);
      return Promise.resolve();
    });

    const mounted = await renderWithProviders(createElement(MountHarness));
    state.client = mounted.queryClient;
    unmount = mounted.unmount;
    // The reads the drain consults are cache reads.
    state.client.setQueryData(DISMISSALS_KEY, [entry]);
  });

  afterEach(() => {
    unmount();
    vi.useRealTimers();
  });

  it('walks the finite ladder after repeated server rejections', async () => {
    state.dismissBatch.mockRejectedValue(new Error('upstream unavailable'));
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    // The mount uses the app's real i18n instance (no `@/i18n` mock here), so
    // the toast reads back through the English catalog.
    expect(state.toastError).toHaveBeenCalledWith(
      'Couldn’t dismiss this brief yet. It retries in the background.'
    );

    await advance(2000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);

    await advance(8000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(3);

    // The ladder is exhausted: no fourth request, however long the app waits.
    await advance(60_000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(3);
    // No server outcome settled, so the briefing list is never refreshed.
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('drains a backlog in bounded batches with one persist and one list refresh per batch', async () => {
    const entries = Array.from({ length: 10 }, (_, index) => journalEntry(`report-${index}`));
    state.dismissals = entries;
    state.client?.setQueryData(DISMISSALS_KEY, entries);
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    for (let attempt = 0; attempt < 10 && state.dismissBatch.mock.calls.length < 2; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- one timer tick per bounded batch
      await advance(1);
    }

    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
    expect(state.dismissBatch.mock.calls[0]?.[0]).toEqual({
      reportIds: entries.slice(0, 8).map(entry => entry.reportId),
    });
    expect(state.dismissBatch.mock.calls[1]?.[0]).toEqual({
      reportIds: entries.slice(8).map(entry => entry.reportId),
    });
    // Ten queued reports fit in two bounded batches of at most eight.
    expect(state.saveJournal).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(state.toastError).not.toHaveBeenCalled();
    expect(state.dismissals.every(entry => entry.synced)).toBe(true);
  });

  it('keeps a batch pending and retries when the batch RPC fails with FORBIDDEN or NOT_FOUND', async () => {
    const forbidden = Object.assign(new Error('forbidden'), { data: { code: 'FORBIDDEN' } });
    const notFound = Object.assign(new Error('not found'), { data: { code: 'NOT_FOUND' } });
    state.dismissBatch.mockRejectedValueOnce(forbidden).mockRejectedValueOnce(notFound);
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals[0]?.synced).toBe(false);

    await advance(2000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals[0]?.synced).toBe(false);

    await advance(8000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(3);
    expect(state.dismissals.every(entry => entry.synced)).toBe(true);
  });

  it('drops a stale batch rejection without announcing or persisting', async () => {
    const rejects: ((error: unknown) => void)[] = [];
    state.dismissBatch.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejects.push(reject);
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    state.authEpoch = 2;
    await act(async () => {
      for (const reject of rejects) {
        reject(new Error('stale batch failure'));
      }
      for (let tick = 0; tick < 64; tick += 1) {
        // eslint-disable-next-line no-await-in-loop -- drain the settle chain tick by tick
        await Promise.resolve();
      }
    });

    expect(state.toastError).not.toHaveBeenCalled();
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals.every(entry => !entry.synced)).toBe(true);
  });

  it('settles success, denial, and missing reports while keeping transient failures pending', async () => {
    const entries = [
      journalEntry('report-ok'),
      journalEntry('report-denied'),
      journalEntry('report-missing'),
      journalEntry('report-retry'),
    ];
    state.dismissals = entries;
    state.client?.setQueryData(DISMISSALS_KEY, entries);
    state.dismissBatch.mockImplementation(({ reportIds }) => {
      if (reportIds.includes('report-retry') && reportIds.length > 1) {
        return Promise.resolve({
          dismissedIds: ['report-ok'],
          missingIds: ['report-missing'],
          forbiddenIds: ['report-denied'],
        });
      }
      return Promise.resolve(settledBatch(reportIds));
    });
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.dismissBatch.mock.calls[0]?.[0]).toEqual({
      reportIds: ['report-ok', 'report-denied', 'report-missing', 'report-retry'],
    });
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    const afterPartial = new Map(state.dismissals.map(entry => [entry.reportId, entry.synced]));
    expect(afterPartial.get('report-ok')).toBe(true);
    expect(afterPartial.get('report-denied')).toBe(true);
    expect(afterPartial.get('report-missing')).toBe(true);
    expect(afterPartial.get('report-retry')).toBe(false);

    await advance(2000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
    expect(state.dismissBatch.mock.calls[1]?.[0]).toEqual({ reportIds: ['report-retry'] });
    expect(state.saveJournal).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(2);
    // The retry report already announced once; its later retry stays quiet.
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(state.dismissals.every(entry => entry.synced)).toBe(true);
  });

  it('announces each hidden report once, then stays silent for it', async () => {
    const first = journalEntry('report-1');
    const second = journalEntry('report-2');
    state.dismissals = [first, second];
    state.client?.setQueryData(DISMISSALS_KEY, [first, second]);
    let attempt = 0;
    state.dismissBatch.mockImplementation(({ reportIds }) => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve({ dismissedIds: [], missingIds: [], forbiddenIds: [] });
      }
      if (attempt === 2) {
        return Promise.resolve({
          dismissedIds: ['report-2'],
          missingIds: [],
          forbiddenIds: [],
        });
      }
      return Promise.resolve(settledBatch(reportIds));
    });

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledTimes(2);
    expect(state.toastError).toHaveBeenCalledWith(
      'Couldn’t dismiss this brief yet. It retries in the background.'
    );

    await advance(2000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
    expect(state.toastError).toHaveBeenCalledTimes(2);

    await advance(8000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(3);
    expect(state.toastError).toHaveBeenCalledTimes(2);
    expect(state.dismissals.every(entry => entry.synced)).toBe(true);

    act(() => {
      unmount();
    });
    unmount = () => undefined;
  });

  it('announces the same report again after the account changes', async () => {
    state.dismissBatch.mockRejectedValue(new Error('upstream unavailable'));

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledTimes(1);

    // A new sign-in epoch clears the announcement memory with the ladder's
    // own reset, so the still-pending report announces once more for the new
    // account, and its ladder restarts from the first step.
    state.authEpoch = 2;
    await rerender();
    await advance(0);
    expect(state.toastError).toHaveBeenCalledTimes(2);
    expect(state.toastError).toHaveBeenLastCalledWith(
      'Couldn’t dismiss this brief yet. It retries in the background.'
    );

    act(() => {
      unmount();
    });
    unmount = () => undefined;
  });

  it('stays silent when the inaccessible-context purge fails', async () => {
    vi.mocked(purgeInaccessibleBriefingCache).mockRejectedValueOnce(
      new Error('cache write failed')
    );

    const mountResult = await renderWithProviders(createElement(MountHarness));
    unmount = mountResult.unmount;
    await advance(0);
    await advance(60_000);
    expect(state.toastError).not.toHaveBeenCalled();

    act(() => {
      unmount();
    });
    unmount = () => undefined;
  });

  it('re-arms the retry after a journal write failure with no other dependency change', async () => {
    state.journalFails = 1;

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    expect(state.dismissals[0]?.synced).toBe(false);

    // Nothing else changed: only the failure count can re-arm the 2s step.
    await advance(2000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
    expect(state.saveJournal).toHaveBeenCalledTimes(2);
    expect(state.dismissals.every(entry => entry.synced)).toBe(true);

    // Posted: the ladder resets and the settled entry is no longer pending.
    await advance(60_000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
  });

  it('retries a whole batch after a journal write failure without refreshing first', async () => {
    const first = journalEntry('report-1');
    const second = journalEntry('report-2');
    state.dismissals = [first, second];
    state.client?.setQueryData(DISMISSALS_KEY, [first, second]);
    state.journalFails = 1;
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
    // One journal write failure is one batch-level dismissal failure, not one
    // toast per report that had already settled on the server.
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(state.dismissals.every(entry => !entry.synced)).toBe(true);

    await advance(2000);
    expect(state.dismissBatch).toHaveBeenCalledTimes(2);
    expect(state.saveJournal).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(state.dismissals.every(entry => entry.synced)).toBe(true);
  });

  it('applies a batch settlement to the latest journal and only matching entries', async () => {
    const first = journalEntry('report-1');
    const second = journalEntry('report-2');
    state.dismissals = [first, second];
    state.client?.setQueryData(DISMISSALS_KEY, [first, second]);
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);

    // While the batch is in flight, the user re-dismisses report-1 with a new
    // expiry and dismisses report-new. Only report-2 still matches the attempt.
    const redismissed = journalEntry('report-1', {
      expiresAt: new Date(Date.now() + 7_200_000).toISOString(),
    });
    const added = journalEntry('report-new');
    state.dismissals = [redismissed, second, added];
    state.client?.setQueryData(DISMISSALS_KEY, [redismissed, second, added]);
    for (const release of releases) {
      release();
    }
    await advance(0);

    const byId = new Map(state.dismissals.map(entry => [entry.reportId, entry.synced]));
    expect(byId.get('report-2')).toBe(true);
    expect(byId.get('report-1')).toBe(false);
    expect(byId.get('report-new')).toBe(false);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
  });

  it('ignores expired entries and drains only the currently unexpired ones', async () => {
    const expired = journalEntry('report-expired', {
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const live = journalEntry('report-live');
    state.dismissals = [expired, live];
    state.client?.setQueryData(DISMISSALS_KEY, [expired, live]);

    await advance(0);

    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.dismissBatch.mock.calls[0]?.[0]).toEqual({ reportIds: ['report-live'] });
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    const byId = new Map(state.dismissals.map(entry => [entry.reportId, entry.synced]));
    expect(byId.get('report-live')).toBe(true);
    expect(byId.get('report-expired')).toBe(false);
  });

  it('drops a stale batch when the account epoch changes during requests', async () => {
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    state.authEpoch = 2;
    for (const release of releases) {
      release();
    }
    await advance(0);

    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals[0]?.synced).toBe(false);
  });

  it('drops a stale batch when the account epoch changes mid-batch', async () => {
    const entries = Array.from({ length: 8 }, (_, index) => journalEntry(`report-epoch-${index}`));
    state.dismissals = entries;
    state.client?.setQueryData(DISMISSALS_KEY, entries);
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    state.authEpoch = 2;
    // The component stays mounted, so the pending attempt still owns the drain
    // and only the epoch fence can stop its response from persisting. Flush
    // microtasks without firing the new epoch's timer so the assertion sees the
    // old batch unwinding on its own.
    await act(async () => {
      for (const release of releases) {
        release();
      }
      for (let tick = 0; tick < 64; tick += 1) {
        // eslint-disable-next-line no-await-in-loop -- drain the settle chain tick by tick
        await Promise.resolve();
      }
    });

    // The stale response must not persist against the previous account's batch.
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals.every(entry => !entry.synced)).toBe(true);
  });

  it('drops a stale batch when connectivity drops mid-batch', async () => {
    const entries = Array.from({ length: 8 }, (_, index) =>
      journalEntry(`report-offline-${index}`)
    );
    state.dismissals = entries;
    state.client?.setQueryData(DISMISSALS_KEY, entries);
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    state.offline = true;
    await rerender();
    for (const release of releases) {
      release();
    }
    await advance(0);

    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals.every(entry => !entry.synced)).toBe(true);
  });

  it('drops a stale batch when the app backgrounds mid-batch', async () => {
    const entries = Array.from({ length: 8 }, (_, index) =>
      journalEntry(`report-background-${index}`)
    );
    state.dismissals = entries;
    state.client?.setQueryData(DISMISSALS_KEY, entries);
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    state.isActive = false;
    await rerender();
    for (const release of releases) {
      release();
    }
    await advance(0);

    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals.every(entry => !entry.synced)).toBe(true);
  });

  it('drops a stale batch when sign-out begins mid-batch', async () => {
    const entries = Array.from({ length: 8 }, (_, index) =>
      journalEntry(`report-signout-${index}`)
    );
    state.dismissals = entries;
    state.client?.setQueryData(DISMISSALS_KEY, entries);
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    state.signOut = true;
    for (const release of releases) {
      release();
    }
    await advance(0);

    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals.every(entry => !entry.synced)).toBe(true);
  });

  it('skips persistence and refresh when every settled entry was replaced in flight', async () => {
    const first = journalEntry('report-1');
    const second = journalEntry('report-2');
    state.dismissals = [first, second];
    state.client?.setQueryData(DISMISSALS_KEY, [first, second]);
    const releases: (() => void)[] = [];
    state.dismissBatch.mockImplementation(
      ({ reportIds }) =>
        new Promise(resolve => {
          releases.push(() => {
            resolve(settledBatch(reportIds));
          });
        })
    );
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    const replacementExpiry = new Date(Date.now() + 7_200_000).toISOString();
    const replaced = [
      journalEntry('report-1', { expiresAt: replacementExpiry }),
      journalEntry('report-2', { expiresAt: replacementExpiry }),
    ];
    state.dismissals = replaced;
    state.client?.setQueryData(DISMISSALS_KEY, replaced);
    for (const release of releases) {
      release();
    }
    await advance(0);

    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(state.dismissals).toEqual(replaced);
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it('reconciles only stale page one on activation and leaves fresh entries untouched', async () => {
    const client = mountedClient();
    state.dismissals = [];
    client.setQueryData(DISMISSALS_KEY, []);
    await rerender();

    const listKey = ['agentBriefing', 'list'];
    const pageCalls: unknown[] = [];
    const listObserver = new InfiniteQueryObserver(client, {
      queryKey: listKey,
      queryFn: ({ pageParam }) => {
        pageCalls.push(pageParam);
        return Promise.resolve({ reports: [], nextCursor: null });
      },
      initialPageParam: undefined,
      getNextPageParam: () => undefined,
      staleTime: 60_000,
    });
    const unsubscribeList = listObserver.subscribe(() => undefined);
    await advance(0);
    expect(pageCalls).toHaveLength(1);
    client.setQueryData(listKey, {
      pages: [
        { reports: [{ id: 'report-1' }], nextCursor: 'cursor-2' },
        { reports: [{ id: 'report-2' }], nextCursor: 'cursor-3' },
        { reports: [{ id: 'report-3' }], nextCursor: null },
      ],
      pageParams: [undefined, 'cursor-2', 'cursor-3'],
    });
    client
      .getQueryCache()
      .find({ queryKey: listKey, exact: true })
      ?.setState({ dataUpdatedAt: Date.now() - 120_000 });
    pageCalls.length = 0;

    const finiteKey = ['agentBriefing', 'preferences'];
    let finiteCalls = 0;
    const finiteObserver = new QueryObserver(client, {
      queryKey: finiteKey,
      queryFn: () => {
        finiteCalls += 1;
        return Promise.resolve({ ok: true });
      },
      staleTime: 60_000,
    });
    const unsubscribeFinite = finiteObserver.subscribe(() => undefined);
    await advance(0);
    expect(finiteCalls).toBeGreaterThan(0);
    finiteCalls = 0;

    const failedKey = ['agentBriefing', 'detail', 'report-failed'];
    let failedCalls = 0;
    const failedObserver = new InfiniteQueryObserver(client, {
      queryKey: failedKey,
      queryFn: () => {
        failedCalls += 1;
        return Promise.reject(new Error('offline'));
      },
      initialPageParam: undefined,
      getNextPageParam: () => undefined,
    });
    const unsubscribeFailed = failedObserver.subscribe(() => undefined);
    await advance(0);
    expect(failedCalls).toBe(1);
    failedCalls = 0;

    const droppedKey = ['agentBriefing', 'list', 'filtered'];
    const droppedObserver = new InfiniteQueryObserver(client, {
      queryKey: droppedKey,
      queryFn: () => Promise.resolve({ reports: [], nextCursor: null }),
      initialPageParam: undefined,
      getNextPageParam: () => undefined,
      staleTime: 60_000,
    });
    const unsubscribeDropped = droppedObserver.subscribe(() => undefined);
    await advance(0);
    client.setQueryData(droppedKey, {
      pages: [{ reports: [], nextCursor: null }],
      pageParams: [undefined],
    });
    client
      .getQueryCache()
      .find({ queryKey: droppedKey, exact: true })
      ?.setState({ dataUpdatedAt: Date.now() - 120_000, isInvalidated: true });
    unsubscribeDropped();

    const invalidate = vi.spyOn(client, 'invalidateQueries');

    state.isActive = false;
    await rerender();
    state.isActive = true;
    await rerender();
    await advance(0);

    expect(pageCalls).toEqual([undefined]);
    expect(finiteCalls).toBe(0);
    expect(failedCalls).toBe(1);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      listKey,
      failedKey,
      droppedKey,
    ]);
    expect(invalidate.mock.calls.every(([filters]) => filters?.exact === true)).toBe(true);
    expect(invalidate.mock.calls.some(([filters]) => filters?.queryKey === finiteKey)).toBe(false);
    expect(client.getQueryData(droppedKey)).toBeUndefined();
    expect((client.getQueryData(listKey) as { pages: unknown[] }).pages).toHaveLength(1);

    unsubscribeList();
    unsubscribeFinite();
    unsubscribeFailed();
  });

  it('skips a stale summary-status entry holding a terminal error on activation', async () => {
    const client = mountedClient();
    state.dismissals = [];
    client.setQueryData(DISMISSALS_KEY, []);
    await rerender();

    const summaryKey = ['agentBriefing', 'summaryStatus', 'report-1'];
    let summaryCalls = 0;
    const summaryObserver = new QueryObserver(client, {
      queryKey: summaryKey,
      queryFn: () => {
        summaryCalls += 1;
        return Promise.reject(
          Object.assign(new Error('forbidden'), { data: { code: 'FORBIDDEN' } })
        );
      },
      retry: false,
    });
    const unsubscribe = summaryObserver.subscribe(() => undefined);
    await advance(0);
    expect(summaryCalls).toBe(1);

    const invalidate = vi.spyOn(client, 'invalidateQueries');
    state.isActive = false;
    await rerender();
    state.isActive = true;
    await rerender();
    await advance(0);

    expect(summaryCalls).toBe(1);
    expect(invalidate.mock.calls.some(([filters]) => filters?.queryKey === summaryKey)).toBe(false);
    unsubscribe();
  });

  it('drops an unmounted retained briefing list on activation even when it was never invalidated', async () => {
    const client = mountedClient();
    state.dismissals = [];
    client.setQueryData(DISMISSALS_KEY, []);
    await rerender();

    const listKey = ['agentBriefing', 'list'];
    const listObserver = new InfiniteQueryObserver(client, {
      queryKey: listKey,
      queryFn: () => Promise.resolve({ reports: [], nextCursor: null }),
      initialPageParam: undefined,
      getNextPageParam: () => undefined,
      staleTime: 60_000,
    });
    const unsubscribe = listObserver.subscribe(() => undefined);
    await advance(0);
    client.setQueryData(listKey, {
      pages: [
        { reports: [{ id: 'report-1' }], nextCursor: 'cursor-2' },
        { reports: [{ id: 'report-2' }], nextCursor: null },
      ],
      pageParams: [undefined, 'cursor-2'],
    });
    unsubscribe();
    expect(client.getQueryData(listKey)).toBeDefined();

    state.isActive = false;
    await rerender();
    state.isActive = true;
    await rerender();
    await advance(0);

    expect(client.getQueryData(listKey)).toBeUndefined();
  });

  it('refreshes only page one of a mounted briefing list after a dismissal batch settles', async () => {
    const client = mountedClient();
    state.dismissals = [];
    client.setQueryData(DISMISSALS_KEY, []);
    await rerender();

    const listKey = ['agentBriefing', 'list'];
    const pageCalls: unknown[] = [];
    const listObserver = new InfiniteQueryObserver(client, {
      queryKey: listKey,
      queryFn: ({ pageParam }) => {
        pageCalls.push(pageParam);
        return Promise.resolve({ reports: [], nextCursor: null });
      },
      initialPageParam: undefined,
      getNextPageParam: () => undefined,
    });
    const unsubscribe = listObserver.subscribe(() => undefined);
    await advance(0);
    client.setQueryData(listKey, {
      pages: [
        { reports: [{ id: 'report-1' }], nextCursor: 'cursor-2' },
        { reports: [{ id: 'report-2' }], nextCursor: null },
      ],
      pageParams: [undefined, 'cursor-2'],
    });
    pageCalls.length = 0;

    const entry = journalEntry('report-1');
    state.dismissals = [entry];
    client.setQueryData(DISMISSALS_KEY, [entry]);
    await rerender();
    await advance(0);
    await advance(0);

    expect(state.dismissBatch).toHaveBeenCalledTimes(1);
    expect(pageCalls).toEqual([undefined]);
    expect((client.getQueryData(listKey) as { pages: unknown[] }).pages).toHaveLength(1);

    unsubscribe();
  });

  it('does not refresh the new account when the epoch changes during a journal write', async () => {
    const releaseWrite: { current: (() => void) | undefined } = { current: undefined };
    state.saveJournal.mockImplementationOnce(async update => {
      await new Promise<void>(resolve => {
        releaseWrite.current = () => {
          const entries = resolveJournalUpdate(update, state.dismissals);
          state.dismissals = entries;
          state.client?.setQueryData(DISMISSALS_KEY, entries);
          resolve();
        };
      });
    });
    const invalidate = vi.spyOn(mountedClient(), 'invalidateQueries');

    await advance(0);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    state.authEpoch = 2;
    releaseWrite.current?.();
    await advance(0);

    expect(invalidate).not.toHaveBeenCalled();
  });
});
