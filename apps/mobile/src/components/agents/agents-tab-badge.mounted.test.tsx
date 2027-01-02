/* eslint-disable max-lines -- one cohesive mounted suite: the tab badge, the live header, and the ack store share the mock harness */
import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactTestInstance } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attentionKv,
  CountSurfaces,
  fetchSessions,
  key,
  organization,
  sessions,
} from './agents-tab-badge.test-helpers';
import { makeQueryFn, makeTestQueryClient } from '@/lib/active-sessions-live-sync.test-helpers';
import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import {
  __flushSessionAttentionWritesForTests,
  __hydrateSessionAttentionForTests,
  __peekSessionAttentionForTests,
  __resetSessionAttentionForTests,
  ackSessionAttention,
  getRevisionSnapshot,
  isAttentionAcked,
  SESSION_ATTENTION_EXPIRY_MS,
  subscribe,
} from '@/lib/session-attention';
import { SESSION_ATTENTION_KEY } from '@/lib/storage-keys';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

type Mount = Awaited<ReturnType<typeof renderWithProviders>>;
const mounts: Mount[] = [];

/** The tray rows a dated raise renders: one waiting permission, one working. */
function datedRaise(statusUpdatedAt: string): ActiveSession[] {
  return [
    {
      id: 'personal-0',
      connectionId: 'cli',
      title: 'Session 0',
      status: 'permission',
      organizationId: null,
      statusUpdatedAt,
    },
    {
      id: 'personal-1',
      connectionId: 'cli',
      title: 'Session 1',
      status: 'busy',
      organizationId: null,
    },
  ];
}

async function mount(queryClient = makeTestQueryClient()) {
  const result = await renderWithProviders(createElement(CountSurfaces), { queryClient });
  mounts.push(result);
  return result;
}

function isHostType(item: ReactTestInstance, type: string) {
  return typeof item.type === 'string' && item.type === type;
}

function agentsOptions(renderer: Mount['renderer']) {
  return renderer.root.find(
    item => isHostType(item, 'TabScreen') && item.props.name === '(2_agents)'
  ).props.options as { title: string; tabBarBadge?: number; tabBarAccessibilityLabel: string };
}

function expectCounts(renderer: Mount['renderer'], count?: number, visibleSessionCount?: number) {
  const header = renderer.root.find(item => isHostType(item, 'ScreenHeader'));
  expect(header.props.eyebrow).toBeUndefined();
  if (visibleSessionCount !== undefined) {
    const list = renderer.root.find(item => isHostType(item, 'FlashList'));
    expect(list.props.data).toHaveLength(visibleSessionCount);
  }
  const options = agentsOptions(renderer);
  expect(options.tabBarBadge).toBe(count);
  expect(options.title).toBe('Agents');
  expect(options.tabBarAccessibilityLabel).toBe(
    count ? `Agents, ${count} needs input, tab, 2 of 4` : 'Agents, tab, 2 of 4'
  );
}

function rerender({ renderer, queryClient }: Mount) {
  act(() => {
    renderer.update(
      createElement(QueryClientProvider, { client: queryClient }, createElement(CountSurfaces))
    );
  });
}

async function updateSessions(result: Mount, rows: ActiveSession[]) {
  await act(async () => {
    result.queryClient.setQueryData(key(organization.organizationId), { sessions: rows });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

describe('Agents needs-input badge and live rows', () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    organization.organizationId = null;
    organization.isLoaded = true;
    fetchSessions.mockReset();
    fetchSessions.mockReturnValue(new Promise(() => undefined));
    attentionKv.listEntryValues.mockReset().mockResolvedValue([]);
    __resetSessionAttentionForTests();
    // The reset returns the store to `loading`, and the module-init hydrate
    // does not re-arm. Every row holds its badge until the phase settles, so
    // settle it here; the cases that need the loading window open the read
    // themselves and hydrate by hand.
    await __hydrateSessionAttentionForTests();
  });

  afterEach(async () => {
    for (const result of mounts) {
      result.unmount();
    }
    mounts.length = 0;
    await __flushSessionAttentionWritesForTests();
  });

  it.each([1, 3, 4, 12])(
    'updates to %i from the shared cache while Home has focus',
    async count => {
      const queryClient = makeTestQueryClient();
      await queryClient.query({
        queryKey: key(),
        queryFn: makeQueryFn(),
      });
      const result = await mount(queryClient);
      // An accepted empty snapshot has no badge and no live rows.
      expectCounts(result.renderer, undefined, undefined);
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
      expect(queryClient.getQueryCache().find({ queryKey: key() })?.getObserversCount()).toBe(2);
      await updateSessions(result, [
        ...sessions(Array.from({ length: count }, () => 'question')),
        ...sessions(['question', 'permission'], 'other-org'),
        { id: 'unenriched', connectionId: 'cli', title: 'Unknown owner', status: 'question' },
      ]);
      expectCounts(result.renderer, count, count);
      // A socket write that empties the live set keeps the last confirmed
      // snapshot for the reconnect window, so the count cannot flash "0 LIVE"
      // and back while the rows are still on screen. The window's release is
      // locked in use-live-sessions-hold.mounted.test.tsx.
      await updateSessions(result, []);
      expectCounts(result.renderer, count, count);
    }
  );

  it('counts only questions and permissions while keeping every live status in the list', async () => {
    const result = await mount();
    await updateSessions(result, sessions(['busy', 'idle', 'retry', 'question', 'permission']));
    expectCounts(result.renderer, 2, 5);
    await updateSessions(result, sessions(['busy', 'idle', 'retry']));
    expectCounts(result.renderer, undefined, 3);
  });

  it.each(['question', 'permission'] as const)(
    'reduces the badge immediately after a %s acknowledgment',
    async status => {
      const result = await mount();
      await updateSessions(result, sessions([status, status, 'busy']));
      expectCounts(result.renderer, 2, 3);
      const cached = result.queryClient.getQueryData(key());
      const fetchCount = fetchSessions.mock.calls.length;
      act(() => {
        ackSessionAttention('personal-0', status);
      });
      expectCounts(result.renderer, 1, 3);
      expect(__peekSessionAttentionForTests('personal-0')).toEqual({ raiseId: status });
      act(() => {
        ackSessionAttention('personal-1', status);
      });
      expectCounts(result.renderer, undefined, 3);
      expect(result.queryClient.getQueryData(key())).toBe(cached);
      expect(fetchSessions).toHaveBeenCalledTimes(fetchCount);
    }
  );

  it.each(['busy', 'permission'] as const)(
    'reconciles question -> %s -> question without mounted rows',
    async status => {
      const result = await mount();
      await updateSessions(result, sessions(['question']));
      act(() => {
        ackSessionAttention('personal-0', 'question');
      });
      expectCounts(result.renderer, undefined, 1);
      await updateSessions(result, sessions([status]));
      expect(isAttentionAcked('personal-0', { raiseId: 'question' })).toBe(false);
      expectCounts(result.renderer, status === 'permission' ? 1 : undefined, 1);
      await updateSessions(result, sessions(['question']));
      expectCounts(result.renderer, 1, 1);
    }
  );

  it.each([
    { status: 'question', raiseId: 'question', suppresses: true },
    // A blob from a build that stored unbound acks names no raise, so it is
    // dropped on hydration and suppresses nothing.
    { status: 'question', raiseId: null, suppresses: false },
    // The raise it names is gone: the busy row deletes the entry.
    { status: 'busy', raiseId: 'question', suppresses: false },
  ] as const)(
    'reconciles hydrated $raiseId acknowledgments against $status',
    async ({ status, raiseId, suppresses }) => {
      const pending = Promise.withResolvers<{ k: string; v: string; updatedAt: number }[]>();
      attentionKv.listEntryValues.mockReturnValueOnce(pending.promise);
      // Back to `loading` and hydrate by hand: the gated read below is what
      // keeps the phase open while the mount paints.
      __resetSessionAttentionForTests();
      const hydration = __hydrateSessionAttentionForTests();
      const result = await mount();
      await updateSessions(result, sessions([status, 'permission']));
      // The store has not hydrated, so every row holds: a badge drawn here
      // would count a raise the stored row may already answer.
      expectCounts(result.renderer, undefined, 2);
      await act(async () => {
        pending.resolve([
          {
            k: 'entry:personal-0',
            v: JSON.stringify({
              raiseId,
              status: 'question',
              ackedAt: Date.now(),
              expiresAt: Date.now() + SESSION_ATTENTION_EXPIRY_MS,
            }),
            updatedAt: 0,
          },
        ]);
        await hydration;
      });
      // The row the dropped ack named is answered only when the ack survived.
      const answeredCount = suppresses || status !== 'question' ? 1 : 2;
      expectCounts(result.renderer, answeredCount, 2);
      expect(__peekSessionAttentionForTests('personal-0')).toEqual(
        suppresses ? { raiseId: 'question' } : undefined
      );
      await updateSessions(result, sessions(['question', 'permission']));
      expectCounts(result.renderer, suppresses ? 1 : 2, 2);
    }
  );

  it('commits and writes once when one update reconciles attention for several sessions', async () => {
    const result = await mount();
    await updateSessions(result, sessions(['question', 'question']));
    act(() => {
      ackSessionAttention('personal-0', 'question');
      ackSessionAttention('personal-1', 'question');
    });
    await __flushSessionAttentionWritesForTests();
    attentionKv.setItems.mockClear();
    attentionKv.removeItems.mockClear();

    const listener = vi.fn<() => void>();
    const unsubscribe = subscribe(listener);
    const before = getRevisionSnapshot();
    await updateSessions(result, sessions(['busy', 'busy']));
    expect(getRevisionSnapshot()).toBe(before + 1);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    await __flushSessionAttentionWritesForTests();

    expect(attentionKv.setItems).not.toHaveBeenCalled();
    expect(attentionKv.removeItems).toHaveBeenCalledTimes(1);
    expect(attentionKv.removeItems).toHaveBeenCalledWith(SESSION_ATTENTION_KEY, [
      'entry:personal-0',
      'entry:personal-1',
    ]);
    expect(__peekSessionAttentionForTests('personal-0')).toBeUndefined();
    expect(__peekSessionAttentionForTests('personal-1')).toBeUndefined();
  });

  it('counts a same-status re-raise after an ack once the row names its raise', async () => {
    const result = await mount();

    await updateSessions(result, datedRaise('2026-09-18T21:00:00.000Z'));
    expectCounts(result.renderer, 1, 2);

    // The answer path acks the raise its row names.
    act(() => {
      ackSessionAttention('personal-0', 'permission', '2026-09-18T21:00:00.000Z');
    });
    expectCounts(result.renderer, undefined, 2);

    // A permission raised later reads as its own raise, not the answered one.
    await updateSessions(result, datedRaise('2026-09-18T21:30:00.000Z'));
    expectCounts(result.renderer, 1, 2);
  });

  it('tracks a newer dated same-status raise after a status-only ack', async () => {
    const result = await mount();
    await updateSessions(result, datedRaise('2026-09-18T21:00:00.000Z'));
    act(() => {
      ackSessionAttention('personal-0', 'permission');
    });

    const later = new Date(Date.now() + 60_000).toISOString();
    await updateSessions(result, datedRaise(later));

    expect(__peekSessionAttentionForTests('personal-0')).toEqual({ raiseId: later });
    expectCounts(result.renderer, 1, 2);
  });

  it('holds the badge while the ack store loads and counts after it settles', async () => {
    // The stored read is open, so the store stays in `loading` across the
    // mount: an unhydrated store answers "not acked" for every raise, so the
    // badge has to wait rather than count a raise the blob may answer.
    const pending = Promise.withResolvers<{ k: string; v: string; updatedAt: number }[]>();
    attentionKv.listEntryValues.mockReturnValueOnce(pending.promise);
    // Back to `loading`, then hydrate by hand against the gated read.
    __resetSessionAttentionForTests();
    const hydration = __hydrateSessionAttentionForTests();
    const result = await mount();
    await updateSessions(result, sessions(['question', 'permission', 'busy']));
    expectCounts(result.renderer, undefined, 3);

    // Released with no stored rows: the store settles empty and every raise
    // counts.
    await act(async () => {
      pending.resolve([]);
      await hydration;
    });
    expectCounts(result.renderer, 2, 3);
  });

  it('hides counts while the initial live query loads', async () => {
    const { renderer, queryClient } = await mount();
    expect(queryClient.getQueryState(key())?.fetchStatus).toBe('fetching');
    expectCounts(renderer);
  });

  it('hides cached counts and disables fetching until the organization loads', async () => {
    organization.isLoaded = false;
    const queryClient = makeTestQueryClient();
    queryClient.setQueryData(
      key(),
      { sessions: sessions(['question', 'permission', 'busy']) },
      { updatedAt: 0 }
    );
    const result = await mount(queryClient);
    expectCounts(result.renderer);
    expect(queryClient.getQueryState(key())?.fetchStatus).toBe('idle');
    fetchSessions.mockResolvedValue({
      sessions: sessions(['question', 'permission', 'busy', 'idle']),
    });
    organization.isLoaded = true;
    rerender(result);
    await waitFor(() => {
      const data: unknown = result.renderer.root.findAll(item => isHostType(item, 'FlashList'))[0]
        ?.props.data;
      return Array.isArray(data) && data.length === 4;
    });
    expectCounts(result.renderer, 2, 4);
  });

  it('hides counts after a fetch failure and restores them after refetch', async () => {
    fetchSessions.mockRejectedValue(new TypeError('Network request failed'));
    const { renderer, queryClient } = await mount();
    await waitFor(() => queryClient.getQueryState(key())?.status === 'error');
    expectCounts(renderer);
    fetchSessions.mockResolvedValue({ sessions: sessions(['question', 'busy']) });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: key() });
    });
    await waitFor(() => agentsOptions(renderer).tabBarBadge === 1);
    expectCounts(renderer, 1, 2);
  });

  it('hides counts without removing cached sessions after a refetch failure', async () => {
    const queryClient = makeTestQueryClient();
    const cachedRows = sessions(['question', 'permission', 'busy']);
    queryClient.setQueryData(key(), { sessions: cachedRows });
    const { renderer } = await mount(queryClient);
    expectCounts(renderer, 2, 3);
    fetchSessions.mockRejectedValue(new TypeError('Network request failed'));
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: key() });
    });
    await waitFor(() => agentsOptions(renderer).tabBarBadge === undefined);
    expectCounts(renderer);
    expect(queryClient.getQueryData(key())).toEqual({ sessions: cachedRows });
    fetchSessions.mockResolvedValue({ sessions: sessions(['question', 'busy', 'idle', 'retry']) });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: key() });
    });
    await waitFor(() => agentsOptions(renderer).tabBarBadge === 1);
    expectCounts(renderer, 1, 4);
  });

  it('never carries counts or acknowledgments across organization loading or authorization failure', async () => {
    organization.organizationId = 'org-a';
    const queryClient = makeTestQueryClient();
    queryClient.setQueryData(key('org-a'), {
      sessions: sessions(['question', 'permission', 'busy'], 'org-a'),
    });
    const result = await mount(queryClient);
    expectCounts(result.renderer, 2, 3);
    act(() => {
      ackSessionAttention('org-a-0', 'question');
    });
    expectCounts(result.renderer, 1, 3);
    const pending = Promise.withResolvers<{ sessions: ActiveSession[] }>();
    fetchSessions.mockReturnValue(pending.promise);
    organization.organizationId = 'org-b';
    rerender(result);
    expectCounts(result.renderer);
    expect(queryClient.getQueryState(key('org-b'))?.fetchStatus).toBe('fetching');
    act(() => {
      pending.reject(Object.assign(new Error('Unauthorized'), { data: { code: 'UNAUTHORIZED' } }));
    });
    await waitFor(() => queryClient.getQueryState(key('org-b'))?.status === 'error');
    expectCounts(result.renderer);
    act(() => {
      queryClient.setQueryData(key('org-a'), { sessions: sessions(['busy'], 'org-a') });
    });
    expectCounts(result.renderer);
    expect(isAttentionAcked('org-a-0', { raiseId: 'question' })).toBe(true);
    fetchSessions.mockResolvedValue({
      sessions: [
        ...sessions(['question', 'busy'], 'org-b'),
        ...sessions(['busy'], 'org-a'),
        ...sessions(['permission']),
      ],
    });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: key('org-b') });
    });
    await waitFor(() => agentsOptions(result.renderer).tabBarBadge === 1);
    expectCounts(result.renderer, 1, 2);
    expect(isAttentionAcked('org-a-0', { raiseId: 'question' })).toBe(true);
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: key('org-a') })
        ?.getObserversCount()
    ).toBe(0);
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: key('org-b') })
        ?.getObserversCount()
    ).toBe(2);
  });
});
