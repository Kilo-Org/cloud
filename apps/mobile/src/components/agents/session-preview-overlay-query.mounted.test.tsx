/* eslint-disable max-lines -- a real QueryClient suite with the overlay's native module boundary */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  prefetchSessionTranscript,
  SESSION_TRANSCRIPT_STALE_TIME_MS,
} from '@/lib/agent-session-cache';
import { act, TestRenderer } from '@/test/renderer';
import type * as SessionAttentionModule from '@/lib/session-attention';

import { SessionPreviewOverlay } from './session-preview-overlay';
import {
  closeSessionPreviewStore,
  getSessionPreviewSnapshot,
  openSessionPreviewStore,
  releaseSessionPreviewStore,
  type SessionPreviewTarget,
} from './session-preview-state';
import { sessionTranscriptQueryOptions } from './session-transcript-page';

type TestMessage = { info: { id: string }; parts: readonly never[] };

const transcriptRequests = vi.hoisted(() => ({
  fetchPage: vi.fn<(sessionId: string, options?: unknown) => Promise<unknown>>(),
}));
const rowRequests = vi.hoisted(() => ({
  fetchStatus: vi.fn<() => Promise<unknown>>(),
}));
const animation = vi.hoisted(() => ({
  holdClose: false,
  callbacks: [] as (() => void)[],
}));

vi.mock('@/components/agents/mobile-session-page-adapter', () => ({
  fetchMobileSessionSnapshotPage: transcriptRequests.fetchPage,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      getPreviewStatus: {
        queryOptions: (input: { session_id: string }) => ({
          queryKey: ['session-row', input.session_id],
          queryFn: () => rowRequests.fetchStatus(),
          staleTime: Infinity,
        }),
      },
    },
  }),
}));

type TranslationModule = { useTranslation: () => { t: (key: string) => string } };

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<TranslationModule>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => i18n.t(key) }) };
});

vi.mock('react-native', () => ({
  Alert: { prompt: vi.fn() },
  BackHandler: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock('@/lib/a11y/announce', () => ({
  announceForA11y: vi.fn(),
  requestA11yFocus: vi.fn(),
}));

/* eslint-disable promise/prefer-await-to-callbacks -- Reanimated's withTiming
   takes an animation-completion callback, not a promise. */
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useSharedValue: (initial: number) => ({ value: initial }),
  useAnimatedStyle: (style: () => Record<string, unknown>) => style(),
  withTiming: (to: number, _config?: unknown, callback?: (finished: boolean) => void) => {
    if (animation.holdClose && to === 0 && callback) {
      animation.callbacks.push(() => {
        callback(true);
      });
      return to;
    }
    callback?.(true);
    return to;
  },
}));
/* eslint-enable promise/prefer-await-to-callbacks */

vi.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: () => void) => {
    fn();
  },
}));

vi.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => {
      const chain: Record<string, () => unknown> = {};
      chain.onUpdate = () => chain;
      chain.onEnd = () => chain;
      return chain;
    },
  },
  GestureDetector: 'GestureDetector',
  GestureHandlerRootView: 'GestureHandlerRootView',
}));

vi.mock('@rn-primitives/portal', async () => {
  const React = await import('react');
  function Portal({ children }: { children: ReactNode }) {
    const [mounted, setMounted] = React.useState(false);
    React.useEffect(() => {
      setMounted(true);
    }, []);
    return mounted ? React.createElement(React.Fragment, null, children) : null;
  }
  return { Portal };
});

vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }));

vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/icons', () => ({
  RotateCcw: 'RotateCcw',
  AlertCircle: 'AlertCircle',
  Lock: 'Lock',
  MessageCircle: 'MessageCircle',
  SearchX: 'SearchX',
  ServerCrash: 'ServerCrash',
  WifiOff: 'WifiOff',
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#999999',
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#666666' }),
}));

vi.mock('@/components/agents/session-detail-skeleton', () => ({
  SessionSkeletonMessages: 'SessionSkeletonMessages',
}));
vi.mock('@/components/rename-modal', () => ({ RenameModal: 'RenameModal' }));
vi.mock('@/components/destructive-confirm-dialog', () => ({
  DestructiveConfirmDialog: 'DestructiveConfirmDialog',
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(() => true) }));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('@/components/agents/session-message-list', async () => {
  const React = await import('react');
  return {
    SessionMessageList: (props: {
      items: readonly TestMessage[];
      keyExtractor: (item: TestMessage) => string;
      renderItem: (info: { item: TestMessage; index: number; target: string }) => ReactNode;
    }) =>
      React.createElement(
        'SessionMessageList',
        { itemCount: props.items.length },
        props.items.map((item, index) =>
          React.createElement(
            'Row',
            { key: props.keyExtractor(item) },
            props.renderItem({ item, index, target: 'cell' })
          )
        )
      ),
  };
});

vi.mock('@/components/agents/message-bubble', async () => {
  const React = await import('react');
  return {
    MessageBubble: (props: { message: TestMessage }) =>
      React.createElement('MessageBubble', { messageId: props.message.info.id }),
  };
});

vi.mock('@/components/agents/part-detail-sheet', async () => {
  const React = await import('react');
  return {
    PartDetailSheet: (props: { visible: boolean }) =>
      React.createElement('PartDetailSheet', { visible: props.visible }),
  };
});

vi.mock('@/lib/persist/encrypted-kv', async () => {
  const { sessionAttentionKvFake } = await import('@/test/session-attention-fake');
  return sessionAttentionKvFake;
});

vi.mock('@/lib/session-attention', async () => {
  const actual = await vi.importActual<typeof SessionAttentionModule>('@/lib/session-attention');
  return {
    ...actual,
    isAttentionAcked: () => false,
    useSessionAttentionHydration: () => 'ready',
    useSessionAttentionRevision: () => 0,
  };
});

const SESSION_ID = 'ses-query-1';
const ROW_QUERY_KEY = ['session-row', SESSION_ID];

const BASE_TARGET: SessionPreviewTarget = {
  onOpen: () => undefined,
  sessionId: SESSION_ID,
  title: 'Fix login',
  initialRenameValue: 'Fix login',
  live: true,
  status: 'running',
  totalCostMicrodollars: null,
};

const RUNNING_ROW = {
  status: 'running',
  status_updated_at: '2026-07-01T00:00:00.000Z',
  last_activity_at: '2026-07-01T00:00:00.000Z',
  total_cost_microdollars: null,
};

const SUCCESS_PAGE = { kind: 'success', messages: [] };

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function flushQueries(): Promise<void> {
  await flush();
  await flush();
}

let client: QueryClient = new QueryClient();
let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mountOverlay(): TestRenderer.ReactTestRenderer {
  const mounted = TestRenderer.create(
    createElement(QueryClientProvider, { client }, createElement(SessionPreviewOverlay))
  );
  renderer = mounted;
  return mounted;
}

function openPreview(): void {
  act(() => {
    openSessionPreviewStore(BASE_TARGET);
  });
}

function queueTranscriptRequests() {
  const pending: ReturnType<typeof deferred<unknown>>[] = [];
  transcriptRequests.fetchPage.mockImplementation(() => {
    const request = deferred<unknown>();
    pending.push(request);
    return request.promise;
  });
  return pending;
}

beforeEach(() => {
  transcriptRequests.fetchPage.mockReset();
  rowRequests.fetchStatus.mockReset();
  rowRequests.fetchStatus.mockImplementation(() => new Promise<never>(() => undefined));
  animation.holdClose = false;
  animation.callbacks.length = 0;
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
});

afterEach(() => {
  if (renderer) {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
  }
  if (getSessionPreviewSnapshot().target) {
    closeSessionPreviewStore();
    releaseSessionPreviewStore();
  }
  client.clear();
});

async function settleSuccess(request: ReturnType<typeof deferred<unknown>>): Promise<void> {
  await act(() => {
    request.resolve(SUCCESS_PAGE);
  });
  await flushQueries();
}

async function settleFailure(request: ReturnType<typeof deferred<unknown>>): Promise<void> {
  await act(() => {
    request.reject(new Error('transcript failed'));
  });
  await flushQueries();
}

describe('SessionPreviewOverlay transcript serialization', () => {
  it('keeps a mount read in flight when the first live row is already present', async () => {
    const pending = queueTranscriptRequests();
    client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);

    mountOverlay();
    openPreview();
    await flushQueries();

    expect(pending).toHaveLength(1);
    const initial = pending[0];
    if (!initial) {
      throw new Error('missing mount read');
    }
    await settleSuccess(initial);
    expect(pending).toHaveLength(2);
  });

  it('does not cancel or duplicate a cached background refresh observed with the first live row', async () => {
    const pending = queueTranscriptRequests();
    const options = sessionTranscriptQueryOptions(SESSION_ID);
    client.setQueryData(options.queryKey, [{ info: { id: 'cached' }, parts: [] }], {
      updatedAt: Date.now() - SESSION_TRANSCRIPT_STALE_TIME_MS - 1000,
    });

    mountOverlay();
    openPreview();
    await flushQueries();

    expect(pending).toHaveLength(1);
    const backgroundRefresh = pending[0];
    if (!backgroundRefresh) {
      throw new Error('missing background refresh');
    }

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();

    // The first live row must not cancel and restart the in-flight refresh.
    expect(pending).toHaveLength(1);

    await settleSuccess(backgroundRefresh);

    // Success after the raced activity performs exactly one serialized reconciliation.
    expect(pending).toHaveLength(2);
    const reconciliation = pending[1];
    if (!reconciliation) {
      throw new Error('missing reconciliation');
    }
    await settleSuccess(reconciliation);
    expect(pending).toHaveLength(2);
  });

  it('joins an empty-cache gesture prefetch and reconciles once after it settles', async () => {
    const pending = queueTranscriptRequests();
    void prefetchSessionTranscript(client, sessionTranscriptQueryOptions(SESSION_ID));
    await flushQueries();
    expect(pending).toHaveLength(1);
    const prefetch = pending[0];
    if (!prefetch) {
      throw new Error('missing prefetch');
    }

    mountOverlay();
    openPreview();
    await flushQueries();
    expect(pending).toHaveLength(1);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    expect(pending).toHaveLength(1);

    await settleSuccess(prefetch);
    expect(pending).toHaveLength(2);

    const reconciliation = pending[1];
    if (!reconciliation) {
      throw new Error('missing reconciliation');
    }
    await settleSuccess(reconciliation);
    expect(pending).toHaveLength(2);
  });

  it('does not automatically retry a failed initial read when the first live row arrives', async () => {
    const pending = queueTranscriptRequests();

    mountOverlay();
    openPreview();
    await flushQueries();
    expect(pending).toHaveLength(1);

    const initial = pending[0];
    if (!initial) {
      throw new Error('missing initial read');
    }
    await settleFailure(initial);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    expect(pending).toHaveLength(1);
  });

  it('does not retry the live row query after a failed status poll', async () => {
    const pending = queueTranscriptRequests();
    const rowRequest = deferred<unknown>();
    rowRequests.fetchStatus.mockImplementation(() => rowRequest.promise);
    client = new QueryClient({
      defaultOptions: { queries: { retry: 1, gcTime: Infinity } },
    });

    mountOverlay();
    openPreview();
    await flushQueries();
    expect(rowRequests.fetchStatus).toHaveBeenCalledTimes(1);

    await act(() => {
      rowRequest.reject(new Error('status failed'));
    });
    await flushQueries();

    // With the inherited default retry policy, the query would remain pending
    // while a retry was scheduled; `retry: false` moves it straight to error.
    expect(rowRequests.fetchStatus).toHaveBeenCalledTimes(1);
    const rowQuery = client.getQueryCache().find({ queryKey: ROW_QUERY_KEY });
    expect(rowQuery?.state.status).toBe('error');
    expect(pending).toHaveLength(1);
  });

  it('gives a terminal row one final reconciliation before polling stops', async () => {
    const pending = queueTranscriptRequests();

    mountOverlay();
    openPreview();
    await flushQueries();
    expect(pending).toHaveLength(1);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, {
        ...RUNNING_ROW,
        status: 'completed',
        status_updated_at: '2026-07-01T00:00:02.000Z',
        last_activity_at: '2026-07-01T00:00:02.000Z',
      });
    });
    await flushQueries();
    expect(pending).toHaveLength(1);

    const initial = pending[0];
    if (!initial) {
      throw new Error('missing initial read');
    }
    await settleSuccess(initial);

    expect(pending).toHaveLength(2);
    const finalRead = pending[1];
    if (!finalRead) {
      throw new Error('missing final read');
    }
    await settleSuccess(finalRead);
    expect(pending).toHaveLength(2);
  });

  it('refreshes an idle cached transcript once for the first row, then only on changes', async () => {
    const pending = queueTranscriptRequests();
    const options = sessionTranscriptQueryOptions(SESSION_ID);
    client.setQueryData(options.queryKey, [{ info: { id: 'cached' }, parts: [] }]);

    mountOverlay();
    openPreview();
    await flushQueries();
    expect(pending).toHaveLength(0);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    expect(pending).toHaveLength(1);
    const firstRefresh = pending[0];
    if (!firstRefresh) {
      throw new Error('missing first refresh');
    }
    await settleSuccess(firstRefresh);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, { ...RUNNING_ROW });
    });
    await flushQueries();
    expect(pending).toHaveLength(1);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, {
        ...RUNNING_ROW,
        last_activity_at: '2026-07-01T00:00:01.000Z',
      });
    });
    await flushQueries();
    expect(pending).toHaveLength(2);
    const activityRefresh = pending[1];
    if (!activityRefresh) {
      throw new Error('missing activity refresh');
    }
    await settleSuccess(activityRefresh);

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, {
        ...RUNNING_ROW,
        status: 'completed',
        last_activity_at: '2026-07-01T00:00:02.000Z',
      });
    });
    await flushQueries();
    expect(pending).toHaveLength(3);
    const finalRefresh = pending[2];
    if (!finalRefresh) {
      throw new Error('missing final refresh');
    }
    await settleSuccess(finalRefresh);
    expect(pending).toHaveLength(3);
  });

  it('coalesces newer activity observed while the settled read is pending', async () => {
    const pending = queueTranscriptRequests();

    mountOverlay();
    openPreview();
    await flushQueries();
    const initial = pending[0];
    if (!initial) {
      throw new Error('missing initial read');
    }

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    act(() => {
      client.setQueryData(ROW_QUERY_KEY, {
        ...RUNNING_ROW,
        last_activity_at: '2026-07-01T00:00:01.000Z',
      });
    });
    await flushQueries();
    expect(pending).toHaveLength(1);

    await settleSuccess(initial);
    // One reconciliation covers both observed activity keys.
    expect(pending).toHaveLength(2);

    const reconciliation = pending[1];
    if (!reconciliation) {
      throw new Error('missing reconciliation');
    }
    await settleSuccess(reconciliation);
    expect(pending).toHaveLength(2);
  });

  it('keeps newer activity observed while a reconciliation read is pending', async () => {
    const pending = queueTranscriptRequests();

    mountOverlay();
    openPreview();
    await flushQueries();
    const initial = pending[0];
    if (!initial) {
      throw new Error('missing initial read');
    }

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    await settleSuccess(initial);
    expect(pending).toHaveLength(2);
    const reconciliation = pending[1];
    if (!reconciliation) {
      throw new Error('missing reconciliation');
    }

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, {
        ...RUNNING_ROW,
        last_activity_at: '2026-07-01T00:00:02.000Z',
      });
    });
    await flushQueries();
    expect(pending).toHaveLength(2);

    await settleSuccess(reconciliation);
    expect(pending).toHaveLength(3);
    const followUp = pending[2];
    if (!followUp) {
      throw new Error('missing follow-up reconciliation');
    }
    await settleSuccess(followUp);
    expect(pending).toHaveLength(3);
  });

  it('does not publish a deferred reconciliation after the preview hides', async () => {
    const pending = queueTranscriptRequests();

    mountOverlay();
    openPreview();
    await flushQueries();
    const initial = pending[0];
    if (!initial) {
      throw new Error('missing initial read');
    }

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    expect(pending).toHaveLength(1);

    animation.holdClose = true;
    act(() => {
      closeSessionPreviewStore();
    });
    await flushQueries();
    const snapshot = getSessionPreviewSnapshot();
    expect(snapshot.target).not.toBeNull();
    expect(snapshot.visible).toBe(false);

    await settleSuccess(initial);
    expect(pending).toHaveLength(1);

    act(() => {
      animation.callbacks.shift()?.();
    });
  });

  it('discards deferred reconciliation when the preview unmounts', async () => {
    const pending = queueTranscriptRequests();

    mountOverlay();
    openPreview();
    await flushQueries();
    const initial = pending[0];
    if (!initial) {
      throw new Error('missing initial read');
    }

    act(() => {
      client.setQueryData(ROW_QUERY_KEY, RUNNING_ROW);
    });
    await flushQueries();
    expect(pending).toHaveLength(1);

    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    await settleSuccess(initial);
    expect(pending).toHaveLength(1);
  });
});
