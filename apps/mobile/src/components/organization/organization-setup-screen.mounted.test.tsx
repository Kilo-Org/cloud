/* eslint-disable max-lines -- one mounted suite covers the setup screen's four states, its actions and its focus refresh against one mocked tRPC layer. */

import { createElement, isValidElement, type ReactNode } from 'react';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { OrganizationSetupScreen } from './organization-setup-screen';

const queryFns = vi.hoisted(() => ({
  checklist: vi.fn(),
  summary: vi.fn(),
}));

const toggleMutationFn = vi.hoisted(() => vi.fn());
const mutationOptionsSpy = vi.hoisted(() => vi.fn<(options: Record<string, unknown>) => void>());
const organizationErrorMessage = vi.hoisted(() =>
  vi.fn((value: unknown) => (value instanceof Error ? value.message : String(value)))
);
const route = vi.hoisted(() => ({
  push: vi.fn<(href: unknown) => void>(),
  dismissTo: vi.fn<(href: unknown) => void>(),
}));
const boundary = vi.hoisted(() => ({
  organizationId: 'org-1' as string | null,
  role: 'owner' as string,
  hasOrg: true,
  isResolving: false,
}));
const announced = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));
const foregroundRefresh = vi.hoisted(() =>
  vi.fn<(keys: unknown, options: Record<string, unknown>) => void>()
);

const NOT_STARTED_CHECKLIST = {
  steps: [
    { key: 'source-control', done: false },
    { key: 'code-reviewer', done: false },
    { key: 'invite-team', done: false },
  ],
  completedCount: 0,
  totalCount: 3,
  connectedPlatform: null,
} as const;

const IN_PROGRESS_CHECKLIST = {
  steps: [
    { key: 'source-control', done: true },
    { key: 'code-reviewer', done: false },
    { key: 'invite-team', done: false },
  ],
  completedCount: 1,
  totalCount: 3,
  connectedPlatform: 'github',
} as const;

const COMPLETE_CHECKLIST = {
  steps: [
    { key: 'source-control', done: true },
    { key: 'code-reviewer', done: true },
    { key: 'invite-team', done: true },
  ],
  completedCount: 3,
  totalCount: 3,
  connectedPlatform: 'github',
} as const;

const SUMMARY = { balanceMicrodollars: 5_000_000, recommendationsDigestEnabled: true };

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      getOnboardingChecklist: {
        queryOptions: (
          input: { organizationId: string },
          options: Record<string, unknown> = {}
        ) => ({
          queryKey: ['organizations', 'getOnboardingChecklist', input.organizationId],
          queryFn: queryFns.checklist,
          ...options,
        }),
      },
      getOnboardingSummary: {
        queryOptions: (
          input: { organizationId: string },
          options: Record<string, unknown> = {}
        ) => ({
          queryKey: ['organizations', 'getOnboardingSummary', input.organizationId],
          queryFn: queryFns.summary,
          ...options,
        }),
      },
      reviewAgent: {
        getReviewConfig: {
          queryOptions: (input: { organizationId: string; platform: string }) => ({
            queryKey: [
              'organizations',
              'reviewAgent',
              'getReviewConfig',
              input.organizationId,
              input.platform,
            ],
          }),
        },
        toggleReviewAgent: {
          mutationOptions: (options: Record<string, unknown>) => {
            mutationOptionsSpy(options);
            return {
              ...options,
              mutationKey: ['organizations', 'reviewAgent', 'toggleReviewAgent'],
              mutationFn: toggleMutationFn,
            };
          },
        },
      },
    },
  }),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role?: string) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
  useOrgBoundary: () => ({
    organizationId: boundary.organizationId,
    role: boundary.role,
    org: boundary.hasOrg ? { organizationId: 'org-1', role: boundary.role } : undefined,
    isResolving: boundary.isResolving,
  }),
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: foregroundRefresh,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#00aa00', mutedForeground: '#666666' }),
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: announced }));

vi.mock('@/lib/server-error-copy', () => ({
  organizationErrorMessage,
}));

vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  parseTimestamp: (value: string) => new Date(value),
}));

vi.mock('expo-router', () => ({
  useRouter: () => route,
}));

vi.mock('react-native', () => ({
  View: 'View',
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  CheckCircle2: 'CheckCircle2',
  Code: 'Code',
  GitBranch: 'GitBranch',
  ListTodo: 'ListTodo',
  RefreshCw: 'RefreshCw',
  UserPlus: 'UserPlus',
}));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    EmptyState: (props: { title?: string; description?: unknown; action?: ReactNode }) =>
      h('EmptyState', props, props.action),
    StateAction: (props: { label?: string; onPress?: () => void }) => h('StateAction', props),
  };
});

function flattenText(node: ReactNode): string[] {
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => flattenText(item as ReactNode));
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return flattenText(node.props.children);
  }
  return [];
}

function texts(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Text')
    .flatMap(node => flattenText(node.props.children as ReactNode));
}

function rowWithTestID(renderer: ReactTestRenderer, testID: string) {
  return renderer.root.findAllByType('RowFrame').find(node => node.props.testID === testID);
}

function mount() {
  return renderWithProviders(createElement(OrganizationSetupScreen));
}

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.hasOrg = true;
  boundary.isResolving = false;
  queryFns.checklist.mockReset();
  queryFns.summary.mockReset();
  toggleMutationFn.mockReset();
  mutationOptionsSpy.mockReset();
  organizationErrorMessage.mockReset();
  organizationErrorMessage.mockImplementation((value: unknown) =>
    value instanceof Error ? value.message : String(value)
  );
  route.push.mockReset();
  route.dismissTo.mockReset();
  announced.success.mockReset();
  announced.error.mockReset();
  foregroundRefresh.mockReset();
});

describe('OrganizationSetupScreen', () => {
  it('shows the loading skeleton with the checklist row geometry', async () => {
    queryFns.checklist.mockReturnValue(new Promise(() => undefined));

    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    unmount();
  });

  it('shows the error state with a retry StateAction that refetches the checklist', async () => {
    queryFns.checklist.mockRejectedValue(new Error('checklist failed'));

    const { renderer, unmount } = await mount();
    await waitFor(() => renderer.root.findAllByType('StateAction').length === 1);

    const empty = renderer.root.findAllByType('EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('organization.setup.loadErrorTitle'));
    const retry = renderer.root.findAllByType('StateAction')[0];
    expect(retry?.props.label).toBe(i18n.t('common.retry'));

    const retryOnPress = retry?.props.onPress as (() => void) | undefined;
    await act(() => {
      retryOnPress?.();
    });
    await waitFor(() => queryFns.checklist.mock.calls.length >= 2);
    unmount();
  });

  it('renders the not-started checklist and opens its step destinations', async () => {
    queryFns.checklist.mockResolvedValue(NOT_STARTED_CHECKLIST);

    const { renderer, unmount } = await mount();
    await waitFor(() => renderer.root.findAllByType('RowFrame').length === 3);

    expect(texts(renderer)).toContain(
      i18n.t('organization.setup.progressLabel', { completed: 0, total: 3 })
    );
    const sourceControl = rowWithTestID(renderer, 'organization-setup-step-source-control');
    const inviteTeam = rowWithTestID(renderer, 'organization-setup-step-invite-team');
    expect(sourceControl?.props.disabled).toBe(false);
    expect(inviteTeam?.props.disabled).toBe(false);

    const sourceControlOnPress = sourceControl?.props.onPress as (() => void) | undefined;
    await act(() => {
      sourceControlOnPress?.();
    });
    expect(route.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/integrations?org=org-1');

    const inviteTeamOnPress = inviteTeam?.props.onPress as (() => void) | undefined;
    await act(() => {
      inviteTeamOnPress?.();
    });
    expect(route.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/invite-member');
    unmount();
  });

  it('toggles Code Reviewer with the connected platform and refetches both queries', async () => {
    let currentChecklist: typeof IN_PROGRESS_CHECKLIST | typeof COMPLETE_CHECKLIST =
      IN_PROGRESS_CHECKLIST;
    queryFns.checklist.mockImplementation(() => Promise.resolve(currentChecklist));
    queryFns.summary.mockResolvedValue(SUMMARY);
    toggleMutationFn.mockImplementation(() => {
      currentChecklist = COMPLETE_CHECKLIST;
      return Promise.resolve({ success: true });
    });

    const { renderer, unmount, queryClient } = await mount();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    await waitFor(() => renderer.root.findAllByType('RowFrame').length === 3);

    const codeReviewer = rowWithTestID(renderer, 'organization-setup-step-code-reviewer');
    const codeReviewerOnPress = codeReviewer?.props.onPress as (() => void) | undefined;
    await act(() => {
      codeReviewerOnPress?.();
    });

    await waitFor(() => toggleMutationFn.mock.calls.length === 1);
    expect(toggleMutationFn.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      platform: 'github',
      isEnabled: true,
    });
    expect(mutationOptionsSpy.mock.calls[0]?.[0]).toMatchObject({ networkMode: 'always' });
    await waitFor(() => queryFns.checklist.mock.calls.length >= 2);
    await waitFor(() => queryFns.summary.mock.calls.length > 0);
    await waitFor(() => texts(renderer).includes(i18n.t('organization.setup.completion.title')));
    expect(announced.success).toHaveBeenCalledWith(
      i18n.t('organization.setup.codeReviewerEnabled')
    );
    await waitFor(() =>
      invalidateSpy.mock.calls.some(
        ([options]) =>
          JSON.stringify((options as { queryKey?: unknown }).queryKey) ===
          JSON.stringify(['organizations', 'reviewAgent', 'getReviewConfig', 'org-1', 'github'])
      )
    );
    await waitFor(() =>
      invalidateSpy.mock.calls.some(
        ([options]) =>
          JSON.stringify((options as { queryKey?: unknown }).queryKey) ===
          JSON.stringify(['organizations.auditLogs.list', 'org-1'])
      )
    );
    unmount();
  });

  it('shows the completion summary and a hub link without payment links', async () => {
    queryFns.checklist.mockResolvedValue(COMPLETE_CHECKLIST);
    queryFns.summary.mockResolvedValue(SUMMARY);

    const { renderer, unmount } = await mount();
    await waitFor(
      () =>
        texts(renderer).includes(i18n.t('organization.setup.completion.title')) &&
        texts(renderer).includes(i18n.t('organization.setup.completion.hasCredits'))
    );

    expect(texts(renderer)).toEqual(
      expect.arrayContaining([
        i18n.t('organization.setup.completion.description', { completed: 3, total: 3 }),
        i18n.t('organization.setup.completion.hasCredits'),
      ])
    );
    const openHub = renderer.root
      .findAllByType('Button')
      .find(
        node =>
          node.props.accessibilityLabel === i18n.t('organization.setup.completion.openOrganization')
      );
    expect(openHub).toBeDefined();
    const openHubOnPress = openHub?.props.onPress as (() => void) | undefined;
    await act(() => {
      openHubOnPress?.();
    });
    expect(route.dismissTo).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    expect(texts(renderer).join(' ')).not.toMatch(/top.?up|checkout|payment|billing/i);
    unmount();
  });

  it('refetches the checklist and summary on route focus regain', async () => {
    queryFns.checklist.mockResolvedValue(COMPLETE_CHECKLIST);
    queryFns.summary.mockResolvedValue(SUMMARY);

    const { renderer, unmount } = await mount();
    await waitFor(
      () =>
        texts(renderer).includes(i18n.t('organization.setup.completion.title')) &&
        texts(renderer).includes(i18n.t('organization.setup.completion.hasCredits'))
    );
    expect(foregroundRefresh.mock.calls.at(-1)?.[0]).toEqual([
      [['organizations', 'getOnboardingChecklist']],
      [['organizations', 'getOnboardingSummary']],
    ]);
    queryFns.checklist.mockClear();
    queryFns.summary.mockClear();

    const options = foregroundRefresh.mock.calls.at(-1)?.[1] as
      | { onRefresh?: () => void }
      | undefined;
    await act(() => {
      options?.onRefresh?.();
    });
    await waitFor(
      () => queryFns.checklist.mock.calls.length > 0 && queryFns.summary.mock.calls.length > 0
    );
    unmount();
  });

  it('denies the setup screen to roles that cannot manage organization billing', async () => {
    boundary.role = 'member';
    queryFns.checklist.mockResolvedValue(NOT_STARTED_CHECKLIST);

    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('PermissionDenied')).toHaveLength(1);
    expect(queryFns.checklist).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    unmount();
  });

  it('surfaces a completion-summary failure and retries both reads', async () => {
    queryFns.checklist.mockResolvedValue(COMPLETE_CHECKLIST);
    queryFns.summary.mockRejectedValue(new Error('summary failed'));

    const { renderer, unmount } = await mount();
    await waitFor(() => texts(renderer).includes(i18n.t('common.somethingWentWrong')));
    expect(renderer.root.findAllByType('StateAction')).toHaveLength(1);

    queryFns.checklist.mockClear();
    queryFns.summary.mockClear();
    const retry = renderer.root.findAllByType('StateAction')[0];
    const retryOnPress = retry?.props.onPress as (() => void) | undefined;
    await act(() => {
      retryOnPress?.();
    });
    await waitFor(
      () => queryFns.checklist.mock.calls.length > 0 && queryFns.summary.mock.calls.length > 0
    );
    unmount();
  });

  it('does not announce success when the reviewer toggle resolves unsuccessful', async () => {
    queryFns.checklist.mockResolvedValue(IN_PROGRESS_CHECKLIST);
    toggleMutationFn.mockResolvedValue({ success: false });

    const { renderer, unmount } = await mount();
    await waitFor(() => renderer.root.findAllByType('RowFrame').length === 3);

    const codeReviewer = rowWithTestID(renderer, 'organization-setup-step-code-reviewer');
    const codeReviewerOnPress = codeReviewer?.props.onPress as (() => void) | undefined;
    await act(() => {
      codeReviewerOnPress?.();
    });

    await waitFor(() => toggleMutationFn.mock.calls.length === 1);
    await waitFor(() =>
      (announced.error as ReturnType<typeof vi.fn>).mock.calls.some(
        ([message]) => message === i18n.t('codeReviewer.updateFailed')
      )
    );
    expect(announced.success).not.toHaveBeenCalled();
    unmount();
  });

  it('uses billing-role copy without a billing step on mutation errors', async () => {
    queryFns.checklist.mockResolvedValue(IN_PROGRESS_CHECKLIST);
    const failure = new Error('failed');
    toggleMutationFn.mockRejectedValue(failure);

    const { renderer, unmount } = await mount();
    await waitFor(() => renderer.root.findAllByType('RowFrame').length === 3);

    const codeReviewer = rowWithTestID(renderer, 'organization-setup-step-code-reviewer');
    const codeReviewerOnPress = codeReviewer?.props.onPress as (() => void) | undefined;
    await act(() => {
      codeReviewerOnPress?.();
    });

    await waitFor(() => announced.error.mock.calls.length > 0);
    expect(organizationErrorMessage).toHaveBeenCalledWith(failure, true, 'absent');
    unmount();
  });

  it('renders the empty state when the checklist has no steps', async () => {
    queryFns.checklist.mockResolvedValue({
      steps: [],
      completedCount: 0,
      totalCount: 0,
      connectedPlatform: null,
    });

    const { renderer, unmount } = await mount();
    await waitFor(() => renderer.root.findAllByType('EmptyState').length === 1);

    const empty = renderer.root.findAllByType('EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('organization.setup.emptyTitle'));
    unmount();
  });
});
