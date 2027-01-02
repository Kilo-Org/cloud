/* eslint-disable max-lines -- the partial native mocks and hover-all harness share one module-mock boundary */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { type Mock, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import type * as SessionAttentionModule from '@/lib/session-attention';

import { SessionPreviewOverlay } from './session-preview-overlay';
import { type SessionPreviewLiveRow } from './session-preview-polling';
import {
  closeSessionPreviewStore,
  getSessionPreviewSnapshot,
  openSessionPreviewStore,
  releaseSessionPreviewStore,
  type SessionPreviewTarget,
} from './session-preview-state';

type TestMessage = { info: { id: string }; parts: readonly never[] };

type TranscriptState = {
  data: readonly TestMessage[] | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isSuccess: boolean;
  isError: boolean;
  error: { data: { code: string } } | null;
  refetch: Mock<() => void>;
};

type LiveRowQueryStatus = 'pending' | 'error' | 'success';

type LiveRowState = {
  data: SessionPreviewLiveRow | undefined;
  status: LiveRowQueryStatus;
};

type CapturedQueryOptions = {
  queryKey: readonly string[];
  enabled?: boolean;
  retry?: boolean;
  refetchInterval?:
    | number
    | false
    | ((query: { state: { data: unknown; status: LiveRowQueryStatus } }) => number | false);
  refetchIntervalInBackground?: boolean;
};

/** Controllable query results plus the spy the native rename prompt uses. */
const holder = vi.hoisted(
  (): {
    transcript: TranscriptState;
    row: LiveRowState;
    transcriptOptions: CapturedQueryOptions | undefined;
    rowOptions: CapturedQueryOptions | undefined;
    platformOS: 'ios' | 'android';
    prompt: ReturnType<typeof vi.fn>;
    announceForA11y: ReturnType<typeof vi.fn>;
    requestA11yFocus: ReturnType<typeof vi.fn>;
    /**
     * Whether the focus helper was handed a live node *at call time*. Reading
     * the `RefObject` after the test would show the node that mounted later,
     * which is exactly what hid the portal-timing bug.
     */
    focusMoveHadNode: boolean[];
    /** Opt-in hold for the exit animation callback, to test presses mid-close. */
    deferCloseAnimation: boolean;
    pendingAnimationCallbacks: (() => void)[];
  } => {
    const focusMoveHadNode: boolean[] = [];
    return {
      transcript: {
        data: undefined,
        isLoading: false,
        isFetching: false,
        isSuccess: true,
        isError: false,
        error: null,
        refetch: vi.fn<() => void>(),
      },
      row: { data: undefined, status: 'success' },
      transcriptOptions: undefined,
      rowOptions: undefined,
      platformOS: 'ios',
      prompt: vi.fn(),
      announceForA11y: vi.fn(),
      focusMoveHadNode,
      deferCloseAnimation: false,
      pendingAnimationCallbacks: [],
      requestA11yFocus: vi.fn((ref: { current: unknown } | undefined): boolean => {
        const hadNode = ref?.current != null;
        focusMoveHadNode.push(hadNode);
        return hadNode;
      }),
    };
  }
);

// A separate binding: vitest refuses to export the `vi.hoisted` declaration
// itself, and the mock factories below close over `holder` lazily.
export const previewState = holder;

// The panel/overlay reads two queries; the key set by the tRPC mock below is
// what tells them apart, so one controllable hook state serves both.
vi.mock('@tanstack/react-query', async () => {
  const React = await import('react');
  return {
    useQuery: (options: CapturedQueryOptions) => {
      const isRow = options.queryKey[0] === 'session-row';
      if (isRow) {
        holder.rowOptions = options;
      } else {
        holder.transcriptOptions = options;
      }
      // Mirror TanStack Query's unmount cleanup: once the hook unmounts its
      // options no longer describe an active subscription.
      React.useEffect(
        () => () => {
          if (isRow && holder.rowOptions === options) {
            holder.rowOptions = undefined;
          }
          if (!isRow && holder.transcriptOptions === options) {
            holder.transcriptOptions = undefined;
          }
        },
        [isRow, options]
      );
      return isRow ? holder.row : holder.transcript;
    },
    useQueryClient: () => ({
      getQueryState: () => ({
        fetchStatus: holder.transcript.isFetching ? 'fetching' : 'idle',
      }),
    }),
  };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      getPreviewStatus: {
        queryOptions: (input: { session_id: string }) => ({
          queryKey: ['session-row', input.session_id],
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
  Alert: { prompt: holder.prompt },
  BackHandler: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: {
    get OS() {
      return holder.platformOS;
    },
  },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

// Mock the native adapter; QueryError still uses its announcement export.
vi.mock('@/lib/a11y/announce', () => ({
  announceForA11y: holder.announceForA11y,
  requestA11yFocus: holder.requestA11yFocus,
}));

/* eslint-disable promise/prefer-await-to-callbacks -- Reanimated's withTiming
   takes an animation-completion callback, not a promise. */
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useSharedValue: (initial: number) => ({ value: initial }),
  useAnimatedStyle: (style: () => Record<string, unknown>) => style(),
  withTiming: (to: number, _config?: unknown, callback?: (finished: boolean) => void) => {
    if (holder.deferCloseAnimation && to === 0 && callback) {
      holder.pendingAnimationCallbacks.push(() => {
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
      chain.activeOffsetY = () => chain;
      return chain;
    },
  },
  GestureDetector: 'GestureDetector',
  GestureHandlerRootView: 'GestureHandlerRootView',
}));

// The real `Portal` renders `null` on its first commit and only hands the card
// and panel to the host on the next one, so the overlay's `visible` effect runs
// while the first menu row's ref is still null. This mock keeps that one-commit
// indirection: children appear only after the portal's own mount effect, which
// is what a test must exercise to see the focus land.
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
// The delete confirm renders through this surface; the stub keeps the
// destructive variant out of this suite's react-native stub while still
// letting the tests read the request it carries.
vi.mock('@/components/destructive-confirm-dialog', () => ({
  DestructiveConfirmDialog: 'DestructiveConfirmDialog',
}));
// The clipboard/haptics stubs need no promise: nothing in this suite awaits
// them; the clipboard stub only needs to resolve truthy.
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(() => true) }));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The transcript list is exercised by its own suite; here it is a thin harness
// that renders the overlay's own renderItem for each item it was handed, which
// is exactly the wiring this suite owns.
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

// The transcript mounts the part-detail host, and the host's sheet body reaches
// expo-file-system and the tool-card barrel, which this suite's partial
// `react-native` mock cannot load. The sheet's own behaviour is covered by its
// suite; this one only needs the host to mount.
vi.mock('@/components/agents/part-detail-sheet', async () => {
  const React = await import('react');
  return {
    PartDetailSheet: (props: { visible: boolean }) =>
      React.createElement('PartDetailSheet', { visible: props.visible }),
  };
});

/**
 * The ack store's phase, controllable per case. The overlay reads the real
 * `needsInputVisibility` rule, so a case can present the store as still
 * loading (the affordance is held) or settled (the rule answers). Declared with
 * `vi.hoisted` because the mock factory below reads it, and exported through a
 * plain alias because a hoisted binding cannot itself be exported.
 */
const attentionPhaseHolder = vi.hoisted(
  (): { current: 'loading' | 'ready' | 'failed'; acked: boolean } => ({
    current: 'ready',
    acked: false,
  })
);
export const attentionPhase = attentionPhaseHolder;

// The real ack store's hydration read runs against the in-memory KV double, so
// importing the real visibility rule never loads the native SQLCipher chain.
vi.mock('@/lib/persist/encrypted-kv', async () => {
  const { sessionAttentionKvFake } = await import('@/test/session-attention-fake');
  return sessionAttentionKvFake;
});

// Use the shipped needs-input visibility rule and only override the store's
// phase hooks the case controls. A `vi.mock` factory is hoisted above this
// file's imports, so the modules are imported inside the factory.
vi.mock('@/lib/session-attention', async () => {
  const actual = await vi.importActual<typeof SessionAttentionModule>('@/lib/session-attention');
  return {
    ...actual,
    isAttentionAcked: () => attentionPhase.acked,
    useSessionAttentionHydration: () => attentionPhase.current,
    useSessionAttentionRevision: () => 0,
  };
});

export const BASE_TARGET: SessionPreviewTarget = {
  onOpen: () => undefined,
  sessionId: 'ses-1',
  title: 'Fix login',
  initialRenameValue: 'Fix login',
  live: false,
  status: 'running',
  totalCostMicrodollars: null,
};

export function targetWith(over: Partial<SessionPreviewTarget>): SessionPreviewTarget {
  return { ...BASE_TARGET, ...over };
}

const mounted: TestRenderer.ReactTestRenderer[] = [];

export function textWith(renderer: TestRenderer.ReactTestRenderer, value: string) {
  return renderer.root.findAllByProps({ children: value });
}

export function pressByLabel(renderer: TestRenderer.ReactTestRenderer, label: string): void {
  const target = renderer.root.findAllByProps({ accessibilityLabel: label })[0];
  if (!target) {
    throw new Error(`missing pressable labelled ${label}`);
  }
  act(() => {
    (target.props.onPress as () => void)();
  });
}

export function mountOverlay(
  appLockStatus: AppLockStatus = 'unlocked'
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(overlayElement(appLockStatus));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

function overlayElement(appLockStatus: AppLockStatus) {
  return createElement(
    AppUnlockStatusContext.Provider,
    { value: appLockStatus },
    createElement(SessionPreviewOverlay)
  );
}

export function setOverlayLockStatus(
  renderer: TestRenderer.ReactTestRenderer,
  appLockStatus: AppLockStatus
): void {
  act(() => {
    renderer.update(overlayElement(appLockStatus));
  });
}

export function openPreview(target: SessionPreviewTarget): void {
  act(() => {
    openSessionPreviewStore(target);
  });
}

export function resetPreviewHolder(): void {
  attentionPhase.current = 'ready';
  attentionPhase.acked = false;
  holder.transcript.data = undefined;
  holder.transcript.isLoading = false;
  holder.transcript.isFetching = false;
  holder.transcript.isSuccess = true;
  holder.transcript.isError = false;
  holder.transcript.error = null;
  holder.transcript.refetch.mockClear();
  holder.row.data = undefined;
  holder.row.status = 'success';
  holder.transcriptOptions = undefined;
  holder.rowOptions = undefined;
  holder.platformOS = 'ios';
  holder.prompt.mockClear();
  holder.announceForA11y.mockClear();
  holder.requestA11yFocus.mockClear();
  holder.focusMoveHadNode.length = 0;
  holder.deferCloseAnimation = false;
  holder.pendingAnimationCallbacks.length = 0;
}

/** Evaluate the live row's refetch interval against the current controllable row. */
export function liveRowRefetchInterval(): number | false | undefined {
  const interval = holder.rowOptions?.refetchInterval;
  if (typeof interval === 'function') {
    return interval({ state: { data: holder.row.data, status: holder.row.status } });
  }
  return interval;
}

export function resetPreviewStore(): void {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
  if (getSessionPreviewSnapshot().target) {
    closeSessionPreviewStore();
    releaseSessionPreviewStore();
  }
}
