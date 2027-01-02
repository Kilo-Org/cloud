/* eslint-disable max-lines -- one mounted contract suite for the setup checklist states, role gate, navigation, focus refresh and override sync */

import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { i18n } from '@/i18n';

import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { OrganizationSetupScreen } from './setup-screen';

const mocks = vi.hoisted(() => ({
  boundary: {
    organizationId: 'org-1' as string | null,
    role: 'owner' as string | null,
    org: { id: 'org-1' } as unknown,
    isResolving: false,
  },
  query: {
    data: undefined as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  useOrgOnboardingChecklist: vi.fn(),
  setOrganizationId: vi.fn(),
  routerPush: vi.fn(),
  routerDismissTo: vi.fn(),
  replace: vi.fn(),
  stack: {
    index: 1,
    routes: [{ name: 'index' }, { name: 'setup' }] as { name: string }[],
  },
  useRouteForegroundRefresh: vi.fn(),
  getCodeReviewerProfilePath: vi.fn((scope: string) => `/(app)/code-reviewer/${scope}`),
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({
    push: mocks.routerPush,
    back: () => undefined,
    dismissTo: mocks.routerDismissTo,
  }),
  useNavigation: () => ({ getState: () => mocks.stack }),
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (keys: unknown) => mocks.useRouteForegroundRefresh(keys),
}));

vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: mocks.replace }),
}));

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ setOrganizationId: mocks.setOrganizationId }),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => mocks.boundary,
  isMoneyRole: (role: string | null | undefined) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
}));

vi.mock('@/lib/hooks/use-org-billing-queries', () => ({
  useOrgOnboardingChecklist: (organizationId: string | null, enabled: boolean) => {
    mocks.useOrgOnboardingChecklist(organizationId, enabled);
    return mocks.query;
  },
}));

vi.mock('@/lib/profile-agent-navigation', () => ({
  getCodeReviewerProfilePath: mocks.getCodeReviewerProfilePath,
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    EmptyState: (props: Record<string, unknown>) => h('EmptyState', props, props.action as never),
    StateAction: 'StateAction',
  };
});
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
}));
vi.mock('@/components/ui/icons', () => ({
  BookOpenCheck: 'BookOpenCheck',
  Bot: 'Bot',
  GitBranch: 'GitBranch',
  UserPlus: 'UserPlus',
}));
vi.mock('react-native', () => ({ View: 'View' }));

const t = i18n.t.bind(i18n);

function happyChecklist(complete = false) {
  return {
    steps: [
      { key: 'source-control', done: true },
      { key: 'code-reviewer', done: complete },
      { key: 'invite-team', done: complete },
    ],
    completedCount: complete ? 3 : 1,
    totalCount: 3,
    connectedPlatform: complete ? 'github' : null,
  };
}

function mount(organizationIdOverride?: string) {
  return renderWithProviders(
    organizationIdOverride === undefined
      ? createElement(OrganizationSetupScreen, {})
      : createElement(OrganizationSetupScreen, { organizationIdOverride })
  );
}

function nodes(renderer: ReactTestRenderer, type: string): ReactTestInstance[] {
  return renderer.root.findAll(node => node.type === type);
}

function one(renderer: ReactTestRenderer, type: string): ReactTestInstance {
  return renderer.root.find(node => node.type === type);
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Missing item at index ${index}`);
  }
  return item;
}

function texts(renderer: ReactTestRenderer): string[] {
  return nodes(renderer, 'Text').map(node => {
    const children = node.props.children;
    if (typeof children === 'string') {
      return children;
    }
    return Array.isArray(children) ? children.join('') : '';
  });
}

async function press(node: ReactTestInstance) {
  await act(() => {
    (node.props.onPress as () => void)();
  });
}

beforeEach(() => {
  mocks.boundary.organizationId = 'org-1';
  mocks.boundary.role = 'owner';
  mocks.boundary.org = { id: 'org-1' };
  mocks.boundary.isResolving = false;
  mocks.query.data = undefined;
  mocks.query.isPending = false;
  mocks.query.isError = false;
  mocks.query.isFetching = false;
  mocks.query.refetch.mockReset();
  mocks.useOrgOnboardingChecklist.mockClear();
  mocks.setOrganizationId.mockClear();
  mocks.routerPush.mockClear();
  mocks.routerDismissTo.mockClear();
  mocks.replace.mockClear();
  mocks.stack.index = 1;
  mocks.stack.routes = [{ name: 'index' }, { name: 'setup' }];
  mocks.useRouteForegroundRefresh.mockClear();
  mocks.getCodeReviewerProfilePath.mockClear();
});

describe('OrganizationSetupScreen', () => {
  it('leaves an unresolved organization on the boundary', async () => {
    mocks.boundary.organizationId = null;
    mocks.boundary.org = null;
    mocks.boundary.isResolving = true;
    const { renderer, unmount } = await mount();

    const boundary = one(renderer, 'OrganizationBoundary');
    expect(boundary.props.title).toBe(t('organization.setup.title'));
    expect(boundary.props.backFallback).toBe(ORGANIZATION_HUB_PATH);
    expect(mocks.useOrgOnboardingChecklist).toHaveBeenCalledWith(null, false);
    unmount();
  });

  it('gates non-billing roles before the query and shows the permission state', async () => {
    mocks.boundary.role = 'member';
    mocks.query.isPending = true;
    const { renderer, unmount } = await mount();

    expect(mocks.useOrgOnboardingChecklist).toHaveBeenCalledWith('org-1', false);
    expect(mocks.query.refetch).not.toHaveBeenCalled();
    const header = one(renderer, 'ScreenHeader');
    expect(header.props.title).toBe(t('organization.setup.title'));
    const denied = one(renderer, 'PermissionDenied');
    expect(denied.props.description).toBe(t('organization.setup.permissionDenied'));
    expect(denied.props.showBack).toBe(false);
    expect(nodes(renderer, 'RowFrame')).toHaveLength(0);
    unmount();
  });

  it('reserves a card and three rows while the checklist loads', async () => {
    mocks.query.isPending = true;
    const { renderer, unmount } = await mount();

    expect(nodes(renderer, 'Card')).toHaveLength(1);
    expect(nodes(renderer, 'Skeleton')).toHaveLength(2);
    expect(nodes(renderer, 'RowSkeleton')).toHaveLength(3);
    expect(nodes(renderer, 'QueryError')).toHaveLength(0);
    unmount();
  });

  it('offers a retry when the checklist read fails', async () => {
    mocks.query.isError = true;
    mocks.query.isFetching = true;
    const { renderer, unmount } = await mount();

    const error = one(renderer, 'QueryError');
    expect(error.props.title).toBe(t('organization.setup.loadErrorTitle'));
    expect(error.props.isRetrying).toBe(true);
    mocks.query.refetch.mockClear();
    await act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(mocks.query.refetch).toHaveBeenCalledOnce();
    unmount();
  });

  it('shows an empty state when the checklist has no steps', async () => {
    mocks.query.data = {
      steps: [],
      completedCount: 0,
      totalCount: 3,
      connectedPlatform: null,
    };
    const { renderer, unmount } = await mount();

    const empty = one(renderer, 'EmptyState');
    expect(empty.props.title).toBe(t('organization.setup.emptyTitle'));
    const action = one(renderer, 'StateAction');
    expect(action.props.label).toBe(t('organization.setup.exit'));
    await press(action);
    expect(mocks.routerDismissTo).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    expect(mocks.replace).not.toHaveBeenCalled();
    unmount();
  });

  it('replaces with the hub when no hub is beneath the setup screen', async () => {
    mocks.stack.index = 0;
    mocks.stack.routes = [{ name: 'setup' }];
    mocks.query.data = {
      steps: [],
      completedCount: 0,
      totalCount: 3,
      connectedPlatform: null,
    };
    const { renderer, unmount } = await mount();

    await press(one(renderer, 'StateAction'));
    expect(mocks.replace).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    expect(mocks.routerDismissTo).not.toHaveBeenCalled();
    unmount();
  });

  it('renders the progress summary and routes each step to its native screen', async () => {
    mocks.query.data = happyChecklist();
    const { renderer, unmount } = await mount();

    expect(mocks.useOrgOnboardingChecklist).toHaveBeenCalledWith('org-1', true);
    expect(mocks.query.refetch).not.toHaveBeenCalled();
    expect(mocks.useRouteForegroundRefresh).toHaveBeenCalledWith([
      [['organizations', 'getOnboardingChecklist']],
    ]);
    expect(texts(renderer)).toContain(t('organization.setup.progress', { completed: 1, total: 3 }));
    const rows = nodes(renderer, 'RowFrame');
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.props.title)).toEqual([
      t('organization.setup.step.sourceControl'),
      t('organization.setup.step.codeReviewer'),
      t('organization.setup.step.inviteTeam'),
    ]);

    await press(at(rows, 0));
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      '/(app)/(tabs)/(3_profile)/integrations?org=org-1'
    );

    await press(at(rows, 1));
    expect(mocks.getCodeReviewerProfilePath).toHaveBeenCalledWith('org-1');
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/(app)/code-reviewer/org-1');

    await press(at(rows, 2));
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/invite-member'
    );
    unmount();
  });

  it('shows the completion state and exits to the organization hub', async () => {
    mocks.query.data = happyChecklist(true);
    const { renderer, unmount } = await mount();

    expect(texts(renderer)).toContain(t('organization.setup.completeTitle'));
    expect(texts(renderer)).toContain(t('organization.setup.completeDescription'));
    const action = one(renderer, 'StateAction');
    expect(action.props.label).toBe(t('organization.setup.exit'));
    await press(action);
    expect(mocks.routerDismissTo).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    expect(mocks.replace).not.toHaveBeenCalled();
    unmount();
  });

  it('syncs an explicit organization override once membership is confirmed', async () => {
    mocks.boundary.organizationId = 'org-override';
    mocks.boundary.org = { id: 'org-override' };
    const { unmount } = await mount('org-override');

    expect(mocks.setOrganizationId).toHaveBeenCalledTimes(1);
    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-override');
    unmount();
  });

  it('does not sync an override before membership confirms', async () => {
    mocks.boundary.organizationId = 'org-override';
    mocks.boundary.org = null;
    const { unmount } = await mount('org-override');

    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    unmount();
  });
});
