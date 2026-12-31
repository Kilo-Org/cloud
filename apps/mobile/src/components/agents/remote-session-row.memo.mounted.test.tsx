/* eslint-disable max-lines -- relative-time bucketing and memoisation share one mounted row harness. */
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only probe seam: the app's device clock probe reaches the native module through Node's own `require`, so the test must write to that cache
import { createRequire } from 'node:module';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only probe seam: the cache entry's `path` field is the resolved module's own directory
import { dirname } from 'node:path';

import { createElement, type ReactElement } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { RemoteSessionRow } from './remote-session-row';
import { formatScheduledWake } from './session-list-helpers';
import { makeCached } from '@/lib/active-sessions-live-sync.test-helpers';
import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import { createKiloAppQueryClient } from '@/lib/query-client';

const nodeRequire = createRequire(import.meta.url);
const deviceLocalizationPath = nodeRequire.resolve('expo-localization');

/** Answer the device 12/24-hour clock probe through the Node module cache it reads. */
function stubDeviceCalendars(uses24hourClock: boolean): void {
  nodeRequire.cache[deviceLocalizationPath] = {
    children: [],
    exports: { getCalendars: () => [{ uses24hourClock }] },
    filename: deviceLocalizationPath,
    id: deviceLocalizationPath,
    isPreloading: false,
    loaded: true,
    parent: null,
    path: dirname(deviceLocalizationPath),
    paths: [],
    require: nodeRequire,
  } satisfies NodeJS.Module;
}

// The row renders one child `SessionRow`; counting its renders counts the row's
// own commits (an un-memoised row re-renders it, a memoised one bails out).
const sessionRowRenders = vi.hoisted(() => ({ count: 0 }));
// `formatSpokenCost` is called once per derivation of the memoised row data, so
// its call count is the observable for "the row did not redo its derivations".
const spokenCostCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('@/components/ui/session-row', async () => {
  const { createElement: create } = await import('react');
  return {
    SessionRow: (props: Record<string, unknown>) => {
      sessionRowRenders.count += 1;
      return create('SessionRow', props);
    },
  };
});
vi.mock('./session-row-accessibility-label', async importOriginal => {
  const actual = (await importOriginal()) as {
    formatSpokenCost: (microdollars: number | null | undefined) => string | null;
  };
  return {
    ...actual,
    formatSpokenCost: (microdollars: number | null | undefined) => {
      spokenCostCalls.count += 1;
      return actual.formatSpokenCost(microdollars);
    },
  };
});
vi.mock('react-native', () => ({ View: 'View', Pressable: 'Pressable', Platform: { OS: 'ios' } }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: vi.fn() }),
}));
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Medium: 'medium' },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedSoft: '#777777' }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null, isLoaded: true }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        queryKey: (input: unknown) => [['activeSessions', 'list'], { input, type: 'query' }],
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: () => ({ sendCommand: vi.fn() }),
}));
vi.mock('@/components/rename-modal', () => ({ RenameModal: () => null }));
vi.mock('@/components/agents/session-platform-icon', () => ({
  selectRowPlatformPresentation: () => ({ iconKind: null, spokenPlatform: null }),
  SessionPlatformIcon: () => null,
}));
vi.mock('@/components/agents/session-row-actions', () => ({
  showRenamePrompt: vi.fn(),
  useSessionDeleteConfirm: () => ({ confirmDelete: vi.fn(), deleteDialog: null }),
}));
vi.mock('@/components/agents/remote-session-exit-alert', () => ({
  useRemoteSessionExitConfirmation: () => ({
    confirmExit: vi.fn().mockResolvedValue(true),
    exitDialog: null,
  }),
}));
// The exit helper pulls `sonner-native` (and its native toast adapter), which
// the node mounted project cannot load. This suite never exits a session.
vi.mock('./exit-remote-session-from-list', () => ({
  exitRemoteSessionFromList: vi.fn(),
}));
vi.mock('@/lib/session-attention', () => ({
  attentionRaiseId: (
    statusUpdatedAt: string | null | undefined,
    status: string | null | undefined
  ) => statusUpdatedAt ?? status ?? null,
  isAttentionAcked: () => false,
  reconcileSessionAttention: vi.fn(),
  shouldShowNeedsInput: () => false,
  useSessionAttentionHydration: () => 'ready',
  useSessionAttentionRevision: () => 0,
}));

type RowProps = {
  session: ActiveSession;
  onPress: (session: ActiveSession) => void;
  interactive?: boolean;
};

/** The list parent: not memoised, so an `update` re-renders it with new props. */
function Parent({ session, onPress, interactive = true }: RowProps) {
  return createElement(RemoteSessionRow, { session, onPress, interactive });
}

function mountTree(ui: ReactElement): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(ui);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

/** The visible meta string the row hands its mocked child. */
function rowMeta(renderer: TestRenderer.ReactTestRenderer): unknown {
  return renderer.root.findByType('SessionRow' as never).props.meta;
}

/** The row's own accessibility label, which carries the spoken time. */
function rowLabel(renderer: TestRenderer.ReactTestRenderer): unknown {
  const node = renderer.root.findAll(
    candidate => typeof candidate.props.accessibilityLabel === 'string'
  )[0];
  if (!node) {
    throw new Error('row accessibility label not found');
  }
  return node.props.accessibilityLabel;
}

/** The wake clock the row hands its mocked child. */
function rowScheduledWake(renderer: TestRenderer.ReactTestRenderer): unknown {
  return renderer.root.findByType('SessionRow' as never).props.scheduledWake;
}

describe('RemoteSessionRow memoisation', () => {
  let client: QueryClient = createKiloAppQueryClient();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionRowRenders.count = 0;
    spokenCostCalls.count = 0;
    client = createKiloAppQueryClient();
    client.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } });
  });

  it('skips the row body for identical props and re-renders it for a new session', () => {
    // Freeze the shared clock: the row reads it through `useSyncExternalStore`,
    // and a `Date.now()` boundary between the render and its subscribe effect
    // forces one extra commit. That would make the render counts below depend
    // on runner timing instead of on the memoisation under test.
    vi.useFakeTimers();
    resetNowTickersForTests();
    try {
      const session = makeCached({
        id: 'memo-1',
        status: 'busy',
        title: 'Memo work',
        createdOnPlatform: 'cli',
        gitBranch: 'feature/memo',
        updatedAt: '2026-08-28T11:55:00.000Z',
      });
      const onPress = vi.fn<(session: ActiveSession) => void>();
      const tree = (next: ActiveSession, interactive = true) =>
        createElement(
          QueryClientProvider,
          { client },
          createElement(Parent, { session: next, onPress, interactive })
        );
      const renderer = mountTree(tree(session));
      expect(sessionRowRenders.count).toBe(1);
      expect(spokenCostCalls.count).toBe(1);

      // The shape an unchanged-payload poll writes: the same session object and
      // the same stable handler. The memoised row must not re-render at all.
      act(() => {
        renderer.update(tree(session));
      });
      expect(sessionRowRenders.count).toBe(1);
      expect(spokenCostCalls.count).toBe(1);

      // A parent commit that does re-run the row body without touching the
      // session (here the `interactive` prop) reuses the memoised derivations.
      act(() => {
        renderer.update(tree(session, false));
      });
      expect(sessionRowRenders.count).toBe(2);
      expect(spokenCostCalls.count).toBe(1);

      // A new session object re-derives and re-renders.
      act(() => {
        renderer.update(tree({ ...session }));
      });
      expect(sessionRowRenders.count).toBe(3);
      expect(spokenCostCalls.count).toBe(2);

      act(() => {
        renderer.unmount();
      });
    } finally {
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });

  it('does not re-render the row on sub-minute ticks when its relative label is unchanged', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    resetNowTickersForTests();
    try {
      vi.setSystemTime(new Date('2026-08-28T12:00:00.000Z').getTime());
      const session = makeCached({
        id: 'bucket-1',
        status: 'busy',
        title: 'Bucket work',
        createdOnPlatform: 'cli',
        updatedAt: '2026-08-28T11:55:00.000Z',
      });
      const onPress = vi.fn<(session: ActiveSession) => void>();
      const renderer = mountTree(
        createElement(QueryClientProvider, { client }, createElement(Parent, { session, onPress }))
      );
      expect(sessionRowRenders.count).toBe(1);
      expect(spokenCostCalls.count).toBe(1);
      // The bucket is driven by the shared 10-second ticker, so a regression
      // to a slower ticker is caught here rather than at the minute edge.
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);
      const metaBefore = rowMeta(renderer);
      const labelBefore = rowLabel(renderer);

      const tickInsideBucket = async () => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(sessionRowRenders.count).toBe(1);
        expect(spokenCostCalls.count).toBe(1);
        expect(rowMeta(renderer)).toBe(metaBefore);
        expect(rowLabel(renderer)).toBe(labelBefore);
      };

      // Five individual 10-second ticks inside the same minute bucket leave the
      // label and its derivations untouched.
      await tickInsideBucket();
      await tickInsideBucket();
      await tickInsideBucket();
      await tickInsideBucket();
      await tickInsideBucket();

      // The next tick crosses the minute boundary: both visible and spoken
      // labels update from the same clock.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(sessionRowRenders.count).toBe(2);
      expect(spokenCostCalls.count).toBe(2);
      expect(rowMeta(renderer)).not.toBe(metaBefore);
      expect(rowLabel(renderer)).not.toBe(labelBefore);

      act(() => {
        renderer.unmount();
      });
    } finally {
      setIntervalSpy.mockRestore();
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });

  it('does not subscribe or re-render when the session has no valid timestamp', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    resetNowTickersForTests();
    try {
      const session = makeCached({
        id: 'no-clock-1',
        status: 'busy',
        title: 'No clock work',
        createdOnPlatform: 'cli',
        updatedAt: 'not-a-timestamp',
      });
      const onPress = vi.fn<(session: ActiveSession) => void>();
      const renderer = mountTree(
        createElement(QueryClientProvider, { client }, createElement(Parent, { session, onPress }))
      );
      expect(sessionRowRenders.count).toBe(1);
      expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 10_000);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(sessionRowRenders.count).toBe(1);

      act(() => {
        renderer.unmount();
      });
    } finally {
      setIntervalSpy.mockRestore();
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });

  it('ages the row meta and its spoken label from the row\u2019s own clock', async () => {
    // `memo` keeps the row body out of a poll that changes no prop, so the
    // relative time cannot come from a parent render. The row samples the
    // shared clock itself: an unchanged session would otherwise keep the label
    // it drew when its payload last changed, in speech as well as on screen.
    vi.useFakeTimers();
    resetNowTickersForTests();
    try {
      vi.setSystemTime(new Date('2026-08-28T12:00:00.000Z').getTime());
      const session = makeCached({
        id: 'clock-1',
        status: 'busy',
        title: 'Clock work',
        createdOnPlatform: 'cli',
        updatedAt: '2026-08-28T11:55:00.000Z',
      });
      const onPress = vi.fn<(session: ActiveSession) => void>();
      const renderer = mountTree(
        createElement(QueryClientProvider, { client }, createElement(Parent, { session, onPress }))
      );
      const metaBefore = rowMeta(renderer);
      const labelBefore = rowLabel(renderer);
      expect(metaBefore).toBeDefined();

      // The same session object is never re-pushed: only the clock moved.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15 * 60_000);
      });

      expect(rowMeta(renderer)).not.toBe(metaBefore);
      expect(rowLabel(renderer)).not.toBe(labelBefore);

      act(() => {
        renderer.unmount();
      });
    } finally {
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });

  it('refreshes a scheduled wake when the device time zone changes', async () => {
    vi.useFakeTimers();
    resetNowTickersForTests();
    const realIntl = Intl;
    let zone = 'UTC';
    const stub: typeof Intl = Object.create(realIntl);
    Object.defineProperty(stub, 'DateTimeFormat', {
      value: function DateTimeFormat(
        locales?: string | string[],
        options?: Intl.DateTimeFormatOptions
      ): Intl.DateTimeFormat {
        return new realIntl.DateTimeFormat(locales, {
          ...options,
          timeZone: options?.timeZone ?? zone,
        });
      },
    });
    vi.stubGlobal('Intl', stub);
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      vi.setSystemTime(new Date('2027-02-01T12:00:00.000Z').getTime());
      const scheduledAt = '2027-02-01T13:30:00.000Z';
      const session = makeCached({
        id: 'scheduled-zone',
        status: 'scheduled',
        title: 'Scheduled zone work',
        createdOnPlatform: 'cli',
        updatedAt: '2027-02-01T11:55:00.000Z',
        scheduledAt,
      });
      const onPress = vi.fn<(session: ActiveSession) => void>();
      renderer = mountTree(
        createElement(QueryClientProvider, { client }, createElement(Parent, { session, onPress }))
      );
      const wakeBefore = rowScheduledWake(renderer);
      expect(wakeBefore).not.toBeNull();
      expect(wakeBefore).toBe(formatScheduledWake(scheduledAt));

      zone = 'Pacific/Auckland';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(rowScheduledWake(renderer)).not.toBe(wakeBefore);
      expect(rowScheduledWake(renderer)).toBe(formatScheduledWake(scheduledAt));

      act(() => {
        renderer?.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });

  it('refreshes a scheduled wake when the 24-hour clock setting toggles', async () => {
    vi.useFakeTimers();
    resetNowTickersForTests();
    const previousModule = nodeRequire.cache[deviceLocalizationPath];
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      vi.setSystemTime(new Date('2027-03-01T12:00:00.000Z').getTime());
      stubDeviceCalendars(false);
      const scheduledAt = '2027-03-01T13:30:00.000Z';
      const session = makeCached({
        id: 'scheduled-clock',
        status: 'scheduled',
        title: 'Scheduled clock work',
        createdOnPlatform: 'cli',
        updatedAt: '2027-03-01T11:55:00.000Z',
        scheduledAt,
      });
      const onPress = vi.fn<(session: ActiveSession) => void>();
      renderer = mountTree(
        createElement(QueryClientProvider, { client }, createElement(Parent, { session, onPress }))
      );
      const wakeBefore = rowScheduledWake(renderer);
      expect(wakeBefore).not.toBeNull();
      expect(wakeBefore).toBe(formatScheduledWake(scheduledAt));

      stubDeviceCalendars(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(rowScheduledWake(renderer)).not.toBe(wakeBefore);
      expect(rowScheduledWake(renderer)).toBe(formatScheduledWake(scheduledAt));

      act(() => {
        renderer?.unmount();
      });
    } finally {
      if (previousModule) {
        nodeRequire.cache[deviceLocalizationPath] = previousModule;
      } else {
        Reflect.deleteProperty(nodeRequire.cache, deviceLocalizationPath);
      }
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });
});
