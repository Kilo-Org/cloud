/* eslint-disable max-lines -- the spectator describe adds a transcript-state suite on top of the existing outcome-first contract; they share one mock harness */

// Outcome-first detail-screen contract: conclusion, findings, council, gate,
// then metadata. Failed reviews must not imply a clean result or expose raw
// failures. Permanent query errors have no Retry; transient errors do.

import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KvRow } from '@/components/ui/kv-row';
import type * as EmptyStateModule from '@/components/empty-state';
import { COUNCIL_FINDING_SEVERITIES } from '@kilocode/app-shared/code-review';
import type * as CodeReviewModule from '@kilocode/app-shared/code-review';
import { i18n } from '@/i18n';
import { openExternalUrl } from '@/lib/external-link';
import { ReviewDetailScreen } from './review-detail-screen';
import { ReviewSpectator } from './review-spectator';

const detail = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  isFetching: false,
  error: null as unknown,
  data: null as unknown,
  refetch: vi.fn(),
}));

const queryErrors = vi.hoisted(() => ({
  errors: [] as {
    variant?: string;
    title?: string;
    onRetry?: () => void;
    placement?: 'center' | 'top';
  }[],
}));

const buttons = vi.hoisted(() => ({
  rendered: [] as {
    children?: unknown;
    onPress?: () => void;
    accessibilityLabel?: string;
  }[],
}));
const menuSheets = vi.hoisted(() => ({
  rendered: [] as Record<string, unknown>[],
}));

// `StateAction` is the state slot's one action, not a `Button` the screen
// composes itself, so it is captured apart: its own props prove where the
// recovery control lives and what it does.
const stateActions = vi.hoisted(() => ({
  rendered: [] as {
    label: string;
    onPress?: () => void;
    loading?: boolean;
    disabled?: boolean;
    testID?: string;
    emphasis?: 'primary' | 'quiet';
  }[],
}));

const screenHeaders = vi.hoisted(() => ({
  rendered: [] as {
    subtitle?: string;
    reserveSubtitle?: boolean;
    subtitlePlaceholder?: unknown;
    titleAccessory?: unknown;
  }[],
}));

const viewRenders = vi.hoisted(() => ({
  list: [] as { style?: unknown; className?: string; children?: unknown }[],
}));
const nativePlatform = vi.hoisted(() => ({ OS: 'ios' }));
const sessionListRenders = vi.hoisted(() => ({ list: [] as Record<string, unknown>[] }));
const spectatorQueries = vi.hoisted(() => ({
  streamInfo: {
    isLoading: false,
    isError: false,
    data: null as unknown,
    refetch: vi.fn(),
  },
  sessionMessages: {
    isLoading: false,
    isError: false,
    data: null as unknown,
    refetch: vi.fn(),
  },
  streamInfoInputs: [] as { reviewId: string; attemptId?: string }[],
  queryOptionsInputs: [] as {
    reviewId: string;
    cursor?: string;
    attemptId?: string;
    includeStreamInfo?: boolean;
  }[],
  queryFnContexts: [] as unknown[],
  cachedData: undefined as unknown,
  sessionMessagesResponse: undefined as unknown,
  sessionMessagesQuery: null as {
    enabled?: boolean;
    refetchInterval?: unknown;
    queryFn?: (context?: unknown) => Promise<unknown>;
  } | null,
}));
const statusHelpers = vi.hoisted(() => ({
  cancellable: false,
  retriggerable: false,
}));
const alertMock = vi.hoisted(() => ({ alert: vi.fn() }));
const retrigger = vi.hoisted(() => ({
  isPending: false,
  mutate: vi.fn(),
}));
const reviewConfig = vi.hoisted(() => ({
  query: { isPending: false, data: undefined as unknown },
  calls: [] as { scope: string; platform: string; enabled: boolean | undefined }[],
}));
const routerMock = vi.hoisted(() => ({ push: vi.fn() }));
const githubAuthorization = vi.hoisted(() => ({
  data: undefined as { connected: boolean } | undefined,
  enabled: [] as (boolean | undefined)[],
}));
const gitLabOrganization = vi.hoisted(() => {
  const roles: Record<string, string | undefined> = {};
  return {
    role: undefined as string | undefined,
    roles,
    calls: [] as (string | undefined)[],
    isResolving: false,
  };
});
const spectatorStream = vi.hoisted(() => ({
  createReviewSpectatorStream: vi.fn(),
}));
const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    listeners,
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string): void => {
      for (const listener of listeners) {
        listener(state);
      }
    },
  };
});

vi.mock('react-native', () => ({
  // Sheet registers the app-level Android Back listener while it is visible.
  BackHandler: { addEventListener: vi.fn(() => ({ remove: () => undefined })) },
  View: (props: { style?: unknown; className?: string; children?: ReactNode }) => {
    viewRenders.list.push(props);
    return createElement('View', props, props.children);
  },
  Pressable: 'Pressable',
  Platform: nativePlatform,
  // SheetHeader reads the synchronous Android status-bar height the same way
  // the form-sheet detents do (src/lib/form-sheet.ts).
  StatusBar: { currentHeight: 24 },
  AppState: { addEventListener: appState.addEventListener },
  Alert: alertMock,
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34, left: 0, right: 0 }),
}));
vi.mock('@/components/ui/icons', () => ({
  ExternalLink: 'ExternalLink',
  RotateCcw: 'RotateCcw',
  Settings: 'Settings',
  Share: 'Share',
  ChevronDown: 'ChevronDown',
  Check: 'Check',
}));
// The state slot's one action renders through `Button`, but its own props are
// what place the recovery control and say what it does, so it is captured
// separately. The rest of the module stays real: `QueryError` in the screen's
// tree draws `EmptyState` from it for the query states.
vi.mock('@/components/empty-state', async importOriginal => {
  const actual = await importOriginal<typeof EmptyStateModule>();
  return {
    ...actual,
    StateAction: ({
      label,
      onPress,
      loading,
      disabled,
      testID,
      emphasis,
    }: {
      label: string;
      onPress: () => void;
      loading?: boolean;
      disabled?: boolean;
      testID?: string;
      emphasis?: 'primary' | 'quiet';
    }) => {
      const busy = Boolean(loading);
      stateActions.rendered.push({
        label,
        onPress: () => {
          if (busy) {
            return;
          }
          onPress();
        },
        loading,
        disabled: Boolean(disabled) || busy,
        testID,
        emphasis,
      });
      return createElement('Text', {}, label);
    },
  };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: vi.fn() },
  FadeOut: { duration: vi.fn() },
}));
vi.mock('expo-router', () => ({
  useRouter: () => routerMock,
  useNavigation: () => ({
    addListener: () => () => undefined,
    isFocused: () => true,
    getParent: () => undefined,
  }),
  useFocusEffect: () => undefined,
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Warning: 'warning', Success: 'success' },
}));
vi.mock('@kilocode/app-shared/code-review', async importOriginal => {
  const actual = await importOriginal<typeof CodeReviewModule>();
  return {
    ...actual,
    isCancellableReviewStatus: () => statusHelpers.cancellable,
    isRetriggerableReviewStatus: () => statusHelpers.retriggerable,
    // Mirrors the real predicate exactly (`packages/app-shared/src/code-review/status.ts`),
    // so the superseded case exercises the real rule rather than a stub.
    canRetriggerReview: (review: { status: string; terminal_reason?: string | null }) =>
      statusHelpers.retriggerable && review.terminal_reason !== 'superseded',
    isInFlightReviewStatus: (status: string) =>
      status === 'pending' || status === 'queued' || status === 'running',
    isTerminalReviewStatus: (status: string) =>
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'interrupted',
  };
});
vi.mock('@kilocode/app-shared/utils', () => ({
  fromMicrodollars: (value: unknown) => value,
}));
vi.mock('@/components/code-reviewer/review-list-rows', () => ({
  statusMeta: (status: string) => ({
    label: status === 'completed' ? 'Completed' : status,
    className: 'text-good',
  }),
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: {
    variant?: string;
    title?: string;
    onRetry?: () => void;
    placement?: 'center' | 'top';
  }) => {
    queryErrors.errors.push(props);
    return null;
  },
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: {
    subtitle?: string;
    reserveSubtitle?: boolean;
    subtitlePlaceholder?: unknown;
    titleAccessory?: unknown;
  }) => {
    screenHeaders.rendered.push(props);
    // The real header paints the accessory on the title line, so the stub does
    // too: a test that asserts what the screen states must see that text.
    return props.titleAccessory ?? null;
  },
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: unknown; onPress?: () => void; accessibilityLabel?: string }) => {
    buttons.rendered.push(props);
    return props.children;
  },
}));
vi.mock('@/components/ui/menu-sheet', () => ({
  MenuSheet: (props: Record<string, unknown>) => {
    menuSheets.rendered.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The shared key/value row draws the label column and then the value column;
// the stub keeps that order in the rendered text so a test can prove which row
// carries which sentence, without dragging the row frame's native pieces in.
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: { label: string; value: string }) =>
    createElement(
      'KvRow',
      props,
      createElement('Text', { key: 'label' }, props.label),
      createElement('Text', { key: 'value' }, props.value)
    ),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: ({ children }: { children?: unknown }) => children,
}));
vi.mock('@/lib/code-reviewer-config', () => ({
  reviewerPlatformLabel: () => 'GitHub',
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: (orgIdOverride?: string) => {
    gitLabOrganization.calls.push(orgIdOverride);
    const role =
      orgIdOverride != null && Object.hasOwn(gitLabOrganization.roles, orgIdOverride)
        ? gitLabOrganization.roles[orgIdOverride]
        : gitLabOrganization.role;
    return {
      role,
      org: undefined,
      isResolving: gitLabOrganization.isResolving,
    };
  },
}));
vi.mock('@/lib/hooks/use-code-reviews', () => ({
  useReviewDetail: () => detail,
  useCancelReview: () => ({ isPending: false, mutate: vi.fn() }),
  useRetriggerReview: () => ({ isPending: retrigger.isPending, mutate: retrigger.mutate }),
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  isPersonal: (scope: string) => scope === 'personal',
  useReviewConfig: (scope: string, platform: string, options?: { enabled?: boolean }) => {
    reviewConfig.calls.push({ scope, platform, enabled: options?.enabled });
    return reviewConfig.query;
  },
}));
vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  parseTimestamp: (value: unknown) => value,
  timeAgo: () => 'now',
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubApps: {
      getUserAuthorization: {
        queryOptions: () => ({ queryKey: ['githubApps.getUserAuthorization'] }),
      },
    },
    codeReviews: {
      getReviewStreamInfo: {
        queryOptions: (input: { reviewId: string; attemptId?: string }) => {
          spectatorQueries.streamInfoInputs.push(input);
          return { queryKey: ['codeReviews.getReviewStreamInfo'] };
        },
      },
      getSessionMessages: {
        queryOptions: (input: {
          reviewId: string;
          cursor?: string;
          attemptId?: string;
          includeStreamInfo?: boolean;
        }) => {
          spectatorQueries.queryOptionsInputs.push(input);
          return {
            queryKey: ['codeReviews.getSessionMessages', input],
            queryFn: (context?: unknown) => {
              spectatorQueries.queryFnContexts.push(context);
              return Promise.resolve(
                spectatorQueries.sessionMessagesResponse ?? spectatorQueries.sessionMessages.data
              );
            },
          };
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    queryKey?: unknown[];
    enabled?: boolean;
    refetchInterval?: unknown;
    queryFn?: (context?: unknown) => Promise<unknown>;
  }) => {
    const key = options.queryKey?.[0];
    if (key === 'githubApps.getUserAuthorization') {
      githubAuthorization.enabled.push(options.enabled);
      return { data: githubAuthorization.data };
    }
    if (key === 'codeReviews.getReviewStreamInfo') {
      return spectatorQueries.streamInfo;
    }
    spectatorQueries.sessionMessagesQuery = options;
    return spectatorQueries.sessionMessages;
  },
  useQueryClient: () => ({
    getQueryData: () => spectatorQueries.cachedData,
  }),
}));
vi.mock('@/components/code-reviewer/review-spectator-stream', () => ({
  createReviewSpectatorStream: spectatorStream.createReviewSpectatorStream,
}));
vi.mock('@/components/agents/session-message-list', () => ({
  SessionMessageList: (props: Record<string, unknown>) => {
    sessionListRenders.list.push(props);
    return null;
  },
}));
vi.mock('@/components/agents/session-detail-skeleton', () => ({
  SessionSkeletonMessages: () => null,
}));

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(n => collectText(n));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

/** The native transcript sheet host, absent until the sheet is opened. */
function transcriptSheets(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => (node.type as string) === 'BottomSheet');
}

function makeAttempt(over: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    attempt_number: 1,
    retry_reason: null,
    session_id: null,
    cli_session_id: null,
    status: 'completed',
    error_message: null,
    terminal_reason: null,
    ...over,
  };
}

function makeReview(over: Record<string, unknown> = {}) {
  return {
    pr_title: 'Fix login',
    repo_full_name: 'org/repo',
    pr_number: 42,
    pr_author: 'alice',
    pr_url: 'https://github.com/org/repo/pull/42',
    status: 'completed',
    error_message: null,
    head_ref: 'feature/x',
    base_ref: 'main',
    platform: 'github',
    model: 'claude',
    created_at: '2024-01-01T00:00:00.000Z',
    started_at: null,
    completed_at: null,
    total_cost_musd: null,
    check_run_id: 123,
    rawIdsRedacted: false,
    manual_config: { agentConfig: { gate_threshold: 'critical' } },
    council_result: null,
    owned_by_organization_id: null,
    ...over,
  };
}

const renderers: TestRenderer.ReactTestRenderer[] = [];

function openTranscriptSheet() {
  const open = buttons.rendered.findLast(button => buttonText(button) === 'Session transcript');
  if (!open?.onPress) {
    throw new Error('Transcript button was not rendered');
  }
  act(open.onPress);
}

function mountScreen(openTranscript = false, scope = 'personal', reviewId = 'rev-1') {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(ReviewDetailScreen, { scope, reviewId }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  renderers.push(renderer);
  if (openTranscript) {
    openTranscriptSheet();
  }
  return renderer;
}

function renderScreen(openTranscript = false): string[] {
  return collectText(mountScreen(openTranscript).toJSON());
}

afterEach(() => {
  act(() => {
    for (const renderer of renderers.splice(0)) {
      renderer.unmount();
    }
  });
});

const ATTEMPT_ONE = '00000000-0000-4000-8000-000000000001';
const ATTEMPT_TWO = '00000000-0000-4000-8000-000000000002';

beforeEach(() => {
  detail.isLoading = false;
  detail.isError = false;
  detail.isFetching = false;
  detail.error = null;
  detail.data = null;
  detail.refetch.mockClear();
  queryErrors.errors = [];
  buttons.rendered = [];
  menuSheets.rendered = [];
  stateActions.rendered = [];
  screenHeaders.rendered = [];
  viewRenders.list = [];
  reviewConfig.query = { isPending: false, data: undefined };
  reviewConfig.calls = [];
  routerMock.push.mockClear();
  githubAuthorization.data = undefined;
  githubAuthorization.enabled = [];
  gitLabOrganization.role = undefined;
  gitLabOrganization.roles = {};
  gitLabOrganization.calls = [];
  gitLabOrganization.isResolving = false;
  vi.mocked(openExternalUrl).mockClear();
  nativePlatform.OS = 'ios';
  appState.listeners.clear();
  sessionListRenders.list = [];
  statusHelpers.cancellable = false;
  statusHelpers.retriggerable = false;
  retrigger.isPending = false;
  retrigger.mutate.mockClear();
  alertMock.alert.mockClear();
  spectatorQueries.streamInfo.isLoading = false;
  spectatorQueries.streamInfo.isError = false;
  spectatorQueries.streamInfo.data = {
    success: true,
    status: 'completed',
    agentVersion: 'v2',
    cloudAgentSessionId: null,
    organizationId: undefined,
  };
  spectatorQueries.streamInfo.refetch.mockClear();
  spectatorQueries.sessionMessages.isLoading = false;
  spectatorQueries.sessionMessages.isError = false;
  spectatorQueries.sessionMessages.data = { success: true, entries: [] };
  spectatorQueries.sessionMessages.refetch.mockClear();
  spectatorQueries.streamInfoInputs = [];
  spectatorQueries.queryOptionsInputs = [];
  spectatorQueries.queryFnContexts = [];
  spectatorQueries.cachedData = undefined;
  spectatorQueries.sessionMessagesResponse = undefined;
  spectatorQueries.sessionMessagesQuery = null;
  spectatorStream.createReviewSpectatorStream.mockReset();
  spectatorStream.createReviewSpectatorStream.mockResolvedValue({
    connect: vi.fn(),
    disconnect: vi.fn(),
    retryReconnect: vi.fn(),
    destroy: vi.fn(),
  });
});

describe('ReviewDetailScreen outcome-first order', () => {
  it('leads with the conclusion in the header, then findings, council, gate, then metadata', () => {
    detail.data = {
      success: true,
      review: makeReview({
        total_cost_musd: 123,
        council_result: {
          decision: 'block',
          aggregationStrategy: 'unanimous',
          specialists: [
            {
              id: 'sec',
              name: 'Security',
              vote: 'block',
              findings: [{ path: 'a.ts', line: 1, severity: 'critical', rationale: 'unsafe' }],
            },
          ],
        },
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    // The outcome leads: the header badge is the first thing the screen states,
    // ahead of the pull-request title and every section below it.
    const idx = (marker: string) => texts.indexOf(marker);
    expect(idx('Completed')).toBeGreaterThanOrEqual(0);
    expect(idx('Fix login')).toBeGreaterThan(idx('Completed'));
    expect(idx('Findings')).toBeGreaterThan(idx('Completed'));
    expect(idx('Council')).toBeGreaterThan(idx('Findings'));
    expect(idx('Gate')).toBeGreaterThan(idx('Council'));
    expect(idx('Details')).toBeGreaterThan(idx('Gate'));
    expect(texts).toContain('$123.00');
  });

  it('states the review status once, on the header line, and never in a section', () => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed', completed_at: '2024-01-01T00:05:00.000Z' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    // The status is the header's accessory, so the header owns the word and no
    // block in the body re-labels the outcome by hand.
    expect(screenHeaders.rendered).toHaveLength(1);
    expect(screenHeaders.rendered[0]?.titleAccessory).toBeTruthy();

    const findingsIndex = texts.indexOf('Findings');
    const detailsIndex = texts.indexOf('Details');
    expect(findingsIndex).toBeGreaterThanOrEqual(0);
    expect(detailsIndex).toBeGreaterThan(findingsIndex);
    expect(texts.slice(0, findingsIndex)).toContain('Completed');
    expect(texts.slice(findingsIndex, detailsIndex)).not.toContain('Completed');
  });

  it.each([
    ['unrecognized internal failure', 'codeReviewer.reviewDetail.reviewFailed'],
    [
      'Dispatch failed: could not reach the code review service. ' +
        'It may be offline — retry the review once it is running.',
      'codeReviewer.reviewDetail.serviceUnavailable',
    ],
  ] as const)('localizes persisted failure %s inside the conclusion', (errorMessage, key) => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed', error_message: errorMessage }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();
    expect(texts).toContain(i18n.t(key));
    expect(texts).not.toContain(errorMessage);
    expect(texts).toContain('failed');
    expect(texts.indexOf('failed')).toBeLessThan(texts.indexOf(i18n.t(key)));
  });

  it('replaces a failure dump while keeping retry mounted', () => {
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };
    const dump = `Dispatch failed: ${'at Object.<anonymous> (worker.js:1:1234)\n'.repeat(60)}`;
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed', manual_config: null, error_message: dump }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();
    expect(stateActions.rendered.map(action => action.label)).toContain('Retry review');
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.reviewFailed'));
    expect(texts.join(' ')).not.toContain('worker.js');
  });

  it('puts the retry control under the failure sentence instead of below the fold', () => {
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed', manual_config: null, error_message: null }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();
    const sentence = i18n.t('codeReviewer.reviewDetail.reviewFailed');
    const retry = stateActions.rendered.findLast(action => action.label === 'Retry review');

    // The recovery control is part of the conclusion: its sentence comes first,
    // its own action follows before anything else on the screen, and the copy
    // no longer asks for a retry the block below would have to supply.
    expect(texts).toContain(sentence);
    expect(retry).toBeDefined();
    expect(retry?.testID).toBe('review-detail-retry');
    expect(texts.indexOf(sentence)).toBeGreaterThanOrEqual(0);
    expect(texts.indexOf(sentence)).toBeLessThan(texts.indexOf('Retry review'));
    expect(texts.indexOf('Retry review')).toBeLessThan(texts.indexOf('Findings'));
    expect(sentence).toBe('The review failed.');
  });

  it('sits the settings link under the copy when Code Reviewer is off', () => {
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        manual_config: null,
        error_message: 'Raw diagnostic',
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    // The sentence carries no next step of its own, so the card states the one
    // the action performs, then offers it.
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.reviewFailed'));
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.retryNeedsSettings'));
    expect(stateActions.rendered.map(action => action.label)).toContain('Fix settings');
    expect(stateActions.rendered.map(action => action.label)).not.toContain('Retry review');
    expect(texts.indexOf('Fix settings')).toBeLessThan(texts.indexOf('Findings'));
    // One recovery control on the screen: the actions block below no longer
    // repeats it.
    expect(texts.filter(text => text === 'Fix settings')).toHaveLength(1);
  });

  it('offers only the settings action when the sentence already states the next step', () => {
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        manual_config: null,
        terminal_reason: 'github_installation_required',
        error_message: 'Raw diagnostic',
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain(
      i18n.t('codeReviewer.actionRequired.githubInstallationRequired.description')
    );
    expect(stateActions.rendered.map(action => action.label)).toContain('Fix settings');
    // The description ends with its own instruction, so a second sentence
    // under it would repeat it.
    expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.retryNeedsSettings'));
  });

  it('offers the recovery control once, in the card, not again in the actions block', () => {
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed', manual_config: null, error_message: null }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts.filter(text => text === 'Retry review')).toHaveLength(1);
    // The actions block keeps the pull request, the transcript and Cancel
    // review, in that order, and composes no second way out of the failure.
    expect(texts).toContain('Open pull request');
    expect(texts).toContain('Session transcript');
    expect(
      buttons.rendered.filter(
        button => buttonText(button) === 'Retry review' || buttonText(button) === 'Fix settings'
      )
    ).toEqual([]);
  });

  it('offers no recovery control for a review a newer commit replaced', () => {
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'cancelled',
        manual_config: null,
        terminal_reason: 'superseded',
        error_message: 'Superseded by new push',
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.cancelReasonSuperseded'));
    expect(stateActions.rendered).toEqual([]);
    expect(texts).not.toContain('Retry review');
    expect(texts).not.toContain('Fix settings');
  });

  it('shows generic failure copy when a failed review has no persisted message', () => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed' }),
      tokenUsage: { input: 0, output: 0 },
    };
    expect(renderScreen()).toContain(i18n.t('codeReviewer.reviewDetail.reviewFailed'));
  });

  it.each(['cancelled', 'interrupted'])(
    'explains a %s review instead of echoing the stored diagnostic',
    status => {
      detail.data = {
        success: true,
        review: makeReview({
          status,
          terminal_reason: 'superseded',
          error_message: 'Superseded by new push',
        }),
        tokenUsage: { input: 0, output: 0 },
      };
      const texts = renderScreen();
      expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.cancelReasonSuperseded'));
      expect(texts.join(' ')).not.toContain('Superseded by new push');
      expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.reviewFailed'));
    }
  );

  it('names the platform to reconnect after an integration disconnect', () => {
    detail.data = {
      success: true,
      review: makeReview({
        status: 'cancelled',
        terminal_reason: 'user_cancelled',
        error_message: 'Platform integration disconnected',
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    const texts = renderScreen();
    expect(texts).toContain(
      i18n.t('codeReviewer.reviewDetail.cancelReasonIntegrationDisconnected', {
        platform: 'GitHub',
      })
    );
    expect(texts.join(' ')).not.toContain('Platform integration disconnected');
  });

  it('falls back to the outcome for a cancellation it cannot attribute', () => {
    detail.data = {
      success: true,
      review: makeReview({
        status: 'cancelled',
        terminal_reason: 'user_cancelled',
        error_message: 'Cancelled by user',
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    const texts = renderScreen();
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.cancelReasonCancelled'));
    expect(texts.join(' ')).not.toContain('Cancelled by user');
  });

  it('uses existing localized copy for a typed action-required failure', () => {
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        terminal_reason: 'byok_invalid_key',
        error_message: 'Raw diagnostic',
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    const texts = renderScreen();
    expect(texts).toContain(i18n.t('codeReviewer.actionRequired.byokInvalidKey.description'));
    expect(texts).not.toContain('Raw diagnostic');
  });
});

describe('ReviewDetailScreen GitLab credential recovery', () => {
  const reviewOrgId = '00000000-0000-4000-8000-000000000001';
  const rejectedMessage =
    'GitLab rejected the connected credential while preparing this review of org/repo. Reconnect the GitLab integration, then retry.';

  it.each([rejectedMessage, `Dispatch failed: ${rejectedMessage}`])(
    'lets a personal reviewer reconnect GitLab and refreshes the review on return: %s',
    async errorMessage => {
      statusHelpers.retriggerable = true;
      detail.data = {
        success: true,
        review: makeReview({ status: 'failed', error_message: errorMessage }),
        tokenUsage: { input: 0, output: 0 },
      };

      const texts = renderScreen();
      expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.gitlabCredentialRejected'));
      expect(texts).not.toContain(errorMessage);
      const reconnect = stateActions.rendered.find(
        action => action.testID === 'review-detail-reconnect-gitlab'
      );
      expect(reconnect?.label).toBe(i18n.t('prReview.connect.reconnectTitleGitLab'));

      await act(async () => {
        reconnect?.onPress?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(routerMock.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/integrations');
      expect(detail.refetch).not.toHaveBeenCalled();

      act(() => {
        appState.emit('background');
        appState.emit('active');
      });

      expect(detail.refetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['owner', 'admin', 'billing_manager'])(
    'lets an organization %s reconnect GitLab for the review organization',
    async role => {
      statusHelpers.retriggerable = true;
      gitLabOrganization.role = role;
      detail.data = {
        success: true,
        review: makeReview({
          status: 'failed',
          error_message: rejectedMessage,
          owned_by_organization_id: reviewOrgId,
        }),
        tokenUsage: { input: 0, output: 0 },
      };

      mountScreen(false, reviewOrgId);
      expect(gitLabOrganization.calls.every(id => id === reviewOrgId)).toBe(true);
      const reconnect = stateActions.rendered.find(
        action => action.testID === 'review-detail-reconnect-gitlab'
      );
      expect(reconnect).toBeDefined();

      await act(async () => {
        reconnect?.onPress?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(routerMock.push).toHaveBeenCalledWith(
        `/(app)/(tabs)/(3_profile)/integrations?org=${reviewOrgId}`
      );
    }
  );

  it.each([
    ['member', 'member'],
    ['unresolved role', undefined],
  ])('shows admin guidance without a reconnect button for an organization %s', (_label, role) => {
    statusHelpers.retriggerable = true;
    gitLabOrganization.roles = {
      [reviewOrgId]: role,
      '00000000-0000-4000-8000-000000000002': 'owner',
    };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        error_message: rejectedMessage,
        owned_by_organization_id: reviewOrgId,
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();
    expect(texts).toContain(i18n.t('prReview.connect.reconnectAdminOnlyDescription'));
    expect(stateActions.rendered.map(action => action.label)).not.toContain(
      i18n.t('prReview.connect.reconnectTitleGitLab')
    );
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('withholds admin guidance while the organization role is still resolving', () => {
    statusHelpers.retriggerable = true;
    gitLabOrganization.isResolving = true;
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        error_message: rejectedMessage,
        owned_by_organization_id: reviewOrgId,
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();
    expect(texts).not.toContain(i18n.t('prReview.connect.reconnectAdminOnlyDescription'));
    expect(stateActions.rendered.map(action => action.label)).not.toContain(
      i18n.t('prReview.connect.reconnectTitleGitLab')
    );
  });

  it('does not resolve the role from an unrelated active organization', () => {
    statusHelpers.retriggerable = true;
    gitLabOrganization.roles = {
      '00000000-0000-4000-8000-000000000002': 'owner',
    };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        error_message: rejectedMessage,
        owned_by_organization_id: reviewOrgId,
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen();

    expect(gitLabOrganization.calls.every(id => id === reviewOrgId)).toBe(true);
    expect(stateActions.rendered.map(action => action.label)).not.toContain(
      i18n.t('prReview.connect.reconnectTitleGitLab')
    );
  });

  it.each([
    ['cancelled review', { status: 'cancelled', error_message: rejectedMessage }],
    [
      'superseded review',
      {
        status: 'failed',
        terminal_reason: 'superseded',
        error_message: rejectedMessage,
      },
    ],
    ['unrelated error', { status: 'failed', error_message: 'Raw diagnostic' }],
  ])('does not offer reconnect recovery for a %s', (_label, review) => {
    statusHelpers.retriggerable = true;
    detail.data = {
      success: true,
      review: makeReview(review),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();
    expect(stateActions.rendered.map(action => action.label)).not.toContain(
      i18n.t('prReview.connect.reconnectTitleGitLab')
    );
    expect(texts).not.toContain(i18n.t('prReview.connect.reconnectAdminOnlyDescription'));
  });
});

describe('ReviewDetailScreen details metadata', () => {
  it('labels the completion-timestamp row in the Details list', () => {
    // The Details key-value list pairs every label with its value in one
    // shared key/value row. The completion row must pass the localized
    // `common.completed` copy as the row's label beside its timeAgo value; a
    // value-only row would leave the label column blank
    // (finding: review-detail.png).
    detail.data = {
      success: true,
      review: makeReview({
        status: 'completed',
        started_at: null,
        completed_at: '2024-01-01T00:05:00.000Z',
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen();
    const completedLabel = i18n.t('common.completed');

    // `timeAgo` is mocked to "now" in this suite, so the completion row is the
    // one key/value row that carries the completion label and the timeAgo
    // value.
    const completionRows = renderer.root.findAll(
      node => node.type === KvRow && node.props.label === completedLabel
    );
    expect(completionRows).toHaveLength(1);
    expect(completionRows[0]?.props.value).toBe('now');

    // The row belongs to the Details group. The Gate group carries the check
    // run and the threshold only, so the review status paints once, as the
    // conclusion above the findings. The ordered text proves the row draws the
    // label beside its timestamp, not just receives it as a prop.
    const texts = collectText(renderer.toJSON());
    const completionRowIndex = texts.findIndex(
      (text, index) => text === completedLabel && texts[index + 1] === 'now'
    );
    const detailsHeaderIndex = texts.indexOf('Details');
    // Assert the header was found before comparing: `indexOf` returns -1 on a
    // copy change, and `completionRowIndex >= 0` would then satisfy the
    // placement check without proving the row sits inside the Details list.
    expect(detailsHeaderIndex).toBeGreaterThanOrEqual(0);
    expect(completionRowIndex).toBeGreaterThan(detailsHeaderIndex);
  });

  it.each(['failed', 'cancelled', 'interrupted'] as const)(
    'labels the end time of a %s review without claiming it completed',
    status => {
      // The top of the screen already says the review stopped short, so the
      // Details row must not repeat the success word as its label.
      detail.data = {
        success: true,
        review: makeReview({
          status,
          started_at: '2024-01-01T00:00:00.000Z',
          completed_at: '2024-01-01T00:05:00.000Z',
        }),
        tokenUsage: { input: 0, output: 0 },
      };

      const renderer = mountScreen();
      const endedLabel = i18n.t('codeReviewer.reviewDetail.reviewEnded');

      const endRows = renderer.root.findAll(
        node => node.type === KvRow && node.props.label === endedLabel
      );
      expect(endRows).toHaveLength(1);
      expect(endRows[0]?.props.value).toBe('now');
      expect(
        renderer.root.findAll(
          node => node.type === KvRow && node.props.label === i18n.t('common.completed')
        )
      ).toHaveLength(0);
    }
  );

  it('omits the completion row when the review was never completed', () => {
    // The row is a function of `completed_at`: with no completion time the
    // Details list must not draw the completion label by itself (the empty
    // state of the row this guard covers).
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed', started_at: null, completed_at: null }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen();
    const completedLabel = i18n.t('common.completed');

    expect(
      renderer.root.findAll(node => node.type === KvRow && node.props.label === completedLabel)
    ).toHaveLength(0);
  });
});

describe('ReviewDetailScreen empty council', () => {
  it('renders "No findings" for a null council result (not a success checkmark)', () => {
    detail.data = {
      success: true,
      review: makeReview({ council_result: null }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain('No findings');
    expect(texts).not.toContain('Council');
  });

  it('renders "No findings" when every specialist has zero findings', () => {
    detail.data = {
      success: true,
      review: makeReview({
        council_result: { decision: 'pass', aggregationStrategy: 'unanimous', specialists: [] },
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain('No findings');
  });

  it.each([
    null,
    {
      decision: null,
      specialists: [{ findings: [], name: 'Security', id: 'sec', vote: null }],
    },
  ])('shows unavailable results for an empty failed review', councilResult => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed', council_result: councilResult }),
      tokenUsage: { input: 0, output: 0 },
    };
    const texts = renderScreen();
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.findingsUnavailable'));
    expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.noFindings'));
    // The suite renders English (vitest.setup stubs an en-US device and the i18n
    // instance starts in `en`), so the copy is pinned literally as well: the
    // section reports unavailable results rather than a clean run.
    expect(texts).toContain('Results are unavailable.');
  });

  it.each(['failed', 'completed'])('preserves findings from a %s review', status => {
    detail.data = {
      success: true,
      review: makeReview({
        status,
        council_result: {
          decision: null,
          specialists: [
            {
              id: 'sec',
              name: 'Security',
              vote: null,
              findings: [{ path: 'a.ts', severity: 'warning', rationale: 'Preserved finding' }],
            },
            { id: 'other', name: 'Other', vote: null, findings: [] },
          ],
        },
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    const texts = renderScreen();
    expect(texts).toContain('Preserved finding');
    expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.findingsUnavailable'));
    expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.noFindings'));
  });

  it.each(['queued', 'pending', 'running'] as const)(
    'never claims a clean result while the review is unfinished (%s)',
    status => {
      // The empty findings list of an unfinished review means "not yet", not
      // "none": the section must say the review is still in progress.
      detail.data = {
        success: true,
        review: makeReview({ status, council_result: null }),
        tokenUsage: { input: 0, output: 0 },
      };

      const texts = renderScreen();

      expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.findingsInProgress'));
      expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.noFindings'));
      expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.findingsUnavailable'));
    }
  );

  it.each(['cancelled', 'interrupted'] as const)(
    'says a %s review ended before it produced findings',
    status => {
      detail.data = {
        success: true,
        review: makeReview({ status, council_result: null }),
        tokenUsage: { input: 0, output: 0 },
      };

      const texts = renderScreen();

      expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.findingsEndedWithoutResults'));
      expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.noFindings'));
      // It did not fail, so the failure sentence would be wrong too.
      expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.findingsUnavailable'));
    }
  );
});

describe('ReviewDetailScreen redacted check run', () => {
  it('renders "Hidden" (not "None") when the check run is redacted', () => {
    detail.data = {
      success: true,
      review: makeReview({ check_run_id: null, rawIdsRedacted: true }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain('Hidden');
    expect(texts).not.toContain('None');
  });
});

describe('ReviewDetailScreen gate threshold', () => {
  it.each([
    ['off', 'codeReviewer.gate.off'],
    ['all', 'codeReviewer.gate.all'],
    ['critical', 'codeReviewer.gate.critical'],
    ['warning', 'codeReviewer.gate.warning'],
    ['future-threshold', 'common.unknown'],
  ] as const)('localizes %s', (threshold, key) => {
    detail.data = {
      success: true,
      review: makeReview({ manual_config: { agentConfig: { gate_threshold: threshold } } }),
      tokenUsage: { input: 0, output: 0 },
    };
    const renderer = mountScreen();
    const row = renderer.root.findAll(
      node =>
        node.type === KvRow && node.props.label === i18n.t('codeReviewer.reviewDetail.threshold')
    );
    expect(row).toHaveLength(1);
    expect(collectText(row[0]?.children ?? [])).toEqual([
      i18n.t('codeReviewer.reviewDetail.threshold'),
      i18n.t(key),
    ]);
  });
});

describe('ReviewDetailScreen pull request destination', () => {
  it.each([
    ['github', 'https://github.com/org/repo/pull/42'],
    ['gitlab', 'https://gitlab.com/org/repo/-/merge_requests/42'],
    ['bitbucket', 'https://bitbucket.org/org/repo/pull-requests/42'],
  ])('opens organization %s reviews at their persisted URL', (platform, prUrl) => {
    detail.data = {
      success: true,
      review: makeReview({ platform, pr_url: prUrl }),
      tokenUsage: { input: 0, output: 0 },
    };
    mountScreen(false, 'org-1');
    const button = buttons.rendered.find(
      candidate => buttonText(candidate) === i18n.t('common.openPullRequest')
    );
    expect(button?.onPress).toBeDefined();
    act(() => button?.onPress?.());
    expect(openExternalUrl).toHaveBeenCalledWith(prUrl, { label: i18n.t('common.pullRequest') });
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('opens a personal GitHub review in app when the user connection is live', () => {
    detail.data = { success: true, review: makeReview(), tokenUsage: { input: 0, output: 0 } };
    githubAuthorization.data = { connected: true };
    mountScreen();
    const button = buttons.rendered.find(
      candidate => buttonText(candidate) === i18n.t('common.openPullRequest')
    );
    expect(button?.onPress).toBeDefined();
    act(() => button?.onPress?.());
    expect(routerMock.push).toHaveBeenCalledWith('/(app)/pr-review/org/repo/42');
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('opens a personal GitHub review in the browser when the user connection is missing', () => {
    const prUrl = 'https://github.com/org/repo/pull/42';
    detail.data = {
      success: true,
      review: makeReview({ pr_url: prUrl }),
      tokenUsage: { input: 0, output: 0 },
    };
    githubAuthorization.data = { connected: false };
    mountScreen();
    const button = buttons.rendered.find(
      candidate => buttonText(candidate) === i18n.t('common.openPullRequest')
    );
    expect(button?.onPress).toBeDefined();
    act(() => button?.onPress?.());
    expect(openExternalUrl).toHaveBeenCalledWith(prUrl, { label: i18n.t('common.pullRequest') });
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('opens a personal GitHub review in the browser before the connection read answers', () => {
    const prUrl = 'https://github.com/org/repo/pull/42';
    detail.data = {
      success: true,
      review: makeReview({ pr_url: prUrl }),
      tokenUsage: { input: 0, output: 0 },
    };
    // No data: the read is pending or failed, neither of which answers
    // `connected: true`, so the pull request opens in the browser.
    githubAuthorization.data = undefined;
    mountScreen();
    const button = buttons.rendered.find(
      candidate => buttonText(candidate) === i18n.t('common.openPullRequest')
    );
    act(() => button?.onPress?.());
    expect(openExternalUrl).toHaveBeenCalledWith(prUrl, { label: i18n.t('common.pullRequest') });
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('reads the GitHub connection only for a personal GitHub review', () => {
    detail.data = { success: true, review: makeReview(), tokenUsage: { input: 0, output: 0 } };
    mountScreen();
    expect(githubAuthorization.enabled).toContain(true);

    githubAuthorization.enabled = [];
    mountScreen(false, 'org-1');
    expect(githubAuthorization.enabled).toContain(false);

    githubAuthorization.enabled = [];
    detail.data = {
      success: true,
      review: makeReview({
        platform: 'gitlab',
        pr_url: 'https://gitlab.com/org/repo/-/merge_requests/42',
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    mountScreen();
    expect(githubAuthorization.enabled).toContain(false);
  });

  it('decides on the URL provider when the row column disagrees', () => {
    // The row says gitlab but its URL is a github.com pull request. The button
    // and the connection read both follow the URL, so a connected user still
    // reads in the app.
    detail.data = {
      success: true,
      review: makeReview({
        platform: 'gitlab',
        pr_url: 'https://github.com/org/repo/pull/42',
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    githubAuthorization.data = { connected: true };
    mountScreen();
    expect(githubAuthorization.enabled).toContain(true);

    const button = buttons.rendered.find(
      candidate => buttonText(candidate) === i18n.t('common.openPullRequest')
    );
    expect(button?.onPress).toBeDefined();
    act(() => button?.onPress?.());
    expect(routerMock.push).toHaveBeenCalledWith('/(app)/pr-review/org/repo/42');
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('keeps the personal browser fallback for unrecognized URLs', () => {
    const prUrl = 'https://github.example.com/org/repo/pull/42';
    detail.data = {
      success: true,
      review: makeReview({ pr_url: prUrl }),
      tokenUsage: { input: 0, output: 0 },
    };
    mountScreen();
    const button = buttons.rendered.find(
      candidate => buttonText(candidate) === i18n.t('common.openPullRequest')
    );
    expect(button?.onPress).toBeDefined();
    act(() => button?.onPress?.());
    expect(openExternalUrl).toHaveBeenCalledWith(prUrl, { label: i18n.t('common.pullRequest') });
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

describe('ReviewDetailScreen findings pagination', () => {
  it('keeps earlier findings visible when "Show more" reveals the 21st', () => {
    const findings = Array.from({ length: 21 }, (_, i) => ({
      path: `f${i}.ts`,
      severity: 'nitpick',
      rationale: `r${i}`,
    }));
    detail.data = {
      success: true,
      review: makeReview({
        council_result: {
          decision: 'block',
          aggregationStrategy: 'unanimous',
          specialists: [{ id: 'sec', name: 'Security', vote: 'block', findings }],
        },
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen();

    const before = collectText(renderer.toJSON());
    expect(before).toContain('f0.ts');
    expect(before).toContain('f19.ts');
    expect(before).not.toContain('f20.ts');

    const showMore = buttons.rendered.find(button => {
      const child = button.children as { props?: { children?: unknown } } | null;
      return child?.props?.children === 'Show more';
    });
    expect(showMore).toBeDefined();
    const onPress = showMore?.onPress;
    expect(onPress).toBeDefined();
    if (onPress) {
      act(() => {
        onPress();
      });
    }

    const after = collectText(renderer.toJSON());
    expect(after).toContain('f0.ts');
    expect(after).toContain('f19.ts');
    expect(after).toContain('f20.ts');
  });
});

describe('ReviewDetailScreen finding severities', () => {
  it('labels every severity with localized copy, never the raw token', () => {
    const severities = [...COUNCIL_FINDING_SEVERITIES, 'future-tier'];
    detail.data = {
      success: true,
      review: makeReview({
        council_result: {
          decision: 'block',
          aggregationStrategy: 'unanimous',
          specialists: [
            {
              id: 'sec',
              name: 'Security',
              vote: 'block',
              findings: severities.map((severity, i) => ({
                path: `f${i}.ts`,
                line: i + 1,
                severity,
                rationale: `r${i}`,
              })),
            },
          ],
        },
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain(i18n.t('common.critical'));
    expect(texts).toContain(i18n.t('codeReviewer.gateThreshold.warning'));
    expect(texts).toContain(i18n.t('agentChat.suggestion.title'));
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.severityNitpick'));
    // A severity the council does not define yet reads as generic copy rather
    // than leaking its identifier into a translated screen.
    expect(texts).toContain(i18n.t('common.unknown'));
    for (const severity of severities) {
      expect(texts).not.toContain(severity);
    }
  });
});

describe('ReviewDetailScreen error states', () => {
  it('shows a permanent error with no Retry for NOT_FOUND', () => {
    detail.isError = true;
    detail.error = { data: { code: 'NOT_FOUND' } };
    detail.data = null;

    renderScreen();

    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('not-found');
    expect(queryErrors.errors[0]?.onRetry).toBeUndefined();
  });

  it('shows the same permanent not-found state for a server-shaped NOT_FOUND', () => {
    detail.isError = true;
    detail.error = { shape: { data: { code: 'NOT_FOUND' } } };
    detail.data = null;

    renderScreen();

    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('not-found');
    expect(queryErrors.errors[0]?.onRetry).toBeUndefined();
  });

  it.each(['BAD_REQUEST', 'CONFLICT', 'UNPROCESSABLE_CONTENT'])(
    'hides Retry and uses the unavailable copy for terminal %s',
    code => {
      detail.isError = true;
      detail.error = { data: { code } };
      detail.data = null;

      renderScreen();

      expect(queryErrors.errors).toHaveLength(1);
      expect(queryErrors.errors[0]?.variant).toBe('not-found');
      expect(queryErrors.errors[0]?.onRetry).toBeUndefined();
    }
  );

  it('shows a transient error with Retry for an unknown code', () => {
    detail.isError = true;
    detail.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    detail.data = null;

    renderScreen();

    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('server');
    expect(queryErrors.errors[0]?.onRetry).toBeDefined();
  });

  it('keeps the subtitle line it reserved while loading through a failed read', () => {
    detail.isError = true;
    detail.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    detail.data = null;

    renderScreen();

    // A retry re-enters the loading state on this same line, so dropping it on
    // the failure would move the title on the way in and on the way back out.
    // Nothing paints over the line while no read runs, so the header stops
    // pulsing as soon as the failure lands.
    expect(screenHeaders.rendered).toHaveLength(1);
    expect(screenHeaders.rendered[0]?.subtitle).toBeUndefined();
    expect(screenHeaders.rendered[0]?.reserveSubtitle).toBe(true);
    expect(screenHeaders.rendered[0]?.subtitlePlaceholder).toBeUndefined();
  });

  it('reserves the line with the placeholder bar while the read runs', () => {
    detail.isLoading = true;
    detail.data = null;

    renderScreen();

    expect(screenHeaders.rendered[0]?.subtitle).toBeUndefined();
    expect(screenHeaders.rendered[0]?.reserveSubtitle).toBe(true);
    expect(screenHeaders.rendered[0]?.subtitlePlaceholder).toBeTruthy();
  });

  it('keeps the subtitle line through a not-found answer', () => {
    detail.isError = true;
    detail.error = { data: { code: 'NOT_FOUND' } };
    detail.data = null;

    renderScreen();

    expect(screenHeaders.rendered[0]?.reserveSubtitle).toBe(true);
    expect(screenHeaders.rendered[0]?.subtitlePlaceholder).toBeUndefined();
  });

  it('paints the review repository on the subtitle line once the read answers', () => {
    detail.data = {
      success: true,
      review: makeReview(),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen();

    expect(screenHeaders.rendered[0]?.subtitle).toBe('org/repo');
    expect(screenHeaders.rendered[0]?.reserveSubtitle).toBe(true);
  });

  it('offers a Retry action on the stale-data banner that refetches the review', () => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };
    detail.isError = true;
    detail.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

    const texts = renderScreen();

    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.couldNotGetLatest'));
    const retry = stateActions.rendered.find(action => action.label === i18n.t('common.retry'));
    expect(retry).toBeDefined();
    act(() => {
      retry?.onPress?.();
    });
    expect(detail.refetch).toHaveBeenCalledTimes(1);
  });

  it('refetches the review when the route regains the foreground', () => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    mountScreen();
    expect(detail.refetch).not.toHaveBeenCalled();

    act(() => {
      appState.emit('background');
      appState.emit('active');
    });

    expect(detail.refetch).toHaveBeenCalledTimes(1);
  });
});

function makeStreamInfo(over: Record<string, unknown> = {}) {
  return {
    success: true,
    status: 'running',
    agentVersion: 'v2',
    cloudAgentSessionId: null,
    organizationId: undefined,
    ...over,
  };
}

function buttonText(button: { children?: unknown }) {
  return (button.children as { props?: { children?: unknown } } | null)?.props?.children;
}

describe('ReviewDetailScreen transcript sheet', () => {
  beforeEach(() => {
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };
    spectatorQueries.streamInfo.data = makeStreamInfo({ cloudAgentSessionId: 'agent-1' });
  });

  it('shows a transcript button without mounting the transcript inline', () => {
    const renderer = mountScreen();
    const texts = collectText(renderer.toJSON());

    expect(texts).toContain('Session transcript');
    expect(texts).not.toContain('Waiting for the review transcript.');
    expect(texts).not.toContain('Done');
    expect(transcriptSheets(renderer)).toHaveLength(0);
    expect(sessionListRenders.list).toHaveLength(0);
    expect(spectatorStream.createReviewSpectatorStream).not.toHaveBeenCalled();
  });

  it('follows the review content and the primary action instead of leading the screen', () => {
    // The transcript is a secondary way to read the review: the title and the
    // outcome lead, and the entry sits among the actions after Open pull request.
    const renderer = mountScreen();
    const texts = collectText(renderer.toJSON());
    const transcriptIndex = texts.indexOf('Session transcript');
    const titleIndex = texts.indexOf('Fix login');
    const detailsIndex = texts.indexOf('Details');
    const primaryIndex = texts.indexOf('Open pull request');

    // A missing label is `-1`, which every ordering check below would satisfy,
    // so each reference is asserted present before the order is compared.
    expect(titleIndex).toBeGreaterThanOrEqual(0);
    expect(detailsIndex).toBeGreaterThanOrEqual(0);
    expect(primaryIndex).toBeGreaterThanOrEqual(0);
    expect(transcriptIndex).toBeGreaterThan(titleIndex);
    expect(transcriptIndex).toBeGreaterThan(detailsIndex);
    expect(transcriptIndex).toBeGreaterThan(primaryIndex);
  });

  it.each(['ios', 'android'])(
    'opens and closes the native transcript sheet on %s',
    async platform => {
      nativePlatform.OS = platform;
      const connection = { connect: vi.fn(), destroy: vi.fn() };
      spectatorStream.createReviewSpectatorStream.mockResolvedValue(connection);
      const renderer = mountScreen();

      openTranscriptSheet();
      await act(async () => {
        await Promise.resolve();
      });

      const sheet = transcriptSheets(renderer)[0];
      expect(sheet?.props.index).toBe(0);
      expect(sheet?.props.snapPoints).toEqual(['100%']);
      expect(collectText(renderer.toJSON())).toContain('Done');
      expect(connection.connect).toHaveBeenCalledTimes(1);

      // Android expands the sheet over the status bar, so the surface pads the
      // top inset; iOS presents below it and pads nothing.
      const surface = renderer.root.findAll(
        node => node.props.testID === 'session-page-sheet-surface'
      )[0];
      expect(surface?.props.style).toEqual({ paddingTop: platform === 'ios' ? 0 : 24 });

      act(() => {
        (sheet?.props.onClose as (() => void) | undefined)?.();
      });
      // The surface stays mounted through the dismiss animation: onClose starts
      // it (index -1) and the native dismiss event ends it.
      expect(transcriptSheets(renderer)[0]?.props.index).toBe(-1);
      act(() => {
        (transcriptSheets(renderer)[0]?.props.onDismiss as (() => void) | undefined)?.();
      });
      expect(transcriptSheets(renderer)).toHaveLength(0);
      expect(connection.destroy).toHaveBeenCalledTimes(1);

      openTranscriptSheet();
      await act(async () => {
        await Promise.resolve();
      });
      expect(connection.connect).toHaveBeenCalledTimes(2);
      const done = renderer.root.findAll(
        node => (node.type as string) === 'Pressable' && node.props.accessibilityLabel === 'Done'
      )[0];
      expect(done).toBeDefined();
      act(() => {
        (done?.props.onPress as (() => void) | undefined)?.();
      });
      expect(transcriptSheets(renderer)[0]?.props.index).toBe(-1);
      act(() => {
        (transcriptSheets(renderer)[0]?.props.onDismiss as (() => void) | undefined)?.();
      });
      expect(transcriptSheets(renderer)).toHaveLength(0);
      expect(connection.destroy).toHaveBeenCalledTimes(2);
    }
  );

  it('destroys a pending stream connection if the sheet closes before it arrives', async () => {
    const connection = { connect: vi.fn(), destroy: vi.fn() };
    let resolveConnection: ((value: typeof connection) => void) | undefined = undefined;
    const pendingConnection = new Promise<typeof connection>(resolve => {
      resolveConnection = resolve;
    });
    spectatorStream.createReviewSpectatorStream.mockReturnValue(pendingConnection);
    const renderer = mountScreen(true);

    act(() => {
      (transcriptSheets(renderer)[0]?.props.onClose as (() => void) | undefined)?.();
    });
    act(() => {
      (transcriptSheets(renderer)[0]?.props.onDismiss as (() => void) | undefined)?.();
    });
    await act(async () => {
      resolveConnection?.(connection);
      await pendingConnection;
    });

    expect(connection.connect).not.toHaveBeenCalled();
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('closes the previous sheet when the review changes', async () => {
    const connection = { connect: vi.fn(), destroy: vi.fn() };
    spectatorStream.createReviewSpectatorStream.mockResolvedValue(connection);
    const renderer = mountScreen(true);
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      renderer.update(createElement(ReviewDetailScreen, { scope: 'personal', reviewId: 'rev-2' }));
    });

    expect(transcriptSheets(renderer)).toHaveLength(0);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
    expect(spectatorStream.createReviewSpectatorStream).toHaveBeenCalledTimes(1);
  });
});

describe('ReviewDetailScreen spectator transcript', () => {
  it('keeps cancel and retry mounted when the status helpers allow them', () => {
    statusHelpers.cancellable = true;
    statusHelpers.retriggerable = true;
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen();

    expect(buttons.rendered.some(button => buttonText(button) === 'Cancel review')).toBe(true);
    expect(stateActions.rendered.some(action => action.label === 'Retry review')).toBe(true);
  });

  it('shows waiting copy for a running review without a session', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'running' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen(true);

    expect(texts).toContain('Waiting for the review transcript.');
  });

  it('polls session messages for an in-progress org review and does not open a websocket', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
      organizationId: 'org-1',
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Tool: read', eventType: 'tool' }],
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(spectatorStream.createReviewSpectatorStream).not.toHaveBeenCalled();
    expect(spectatorQueries.sessionMessagesQuery?.enabled).toBe(true);
    const refetchInterval = spectatorQueries.sessionMessagesQuery?.refetchInterval;
    expect(typeof refetchInterval).toBe('function');
    expect(
      (refetchInterval as (query: { state: { data: unknown } }) => unknown)({
        state: { data: spectatorQueries.sessionMessages.data },
      })
    ).toBe(2000);
    expect(spectatorQueries.queryOptionsInputs.at(-1)).toMatchObject({
      reviewId: 'rev-1',
      includeStreamInfo: true,
    });
    const items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual(['Tool: read']);
  });

  it('stops polling organization transcripts when carried stream metadata is terminal', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
      organizationId: 'org-1',
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Tool: read', eventType: 'tool' }],
      streamInfo: makeStreamInfo({
        status: 'completed',
        cloudAgentSessionId: 'agent-1',
        organizationId: 'org-1',
      }),
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    const refetchInterval = spectatorQueries.sessionMessagesQuery?.refetchInterval;
    expect(typeof refetchInterval).toBe('function');
    expect(
      (refetchInterval as (query: { state: { data: unknown } }) => unknown)({
        state: { data: spectatorQueries.sessionMessages.data },
      })
    ).toBe(false);
  });

  it('forwards the cached cursor and merges an incremental poll delta', async () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
      organizationId: 'org-1',
    });
    const initial = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Tool: read', eventType: 'tool' }],
      nextCursor: 'v1:1:abc',
    };
    spectatorQueries.sessionMessages.data = initial;
    spectatorQueries.cachedData = initial;
    spectatorQueries.sessionMessagesResponse = {
      success: true,
      entries: [{ timestamp: 't2', message: 'Tool: write', eventType: 'tool' }],
      nextCursor: 'v1:2:def',
      incremental: true,
      fromIndex: 1,
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      includeStreamInfo: true,
    });
    const queryFn = spectatorQueries.sessionMessagesQuery?.queryFn;
    expect(queryFn).toBeDefined();
    let result: unknown = undefined;
    await act(async () => {
      result = await queryFn?.({
        queryKey: [
          'codeReviews.getSessionMessages',
          { reviewId: 'rev-1', includeStreamInfo: true },
        ],
      });
    });

    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      cursor: 'v1:1:abc',
      includeStreamInfo: true,
    });
    expect(spectatorQueries.queryFnContexts.at(-1)).toMatchObject({
      queryKey: [
        'codeReviews.getSessionMessages',
        { reviewId: 'rev-1', cursor: 'v1:1:abc', includeStreamInfo: true },
      ],
    });
    expect(result).toMatchObject({
      success: true,
      nextCursor: 'v1:2:def',
      entries: [
        { timestamp: 't1', message: 'Tool: read', eventType: 'tool' },
        { timestamp: 't2', message: 'Tool: write', eventType: 'tool' },
      ],
    });
  });

  it('does not reuse another review rows when reviewId changes', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
      organizationId: 'org-1',
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Old review row', eventType: 'text' }],
      nextCursor: 'v1:1:a',
    };
    const renderSpectator = (reviewId: string) =>
      createElement(ReviewSpectator, {
        reviewId,
        status: 'running',
        prTitle: 'Fix login',
        statusLabel: 'Running',
      });

    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(renderSpectator('rev-1'));
    });
    const renderer = ref.current;
    if (renderer === undefined) {
      throw new Error('renderer was not created');
    }
    renderers.push(renderer);
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [
        { timestamp: 't2', message: 'New first', eventType: 'text' },
        { timestamp: 't3', message: 'New second', eventType: 'text' },
      ],
      nextCursor: 'v1:2:b',
      incremental: true,
      fromIndex: 1,
    };
    act(() => {
      renderer.update(renderSpectator('rev-2'));
    });

    const items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual(['New first', 'New second']);
  });

  it('drops the transcript rows cache after a failed response', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
      organizationId: 'org-1',
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Old row', eventType: 'text' }],
      nextCursor: 'v1:1:a',
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen(true);
    spectatorQueries.sessionMessages.data = { success: false };
    act(() => {
      renderer.update(createElement(ReviewDetailScreen, { scope: 'personal', reviewId: 'rev-1' }));
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [
        { timestamp: 't2', message: 'Fresh first', eventType: 'text' },
        { timestamp: 't3', message: 'Fresh second', eventType: 'text' },
      ],
      nextCursor: 'v1:2:b',
      incremental: true,
      fromIndex: 1,
    };
    act(() => {
      renderer.update(createElement(ReviewDetailScreen, { scope: 'personal', reviewId: 'rev-1' }));
    });

    const items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual(['Fresh first', 'Fresh second']);
  });

  it('keeps org poll rows when a later snapshot is empty', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
      organizationId: 'org-1',
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Tool: read', eventType: 'tool' }],
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen(true);
    spectatorQueries.sessionMessages.data = { success: true, entries: [] };
    act(() => {
      renderer.update(createElement(ReviewDetailScreen, { scope: 'personal', reviewId: 'rev-1' }));
    });

    const items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual(['Tool: read']);
  });

  it('shows empty copy for a completed review without a session', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'completed' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen(true);

    expect(texts).toContain('No transcript for this review.');
  });

  it('shows empty copy, not waiting copy, for a failed review without a session', () => {
    // The dispatch worker refused the review: the server failed it. The sheet
    // must leave the "Waiting for the review transcript" state once the status
    // is terminal, or the user is stranded on an eternal spinner copy.
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'failed' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen(true);

    expect(texts).toContain('No transcript for this review.');
    expect(texts).not.toContain('Waiting for the review transcript.');
  });

  it('shows empty copy when a completed non-v2 review has stale stream info', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'running', agentVersion: 'v1' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen(true);

    expect(texts).toContain('No transcript for this review.');
    expect(texts).not.toContain('Waiting for the review transcript.');
  });

  it('shows Retry when stream info fails', () => {
    spectatorQueries.streamInfo.data = { success: false, error: 'boom' };
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    const spectatorError = queryErrors.errors.find(
      error => error.title === 'Could not load the review transcript.'
    );
    expect(spectatorError).toBeDefined();
    expect(spectatorError?.onRetry).toBeDefined();
    expect(spectatorError?.placement).toBeUndefined();
  });

  it('fills the sheet with the transcript and clears the bottom safe area', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'completed' });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't1', message: 'm1', eventType: 'text' }],
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(sessionListRenders.list).toHaveLength(1);
    const items = sessionListRenders.list[0]?.items as
      | { key?: string; message?: string }[]
      | undefined;
    expect(items).toHaveLength(1);
    expect(items?.[0]?.message).toBe('m1');
    expect(items?.[0]?.key).toBe('t1m10');

    const heightView = viewRenders.list.find(view => {
      const style = view.style as { height?: unknown } | undefined;
      return style && typeof style.height === 'number';
    });
    expect(heightView).toBeUndefined();
    expect(viewRenders.list.some(view => view.className === 'flex-1 gap-2')).toBe(true);
    expect(sessionListRenders.list[0]?.contentBottomInset).toBe(34);
  });

  it.each([false, true])(
    'keeps cached history after stream info fails with cached metadata %s',
    hasMetadata => {
      spectatorQueries.streamInfo.data = hasMetadata
        ? makeStreamInfo({ status: 'completed' })
        : { success: false, error: 'failed' };
      spectatorQueries.streamInfo.isError = hasMetadata;
      spectatorQueries.sessionMessages.data = {
        success: true,
        entries: [{ timestamp: 't1', message: 'Saved transcript', eventType: 'text' }],
      };
      detail.data = {
        success: true,
        review: makeReview({ status: 'completed' }),
        tokenUsage: { input: 0, output: 0 },
      };

      renderScreen(true);

      const items = sessionListRenders.list.at(-1)?.items as { message: string }[];
      expect(items).toEqual([expect.objectContaining({ message: 'Saved transcript' })]);
      expect(queryErrors.errors).toHaveLength(0);
    }
  );

  it('shows QueryError plus Retry when the session snapshot fails', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'completed' });
    spectatorQueries.sessionMessages.data = { success: false };
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    const snapshotError = queryErrors.errors.find(
      error => error.title === 'Could not load the review transcript.'
    );
    expect(snapshotError).toBeDefined();
    expect(snapshotError?.onRetry).toBeDefined();
    expect(snapshotError?.placement).toBeUndefined();

    act(() => {
      snapshotError?.onRetry?.();
    });
    expect(spectatorQueries.sessionMessages.refetch).toHaveBeenCalledTimes(1);
    expect(spectatorQueries.streamInfo.refetch).not.toHaveBeenCalled();
  });

  it('keeps live rows and shows Retry after a websocket drop', async () => {
    const captured: {
      onEvent?: (event: unknown) => void;
      onDisconnected?: () => void;
    } = {};
    spectatorStream.createReviewSpectatorStream.mockImplementation(
      (input: { onEvent: (event: unknown) => void; onDisconnected: () => void }) => {
        captured.onEvent = input.onEvent;
        captured.onDisconnected = input.onDisconnected;
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          retryReconnect: vi.fn(),
          destroy: vi.fn(),
        };
      }
    );
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(captured.onEvent).toBeDefined();
    await act(async () => {
      captured.onEvent?.({
        eventId: 1,
        sessionId: 's-1',
        streamEventType: 'started',
        timestamp: 't1',
        data: null,
      });
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });
    const liveList = sessionListRenders.list.at(-1);
    const liveItems = liveList?.items as { message?: string }[] | undefined;
    expect(liveItems).toHaveLength(1);
    expect(liveItems?.[0]?.message).toBe('Execution started');

    expect(captured.onDisconnected).toBeDefined();
    act(() => {
      captured.onDisconnected?.();
    });

    expect(buttons.rendered.some(button => buttonText(button) === 'Retry')).toBe(true);
    const afterDrop = sessionListRenders.list.at(-1);
    const afterDropItems = afterDrop?.items as { message?: string }[] | undefined;
    expect(afterDropItems?.[0]?.message).toBe('Execution started');
  });

  it('renders streamed assistant text while the review is running', async () => {
    const captured: { onEvent?: (event: unknown) => void } = {};
    spectatorStream.createReviewSpectatorStream.mockImplementation(
      (input: { onEvent: (event: unknown) => void }) => {
        captured.onEvent = input.onEvent;
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          retryReconnect: vi.fn(),
          destroy: vi.fn(),
        };
      }
    );
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(captured.onEvent).toBeDefined();
    await act(async () => {
      captured.onEvent?.({
        eventId: 1,
        sessionId: 'agent-1',
        streamEventType: 'kilocode',
        timestamp: 't1',
        data: {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'prt_text',
              sessionID: 'agent-1',
              messageID: 'msg-1',
              type: 'text',
              text: 'Looking at the diff now.',
              time: { start: 1_787_054_400_000 },
            },
          },
        },
      });
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });

    const items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toContain('Looking at the diff now.');
  });

  it('drops previously streamed rows when the live session changes', async () => {
    const streams: { onEvent?: (event: unknown) => void }[] = [];
    spectatorStream.createReviewSpectatorStream.mockImplementation(
      (input: { onEvent: (event: unknown) => void }) => {
        streams.push(input);
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          retryReconnect: vi.fn(),
          destroy: vi.fn(),
        };
      }
    );
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen(true);
    expect(streams).toHaveLength(1);
    await act(async () => {
      streams[0]?.onEvent?.({
        eventId: 1,
        sessionId: 'agent-1',
        streamEventType: 'started',
        timestamp: 't1',
        data: null,
      });
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });
    let items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual([
      i18n.t('codeReviewer.reviewDetail.executionStarted'),
    ]);

    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-2',
    });
    act(() => {
      renderer.update(createElement(ReviewDetailScreen, { scope: 'personal', reviewId: 'rev-1' }));
    });
    expect(streams).toHaveLength(2);
    // The old stream's row must be gone once the switch settles, before the
    // replacement stream emits anything.
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });
    expect(collectText(renderer.toJSON())).toContain(
      i18n.t('codeReviewer.reviewDetail.transcriptWaiting')
    );
    await act(async () => {
      streams[1]?.onEvent?.({
        eventId: 2,
        sessionId: 'agent-2',
        streamEventType: 'complete',
        timestamp: 't2',
        data: null,
      });
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });

    items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual([
      i18n.t('codeReviewer.reviewDetail.reviewCompleted'),
    ]);
  });

  it('keeps a streamed row when the review turns terminal (no skeleton or empty copy)', async () => {
    const captured: { onEvent?: (event: unknown) => void } = {};
    spectatorStream.createReviewSpectatorStream.mockImplementation(
      (input: { onEvent: (event: unknown) => void }) => {
        captured.onEvent = input.onEvent;
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          retryReconnect: vi.fn(),
          destroy: vi.fn(),
        };
      }
    );
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen(true);

    expect(captured.onEvent).toBeDefined();
    await act(async () => {
      captured.onEvent?.({
        eventId: 1,
        sessionId: 's-1',
        streamEventType: 'started',
        timestamp: 't1',
        data: null,
      });
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });

    // The review turns terminal while rows are already streamed: the gate must
    // keep the live rows instead of flashing skeleton then empty copy.
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'completed',
      cloudAgentSessionId: 'agent-1',
    });
    act(() => {
      renderer.update(createElement(ReviewDetailScreen, { scope: 'personal', reviewId: 'rev-1' }));
    });

    const afterTerminal = sessionListRenders.list.at(-1);
    const items = afterTerminal?.items as { message?: string }[] | undefined;
    expect(items).toHaveLength(1);
    expect(items?.[0]?.message).toBe('Execution started');
    expect(collectText(renderer.toJSON())).not.toContain('No transcript for this review.');
  });

  it('shows a centered QueryError when the live stream errors before any row', () => {
    const captured: { onError?: () => void } = {};
    spectatorStream.createReviewSpectatorStream.mockImplementation(
      (input: { onError: () => void }) => {
        captured.onError = input.onError;
        return {
          connect: vi.fn(),
          disconnect: vi.fn(),
          retryReconnect: vi.fn(),
          destroy: vi.fn(),
        };
      }
    );
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'agent-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(captured.onError).toBeDefined();
    act(() => {
      captured.onError?.();
    });

    const liveErrorState = queryErrors.errors.find(
      error => error.title === 'Could not load the review transcript.'
    );
    expect(liveErrorState).toBeDefined();
    expect(liveErrorState?.placement).toBeUndefined();
    expect(liveErrorState?.onRetry).toBeDefined();
  });
});

describe('ReviewDetailScreen transcript attempt picker', () => {
  it('forwards attempts and requests the latest in-flight attempt by default', () => {
    const completed = makeAttempt({
      id: ATTEMPT_ONE,
      attempt_number: 1,
      status: 'completed',
      session_id: 'session-001',
    });
    const running = makeAttempt({
      id: ATTEMPT_TWO,
      attempt_number: 2,
      status: 'running',
      session_id: 'session-002',
    });
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'session-002',
      organizationId: 'org-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      attempts: [completed, running],
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(spectatorQueries.streamInfoInputs.at(-1)).toEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_TWO,
    });
    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_TWO,
      includeStreamInfo: true,
    });
    const pickerButton = buttons.rendered.find(button =>
      button.accessibilityLabel?.startsWith('Attempt 2')
    );
    expect(pickerButton).toBeDefined();
    const pickerLabel = (
      Array.isArray(pickerButton?.children) ? pickerButton.children[0] : pickerButton?.children
    ) as { props?: { className?: string; numberOfLines?: number } } | undefined;
    expect(pickerLabel?.props?.numberOfLines).toBe(1);
    expect(String(pickerLabel?.props?.className)).toContain('min-w-0');
    expect(String(pickerLabel?.props?.className)).toContain('shrink');
    expect(menuSheets.rendered.at(-1)?.options).toEqual([
      expect.objectContaining({
        label: 'Attempt 1 · Completed · session-001',
        selected: false,
      }),
      expect.objectContaining({
        label: 'Attempt 2 · Running · session-002',
        selected: true,
      }),
    ]);
  });

  it('defaults to the latest completed attempt when the latest attempt is not in flight', () => {
    const completed = makeAttempt({
      id: ATTEMPT_ONE,
      attempt_number: 1,
      status: 'completed',
      session_id: 'session-001',
    });
    const failed = makeAttempt({
      id: ATTEMPT_TWO,
      attempt_number: 2,
      status: 'failed',
      terminal_reason: 'dispatch_failed',
    });
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'failed',
      cloudAgentSessionId: 'session-001',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed' }),
      attempts: [completed, failed],
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(spectatorQueries.streamInfoInputs.at(-1)).toEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_ONE,
    });
    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_ONE,
    });
  });

  it('switches the stream and transcript queries when the picked attempt changes', () => {
    const completed = makeAttempt({
      id: ATTEMPT_ONE,
      attempt_number: 1,
      status: 'completed',
      session_id: 'session-001',
    });
    const running = makeAttempt({
      id: ATTEMPT_TWO,
      attempt_number: 2,
      status: 'running',
      session_id: 'session-002',
    });
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'session-002',
      organizationId: 'org-1',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      attempts: [completed, running],
      tokenUsage: { input: 0, output: 0 },
    };

    const renderer = mountScreen(true);

    expect(spectatorQueries.streamInfoInputs.at(-1)).toEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_TWO,
    });
    const picker = buttons.rendered.find(button =>
      button.accessibilityLabel?.startsWith('Attempt 2')
    );
    expect(picker?.onPress).toBeDefined();
    act(() => {
      picker?.onPress?.();
    });
    const menu = menuSheets.rendered.at(-1);
    expect(menu?.visible).toBe(true);
    const options = menu?.options as { selected: boolean }[] | undefined;
    expect(options?.map(option => option.selected)).toEqual([false, true]);

    act(() => {
      (menu?.onSelect as ((index: number) => void) | undefined)?.(0);
    });

    expect(spectatorQueries.streamInfoInputs.at(-1)).toEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_ONE,
    });
    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_ONE,
      includeStreamInfo: true,
    });
    expect(collectText(renderer.toJSON())).toContain('Completed');
    const updatedPicker = buttons.rendered.findLast(button =>
      button.accessibilityLabel?.startsWith('Attempt 1')
    );
    expect(updatedPicker?.accessibilityLabel).toBe('Attempt 1 · Completed · session-001');
  });

  it('forwards attemptId on cursor follow-up transcript requests', async () => {
    const completed = makeAttempt({
      id: ATTEMPT_ONE,
      attempt_number: 1,
      status: 'completed',
      session_id: 'agent-1',
    });
    const initial = {
      success: true,
      entries: [{ timestamp: 't1', message: 'Tool: read', eventType: 'tool' }],
      nextCursor: 'v1:1:abc',
    };
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'completed',
      cloudAgentSessionId: 'agent-1',
    });
    spectatorQueries.sessionMessages.data = initial;
    spectatorQueries.cachedData = initial;
    spectatorQueries.sessionMessagesResponse = {
      success: true,
      entries: [{ timestamp: 't2', message: 'Tool: write', eventType: 'tool' }],
      nextCursor: 'v1:2:def',
      incremental: true,
      fromIndex: 1,
    };
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      attempts: [completed],
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_ONE,
    });
    const queryFn = spectatorQueries.sessionMessagesQuery?.queryFn;
    expect(queryFn).toBeDefined();
    await act(async () => {
      await queryFn?.({
        queryKey: ['codeReviews.getSessionMessages', { reviewId: 'rev-1', attemptId: ATTEMPT_ONE }],
      });
    });
    expect(spectatorQueries.queryOptionsInputs).toContainEqual({
      reviewId: 'rev-1',
      attemptId: ATTEMPT_ONE,
      cursor: 'v1:1:abc',
    });
  });

  it('hides the attempt picker for a single attempt', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'completed' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      attempts: [makeAttempt({ id: ATTEMPT_ONE, attempt_number: 1 })],
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(menuSheets.rendered).toHaveLength(0);
    expect(buttons.rendered.some(button => button.accessibilityLabel?.startsWith('Attempt '))).toBe(
      false
    );
  });

  it('hides the attempt picker when attempts are absent', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'completed' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(menuSheets.rendered).toHaveLength(0);
    expect(buttons.rendered.some(button => button.accessibilityLabel?.startsWith('Attempt '))).toBe(
      false
    );
  });

  it('omits attemptId when attempts are absent', () => {
    spectatorQueries.streamInfo.data = makeStreamInfo({ status: 'completed' });
    detail.data = {
      success: true,
      review: makeReview({ status: 'completed' }),
      tokenUsage: { input: 0, output: 0 },
    };

    renderScreen(true);

    expect(spectatorQueries.streamInfoInputs.at(-1)).toEqual({ reviewId: 'rev-1' });
    expect(spectatorQueries.queryOptionsInputs).toContainEqual({ reviewId: 'rev-1' });
  });

  it('clears live rows and loads history when switching from a live attempt to a completed attempt', async () => {
    const streams: { onEvent?: (event: unknown) => void }[] = [];
    const connections: { destroy: ReturnType<typeof vi.fn> }[] = [];
    spectatorStream.createReviewSpectatorStream.mockImplementation(
      (input: { onEvent: (event: unknown) => void }) => {
        streams.push(input);
        const connection = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          retryReconnect: vi.fn(),
          destroy: vi.fn(),
        };
        connections.push(connection);
        return connection;
      }
    );
    const completed = makeAttempt({
      id: ATTEMPT_ONE,
      attempt_number: 1,
      status: 'completed',
      session_id: 'session-001',
    });
    const running = makeAttempt({
      id: ATTEMPT_TWO,
      attempt_number: 2,
      status: 'running',
      session_id: 'session-002',
    });
    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'running',
      cloudAgentSessionId: 'session-002',
    });
    detail.data = {
      success: true,
      review: makeReview({ status: 'running' }),
      attempts: [completed, running],
      tokenUsage: { input: 0, output: 0 },
    };

    mountScreen(true);
    expect(streams).toHaveLength(1);
    await act(async () => {
      streams[0]?.onEvent?.({
        eventId: 1,
        sessionId: 's-1',
        streamEventType: 'started',
        timestamp: 't1',
        data: null,
      });
      await new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    });
    const liveItems = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(liveItems?.map(item => item.message)).toEqual([
      i18n.t('codeReviewer.reviewDetail.executionStarted'),
    ]);

    spectatorQueries.streamInfo.data = makeStreamInfo({
      status: 'completed',
      cloudAgentSessionId: null,
    });
    spectatorQueries.sessionMessages.data = {
      success: true,
      entries: [{ timestamp: 't9', message: 'Historical attempt row', eventType: 'text' }],
    };
    const picker = buttons.rendered.find(button =>
      button.accessibilityLabel?.startsWith('Attempt 2')
    );
    act(() => {
      picker?.onPress?.();
    });
    const menu = menuSheets.rendered.at(-1);
    expect(menu?.visible).toBe(true);
    act(() => {
      (menu?.onSelect as ((index: number) => void) | undefined)?.(0);
    });

    const items = sessionListRenders.list.at(-1)?.items as { message?: string }[] | undefined;
    expect(items?.map(item => item.message)).toEqual(['Historical attempt row']);
    expect(connections[0]?.destroy).toHaveBeenCalled();
  });
});

describe('ReviewDetailScreen retry when Code Reviewer cannot run', () => {
  function renderFailedReview(over: Record<string, unknown> = {}) {
    statusHelpers.retriggerable = true;
    detail.data = {
      success: true,
      review: makeReview({ status: 'failed', manual_config: null, ...over }),
      tokenUsage: { input: 0, output: 0 },
    };
    renderScreen();
    return stateActions.rendered.map(action => action.label);
  }

  it('links to the settings instead of Retry when Code Reviewer is off', () => {
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };

    const labels = renderFailedReview();

    expect(labels).not.toContain('Retry review');
    expect(labels).toEqual(['Fix settings']);
    expect(reviewConfig.calls.at(-1)).toEqual({
      scope: 'personal',
      platform: 'github',
      enabled: true,
    });
    const fixSettings = stateActions.rendered.findLast(action => action.label === 'Fix settings');
    act(() => {
      fixSettings?.onPress?.();
    });
    expect(routerMock.push).toHaveBeenCalledWith('/(app)/code-reviewer/personal/github');
  });

  it('links to the settings when the configuration needs attention', () => {
    reviewConfig.query = {
      isPending: false,
      data: { isEnabled: false, actionRequired: { reason: 'byok_invalid_key' } },
    };

    const labels = renderFailedReview();

    expect(labels).not.toContain('Retry review');
    expect(labels).toEqual(['Fix settings']);
  });

  it('keeps Retry when Code Reviewer is on', () => {
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };

    const labels = renderFailedReview();

    expect(labels).toEqual(['Retry review']);
  });

  // `Open pull request` in the actions block is the screen's one primary action,
  // so the conclusion card's recovery control takes the quiet outline face
  // (DESIGN.md 'one primary action per surface'). Both controls the card owns
  // hold the same weight, so the rule covers the settings link too.
  it('renders the retry recovery control at the quiet emphasis', () => {
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };

    renderFailedReview();

    const retry = stateActions.rendered.findLast(action => action.label === 'Retry review');
    expect(retry?.emphasis).toBe('quiet');
  });

  it('renders the settings recovery control at the quiet emphasis', () => {
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };

    renderFailedReview();

    const fixSettings = stateActions.rendered.findLast(action => action.label === 'Fix settings');
    expect(fixSettings?.emphasis).toBe('quiet');
  });

  it('offers no Retry for a review a newer commit replaced', () => {
    // A manual review always qualifies for Retry through its own config, so this
    // isolates the superseded rule: only the terminal reason may remove the button.
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };

    const labels = renderFailedReview({
      status: 'cancelled',
      manual_config: { agentConfig: {} },
      terminal_reason: 'superseded',
    });

    expect(labels).toEqual([]);
  });

  it('keeps Retry for a cancelled review the user stopped', () => {
    reviewConfig.query = { isPending: false, data: { isEnabled: true, actionRequired: null } };

    const labels = renderFailedReview({
      status: 'cancelled',
      manual_config: { agentConfig: {} },
      terminal_reason: 'user_cancelled',
    });

    expect(labels).toEqual(['Retry review']);
  });

  it('explains why the settings must change under a generic cancellation', () => {
    // "This review was cancelled." names no next step of its own, so the card
    // owns the sentence that says why the action below links to the settings.
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'cancelled',
        manual_config: null,
        error_message: 'Cancelled by user',
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    const sentence = i18n.t('codeReviewer.reviewDetail.cancelReasonCancelled');
    expect(texts).toContain(sentence);
    expect(texts).toContain(i18n.t('codeReviewer.reviewDetail.retryNeedsSettings'));
    expect(stateActions.rendered.map(action => action.label)).toEqual(['Fix settings']);
    expect(texts.filter(text => text === 'Fix settings')).toHaveLength(1);
    // The explanation sits between the sentence it qualifies and the action it
    // describes, and both stay inside the conclusion block.
    expect(texts.indexOf(sentence)).toBeLessThan(
      texts.indexOf(i18n.t('codeReviewer.reviewDetail.retryNeedsSettings'))
    );
    expect(texts.indexOf(i18n.t('codeReviewer.reviewDetail.retryNeedsSettings'))).toBeLessThan(
      texts.indexOf('Fix settings')
    );
  });

  it('keeps the settings line out of a cancellation that states its own step', () => {
    // "Reconnect it, then re-run the review." already says what to do, so a
    // second instruction under it would repeat the sentence above.
    statusHelpers.retriggerable = true;
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };
    detail.data = {
      success: true,
      review: makeReview({
        status: 'cancelled',
        manual_config: null,
        error_message: 'Platform integration disconnected',
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const texts = renderScreen();

    expect(texts).toContain(
      i18n.t('codeReviewer.reviewDetail.cancelReasonIntegrationDisconnected', {
        platform: 'GitHub',
      })
    );
    expect(stateActions.rendered.map(action => action.label)).toEqual(['Fix settings']);
    expect(texts).not.toContain(i18n.t('codeReviewer.reviewDetail.retryNeedsSettings'));
  });

  it('shows neither control while the config loads', () => {
    reviewConfig.query = { isPending: true, data: undefined };

    const labels = renderFailedReview();

    expect(labels).toEqual([]);
  });

  it('keeps Retry for a manual review and does not read the config', () => {
    reviewConfig.query = { isPending: false, data: { isEnabled: false, actionRequired: null } };

    const labels = renderFailedReview({ manual_config: { agentConfig: {} } });

    expect(labels).toContain('Retry review');
    expect(reviewConfig.calls.at(-1)?.enabled).toBe(false);
  });

  it('never queries a personal Bitbucket config and keeps Retry', () => {
    reviewConfig.query = { isPending: true, data: { isEnabled: false, actionRequired: null } };

    const labels = renderFailedReview({ platform: 'bitbucket' });

    expect(labels).toContain('Retry review');
    expect(reviewConfig.calls.at(-1)).toEqual({
      scope: 'personal',
      platform: 'bitbucket',
      enabled: false,
    });
  });
});

describe('ReviewDetailScreen retry confirmation', () => {
  function renderRetryableReview(over: Record<string, unknown> = {}) {
    statusHelpers.retriggerable = true;
    detail.data = {
      success: true,
      review: makeReview({
        status: 'failed',
        manual_config: { agentConfig: {} },
        error_message: null,
        ...over,
      }),
      tokenUsage: { input: 0, output: 0 },
    };
    renderScreen();
    const action = stateActions.rendered.findLast(entry => entry.label === 'Retry review');
    if (!action?.onPress) {
      throw new Error('Retry action was not rendered');
    }
    return action;
  }

  type AlertAction = { text?: string; onPress?: () => void };

  function confirmAction() {
    const actions = (alertMock.alert.mock.calls.at(-1)?.[2] ?? []) as AlertAction[];
    const confirm = actions.find(action => action.text === i18n.t('common.retry'));
    if (!confirm?.onPress) {
      throw new Error('Retry confirmation was not rendered');
    }
    return confirm;
  }

  it('sends one retrigger when the confirmation is accepted twice', () => {
    const button = renderRetryableReview();
    act(() => button.onPress?.());
    const confirm = confirmAction();

    act(() => {
      confirm.onPress?.();
      confirm.onPress?.();
    });

    expect(retrigger.mutate).toHaveBeenCalledTimes(1);
    expect(retrigger.mutate).toHaveBeenCalledWith({ reviewId: 'rev-1' }, expect.any(Object));
  });

  it('shows the action busy and opens no second confirmation while the request runs', () => {
    const button = renderRetryableReview();
    act(() => button.onPress?.());
    act(() => confirmAction().onPress?.());

    retrigger.isPending = true;
    renderScreen();
    const busy = stateActions.rendered.findLast(entry => entry.label === 'Retry review');

    expect(busy).toMatchObject({ loading: true, disabled: true });
    act(() => busy?.onPress?.());
    expect(alertMock.alert).toHaveBeenCalledTimes(1);
  });

  it('accepts a new confirmation once the request settles', () => {
    const button = renderRetryableReview();
    act(() => button.onPress?.());
    act(() => confirmAction().onPress?.());

    const options = retrigger.mutate.mock.calls[0]?.[1] as { onSettled?: () => void } | undefined;
    act(() => options?.onSettled?.());

    const again = stateActions.rendered.findLast(entry => entry.label === 'Retry review');
    act(() => again?.onPress?.());
    act(() => confirmAction().onPress?.());

    expect(retrigger.mutate).toHaveBeenCalledTimes(2);
  });

  it('keeps the detail screen when the reset moves the review to pending', () => {
    renderRetryableReview();

    statusHelpers.retriggerable = false;
    statusHelpers.cancellable = true;
    detail.data = {
      success: true,
      review: makeReview({
        status: 'pending',
        manual_config: { agentConfig: {} },
        error_message: null,
      }),
      tokenUsage: { input: 0, output: 0 },
    };

    const labels = renderScreen();

    expect(labels).toContain('pending');
    expect(labels).toContain('Cancel review');
    expect(labels).not.toContain('Retry review');
    expect(queryErrors.errors).toEqual([]);
  });
});
