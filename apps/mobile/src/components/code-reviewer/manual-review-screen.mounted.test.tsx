/* eslint-disable max-lines -- one mounted suite covers the screen's footer geometry, its recovery cases, the start-failure lifecycle and the URL validation contract on both platforms */
import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH } from '@kilocode/app-shared/code-review';
import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';
import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { scrollTo as scrollToSpy } from '@/test/scroll-view-mock';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { MANUAL_REVIEW_START_DEADLINE_MS } from './deadline-watched-start';
import { ManualReviewScreen } from './manual-review-screen';
import { ManualReviewPlatformPicker } from './manual-review-platform-picker';

// The explorer finding (manual-review, 2026-09-19) was the primary action
// clipped mid-label at the scroll fold, under the tab bar, at 560 density. The
// fix pins the action in a footer below the scroll view, so these tests assert
// the structural guarantee (the action is not inside the scroll viewport) and
// the footer clearance (it sits the screen's bottom clearance above the edge).
const BOTTOM_INSET = 24;
const TAB_SCREEN_BOTTOM_GAP = 16;

const platformState = vi.hoisted(() => ({ OS: 'android' }));
// The side safe areas a landscape phone reports. The suite drives them so the
// body's inset style can be asserted; every other test leaves them at zero.
const sideInsets = vi.hoisted(() => ({ left: 0, right: 0 }));
// The empty state's connect action is the provider app install, which only an
// organization-manage role may run; `canManage` is that role, `canEdit` the
// wider settings capability the sibling screens use.
const permissionState = vi.hoisted(() => ({
  status: 'ready' as 'loading' | 'error' | 'ready',
  canEdit: true,
  canManage: true,
}));
const hookCalls = vi.hoisted(() => ({
  screenRenders: 0,
  reviewerModelsCalls: [] as { scope: string; enabled?: boolean }[],
  reviewConfigCalls: [] as { scope: string; platform: string; enabled?: boolean }[],
}));
const status = vi.hoisted(() => ({
  connected: true,
  gitlabConnected: false,
  loading: false,
  githubLoading: null as boolean | null,
  gitlabLoading: null as boolean | null,
  errorCode: null as string | null,
  githubFetching: false,
  gitlabFetching: false,
  pendingWithoutData: false,
  pending: false,
  mutate: vi.fn(),
  refetch: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
}));
// The footer reads its keyboard lift from the root `KeyboardProvider` instead of
// listening to React Native's keyboard events. The store below is driven per
// test so the footer clearance can be asserted against a raised keyboard; the
// app-level stub in `vitest.setup.ts` always reports a hidden one.
const keyboardStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    state: { height: 0 },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHeight: (height: number) => {
      keyboardStore.state.height = height;
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

// The header's scope subtitle reads the membership list; this suite tests the
// form, so the subtitle is a fixed name for each kind of scope.
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: (scope: string) => (scope === 'personal' ? 'Personal' : 'Drain Labs'),
}));

// The screen scrolls the body back to the URL section when Start rejects an
// empty or malformed URL; the shared mock records those calls so the suite can
// prove the field is revealed rather than trusting that it happened.
vi.mock('react-native', async () => {
  // `vi.mock` factories are hoisted above the file's static imports, so the
  // shared host-element mock is pulled in here too.
  const { MockScrollView } = await import('@/test/scroll-view-mock');
  return {
    Platform: {
      get OS() {
        return platformState.OS;
      },
    },
    Dimensions: { get: () => ({ height: 900 }) },
    // `@/components/ui/input` reads `I18nManager.isRTL` through
    // `@/lib/rtl-text`; the mock must expose it or the shared box throws.
    I18nManager: { isRTL: false },
    Pressable: 'Pressable',
    ScrollView: MockScrollView,
    TextInput: 'TextInput',
    View: 'View',
    useWindowDimensions: () => ({ fontScale: 1 }),
  };
});
vi.mock('react-native-keyboard-controller', async () => {
  // `vi.mock` factories are hoisted above the file's static imports, so `react`
  // must be pulled in here.
  const React = await import('react');
  const heightOf = () => keyboardStore.state.height;
  return {
    KeyboardProvider: 'KeyboardProvider',
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    KeyboardChatScrollView: 'KeyboardChatScrollView',
    useKeyboardState: (selector?: (state: Record<string, unknown>) => unknown) => {
      const height = React.useSyncExternalStore(keyboardStore.subscribe, heightOf, heightOf);
      const state = {
        height,
        isVisible: height > 0,
        progress: height > 0 ? 1 : 0,
        duration: 0,
      };
      return selector ? selector(state) : state;
    },
  };
});
// The real footer and the tab-screen clearance are used on purpose: the footer
// measures its own clearance with the real `useTabBarBottomPadding` (this screen
// no longer renders `TabScreenScrollView`, so the old tab-screen mock does not
// apply). Both read the safe-area insets through
// `react-native-safe-area-context`, whose module resolves to its untransformed
// `react-native` entry (`src/index.tsx`): the CommonJS entry requires a Flow
// react-native subpath this node project cannot load, and every mounted suite
// mocks it. So stub the module's only native dependency instead of the module
// itself, and keep the real footer and clearance.
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    top: 0,
    bottom: BOTTOM_INSET,
    left: sideInsets.left,
    right: sideInsets.right,
  }),
}));

vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ replace: vi.fn(), push: status.push }),
  useFocusEffect: () => undefined,
}));
// The success hand-off goes through the push-then-retire hook (a literal
// `router.replace` crashes Android Fabric); the suite pins the
// destination it is handed.
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: status.replace }),
}));
// The connect actions read the reader's organization role for a trial refusal.
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org_1', isLoaded: true }),
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: [{ organizationId: 'org_1', role: 'member' }],
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({}),
}));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Check: 'Check', GitPullRequest: 'GitPullRequest' }));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: 'RadioGroup',
  radioItemA11y: () => ({}),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The real `@/components/tab-screen` and `@/lib/code-reviewer-status` are used
// on purpose. The footer measures its clearance with the real
// `useTabBarBottomPadding` (this screen no longer renders `TabScreenScrollView`,
// so the old tab-screen mock does not apply), and the recovery cases below
// depend on the real `classifyProviderErrorCode` to tell retryable from
// permanent failures.
vi.mock('@/lib/code-reviewer-config', () => ({
  isPersonal: (scope: string) => scope === 'personal',
  PLATFORM_CAPABILITIES: { github: { label: 'GitHub' }, gitlab: { label: 'GitLab' } },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#ffffff',
    mutedForeground: '#888888',
    primary: '#e5e54b',
    primaryForeground: '#111111',
  }),
}));
vi.mock('@/lib/hooks/use-reviewer-models', () => ({
  useReviewerModels: (scope: string, options?: { enabled?: boolean }) => {
    hookCalls.screenRenders += 1;
    hookCalls.reviewerModelsCalls.push({ scope, enabled: options?.enabled });
    return { models: [] };
  },
}));
/** The permission the screen reads, driven per test through `permissionState`. */
function reviewerPermission() {
  if (permissionState.status === 'loading') {
    return { status: 'loading' as const };
  }
  if (permissionState.status === 'error') {
    return { status: 'error' as const, refetch: vi.fn(), isRetrying: false };
  }
  return {
    status: 'ready' as const,
    canEdit: permissionState.canEdit,
    canManage: permissionState.canManage,
  };
}

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  PERSONAL_SCOPE: 'personal',
  useGitHubStatus: () => {
    const isError = status.errorCode !== null;
    return {
      // An initial-load error or a paused pending query has no cached answer;
      // a background refetch failure over cached data keeps that data.
      data:
        status.pendingWithoutData || (isError && !status.connected)
          ? undefined
          : { connected: status.connected },
      isLoading: status.githubLoading ?? status.loading,
      isError,
      error: { data: { code: status.errorCode } },
      isFetching: status.githubFetching,
      refetch: status.refetch,
    };
  },
  useGitLabStatus: () => {
    const isError = status.errorCode !== null;
    return {
      data:
        status.pendingWithoutData || (isError && !status.gitlabConnected)
          ? undefined
          : { connected: status.gitlabConnected },
      isLoading: status.gitlabLoading ?? status.loading,
      isError,
      error: { data: { code: status.errorCode } },
      isFetching: status.gitlabFetching,
      refetch: status.refetch,
    };
  },
  useReviewConfig: (scope: string, platform: string, options?: { enabled?: boolean }) => {
    hookCalls.reviewConfigCalls.push({ scope, platform, enabled: options?.enabled });
    return { data: { modelSlug: 'model-x', thinkingEffort: null } };
  },
  useReviewerPermission: reviewerPermission,
}));
vi.mock('@/lib/hooks/use-code-reviews', () => ({
  useCreateManualReview: () => ({ mutate: status.mutate, isPending: status.pending }),
}));
// The real hook's contract, without expo-crypto: one key per fingerprint,
// rotated when the fingerprint changes or when the caller rotates it. The
// suite asserts which key each start carried.
const operationKey = vi.hoisted(() => {
  let current: { fingerprint: string; key: string } | null = null;
  let minted = 0;
  return {
    reset() {
      current = null;
      minted = 0;
    },
    getKey: vi.fn((fingerprint: string) => {
      if (current !== null && current.fingerprint !== fingerprint) {
        current = null;
      }
      current ??= { fingerprint, key: `op-key-${(minted += 1)}` };
      return current.key;
    }),
    rotateKey: vi.fn(() => {
      current = null;
    }),
  };
});
vi.mock('@/lib/operation-key', () => ({
  useHoistedOperationKey: () => ({
    getKey: operationKey.getKey,
    rotateKey: operationKey.rotateKey,
  }),
}));

function findAllOfType(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => String(node.type) === type);
}

function only<T>(items: T[], what: string): T {
  const [item] = items;
  if (items.length !== 1 || item === undefined) {
    throw new Error(`Expected one ${what}, received ${items.length}`);
  }
  return item;
}

async function renderScreen(scope = 'personal') {
  // The root stack publishes `null`: no tab bar under this screen.
  const { renderer, unmount } = await renderWithProviders(
    createElement(TabBarLabelContext, { value: null }, createElement(ManualReviewScreen, { scope }))
  );
  return { renderer, unmount };
}

const PR_URL_PLACEHOLDER = 'https://github.com/owner/repo/pull/123';
const GITHUB_PR_URL = 'https://github.com/drain-e2e-labs/notes/pull/42';
const SERVER_RATE_LIMITED = 'GitHub is rate limiting this installation.';

/**
 * The sentence the screen renders for a retryable (TOO_MANY_REQUESTS) start
 * failure. Read from the catalog at call time, because this suite asserts where
 * and for how long the failure and its retry stay on screen; the code-to-copy
 * mapping has its own suite (`manual-review-start-failure.mounted.test.tsx`).
 */
function startFailureText(): string {
  return i18n.t('codeReviewer.manualReview.startRateLimited', {
    provider: 'GitHub',
    requestNoun: i18n.t('common.pullRequest'),
  });
}

/**
 * A failed call as the tRPC client reports it: a code plus the server's
 * message. Rate limiting is the retryable case, so the recovery control these
 * tests follow is on screen.
 */
function startFailure() {
  return Object.assign(new Error(SERVER_RATE_LIMITED), {
    data: { code: 'TOO_MANY_REQUESTS', message: SERVER_RATE_LIMITED },
  });
}

function propOf(node: TestRenderer.ReactTestInstance, key: string): unknown {
  /* eslint-disable-next-line typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return node.props[key];
}

/** Every string rendered through the shared `Text` mock. */
function renderedTexts(root: TestRenderer.ReactTestInstance): string[] {
  return findAllOfType(root, 'Text')
    .map(node => propOf(node, 'children'))
    .filter(child => typeof child === 'string');
}

/** The pull request URL box, told apart from the instructions box by its placeholder. */
function urlField(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  return only(
    findAllOfType(root, 'TextInput').filter(
      node => propOf(node, 'placeholder') === PR_URL_PLACEHOLDER
    ),
    'pull request URL field'
  );
}

/** Every inline `paddingBottom` on the way up from a node, nearest first. */
function paddingBottomsAbove(node: TestRenderer.ReactTestInstance): number[] {
  const values: number[] = [];
  let current: TestRenderer.ReactTestInstance | null = node.parent;
  while (current) {
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
    const style: unknown = current.props.style;
    /* eslint-enable typescript-eslint/no-unsafe-member-access */
    const entries = Array.isArray(style) ? style : [style];
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && 'paddingBottom' in entry) {
        const value: unknown = (entry as { paddingBottom?: unknown }).paddingBottom;
        if (typeof value === 'number') {
          values.push(value);
        }
      }
    }
    current = current.parent;
  }
  return values;
}

beforeEach(() => {
  keyboardStore.setHeight(0);
  sideInsets.left = 0;
  sideInsets.right = 0;
  permissionState.status = 'ready';
  permissionState.canEdit = true;
  permissionState.canManage = true;
  status.connected = true;
  status.gitlabConnected = false;
  status.loading = false;
  status.githubLoading = null;
  status.gitlabLoading = null;
  status.errorCode = null;
  status.githubFetching = false;
  status.gitlabFetching = false;
  status.pendingWithoutData = false;
  status.pending = false;
  status.mutate.mockReset();
  status.refetch.mockClear();
  status.push.mockClear();
  status.replace.mockClear();
  operationKey.reset();
  operationKey.getKey.mockClear();
  operationKey.rotateKey.mockClear();
  scrollToSpy.mockClear();
  hookCalls.screenRenders = 0;
  hookCalls.reviewerModelsCalls = [];
  hookCalls.reviewConfigCalls = [];
});

describe.each(['android', 'ios'] as const)(
  'ManualReviewScreen body side insets on %s',
  platform => {
    beforeEach(() => {
      platformState.OS = platform;
    });

    it('clears the landscape side insets on the body scroller', async () => {
      sideInsets.left = 47;
      sideInsets.right = 0;
      const { renderer, unmount } = await renderScreen();

      const scrollView = only(findAllOfType(renderer.root, 'ScrollView'), 'scroll view');
      // A margin, not a padding: the scroller's content container carries the
      // page gutter, and a padding on the scroller would not narrow its content.
      // The 8 dp on the other side is the shared helper's corner clearance for a
      // side status area that leaves the top inset at zero.
      expect(propOf(scrollView, 'style')).toEqual({ marginLeft: 47, marginRight: 8 });
      // The gutter itself stays the content container's, so the two add up.
      expect(String(propOf(scrollView, 'contentContainerClassName'))).toContain('px-4');

      unmount();
    });

    it('leaves the portrait scroller without an inset style', async () => {
      const { renderer, unmount } = await renderScreen();

      const scrollView = only(findAllOfType(renderer.root, 'ScrollView'), 'scroll view');
      expect(propOf(scrollView, 'style')).toBeUndefined();

      unmount();
    });
  }
);

describe.each(['android', 'ios'] as const)('ManualReviewScreen primary action on %s', platform => {
  beforeEach(() => {
    platformState.OS = platform;
  });

  it('pins the start action outside the scroll viewport, clear of the bottom inset', async () => {
    const { renderer, unmount } = await renderScreen();

    const scrollViews = findAllOfType(renderer.root, 'ScrollView');
    expect(scrollViews).toHaveLength(1);
    const scrollView = only(scrollViews, 'scroll view');
    // The action used to be the scroll body's last child, so a tall form
    // clipped it mid-label at the fold.
    expect(findAllOfType(scrollView, 'Button')).toHaveLength(0);

    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    const [footerClearance] = paddingBottomsAbove(action);
    expect(footerClearance).toBe(BOTTOM_INSET + TAB_SCREEN_BOTTOM_GAP);

    unmount();
  });

  it('drops the bottom clearance while the keyboard lifts the footer', async () => {
    const { renderer, unmount } = await renderScreen();

    // A keyboard at least as tall as the clearance. The footer hands the whole
    // bottom space to the lift view (`KeyboardAvoidingView`), which owns it
    // while the keyboard is open, so its own clearance collapses to 0.
    const keyboardLift = platform === 'android' ? 300 : 324;
    act(() => {
      keyboardStore.setHeight(keyboardLift);
    });

    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    expect(paddingBottomsAbove(action)).toEqual([0]);
    // The lift view is the sole keyboard owner while the keyboard is up.
    expect(findAllOfType(renderer.root, 'KeyboardAvoidingView')).toHaveLength(1);

    // The provider clears the height when the keyboard hides; the footer
    // restores its bottom clearance.
    act(() => {
      keyboardStore.setHeight(0);
    });
    expect(paddingBottomsAbove(action)).toEqual([BOTTOM_INSET + TAB_SCREEN_BOTTOM_GAP]);

    unmount();
  });

  it('keeps the footer clearance a short keyboard does not cover', async () => {
    const { renderer, unmount } = await renderScreen();

    // A keyboard shorter than the clearance leaves part of it uncovered; the
    // footer keeps the difference so the action never lands behind the bottom
    // edge (e1-fill).
    const keyboardLift = BOTTOM_INSET;
    act(() => {
      keyboardStore.setHeight(keyboardLift);
    });

    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    expect(paddingBottomsAbove(action)).toEqual([
      BOTTOM_INSET + TAB_SCREEN_BOTTOM_GAP - keyboardLift,
    ]);

    unmount();
  });

  it('holds the connect state’s shape while provider status loads', async () => {
    status.loading = true;
    status.connected = false;
    const { renderer, unmount } = await renderScreen();
    // Neither the form nor its pinned action can be rendered before the status
    // says whether the scope can start one, and the body cannot stay empty. The
    // placeholder reserves the form's own geometry — the platform section's
    // label and its two-choice row group — instead of a bar count.
    expect(findAllOfType(renderer.root, 'RowGroup')).toHaveLength(1);
    const subtitleRows = renderer.root.findAll(
      node => String(node.type) === 'RowSkeleton' && node.props.subtitle === true
    );
    expect(subtitleRows).toHaveLength(2);
    expect(findAllOfType(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);
    expect(findAllOfType(renderer.root, 'TextInput')).toHaveLength(0);
    expect(findAllOfType(renderer.root, 'Button')).toHaveLength(0);
    expect(findAllOfType(renderer.root, 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it('holds the loading shape for a paused pending status with no cached data', async () => {
    // Offline or unsettled connectivity pauses the query: isLoading is false and
    // there is no data yet, so it must not fall through to the connect prompt.
    status.loading = false;
    status.connected = false;
    status.gitlabConnected = false;
    status.pendingWithoutData = true;
    const { renderer, unmount } = await renderScreen();
    expect(findAllOfType(renderer.root, 'RowGroup')).toHaveLength(1);
    expect(findAllOfType(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findAllOfType(renderer.root, 'EmptyState')).toHaveLength(0);
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);
    unmount();
  });

  it('keeps the pending action in the same footer', async () => {
    status.pending = true;
    const { renderer, unmount } = await renderScreen();
    const button = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    expect((button.props as { loading: boolean }).loading).toBe(true);
    // The footer is the sole clearance source now (the deleted lift layer is
    // gone); at rest it reserves the screen's bottom clearance plus its final gap.
    expect(paddingBottomsAbove(button)).toEqual([BOTTOM_INSET + TAB_SCREEN_BOTTOM_GAP]);
    unmount();
  });

  it.each([
    ['INTERNAL_SERVER_ERROR', true, 'server'],
    ['FORBIDDEN', false, 'permission'],
    ['NOT_FOUND', false, 'not-found'],
    ['BAD_REQUEST', false, 'not-found'],
  ])('preserves the recovery action for %s', async (code, retryable, variant) => {
    status.connected = false;
    status.errorCode = code;
    const { renderer, unmount } = await renderScreen();
    const error = only(findAllOfType(renderer.root, 'QueryError'), 'provider error');
    const { onRetry, variant: renderedVariant } = error.props as {
      onRetry?: () => void;
      variant?: string;
    };
    expect(renderedVariant).toBe(variant);
    expect(Boolean(onRetry)).toBe(retryable);
    if (retryable) {
      act(() => onRetry?.());
      expect(status.refetch).toHaveBeenCalledTimes(2);
    }
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);
    expect(findAllOfType(renderer.root, 'Button')).toHaveLength(0);
    unmount();
  });

  it('keeps the retry spinner while either provider still refetches', async () => {
    status.connected = false;
    status.gitlabConnected = false;
    status.errorCode = 'INTERNAL_SERVER_ERROR';
    status.gitlabFetching = true;
    const { renderer, unmount } = await renderScreen();
    const error = only(findAllOfType(renderer.root, 'QueryError'), 'provider error');
    expect((error.props as { isRetrying: boolean }).isRetrying).toBe(true);
    unmount();
  });

  it('offers provider connection instead of a start action when empty', async () => {
    status.connected = false;
    const { renderer, unmount } = await renderScreen();
    const empty = only(findAllOfType(renderer.root, 'EmptyState'), 'empty state');
    const { action } = empty.props as { action: { props: { onPress: () => void } } };
    act(() => {
      action.props.onPress();
    });
    expect(status.push).toHaveBeenCalledWith('/(app)/code-reviewer/personal/github');
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);
    unmount();
  });
});

describe('ManualReviewScreen query gating', () => {
  it('keeps review config and model queries disabled while provider statuses load', async () => {
    status.loading = true;
    status.connected = false;
    const { unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.length).toBeGreaterThan(0);
    expect(hookCalls.reviewConfigCalls.every(call => call.enabled === false)).toBe(true);
    expect(hookCalls.reviewerModelsCalls.length).toBeGreaterThan(0);
    expect(hookCalls.reviewerModelsCalls.every(call => call.enabled === false)).toBe(true);

    unmount();
  });

  it('keeps both queries disabled when no provider is connected', async () => {
    status.connected = false;
    status.gitlabConnected = false;
    const { unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.every(call => call.enabled === false)).toBe(true);
    expect(hookCalls.reviewerModelsCalls.every(call => call.enabled === false)).toBe(true);

    unmount();
  });

  it('keeps both queries disabled when provider status checks fail', async () => {
    status.connected = false;
    status.gitlabConnected = false;
    status.errorCode = 'INTERNAL_SERVER_ERROR';
    const { unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.every(call => call.enabled === false)).toBe(true);
    expect(hookCalls.reviewerModelsCalls.every(call => call.enabled === false)).toBe(true);

    unmount();
  });

  it('keeps cached connected status and the form after a background refetch error', async () => {
    status.connected = true;
    status.gitlabConnected = false;
    status.errorCode = 'INTERNAL_SERVER_ERROR';
    const { renderer, unmount } = await renderScreen();

    expect(findAllOfType(renderer.root, 'QueryError')).toHaveLength(0);
    expect(findAllOfType(renderer.root, 'ScrollView').length).toBeGreaterThan(0);
    expect(hookCalls.reviewConfigCalls.filter(call => call.enabled === true)).toEqual([
      { scope: 'personal', platform: 'github', enabled: true },
    ]);
    expect(hookCalls.reviewerModelsCalls.some(call => call.enabled === true)).toBe(true);

    unmount();
  });

  it('starts the config and model queries when GitHub settles connected while GitLab still loads', async () => {
    status.githubLoading = false;
    status.gitlabLoading = true;
    status.connected = true;
    status.gitlabConnected = false;
    const { renderer, unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.filter(call => call.enabled === true)).toEqual([
      { scope: 'personal', platform: 'github', enabled: true },
    ]);
    expect(hookCalls.reviewerModelsCalls.some(call => call.enabled === true)).toBe(true);
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);

    unmount();
  });

  it('starts the GitLab config and model queries when GitLab settles connected while GitHub still loads', async () => {
    status.githubLoading = true;
    status.gitlabLoading = false;
    status.connected = false;
    status.gitlabConnected = true;
    const { renderer, unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.filter(call => call.enabled === true)).toEqual([
      { scope: 'personal', platform: 'gitlab', enabled: true },
    ]);
    expect(hookCalls.reviewerModelsCalls.some(call => call.enabled === true)).toBe(true);
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);

    unmount();
  });

  it('keeps both queries disabled when one status settles disconnected while the other loads', async () => {
    status.githubLoading = false;
    status.gitlabLoading = true;
    status.connected = false;
    status.gitlabConnected = true;
    const { unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.every(call => call.enabled === false)).toBe(true);
    expect(hookCalls.reviewerModelsCalls.every(call => call.enabled === false)).toBe(true);

    unmount();
  });

  it('does not treat cached connected data on a loading status as connected', async () => {
    status.githubLoading = true;
    status.gitlabLoading = false;
    status.connected = true;
    status.gitlabConnected = false;
    const { renderer, unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.every(call => call.enabled === false)).toBe(true);
    expect(hookCalls.reviewerModelsCalls.every(call => call.enabled === false)).toBe(true);
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(0);

    unmount();
  });

  it('enables only the connected GitLab config for a GitLab-only scope', async () => {
    status.connected = false;
    status.gitlabConnected = true;
    const { unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.filter(call => call.enabled === true)).toEqual([
      { scope: 'personal', platform: 'gitlab', enabled: true },
    ]);
    expect(hookCalls.reviewerModelsCalls.some(call => call.enabled === true)).toBe(true);

    unmount();
  });

  it('enables both queries when GitHub is connected', async () => {
    const { unmount } = await renderScreen();

    expect(hookCalls.reviewConfigCalls.filter(call => call.enabled === true)).toEqual([
      { scope: 'personal', platform: 'github', enabled: true },
    ]);
    expect(hookCalls.reviewerModelsCalls.some(call => call.enabled === true)).toBe(true);

    unmount();
  });

  it('settles a GitLab-only scope onto GitLab without enabling GitHub', async () => {
    status.loading = true;
    status.connected = false;
    status.gitlabConnected = true;
    const element = () =>
      createElement(
        TabBarLabelContext,
        { value: null },
        createElement(ManualReviewScreen, { scope: 'personal' })
      );
    const { renderer, unmount } = await renderWithProviders(element());
    expect(hookCalls.reviewConfigCalls.some(call => call.enabled === true)).toBe(false);

    act(() => {
      status.loading = false;
      renderer.update(element());
    });

    expect(
      hookCalls.reviewConfigCalls.some(call => call.platform === 'github' && call.enabled === true)
    ).toBe(false);
    expect(hookCalls.reviewConfigCalls.at(-1)).toMatchObject({
      platform: 'gitlab',
      enabled: true,
    });

    unmount();
  });

  it('ignores cached config data when the selected platform is disconnected', async () => {
    status.connected = true;
    status.gitlabConnected = false;
    const { renderer, unmount } = await renderScreen();

    const pickerProps = renderer.root.findByType(ManualReviewPlatformPicker).props as {
      onSelect: (option: 'gitlab') => void;
    };
    act(() => {
      pickerProps.onSelect('gitlab');
    });

    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(1);
    const modelSelector = only(findAllOfType(renderer.root, 'ModelSelector'), 'model selector');
    expect(propOf(modelSelector, 'value')).toBe('');
    expect(hookCalls.reviewConfigCalls.at(-1)).toMatchObject({
      platform: 'gitlab',
      enabled: false,
    });

    unmount();
  });
});

describe('ManualReviewScreen connect provider CTA', () => {
  it('renders the Connect GitHub action through the shared state action', async () => {
    status.connected = false;
    const { renderer, unmount } = await renderScreen();

    const empty = only(findAllOfType(renderer.root, 'EmptyState'), 'empty state');
    const { action } = empty.props as { action: ReactElement<{ label: string }> };
    expect(action.type).toBe('StateAction');
    expect(action.props.label).toBe(i18n.t('common.connectGithub'));

    unmount();
  });
});

describe('ManualReviewScreen empty state role gate', () => {
  const ORG_SCOPE = 'org-1';

  /** The sentence the read-only notice renders, read from the catalog. */
  function readOnlyNotice(): string {
    return i18n.t('codeReviewer.notConnectedReadOnly', { platform: 'GitHub' });
  }

  it('tells an organization member only owners and admins can connect, with no action', async () => {
    status.connected = false;
    permissionState.canEdit = false;
    permissionState.canManage = false;
    const { renderer, unmount } = await renderScreen(ORG_SCOPE);

    const empty = only(findAllOfType(renderer.root, 'EmptyState'), 'empty state');
    expect(propOf(empty, 'description')).toBe(readOnlyNotice());
    expect(propOf(empty, 'action')).toBeUndefined();
    expect(findAllOfType(renderer.root, 'Button')).toHaveLength(0);

    unmount();
  });

  it('withholds the action from a billing manager, who cannot install the provider app', async () => {
    status.connected = false;
    permissionState.canEdit = true;
    permissionState.canManage = false;
    const { renderer, unmount } = await renderScreen(ORG_SCOPE);

    const empty = only(findAllOfType(renderer.root, 'EmptyState'), 'empty state');
    expect(propOf(empty, 'description')).toBe(readOnlyNotice());
    expect(propOf(empty, 'action')).toBeUndefined();

    unmount();
  });

  it('keeps the connect action for an owner or admin', async () => {
    status.connected = false;
    permissionState.canManage = true;
    const { renderer, unmount } = await renderScreen(ORG_SCOPE);

    const empty = only(findAllOfType(renderer.root, 'EmptyState'), 'empty state');
    const action = propOf(empty, 'action') as ReactElement<{ onPress: () => void }>;
    expect(action).toBeDefined();
    act(() => {
      action.props.onPress();
    });
    expect(status.push).toHaveBeenCalledWith(`/(app)/code-reviewer/${ORG_SCOPE}/github`);

    unmount();
  });

  it.each(['loading', 'error'] as const)(
    'keeps the connect action while the permission is %s',
    async state => {
      status.connected = false;
      permissionState.status = state;
      const { renderer, unmount } = await renderScreen(ORG_SCOPE);

      const empty = only(findAllOfType(renderer.root, 'EmptyState'), 'empty state');
      // The title and the button carry the instruction; the old description
      // repeated both, so the connect state has none.
      expect(propOf(empty, 'description')).toBeUndefined();
      expect(propOf(empty, 'action')).toBeDefined();

      unmount();
    }
  );
});

describe('ManualReviewScreen failed start', () => {
  it('keeps the form and withdraws the failure when the URL is cleared', async () => {
    status.mutate.mockImplementationOnce(
      (_vars: unknown, callbacks: { onError: (error: Error) => void }) => {
        callbacks.onError(startFailure());
      }
    );
    const { renderer, unmount } = await renderScreen();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });

    // The failure is reported inside the form: platform, both boxes and the
    // model stay on screen with the draft the user entered.
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(1);
    expect(findAllOfType(renderer.root, 'TextInput')).toHaveLength(2);
    expect(findAllOfType(renderer.root, 'ModelSelector')).toHaveLength(1);
    expect(renderedTexts(renderer.root)).toContain(startFailureText());
    expect(renderedTexts(renderer.root)).not.toContain(SERVER_RATE_LIMITED);
    expect(findAllOfType(renderer.root, 'Button').map(node => propOf(node, 'variant'))).toContain(
      'outline'
    );

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)('');
    });

    // Clearing the box withdraws the failure it produced and its retry, and
    // leaves the form in place.
    expect(renderedTexts(renderer.root)).not.toContain(startFailureText());
    expect(
      findAllOfType(renderer.root, 'Button').map(node => propOf(node, 'variant'))
    ).not.toContain('outline');
    expect(findAllOfType(renderer.root, 'ScrollView')).toHaveLength(1);
    expect(findAllOfType(renderer.root, 'TextInput')).toHaveLength(2);

    unmount();
  });

  it('ignores a late failure for a draft the user has already changed', async () => {
    let finish: ((error: Error) => void) | undefined = undefined;
    status.mutate.mockImplementationOnce(
      (_vars: unknown, callbacks: { onError: (error: Error) => void }) => {
        finish = callbacks.onError;
      }
    );
    const { renderer, unmount } = await renderScreen();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });

    // The request is still out when the user edits the address it was made for.
    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(
        `${GITHUB_PR_URL}/files`
      );
    });
    act(() => finish?.(startFailure()));

    expect(renderedTexts(renderer.root)).not.toContain(startFailureText());
    expect(
      findAllOfType(renderer.root, 'Button').map(node => propOf(node, 'variant'))
    ).not.toContain('outline');

    unmount();
  });

  it('still releases the action at the deadline after the draft changes', async () => {
    vi.useFakeTimers();
    try {
      // The request never settles and the button reports it, so only the
      // deadline can release the action.
      status.pending = true;
      status.mutate.mockImplementationOnce(() => undefined);
      const { renderer, unmount } = await renderScreen();

      const primaryAction = () =>
        only(
          findAllOfType(renderer.root, 'Button').filter(
            node => propOf(node, 'variant') !== 'outline'
          ),
          'primary action'
        );

      act(() => {
        (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
      });
      act(() => {
        (propOf(primaryAction(), 'onPress') as () => void)();
      });
      expect(propOf(primaryAction(), 'loading')).toBe(true);

      // The user edits the draft while that request is still running.
      act(() => {
        (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(
          `${GITHUB_PR_URL}/files`
        );
      });
      act(() => {
        vi.advanceTimersByTime(MANUAL_REVIEW_START_DEADLINE_MS);
      });

      // The wait is still real, so the action comes back and the stall copy
      // explains it, even though the request was raised for older input.
      expect(propOf(primaryAction(), 'loading')).toBe(false);
      expect(renderedTexts(renderer.root)).toContain(i18n.t('common.takingLonger'));

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ManualReviewScreen start deadline', () => {
  it('matches the shared control-plane deadline', () => {
    expect(MANUAL_REVIEW_START_DEADLINE_MS).toBe(CONTROL_PLANE_DEADLINE_MS);
  });

  it('derives its deadline from the shared control-plane constant', async () => {
    const sharedDeadline = 12_345;
    vi.resetModules();
    vi.doMock('@kilocode/event-service', () => ({
      CONTROL_PLANE_DEADLINE_MS: sharedDeadline,
    }));
    try {
      const { MANUAL_REVIEW_START_DEADLINE_MS: derivedDeadline } =
        await import('./deadline-watched-start');
      expect(derivedDeadline).toBe(sharedDeadline);
    } finally {
      vi.doUnmock('@kilocode/event-service');
      vi.resetModules();
    }
  });
});

describe('ManualReviewScreen start operation key', () => {
  /** The client transport deadline, as the tRPC client reports it. */
  function deadlineStall() {
    return Object.assign(new Error('Request timed out after 15000ms'), {
      name: 'RequestDeadlineError',
    });
  }

  /** A refusal resending cannot fix (a lost role), so the intent ends. */
  function terminalFailure() {
    return Object.assign(new Error('Only members may start a review'), {
      data: { code: 'FORBIDDEN', message: 'Only members may start a review' },
    });
  }

  function primaryAction(root: TestRenderer.ReactTestInstance) {
    return only(
      findAllOfType(root, 'Button').filter(node => propOf(node, 'variant') !== 'outline'),
      'primary action'
    );
  }

  function retryAction(root: TestRenderer.ReactTestInstance) {
    return only(
      findAllOfType(root, 'Button').filter(node => propOf(node, 'variant') === 'outline'),
      'retry action'
    );
  }

  function press(node: TestRenderer.ReactTestInstance) {
    act(() => {
      (propOf(node, 'onPress') as () => void)();
    });
  }

  type StartCallbacks = {
    onSuccess?: (result: { reviewId: string }) => void;
    onError?: (error: Error) => void;
  };

  type StartCall = { vars: unknown; callbacks: StartCallbacks };

  /** Records each start's input and callbacks so the test can settle the call. */
  function captureStarts(): StartCall[] {
    const calls: StartCall[] = [];
    status.mutate.mockImplementation((vars: unknown, callbacks: StartCallbacks) => {
      calls.push({ vars, callbacks });
      return undefined;
    });
    return calls;
  }

  /** The operation key a start carried, or '' when it carried none. */
  function operationKeyOf(vars: unknown): string {
    if (vars === null || typeof vars !== 'object' || !('operationKey' in vars)) {
      return '';
    }
    const { operationKey: key } = vars;
    return typeof key === 'string' ? key : '';
  }

  function sentOperationKeys(calls: StartCall[]): string[] {
    return calls.map(call => operationKeyOf(call.vars));
  }

  it('reuses the draft key when a stalled start is retried', async () => {
    const { renderer, unmount } = await renderScreen();
    const starts = captureStarts();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    press(primaryAction(renderer.root));

    // The control-plane deadline abandons the create; the retry control offers
    // the same draft again.
    act(() => starts[0]?.callbacks.onError?.(deadlineStall()));
    press(retryAction(renderer.root));

    expect(status.mutate).toHaveBeenCalledTimes(2);
    const [first, retry] = sentOperationKeys(starts);
    // The retry replays the create the server may already have accepted: same
    // key, so the server resolves it to one review instead of creating a second.
    expect(first).toBeTruthy();
    expect(retry).toBe(first);

    unmount();
  });

  it('mints a new key after the draft changes', async () => {
    const { renderer, unmount } = await renderScreen();
    const starts = captureStarts();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    press(primaryAction(renderer.root));

    // A different draft is a different intent, even while the first request is
    // still out: the edit withdraws that attempt.
    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(
        'https://github.com/drain-e2e-labs/notes/pull/43'
      );
    });
    press(primaryAction(renderer.root));

    const [first, second] = sentOperationKeys(starts);
    expect(first).toBeTruthy();
    expect(second).not.toBe(first);

    unmount();
  });

  it('rotates the key after a start succeeds', async () => {
    const { renderer, unmount } = await renderScreen();
    const starts = captureStarts();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    press(primaryAction(renderer.root));
    operationKey.rotateKey.mockClear();

    act(() => starts[0]?.callbacks.onSuccess?.({ reviewId: 'review-1' }));

    // The fulfilled intent ends, so a later Start of the same draft is a new
    // review rather than a replay of this one.
    expect(operationKey.rotateKey).toHaveBeenCalledTimes(1);
    // The review replaces this form once it exists.
    expect(status.replace).toHaveBeenCalledExactlyOnceWith(
      '/(app)/code-reviewer/personal/reviews/review-1'
    );

    unmount();
  });

  it('leaves the current key alone when a withdrawn attempt fails late', async () => {
    const { renderer, unmount } = await renderScreen();
    const starts = captureStarts();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    press(primaryAction(renderer.root));
    // The user edits the draft and starts again, which withdraws the first
    // attempt and mints the second one's key.
    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(
        'https://github.com/drain-e2e-labs/notes/pull/43'
      );
    });
    press(primaryAction(renderer.root));
    operationKey.rotateKey.mockClear();
    const [, currentKey] = sentOperationKeys(starts);

    // The withdrawn attempt's terminal failure describes a draft that is no
    // longer on screen: ending the current intent's key here would let its
    // retry mint a third key and duplicate the review.
    act(() => starts[0]?.callbacks.onError?.(terminalFailure()));
    expect(operationKey.rotateKey).not.toHaveBeenCalled();

    // The current draft's own stall keeps its key, so its retry replays.
    act(() => starts[1]?.callbacks.onError?.(deadlineStall()));
    press(retryAction(renderer.root));
    const keys = sentOperationKeys(starts);
    expect(keys[2]).toBe(currentKey);

    unmount();
  });

  it('leaves the current key alone when a withdrawn attempt succeeds late', async () => {
    const { renderer, unmount } = await renderScreen();
    const starts = captureStarts();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    press(primaryAction(renderer.root));
    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(
        'https://github.com/drain-e2e-labs/notes/pull/43'
      );
    });
    press(primaryAction(renderer.root));
    operationKey.rotateKey.mockClear();

    act(() => starts[0]?.callbacks.onSuccess?.({ reviewId: 'review-old-draft' }));

    expect(operationKey.rotateKey).not.toHaveBeenCalled();
    // A withdrawn draft's review is not the one on screen, so the form stays.
    expect(status.replace).not.toHaveBeenCalled();

    unmount();
  });

  it('keeps the key for a retryable refusal and rotates it for a terminal one', async () => {
    const { renderer, unmount } = await renderScreen();
    const starts = captureStarts();

    act(() => {
      (propOf(urlField(renderer.root), 'onChangeText') as (value: string) => void)(GITHUB_PR_URL);
    });
    press(primaryAction(renderer.root));
    operationKey.rotateKey.mockClear();

    act(() => starts[0]?.callbacks.onError?.(startFailure()));
    expect(operationKey.rotateKey).not.toHaveBeenCalled();

    press(retryAction(renderer.root));
    const [first, retry] = sentOperationKeys(starts);
    expect(retry).toBe(first);

    act(() => starts[1]?.callbacks.onError?.(terminalFailure()));
    expect(operationKey.rotateKey).toHaveBeenCalledTimes(1);

    unmount();
  });
});

describe('ManualReviewScreen URL validation', () => {
  function findUrlField(root: TestRenderer.ReactTestInstance) {
    return only(
      root.findAll(node => String(node.type) === 'TextInput' && node.props.keyboardType === 'url'),
      'URL field'
    );
  }

  // `AccessibleStatus` renders nothing for a null message, so its visible lines
  // are the exact set of status texts on screen.
  function findVisibleStatusTexts(root: TestRenderer.ReactTestInstance) {
    return root
      .findAllByType(AccessibleStatus)
      .flatMap(statusNode => statusNode.findAllByType('Text'));
  }

  it.each(['android', 'ios'] as const)(
    'shows the localized message and an error border on %s, then clears both on edit',
    async platform => {
      platformState.OS = platform;
      const { renderer, unmount } = await renderScreen();

      // Nothing is invalid until Start is pressed: an empty field is not
      // flagged while the person is filling the form.
      expect(findVisibleStatusTexts(renderer.root)).toHaveLength(0);

      // The body reports where the URL section sits, so pressing the pinned
      // action can return to it rather than to the top of a form too short to
      // hold both the platform group and the field.
      const section = only(
        renderer.root.findAll(
          node => String(node.type) === 'View' && typeof node.props.onLayout === 'function'
        ),
        'URL section'
      );
      const onSectionLayout = section.props.onLayout as (event: {
        nativeEvent: { layout: { y: number } };
      }) => void;
      act(() => {
        onSectionLayout({ nativeEvent: { layout: { y: 320 } } });
      });

      const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
      const { onPress } = action.props as { onPress: () => void };
      act(() => {
        onPress();
      });

      // The finding: pressing Start with an empty URL left the screen
      // unchanged and put the message only in the field's accessibility label.
      // A sighted user now reads the localized copy under the field, and the
      // box itself carries the destructive border `FormField` uses.
      const message = i18n.t('codeReviewer.manualReview.invalidUrl');
      const [statusText] = findVisibleStatusTexts(renderer.root);
      expect(statusText?.props.children).toBe(message);
      if (platform === 'android') {
        expect(statusText?.props.accessibilityLiveRegion).toBe('polite');
      }
      expect(String(findUrlField(renderer.root).props.className)).toContain('border-destructive');
      // The pinned action can be pressed with the URL section above the fold;
      // the body returns to the measured section so the message is on screen.
      expect(scrollToSpy).toHaveBeenCalledWith({ y: 304, animated: true });

      act(() => {
        // The status stays visible until the person edits the field, then the
        // field is no longer invalid.
        const { onChangeText } = findUrlField(renderer.root).props as {
          onChangeText: (value: string) => void;
        };
        onChangeText('h');
      });
      expect(findVisibleStatusTexts(renderer.root)).toHaveLength(0);
      expect(String(findUrlField(renderer.root).props.className)).not.toContain(
        'border-destructive'
      );

      unmount();
    }
  );

  it('keeps the message for an invalid URL rather than only an empty one', async () => {
    platformState.OS = 'android';
    const { renderer, unmount } = await renderScreen();

    const field = findUrlField(renderer.root);
    const { onChangeText } = field.props as { onChangeText: (value: string) => void };
    act(() => {
      onChangeText('https://example.com/not-a-pr');
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    const { onPress } = action.props as { onPress: () => void };
    act(() => {
      onPress();
    });

    const [statusText] = findVisibleStatusTexts(renderer.root);
    expect(statusText?.props.children).toBe(i18n.t('codeReviewer.manualReview.invalidUrl'));
    expect(String(findUrlField(renderer.root).props.className)).toContain('border-destructive');

    unmount();
  });

  it('starts from a pull request link copied from a sub-page', async () => {
    platformState.OS = 'android';
    const { renderer, unmount } = await renderScreen();

    const subPageUrl = `${GITHUB_PR_URL}/files`;
    const { onChangeText } = findUrlField(renderer.root).props as {
      onChangeText: (value: string) => void;
    };
    act(() => {
      onChangeText(subPageUrl);
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    const { onPress } = action.props as { onPress: () => void };
    act(() => {
      onPress();
    });

    // A sub-tab link names the same review, so it is a valid draft: no status
    // line and no error border, and the start carries the URL as copied.
    expect(findVisibleStatusTexts(renderer.root)).toHaveLength(0);
    expect(String(findUrlField(renderer.root).props.className)).not.toContain('border-destructive');
    expect(status.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ url: subPageUrl }),
      expect.anything()
    );

    unmount();
  });

  it.each([
    'http://github.com/drain-e2e-labs/notes/pull/42',
    'https://github.com/drain-e2e-labs/notes/pull/0',
  ] as const)('rejects a GitHub URL the server would refuse: %s', async invalidUrl => {
    platformState.OS = 'android';
    const { renderer, unmount } = await renderScreen();

    act(() => {
      (propOf(findUrlField(renderer.root), 'onChangeText') as (next: string) => void)(invalidUrl);
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });

    const [statusText] = findVisibleStatusTexts(renderer.root);
    expect(statusText?.props.children).toBe(i18n.t('codeReviewer.manualReview.invalidUrl'));
    expect(status.mutate).not.toHaveBeenCalled();

    unmount();
  });

  it.each([
    'http://gitlab.com/group/project/-/merge_requests/42',
    'https://gitlab.com/group/project/-/merge_requests/0',
  ] as const)('rejects a GitLab URL the server would refuse: %s', async invalidUrl => {
    platformState.OS = 'android';
    status.connected = false;
    status.gitlabConnected = true;
    const { renderer, unmount } = await renderScreen();

    act(() => {
      (propOf(findUrlField(renderer.root), 'onChangeText') as (next: string) => void)(invalidUrl);
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });

    const [statusText] = findVisibleStatusTexts(renderer.root);
    expect(statusText?.props.children).toBe(
      i18n.t('codeReviewer.manualReview.invalidMergeRequestUrl')
    );
    expect(status.mutate).not.toHaveBeenCalled();

    unmount();
  });
});

describe('ManualReviewScreen instructions field', () => {
  it('names the field after the heading above it, not the draft it holds', async () => {
    platformState.OS = 'android';
    const { renderer, unmount } = await renderScreen();

    // The heading is a sibling `Text`, not part of the field, so the field
    // carried no name of its own: the native edit-text node was named after the
    // draft. The name now comes from the same catalog key the heading renders.
    const heading = i18n.t('codeReviewer.manualReview.instructions');
    only(
      renderer.root.findAll(
        node => String(node.type) === 'Text' && node.props.children === heading
      ),
      'instructions heading'
    );
    const instructions = only(
      renderer.root.findAll(
        node => String(node.type) === 'TextInput' && node.props.multiline === true
      ),
      'instructions field'
    );
    expect(instructions.props.accessibilityLabel).toBe(heading);

    act(() => {
      (instructions.props.onChangeText as (value: string) => void)('Check the retry budget');
    });
    // Uncontrolled: the draft goes to the ref and the mutation only, so the
    // name stays the heading whether the field is empty or typed into.
    expect(instructions.props.accessibilityLabel).toBe(heading);
    expect(instructions.props.value).toBeUndefined();
    unmount();
  });
});

/** The URL box, whichever platform's placeholder it carries. */
function urlInput(root: TestRenderer.ReactTestInstance) {
  return only(
    root.findAll(node => String(node.type) === 'TextInput' && node.props.keyboardType === 'url'),
    'URL field'
  );
}

/** The free-text instructions box, told apart from the URL box by `multiline`. */
function instructionsField(root: TestRenderer.ReactTestInstance) {
  return only(
    root.findAll(node => String(node.type) === 'TextInput' && node.props.multiline === true),
    'instructions field'
  );
}

/** Type into a box the way the native input reports a change. */
function typeInto(field: TestRenderer.ReactTestInstance, value: string) {
  act(() => {
    (propOf(field, 'onChangeText') as (next: string) => void)(value);
  });
}

/** The remaining-character row, found by the counted sentence it shows. */
function counterRow(root: TestRenderer.ReactTestInstance, remaining: number) {
  return root.findAll(
    node =>
      String(node.type) === 'Text' &&
      propOf(node, 'children') ===
        i18n.t('agentChat.composer.charactersRemaining', { count: remaining })
  );
}

describe('ManualReviewScreen instructions limit', () => {
  it('bounds the field at the limit the route validates', async () => {
    const { renderer, unmount } = await renderScreen();

    // The route rejects anything longer with its generic request-state line,
    // so the field cannot let a longer draft exist in the first place.
    expect(propOf(instructionsField(renderer.root), 'maxLength')).toBe(
      MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH
    );

    unmount();
  });

  it('says nothing about length for an ordinary note', async () => {
    const { renderer, unmount } = await renderScreen();
    typeInto(instructionsField(renderer.root), 'Check the retry budget');

    expect(renderedTexts(renderer.root)).not.toContain(
      i18n.t('codeReviewer.manualReview.instructionsAtLimit', {
        max: MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH,
      })
    );
    expect(counterRow(renderer.root, MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH - 24)).toHaveLength(0);

    unmount();
  });

  it('counts the room left once the note nears the limit', async () => {
    const { renderer, unmount } = await renderScreen();
    typeInto(instructionsField(renderer.root), 'x'.repeat(3_500));

    // The counted sentence is the visible row, so a sighted reader and a screen
    // reader both get "500 characters remaining", not "500".
    const [counter] = counterRow(renderer.root, 500);
    expect(counter?.props.children).toBe('500 characters remaining');

    unmount();
  });

  it('states the limit when the note reaches it, without the request-state line', async () => {
    const { renderer, unmount } = await renderScreen();
    typeInto(instructionsField(renderer.root), 'x'.repeat(MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH));

    const atLimit = i18n.t('codeReviewer.manualReview.instructionsAtLimit', {
      max: MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH,
    });
    expect(renderedTexts(renderer.root)).toContain(atLimit);
    // The count would read zero; the sentence says what the bound is instead.
    expect(counterRow(renderer.root, 0)).toHaveLength(0);

    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(urlInput(renderer.root), 'onChangeText') as (next: string) => void)(GITHUB_PR_URL);
    });
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });

    // A note at the limit is a draft the route accepts, so the start goes out
    // unchanged and the screen never explains the length as a closed or
    // mislinked request.
    expect(status.mutate).toHaveBeenCalledTimes(1);
    const [variables] = status.mutate.mock.calls[0] as [{ instructions?: string }];
    expect(variables.instructions).toHaveLength(MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH);
    expect(renderedTexts(renderer.root)).not.toContain(
      i18n.t('codeReviewer.manualReview.startRejected', {
        provider: 'GitHub',
        requestNoun: i18n.t('common.pullRequest'),
      })
    );

    unmount();
  });

  it('keeps screen-level hooks from re-running while typing across the counter boundaries', async () => {
    const { renderer, unmount } = await renderScreen();
    const rendersAfterMount = hookCalls.screenRenders;
    const atLimit = i18n.t('codeReviewer.manualReview.instructionsAtLimit', {
      max: MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH,
    });

    const edit = (value: string) => {
      typeInto(instructionsField(renderer.root), value);
      expect(hookCalls.screenRenders).toBe(rendersAfterMount);
    };

    edit('Check the retry budget');
    edit('x'.repeat(2_999));
    expect(counterRow(renderer.root, 1_001)).toHaveLength(0);
    expect(renderedTexts(renderer.root)).not.toContain(atLimit);

    edit('x'.repeat(3_000));
    expect(counterRow(renderer.root, 1_000)).toHaveLength(1);
    edit('x'.repeat(3_999));
    expect(counterRow(renderer.root, 1)).toHaveLength(1);

    edit('x'.repeat(4_000));
    expect(renderedTexts(renderer.root)).toContain(atLimit);
    edit('x'.repeat(4_000));
    expect(renderedTexts(renderer.root)).toContain(atLimit);

    edit('x'.repeat(3_999));
    expect(counterRow(renderer.root, 1)).toHaveLength(1);
    expect(renderedTexts(renderer.root)).not.toContain(atLimit);
    edit('x'.repeat(3_000));
    expect(counterRow(renderer.root, 1_000)).toHaveLength(1);
    edit('short note');
    expect(renderedTexts(renderer.root)).not.toContain(atLimit);
    expect(counterRow(renderer.root, 1_001)).toHaveLength(0);

    unmount();
  });

  it('withdraws a failed start when the instructions are edited', async () => {
    status.mutate.mockImplementationOnce(
      (_vars: unknown, callbacks: { onError: (error: Error) => void }) => {
        callbacks.onError(startFailure());
      }
    );
    const { renderer, unmount } = await renderScreen();

    act(() => {
      (propOf(urlInput(renderer.root), 'onChangeText') as (next: string) => void)(GITHUB_PR_URL);
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });
    expect(renderedTexts(renderer.root)).toContain(startFailureText());

    typeInto(instructionsField(renderer.root), 'Check the retry budget');
    expect(renderedTexts(renderer.root)).not.toContain(startFailureText());
    expect(
      findAllOfType(renderer.root, 'Button').map(node => propOf(node, 'variant'))
    ).not.toContain('outline');

    unmount();
  });
});

describe('ManualReviewScreen platform-shaped URL field', () => {
  it('names the field after a pull request for GitHub', async () => {
    const { renderer, unmount } = await renderScreen();
    const pullRequestUrl = i18n.t('codeReviewer.manualReview.pullRequestUrl');

    expect(renderedTexts(renderer.root)).toContain(pullRequestUrl);
    expect(propOf(urlInput(renderer.root), 'accessibilityLabel')).toBe(pullRequestUrl);

    unmount();
  });

  it('names the field after a merge request for GitLab', async () => {
    // GitLab is the only connected platform in the personal scope, so the form
    // opens on it, exactly as the finding's screen did.
    status.connected = false;
    status.gitlabConnected = true;
    const { renderer, unmount } = await renderScreen();
    const mergeRequestUrl = i18n.t('codeReviewer.manualReview.mergeRequestUrl');

    expect(renderedTexts(renderer.root)).toContain(mergeRequestUrl);
    expect(propOf(urlInput(renderer.root), 'accessibilityLabel')).toBe(mergeRequestUrl);
    // The placeholder and the start-error copy already said merge request; the
    // heading was the one part still calling it a pull request.
    expect(renderedTexts(renderer.root)).not.toContain(
      i18n.t('codeReviewer.manualReview.pullRequestUrl')
    );

    unmount();
  });

  it('explains a malformed GitLab URL as an invalid merge request URL', async () => {
    status.connected = false;
    status.gitlabConnected = true;
    const { renderer, unmount } = await renderScreen();

    act(() => {
      (propOf(urlInput(renderer.root), 'onChangeText') as (next: string) => void)(
        'https://example.com/not-an-mr'
      );
    });
    const action = only(findAllOfType(renderer.root, 'Button'), 'primary action');
    act(() => {
      (propOf(action, 'onPress') as () => void)();
    });

    expect(renderedTexts(renderer.root)).toContain(
      i18n.t('codeReviewer.manualReview.invalidMergeRequestUrl')
    );

    unmount();
  });
});
