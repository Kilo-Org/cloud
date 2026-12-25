import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BriefingSyncMount } from './briefing-sync-mount';
import { purgeInaccessibleBriefingCache } from '@/lib/agent-briefing-cache';
import { renderWithProviders } from '@/test/render-with-providers';

type JournalEntry = {
  readonly reportId: string;
  readonly organizationId: string | null;
  readonly expiresAt: string;
  readonly synced: boolean;
};

const state = vi.hoisted(() => ({
  dismissals: [] as JournalEntry[],
  client: null as QueryClient | null,
  dismiss: vi.fn<(input: { reportId: string }) => Promise<unknown>>(),
  saveJournal: vi.fn<(entries: JournalEntry[]) => Promise<unknown>>(),
  journalFails: 0,
  authEpoch: 1,
  signOutActive: false,
  offline: false,
  refusesWrites: false,
  toastError: vi.fn(),
}));

vi.mock('sonner-native', () => ({ toast: { error: state.toastError, success: vi.fn() } }));
vi.mock('@/lib/agent-briefing', () => ({
  useBriefingPreferences: () => ({ error: null }),
  useBriefingInvalidation: () => undefined,
  useBriefingDismissals: () => ({
    data: state.dismissals,
    save: { mutateAsync: state.saveJournal, mutate: state.saveJournal, isPending: false },
  }),
}));
vi.mock('@/lib/agent-briefing-cache', () => ({
  purgeInaccessibleBriefingCache: vi.fn<() => Promise<void>>(),
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ authEpoch: state.authEpoch, isSigningOut: state.signOutActive }),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  isCurrentAuthEpoch: (epoch: number) => epoch === state.authEpoch,
}));
vi.mock('@/lib/auth/sign-out-state', () => ({ isSignOutActive: () => state.signOutActive }));
vi.mock('@/lib/hooks/use-app-lifecycle', () => ({
  useAppLifecycle: () => ({ isActive: true }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => state.offline,
  connectionRefusesWrites: () => state.refusesWrites,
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
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      dismiss: {
        mutationOptions: (options: { onError?: () => void }) => ({
          mutationFn: state.dismiss,
          onError: options.onError,
        }),
      },
      list: { pathKey: () => ['agentBriefing', 'list'] },
      pathKey: () => ['agentBriefing'],
    },
  }),
}));

const DISMISSALS_KEY = ['agent-briefing-dismissals', 'user-1'];
const TOAST = 'Couldn’t dismiss this brief yet. It retries in the background.';

type InvalidateSpy = { readonly mock: { readonly calls: readonly (readonly unknown[])[] } };

const makeEntry = (reportId: string): JournalEntry => ({
  reportId,
  organizationId: null,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  synced: false,
});

function setPending(reportIds: string[]): JournalEntry[] {
  const entries = reportIds.map(id => makeEntry(id));
  state.dismissals = entries;
  state.client?.setQueryData(DISMISSALS_KEY, entries);
  return entries;
}

const mountElement = (queryClient: QueryClient) =>
  createElement(QueryClientProvider, { client: queryClient }, createElement(BriefingSyncMount));

const client = (): QueryClient => state.client as QueryClient;

const countListInvalidations = (invalidate: InvalidateSpy): number =>
  invalidate.mock.calls.filter(
    ([options]) =>
      JSON.stringify((options as { queryKey?: unknown }).queryKey) === '["agentBriefing","list"]'
  ).length;

async function advance(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

const terminalError = (code: string): Error => Object.assign(new Error(code), { data: { code } });

describe('BriefingSyncMount dismissal drain', () => {
  let unmount: () => void = () => undefined;
  let rerender: () => void = () => undefined;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    state.journalFails = 0;
    state.authEpoch = 1;
    state.signOutActive = false;
    state.offline = false;
    state.refusesWrites = false;
    state.dismiss.mockReset();
    state.saveJournal.mockReset();
    state.dismissals = [makeEntry('report-1')];
    state.saveJournal.mockImplementation((entries: JournalEntry[]) => {
      if (state.journalFails > 0) {
        state.journalFails -= 1;
        return Promise.reject(new Error('journal write failed'));
      }
      state.client?.setQueryData(DISMISSALS_KEY, (state.dismissals = entries));
      return Promise.resolve();
    });

    const mounted = await renderWithProviders(createElement(BriefingSyncMount));
    state.client = mounted.queryClient;
    unmount = mounted.unmount;
    client().setQueryData(DISMISSALS_KEY, state.dismissals);
    rerender = () => {
      act(() => {
        mounted.renderer.update(mountElement(mounted.queryClient));
      });
    };
  });

  afterEach(() => {
    unmount();
    vi.useRealTimers();
  });

  it('drains pending dismissals with bounded concurrency and one journal write', async () => {
    setPending(['report-1', 'report-2', 'report-3', 'report-4', 'report-5']);
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: (() => void)[] = [];
    state.dismiss.mockImplementation(
      () =>
        new Promise(resolve => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          releases.push(() => {
            inFlight -= 1;
            resolve({ kind: 'accepted' });
          });
        })
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    act(() => {
      for (const release of releases.splice(0)) {
        release();
      }
    });
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    act(() => {
      for (const release of releases.splice(0)) {
        release();
      }
    });
    await advance(0);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    const saved = state.saveJournal.mock.calls[0]?.[0] ?? [];
    expect(saved).toHaveLength(5);
    expect(saved.every(entry => entry.synced)).toBe(true);
    expect(countListInvalidations(invalidate)).toBe(1);
  });

  it('stops claiming pending dismissals after an outage fails the initial window', async () => {
    setPending(['report-1', 'report-2', 'report-3', 'report-4', 'report-5']);
    state.dismiss.mockRejectedValue(new Error('upstream unavailable'));
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(countListInvalidations(invalidate)).toBe(0);
    await advance(60_000);
    expect(state.dismiss).toHaveBeenCalledTimes(12);
    expect(state.toastError).toHaveBeenCalledTimes(1);
  });

  it('does not open the initial gate for terminal errors during an outage', async () => {
    setPending(['report-1', 'report-2', 'report-3', 'report-4', 'report-5']);
    state.dismiss.mockImplementation(({ reportId }) =>
      reportId === 'report-1'
        ? Promise.reject(terminalError('FORBIDDEN'))
        : Promise.reject(new Error('upstream unavailable'))
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    const saved = state.saveJournal.mock.calls[0]?.[0] ?? [];
    expect(saved.find(entry => entry.reportId === 'report-1')?.synced).toBe(true);
    expect(saved.find(entry => entry.reportId === 'report-5')?.synced).toBe(false);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(countListInvalidations(invalidate)).toBe(1);
  });

  it('settles terminal errors and preserves concurrent journal entries', async () => {
    const entries = setPending(['report-1', 'report-2']);
    let releaseForbidden: () => void = () => undefined;
    let releaseAccepted: () => void = () => undefined;
    state.dismiss
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            releaseForbidden = () => {
              reject(terminalError('FORBIDDEN'));
            };
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseAccepted = () => {
              resolve({ kind: 'accepted' });
            };
          })
      );
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(2);

    const concurrent: JournalEntry = {
      ...makeEntry('report-3'),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };
    state.client?.setQueryData(DISMISSALS_KEY, [...entries, concurrent]);
    releaseForbidden();
    releaseAccepted();
    await advance(0);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    const saved = state.saveJournal.mock.calls[0]?.[0] ?? [];
    expect(saved.find(entry => entry.reportId === 'report-1')?.synced).toBe(true);
    expect(saved.find(entry => entry.reportId === 'report-2')?.synced).toBe(true);
    expect(saved.find(entry => entry.reportId === 'report-3')).toEqual(concurrent);
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it('stops claiming when sign-out starts while dismissals are in flight', async () => {
    setPending(['report-1', 'report-2', 'report-3', 'report-4', 'report-5']);
    const releases: (() => void)[] = [];
    state.dismiss.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(() => {
            resolve({ kind: 'accepted' });
          });
        })
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    state.signOutActive = true;
    act(() => {
      for (const release of releases.splice(0)) {
        release();
      }
    });
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(countListInvalidations(invalidate)).toBe(0);
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it('stops claiming when writes are refused while dismissals are in flight', async () => {
    setPending(['report-1', 'report-2', 'report-3', 'report-4', 'report-5']);
    const releases: (() => void)[] = [];
    state.dismiss.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(() => {
            resolve({ kind: 'accepted' });
          });
        })
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    state.refusesWrites = true;
    act(() => {
      for (const release of releases.splice(0)) {
        release();
      }
    });
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(4);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(countListInvalidations(invalidate)).toBe(0);
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it('does not invalidate or announce when sign-out starts during the journal write', async () => {
    setPending(['report-1']);
    state.dismiss.mockResolvedValue({ kind: 'accepted' });
    let resolveSave: () => void = () => undefined;
    state.saveJournal.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSave = () => {
            resolve(undefined);
          };
        })
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    state.signOutActive = true;
    resolveSave();
    await advance(0);
    expect(state.toastError).not.toHaveBeenCalled();
    expect(countListInvalidations(invalidate)).toBe(0);
  });

  it('publishes nothing when the auth epoch changes while dismissals are in flight', async () => {
    setPending(['report-1', 'report-2']);
    const releases: (() => void)[] = [];
    state.dismiss.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(() => {
            resolve({ kind: 'accepted' });
          });
        })
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(2);
    state.authEpoch = 2;
    state.dismissals = [];
    client().setQueryData(DISMISSALS_KEY, []);
    act(() => {
      for (const release of releases.splice(0)) {
        release();
      }
    });
    await advance(0);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(state.toastError).not.toHaveBeenCalled();
    expect(countListInvalidations(invalidate)).toBe(0);
  });

  it('publishes nothing when unmounted while dismissals are in flight', async () => {
    setPending(['report-1', 'report-2']);
    const releases: (() => void)[] = [];
    state.dismiss.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(() => {
            resolve({ kind: 'accepted' });
          });
        })
    );
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(2);
    act(() => {
      unmount();
    });
    unmount = () => undefined;
    for (const release of releases) {
      release();
    }
    await advance(0);
    expect(state.saveJournal).not.toHaveBeenCalled();
    expect(countListInvalidations(invalidate)).toBe(0);
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it('announces each hidden report once per batch, then stays silent for it', async () => {
    const entries = setPending(['report-1', 'report-2']);
    state.dismiss.mockRejectedValue(new Error('upstream unavailable'));
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(2);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    expect(state.toastError).toHaveBeenCalledWith(TOAST);
    const third = makeEntry('report-3');
    state.dismissals = [...entries, third];
    state.client?.setQueryData(DISMISSALS_KEY, [...entries, third]);
    await advance(2000);
    expect(state.dismiss).toHaveBeenCalledTimes(5);
    expect(state.toastError).toHaveBeenCalledTimes(2);
    await advance(8000);
    expect(state.toastError).toHaveBeenCalledTimes(2);
  });

  it('does not re-announce a failed batch larger than the announcement window', async () => {
    const reportIds = Array.from({ length: 70 }, (_, index) => `report-${index + 1}`);
    setPending(reportIds);
    state.dismiss.mockImplementation(({ reportId }) =>
      reportId === 'report-1'
        ? Promise.resolve({ kind: 'accepted' })
        : Promise.reject(new Error('upstream unavailable'))
    );
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(70);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    await advance(2000);
    expect(state.dismiss).toHaveBeenCalledTimes(74);
    expect(state.toastError).toHaveBeenCalledTimes(1);
  });

  it('announces the same report again after the account changes', async () => {
    state.dismiss.mockRejectedValue(new Error('upstream unavailable'));
    await advance(0);
    expect(state.toastError).toHaveBeenCalledTimes(1);
    state.authEpoch = 2;
    rerender();
    await advance(0);
    await advance(2000);
    expect(state.toastError).toHaveBeenCalledTimes(2);
    expect(state.toastError).toHaveBeenLastCalledWith(TOAST);
  });

  it('abandons a stale-epoch attempt so later drains can run', async () => {
    setPending(['report-1']);
    state.dismiss.mockResolvedValue({ kind: 'accepted' });
    state.saveJournal.mockImplementationOnce((entries: JournalEntry[]) => {
      state.client?.setQueryData(DISMISSALS_KEY, (state.dismissals = entries));
      return new Promise(resolve => {
        queueMicrotask(() => {
          state.authEpoch = 2;
          resolve(undefined);
        });
      });
    });
    const invalidate = vi.spyOn(client(), 'invalidateQueries');
    await advance(0);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    expect(state.toastError).not.toHaveBeenCalled();
    expect(countListInvalidations(invalidate)).toBe(0);
    expect(state.dismiss).toHaveBeenCalledTimes(1);

    setPending(['report-2']);
    rerender();
    await advance(0);
    expect(state.dismiss).toHaveBeenCalledTimes(2);
    expect(state.dismiss.mock.calls[1]?.[0]).toEqual({ reportId: 'report-2' });
  });

  it('stays silent when the inaccessible-context purge fails', async () => {
    vi.mocked(purgeInaccessibleBriefingCache).mockRejectedValueOnce(
      new Error('cache write failed')
    );
    state.dismiss.mockResolvedValue({ kind: 'accepted' });
    const mountResult = await renderWithProviders(createElement(BriefingSyncMount));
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
    state.dismiss.mockResolvedValue({ kind: 'accepted' });
    await advance(0);
    expect(state.saveJournal).toHaveBeenCalledTimes(1);
    await advance(2000);
    expect(state.dismiss).toHaveBeenCalledTimes(2);
    expect(state.saveJournal).toHaveBeenCalledTimes(2);
    await advance(60_000);
    expect(state.dismiss).toHaveBeenCalledTimes(2);
  });
});
