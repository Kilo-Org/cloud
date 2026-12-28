/* eslint-disable max-lines -- one mounted suite covers the four checklist states, focus refetch,
   actions, and mutation wiring. */

import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ElementType } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { OrganizationSetupScreen } from './setup-checklist-screen';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const CHECKLIST_INCOMPLETE = {
  steps: [
    { key: 'source-control' as const, done: false },
    { key: 'code-reviewer' as const, done: false },
    { key: 'invite-team' as const, done: false },
  ],
  completedCount: 0,
  totalCount: 3,
  connectedPlatform: 'github' as const,
};

const CHECKLIST_COMPLETE = {
  steps: [
    { key: 'source-control' as const, done: true },
    { key: 'code-reviewer' as const, done: true },
    { key: 'invite-team' as const, done: true },
  ],
  completedCount: 3,
  totalCount: 3,
  connectedPlatform: 'github' as const,
};

const mocks = vi.hoisted(() => ({
  toggleMutate: vi.fn(),
  toggleOptions: vi.fn((options: Record<string, unknown>) => ({
    ...options,
    mutationKey: ['organizations.reviewAgent.toggleReviewAgent'],
    mutationFn: (input: unknown) => mocks.toggleMutate(input),
  })),
  push: vi.fn(),
  dismissTo: vi.fn(),
  toastError: vi.fn(),
}));

const queryState = vi.hoisted(() => ({
  loading: false,
  error: false,
  fetching: false,
  data: undefined as unknown,
  refetch: vi.fn(),
}));

const routeFocus = vi.hoisted(() => ({ focused: true }));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: mocks.push, dismissTo: mocks.dismissTo }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  CheckCircle2: 'CheckCircle2',
  GitBranch: 'GitBranch',
  RotateCcw: 'RotateCcw',
  Sparkles: 'Sparkles',
  UserPlus: 'UserPlus',
}));
vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    EmptyState: (props: Record<string, unknown>) => h('EmptyState', props, props.action as never),
    StateAction: (props: Record<string, unknown>) => h('StateAction', props),
  };
});
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1' },
    isResolving: false,
  }),
  useOrgOnboardingChecklist: () => ({
    isLoading: queryState.loading,
    isError: queryState.error,
    isFetching: queryState.fetching,
    data: queryState.data,
    refetch: queryState.refetch,
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      reviewAgent: {
        toggleReviewAgent: { mutationOptions: mocks.toggleOptions },
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#24784A' }),
}));
vi.mock('@/lib/navigation/route-focus', () => ({
  useRouteFocused: () => routeFocus.focused,
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
  parseTimestamp: (value: string) => new Date(value),
}));

function rows(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByType('RowFrame' as ElementType);
}

function texts(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Text' as ElementType)
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

function mountScreen() {
  return renderWithProviders(createElement(OrganizationSetupScreen));
}

beforeEach(() => {
  queryState.loading = false;
  queryState.error = false;
  queryState.fetching = false;
  queryState.data = undefined;
  queryState.refetch.mockReset();
  queryState.refetch.mockResolvedValue(undefined);
  routeFocus.focused = true;
  mocks.toggleMutate.mockReset();
  mocks.toggleMutate.mockResolvedValue({ success: true });
  mocks.push.mockReset();
  mocks.dismissTo.mockReset();
  mocks.toastError.mockReset();
});

describe('OrganizationSetupScreen', () => {
  it('renders the loading placeholders while the checklist loads', async () => {
    queryState.loading = true;
    const { renderer, unmount } = await mountScreen();

    expect(renderer.root.findByType('ScreenHeader' as ElementType).props.title).toBe(
      i18n.t('organization.setup.title')
    );
    expect(renderer.root.findAllByType('RowSkeleton' as ElementType)).toHaveLength(3);
    const cardSkeletons = renderer.root.findAllByType('Skeleton' as ElementType);
    expect(cardSkeletons).toHaveLength(5);
    for (const skeleton of cardSkeletons) {
      const classes = String(skeleton.props.className).split(' ');
      expect(classes).toContain('bg-muted-soft');
      expect(classes).not.toContain('bg-skeleton-fill');
    }
    expect(rows(renderer)).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState' as ElementType)).toHaveLength(0);
    expect(renderer.root.findAllByType('Button' as ElementType)).toHaveLength(0);
    unmount();
  });

  it('renders the error state with a working retry action', async () => {
    queryState.error = true;
    const { renderer, unmount } = await mountScreen();

    const empty = renderer.root.findByType('EmptyState' as ElementType);
    expect(empty.props.title).toBe(i18n.t('organization.setup.errorTitle'));
    const retry = renderer.root.findByType('StateAction' as ElementType);
    expect(retry.props.label).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(queryState.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('renders the incomplete checklist with its progress and actions', async () => {
    queryState.data = CHECKLIST_INCOMPLETE;
    const { renderer, unmount } = await mountScreen();

    const progress = renderer.root.find(node => node.props.accessibilityRole === 'progressbar');
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 3, now: 0 });
    expect(progress.props.accessibilityLabel).toBe(
      i18n.t('organization.setup.progressA11y', { completed: 0, total: 3 })
    );

    const stepRows = rows(renderer);
    expect(stepRows.map(row => row.props.testID)).toEqual([
      'organization-setup-source-control',
      'organization-setup-code-reviewer',
      'organization-setup-invite-team',
    ]);
    expect(stepRows.map(row => row.props.title)).toEqual([
      i18n.t('organization.setup.steps.sourceControl.title'),
      i18n.t('organization.setup.steps.codeReviewer.title'),
      i18n.t('organization.setup.steps.inviteTeam.title'),
    ]);

    const [sourceControl, codeReviewer, inviteTeam] = stepRows;
    expect(sourceControl?.props.trailing).toEqual({ kind: 'chevron' });
    const sourceControlOnPress = sourceControl?.props.onPress;
    expect(typeof sourceControlOnPress).toBe('function');
    act(() => {
      (sourceControlOnPress as () => void)();
    });
    expect(mocks.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/integrations?org=org-1');
    expect(codeReviewer?.props.trailing).toMatchObject({
      kind: 'action',
      label: i18n.t('organization.setup.enableCodeReviewerAction'),
    });
    expect(inviteTeam?.props.trailing).toMatchObject({
      kind: 'action',
      label: i18n.t('organization.setup.inviteTeamAction'),
    });
    const inviteTrailing = inviteTeam?.props.trailing as { onPress: () => void };
    act(() => {
      inviteTrailing.onPress();
    });
    expect(mocks.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/invite-member');
    unmount();
  });

  it('enables Code Reviewer through the organization mutation and refetches the checklist', async () => {
    queryState.data = CHECKLIST_INCOMPLETE;
    const { renderer, unmount } = await mountScreen();

    const codeReviewer = rows(renderer).find(
      row => row.props.testID === 'organization-setup-code-reviewer'
    );
    const trailing = codeReviewer?.props.trailing as { onPress: () => void };
    act(() => {
      trailing.onPress();
    });
    await waitFor(
      () => mocks.toggleMutate.mock.calls.length > 0 && queryState.refetch.mock.calls.length > 0
    );
    expect(mocks.toggleMutate).toHaveBeenCalledWith({
      organizationId: 'org-1',
      platform: 'github',
      isEnabled: true,
    });
    expect(queryState.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('shows a toast when enabling Code Reviewer fails', async () => {
    queryState.data = CHECKLIST_INCOMPLETE;
    mocks.toggleMutate.mockRejectedValue(new Error('toggle failed'));
    const { renderer, unmount } = await mountScreen();

    const codeReviewer = rows(renderer).find(
      row => row.props.testID === 'organization-setup-code-reviewer'
    );
    const trailing = codeReviewer?.props.trailing as { onPress: () => void };
    act(() => {
      trailing.onPress();
    });
    await waitFor(() => mocks.toastError.mock.calls.length > 0);
    expect(mocks.toastError).toHaveBeenCalledWith(
      i18n.t('organization.setup.enableCodeReviewerFailed')
    );
    unmount();
  });

  it('refetches the checklist when the route regains focus', async () => {
    queryState.data = CHECKLIST_INCOMPLETE;
    const { renderer, queryClient, unmount } = await mountScreen();
    const tree = () =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(OrganizationSetupScreen)
      );
    expect(queryState.refetch).not.toHaveBeenCalled();

    routeFocus.focused = false;
    act(() => {
      renderer.update(tree());
    });
    routeFocus.focused = true;
    act(() => {
      renderer.update(tree());
    });
    expect(queryState.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('renders the completed summary with a link back to the hub and no billing links', async () => {
    queryState.data = CHECKLIST_COMPLETE;
    const { renderer, unmount } = await mountScreen();

    const progress = renderer.root.find(node => node.props.accessibilityRole === 'progressbar');
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 3, now: 3 });
    expect(rows(renderer)).toHaveLength(3);
    for (const row of rows(renderer)) {
      expect((row.props.trailing as { kind: string }).kind).toBe('node');
    }
    expect(texts(renderer)).toContain(i18n.t('organization.setup.completedTitle'));
    expect(texts(renderer)).toContain(
      i18n.t('organization.setup.completedDescription', { completed: 3, total: 3 })
    );

    const button = renderer.root.findByType('Button' as ElementType);
    expect(button.props.accessibilityLabel).toBe(i18n.t('organization.setup.openOrganization'));
    act(() => {
      (button.props.onPress as () => void)();
    });
    expect(mocks.dismissTo).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    expect(texts(renderer).join(' ')).not.toMatch(/top.?up|billing|payment|checkout/i);
    unmount();
  });
});
