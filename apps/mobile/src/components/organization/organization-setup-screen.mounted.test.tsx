/* eslint-disable max-lines -- one mounted suite drives every setup screen state and its three step actions. */
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { OrganizationSetupScreen } from './organization-setup-screen';

type ChecklistData = {
  steps: { key: 'source-control' | 'code-reviewer' | 'invite-team'; done: boolean }[];
  completedCount: number;
  totalCount: number;
  connectedPlatform: 'github' | null;
};

type BoundaryState = {
  organizationId: string | null;
  role: string;
  org: { organizationId: string; organizationName: string } | null;
  isResolving: boolean;
};

type ChecklistQueryState = {
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  data: ChecklistData | null;
  refetch: ReturnType<typeof vi.fn>;
};

type ToggleState = {
  isPending: boolean;
  mutateAsync: ReturnType<typeof vi.fn>;
};

const setup = vi.hoisted(() => {
  const boundary: BoundaryState = {
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1', organizationName: 'Acme' },
    isResolving: false,
  };
  const checklist: ChecklistQueryState = {
    isPending: false,
    isError: false,
    isFetching: false,
    data: null,
    refetch: vi.fn(),
  };
  const toggle: ToggleState = {
    isPending: false,
    mutateAsync: vi.fn(),
  };
  const checklistHookCalls: unknown[][] = [];
  const toggleHookCalls: unknown[][] = [];
  const stack: { routes: { name: string }[]; index: number } = {
    routes: [{ name: 'index' }],
    index: 0,
  };
  return {
    boundary,
    checklist,
    checklistHookCalls,
    toggle,
    toggleHookCalls,
    stack,
    routerPush: vi.fn(),
    routerDismissTo: vi.fn(),
    routerReplace: vi.fn(),
    openHandoff: vi.fn(),
    foregroundRefresh: vi.fn(),
  };
});

vi.mock('expo-router', () => ({
  useRouter: () => ({
    dismissTo: (href: unknown) => {
      setup.routerDismissTo(href);
      const hub = setup.stack.routes.findLastIndex(route => route.name === 'index');
      if (hub === -1) {
        setup.stack.routes.splice(0, setup.stack.routes.length, { name: String(href) });
      } else {
        setup.stack.routes.splice(hub + 1);
      }
      setup.stack.index = setup.stack.routes.length - 1;
    },
    push: setup.routerPush,
  }),
  useNavigation: () => ({
    getState: () => ({ index: setup.stack.index, routes: setup.stack.routes }),
  }),
}));

vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: setup.routerReplace }),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role: string | undefined) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
  useOrgBoundary: () => setup.boundary,
  useOrgOnboardingChecklist: (organizationId: string | null, enabled = true) => {
    setup.checklistHookCalls.push([organizationId, enabled]);
    return setup.checklist;
  },
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (...args: unknown[]) => setup.foregroundRefresh(...args),
}));

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useToggleReviewer: (scope: string, platform: string) => {
    setup.toggleHookCalls.push([scope, platform]);
    return setup.toggle;
  },
}));

vi.mock('@/lib/app-shell-handoff', () => ({
  openAppShellHandoff: (...args: unknown[]) => setup.openHandoff(...args),
}));

vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedStyle: (factory: () => unknown) => factory(),
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));

vi.mock('react-native', () => ({ View: 'View' }));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/icons', () => ({
  Code: 'Code',
  GitBranch: 'GitBranch',
  ListTodo: 'ListTodo',
  Users: 'Users',
}));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function makeChecklist({
  sourceControl,
  codeReviewer,
  inviteTeam,
  connectedPlatform,
}: {
  sourceControl: boolean;
  codeReviewer: boolean;
  inviteTeam: boolean;
  connectedPlatform: 'github' | null;
}): ChecklistData {
  const steps: ChecklistData['steps'] = [
    { key: 'source-control', done: sourceControl },
    { key: 'code-reviewer', done: codeReviewer },
    { key: 'invite-team', done: inviteTeam },
  ];
  return {
    steps,
    completedCount: steps.filter(step => step.done).length,
    totalCount: steps.length,
    connectedPlatform,
  };
}

function mount() {
  return renderWithProviders(createElement(OrganizationSetupScreen));
}

type Handler = () => void;

function handlerOf(node: ReactTestInstance, name: 'onPress' | 'onRetry'): Handler | undefined {
  const handler: unknown = node.props[name];
  return typeof handler === 'function' ? (handler as Handler) : undefined;
}

function rowFor(renderer: ReactTestRenderer, title: string): ReactTestInstance {
  const row = renderer.root.findAllByType('RowFrame').find(node => node.props.title === title);
  if (row === undefined) {
    throw new Error(`missing row ${title}`);
  }
  return row;
}

type TrailingAction = {
  kind: 'action';
  label: string;
  disabled?: boolean;
  onPress?: Handler;
};

function actionFrom(row: ReactTestInstance): TrailingAction {
  const trailing = row.props.trailing as TrailingAction | undefined;
  if (trailing?.kind !== 'action' || trailing.onPress === undefined) {
    throw new Error('row has no action');
  }
  return trailing;
}

beforeEach(() => {
  setup.boundary.organizationId = 'org-1';
  setup.boundary.role = 'owner';
  setup.boundary.org = { organizationId: 'org-1', organizationName: 'Acme' };
  setup.boundary.isResolving = false;
  setup.checklist.isPending = false;
  setup.checklist.isError = false;
  setup.checklist.isFetching = false;
  setup.checklist.data = null;
  setup.checklist.refetch.mockReset();
  setup.checklist.refetch.mockResolvedValue({ data: null });
  setup.checklistHookCalls.length = 0;
  setup.toggle.isPending = false;
  setup.toggle.mutateAsync.mockReset();
  setup.toggle.mutateAsync.mockResolvedValue({ success: true });
  setup.toggleHookCalls.length = 0;
  setup.stack.routes.splice(0, setup.stack.routes.length, { name: 'index' }, { name: 'setup' });
  setup.stack.index = 1;
  setup.routerPush.mockReset();
  setup.routerDismissTo.mockReset();
  setup.routerReplace.mockReset();
  setup.openHandoff.mockReset();
  setup.openHandoff.mockResolvedValue(undefined);
  setup.foregroundRefresh.mockReset();
});

describe('OrganizationSetupScreen states', () => {
  it('denies a non-billing role without firing the checklist read', async () => {
    setup.boundary.role = 'member';
    setup.checklist.data = makeChecklist({
      sourceControl: false,
      codeReviewer: false,
      inviteTeam: false,
      connectedPlatform: null,
    });

    const { renderer, unmount } = await mount();

    const denied = renderer.root.findAllByType('PermissionDenied');
    expect(denied).toHaveLength(1);
    expect(denied[0]?.props.description).toBe(i18n.t('organization.setup.permissionDenied'));
    expect(setup.checklistHookCalls).toHaveLength(0);
    expect(setup.toggleHookCalls).toHaveLength(0);
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    unmount();
  });

  it('holds the checklist geometry with skeletons while loading', async () => {
    setup.checklist.isPending = true;

    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAllByType('QueryError')).toHaveLength(0);
    unmount();
  });

  it('offers the retry that asks the checklist again on error', async () => {
    setup.checklist.isError = true;
    setup.checklist.isFetching = true;

    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.title).toBe(i18n.t('organization.setup.loadErrorTitle'));
    expect(error?.props.isRetrying).toBe(true);
    await act(() => {
      handlerOf(error as ReactTestInstance, 'onRetry')?.();
    });
    expect(setup.checklist.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('shows the empty state when the checklist carries no steps', async () => {
    setup.checklist.data = {
      steps: [],
      completedCount: 0,
      totalCount: 3,
      connectedPlatform: null,
    };

    const { renderer, unmount } = await mount();

    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe(i18n.t('organization.setup.emptyTitle'));
    expect(empty?.props.description).toBe(i18n.t('organization.setup.emptyDescription'));
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    unmount();
  });

  it('renders the checklist in progress and refreshes on foreground return', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: false,
      codeReviewer: false,
      inviteTeam: false,
      connectedPlatform: null,
    });

    const { renderer, unmount } = await mount();

    expect(setup.toggleHookCalls).toContainEqual(['org-1', 'github']);
    expect(setup.foregroundRefresh).toHaveBeenCalledWith([
      [['organizations', 'getOnboardingChecklist']],
    ]);
    const progress = renderer.root.find(
      node => String(node.type) === 'View' && node.props.accessibilityRole === 'progressbar'
    );
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 3, now: 0 });
    expect(rowFor(renderer, i18n.t('organization.setup.sourceControlTitle'))).toBeDefined();
    expect(rowFor(renderer, i18n.t('common.codeReviewer'))).toBeDefined();
    expect(rowFor(renderer, i18n.t('organization.setup.inviteTeamTitle'))).toBeDefined();
    unmount();
  });
});

describe('OrganizationSetupScreen actions', () => {
  it('opens the GitHub app handoff for source control', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: false,
      codeReviewer: false,
      inviteTeam: false,
      connectedPlatform: null,
    });

    const { renderer, unmount } = await mount();

    const row = rowFor(renderer, i18n.t('organization.setup.sourceControlTitle'));
    const action = actionFrom(row);
    expect(action.label).toBe(i18n.t('common.connectGithub'));
    act(() => {
      action.onPress?.();
    });
    expect(setup.openHandoff).toHaveBeenCalledWith(
      { page: 'github-app', organizationId: 'org-1' },
      { label: i18n.t('common.github') }
    );
    unmount();
  });

  it('disables Code Reviewer until GitHub is connected and explains why', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: false,
      codeReviewer: false,
      inviteTeam: false,
      connectedPlatform: null,
    });

    const { renderer, unmount } = await mount();

    const row = rowFor(renderer, i18n.t('common.codeReviewer'));
    const action = actionFrom(row);
    expect(action.disabled).toBe(true);
    expect(action.label).toBe(i18n.t('organization.setup.turnOn'));
    expect(row.props.subtitle).toMatchObject({
      text: i18n.t('organization.setup.codeReviewerNeedsSourceControl'),
    });
    await act(async () => {
      action.onPress?.();
      await Promise.resolve();
    });
    expect(setup.toggle.mutateAsync).not.toHaveBeenCalled();
    expect(setup.checklist.refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('enables Code Reviewer once GitHub is connected and refreshes the checklist', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: true,
      codeReviewer: false,
      inviteTeam: false,
      connectedPlatform: 'github',
    });

    const { renderer, unmount } = await mount();

    const row = rowFor(renderer, i18n.t('common.codeReviewer'));
    const action = actionFrom(row);
    expect(action.disabled).toBe(false);
    await act(async () => {
      action.onPress?.();
      await Promise.resolve();
    });
    await waitFor(() => setup.checklist.refetch.mock.calls.length === 1);
    expect(setup.toggle.mutateAsync).toHaveBeenCalledWith({ isEnabled: true });
    unmount();
  });

  it('opens the existing invite-member sheet for the team step', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: false,
      codeReviewer: false,
      inviteTeam: false,
      connectedPlatform: null,
    });

    const { renderer, unmount } = await mount();

    const row = rowFor(renderer, i18n.t('organization.setup.inviteTeamTitle'));
    act(() => {
      handlerOf(row, 'onPress')?.();
    });
    expect(setup.routerPush).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/invite-member'
    );
    unmount();
  });

  it('completes with a hub action and no billing purchase link', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: true,
      codeReviewer: true,
      inviteTeam: true,
      connectedPlatform: 'github',
    });

    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    expect(renderer.root.findAllByType('ConfigureRow')).toHaveLength(0);
    expect(renderer.root.findAllByType('AddCreditsRow')).toHaveLength(0);
    const progress = renderer.root.find(
      node => String(node.type) === 'View' && node.props.accessibilityRole === 'progressbar'
    );
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 3, now: 3 });
    const buttons = renderer.root.findAllByType('Button');
    expect(buttons).toHaveLength(1);
    const label = buttons[0]?.props.accessibilityLabel as string | undefined;
    expect(label).toBe(i18n.t('organization.setup.backToOrganization'));
    const texts = renderer.root
      .findAllByType('Text')
      .map(node => node.props.children)
      .filter((child): child is string => typeof child === 'string');
    for (const text of [...texts, label ?? '']) {
      expect(text).not.toMatch(/add credits|top up|checkout|purchase|subscribe|billing/i);
    }
    await act(() => {
      handlerOf(buttons[0] as ReactTestInstance, 'onPress')?.();
    });
    expect(setup.routerDismissTo).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization');
    expect(setup.routerPush).not.toHaveBeenCalled();
    expect(setup.routerReplace).not.toHaveBeenCalled();
    unmount();
  });

  it('replaces with the hub when no hub route is beneath setup', async () => {
    setup.checklist.data = makeChecklist({
      sourceControl: true,
      codeReviewer: true,
      inviteTeam: true,
      connectedPlatform: 'github',
    });
    setup.stack.routes.splice(0, setup.stack.routes.length, { name: 'other' }, { name: 'setup' });
    setup.stack.index = 1;

    const { renderer, unmount } = await mount();

    const [button] = renderer.root.findAllByType('Button');
    await act(() => {
      handlerOf(button as ReactTestInstance, 'onPress')?.();
    });
    expect(setup.routerReplace).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization');
    expect(setup.routerDismissTo).not.toHaveBeenCalled();
    expect(setup.routerPush).not.toHaveBeenCalled();
    unmount();
  });
});
