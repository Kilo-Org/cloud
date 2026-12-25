/* eslint-disable max-lines -- the empty-state, section-label, and invite-control suites share one native + FlashList mock harness */
// Screen-level empty-state precedence regression: when the member query errors
// with no data, both member arrays are empty, so the list's empty component
// must render the QueryError — not "No members yet". The item builder and the
// error selector are unit-tested separately; this proves the loading → error →
// empty precedence in the screen JSX itself.

import {
  type ComponentType,
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { compiledDimensions } from '@/test/native-dimensions';

import '@/i18n';
import { OrganizationMembersScreen } from './members-screen';

const withMembersQuery = vi.hoisted(() => ({
  data: undefined as unknown,
  isLoading: false,
  isPending: false,
  isPaused: false,
  isFetching: false,
  isError: false,
  error: null as unknown,
  refetch: vi.fn(),
}));

// The identity read's state; the self-row gates need a resolved acting id, so
// the tests drive the settled-with-no-id shape through it.
const currentIdentity = vi.hoisted(() => ({
  userId: 'user-1' as string | undefined,
  isLoading: false,
}));

const routerPush = vi.hoisted(() => vi.fn());
const memberRowProps = vi.hoisted(() => [] as Record<string, unknown>[]);
const invitedRowProps = vi.hoisted(() => [] as Record<string, unknown>[]);
const inviteHooks = vi.hoisted(() => {
  const resendMutate = vi.fn();
  const deleteMutate = vi.fn();
  const useResendInvite = vi.fn((..._args: unknown[]) => ({ mutate: resendMutate }));
  const useOrganizationMutations = vi.fn((..._args: unknown[]) => ({
    deleteInvite: { mutate: deleteMutate },
  }));
  return { resendMutate, deleteMutate, useResendInvite, useOrganizationMutations };
});

/** The smallest box the control-size audit accepts on a control's own node. */
const MIN_BOX_DP = 28;
/** DESIGN.md: the target every control must reach, in points. */
const MIN_REACH_DP = 44;
/** One Tailwind spacing unit, in dp. */
const SPACING_UNIT_DP = 4;

/** Read a Tailwind `h-*`/`w-*` class as dp (`h-[32px]` or `h-8`). */
function sideFromClass(className: unknown, axis: 'h' | 'w'): number {
  const source = typeof className === 'string' ? className : '';
  const arbitrary = new RegExp(String.raw`(?:^|\s)${axis}-\[(\d+(?:\.\d+)?)px\]`).exec(source);
  if (arbitrary?.[1]) {
    return Number(arbitrary[1]);
  }
  const scaled = new RegExp(String.raw`(?:^|\s)${axis}-(\d+(?:\.\d+)?)(?!\S)`).exec(source);
  if (scaled?.[1]) {
    return Number(scaled[1]) * SPACING_UNIT_DP;
  }
  throw new Error(`no ${axis} size in class: ${source}`);
}

/** The reach added per side by `hitSlop`, whatever shape it takes. */
function hitSlopPerSide(hitSlop: unknown): number {
  if (typeof hitSlop === 'number') {
    return hitSlop;
  }
  if (hitSlop != null && typeof hitSlop === 'object') {
    const sides = hitSlop as Record<string, number | undefined>;
    return Math.min(sides.top ?? 0, sides.bottom ?? 0, sides.left ?? 0, sides.right ?? 0);
  }
  return 0;
}

function findInviteControl(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node => typeof node.type === 'string' && node.props.accessibilityLabel === 'Invite member'
  );
}

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: () => true,
  isActiveOrgMember: (member: { status: string }) => member.status === 'active',
  isInvitedOrgMember: (member: { status: string }) => member.status === 'invited',
  useOrgBoundary: () => ({
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1', role: 'owner' },
    isResolving: false,
  }),
  useOrgWithMembers: () => withMembersQuery,
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data?: unknown[];
    ListEmptyComponent?: ComponentType | ReactElement | null;
    renderItem?: (info: { item: unknown; index: number }) => ReactElement;
  }) => {
    const data = props.data ?? [];
    const Empty = props.ListEmptyComponent;
    if (data.length > 0) {
      return createElement(
        'FlashList',
        null,
        data.map((item, index) =>
          createElement(Fragment, { key: index }, props.renderItem?.({ item, index }))
        )
      );
    }
    return createElement(
      'FlashList',
      null,
      typeof Empty === 'function' ? createElement(Empty) : Empty
    );
  },
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
}));

vi.mock('@/components/ui/icons', () => ({
  UserPlus: 'UserPlus',
  Users: 'Users',
}));

vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: (props: { title: string; placement?: string; action?: ReactNode }) =>
    createElement('EmptyState', props, `EMPTY_STATE:${props.title}`, props.action),
}));

vi.mock('@/components/organization/invited-member-row', () => ({
  InvitedMemberRow: (props: Record<string, unknown>) => {
    invitedRowProps.push(props);
    return null;
  },
}));

vi.mock('@/lib/hooks/use-organization-mutations', () => ({
  useOrganizationMutations: (...args: unknown[]) => inviteHooks.useOrganizationMutations(...args),
}));

vi.mock('@/components/organization/invited-member-row-state', () => ({
  useResendInvite: (...args: unknown[]) => inviteHooks.useResendInvite(...args),
}));

vi.mock('@/components/organization/member-row', () => ({
  MemberRow: (props: Record<string, unknown>) => {
    memberRowProps.push(props);
    return null;
  },
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: () => null,
}));

vi.mock('@/components/query-error', () => ({
  QueryError: () => 'QUERY_ERROR',
}));

vi.mock('@/components/screen-header', () => ({
  // Render headerRight so the invite control under test stays in the tree.
  ScreenHeader: (props: { headerRight?: ReactNode }) =>
    createElement('ScreenHeader', null, props.headerRight),
}));

vi.mock('@/components/ui/button', () => ({
  Button: 'Button',
}));

vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: 'Skeleton',
}));

vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
}));

vi.mock('@/components/tab-screen', () => ({
  useTabBarBottomPadding: () => 0,
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => currentIdentity,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000' }),
}));

vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  firstNonEmpty: (...args: (string | null | undefined)[]) =>
    args.find(value => value != null && value !== '') ?? '',
  parseTimestamp: (value: string) => new Date(value),
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

async function renderScreen(): Promise<string[]> {
  const { renderer } = await renderWithProviders(createElement(OrganizationMembersScreen));
  return collectText(renderer.toJSON());
}

/** Every mount a test forgot to unmount, released in reverse order. */
const mountedRenderers: { unmount: () => void }[] = [];
function trackMount(mount: { unmount: () => void }): void {
  mountedRenderers.push(mount);
}
afterEach(() => {
  unmountAll();
});
function unmountAll(): void {
  while (mountedRenderers.length > 0) {
    mountedRenderers.pop()?.unmount();
  }
}

beforeEach(() => {
  withMembersQuery.data = undefined;
  withMembersQuery.isLoading = false;
  withMembersQuery.isPending = false;
  withMembersQuery.isPaused = false;
  withMembersQuery.isFetching = false;
  withMembersQuery.isError = false;
  withMembersQuery.error = null;
  withMembersQuery.refetch.mockClear();
  currentIdentity.userId = 'user-1';
  currentIdentity.isLoading = false;
  routerPush.mockClear();
  memberRowProps.length = 0;
  invitedRowProps.length = 0;
  inviteHooks.resendMutate.mockClear();
  inviteHooks.deleteMutate.mockClear();
  inviteHooks.useResendInvite.mockClear();
  inviteHooks.useOrganizationMutations.mockClear();
});

describe('OrganizationMembersScreen invite mutations', () => {
  const invitedMembers = [
    {
      status: 'invited',
      inviteId: 'invite-1',
      email: 'one@example.com',
      role: 'member',
      inviteDate: '2026-12-01T10:00:00.000Z',
    },
    {
      status: 'invited',
      inviteId: 'invite-2',
      email: 'two@example.com',
      role: 'member',
      inviteDate: '2026-12-02T10:00:00.000Z',
    },
    {
      status: 'invited',
      inviteId: 'invite-3',
      email: 'three@example.com',
      role: 'member',
      inviteDate: '2026-12-03T10:00:00.000Z',
    },
  ];

  it('shares one mutation subscription across all invited rows and delegates row actions', async () => {
    withMembersQuery.data = { settings: {}, members: invitedMembers };
    const { unmount } = await renderWithProviders(createElement(OrganizationMembersScreen));

    expect(inviteHooks.useOrganizationMutations).toHaveBeenCalledTimes(1);
    expect(inviteHooks.useResendInvite).toHaveBeenCalledTimes(1);
    expect(invitedRowProps).toHaveLength(invitedMembers.length);

    for (const [index, props] of invitedRowProps.entries()) {
      expect(typeof props.onResendInvite).toBe('function');
      expect(typeof props.onRevokeInvite).toBe('function');
      act(() => {
        (props.onResendInvite as (inviteId: string) => void)(`invite-${index + 1}`);
        (props.onRevokeInvite as (inviteId: string) => void)(`invite-${index + 1}`);
      });
    }

    for (let index = 1; index <= invitedMembers.length; index += 1) {
      expect(inviteHooks.resendMutate).toHaveBeenCalledWith({ inviteId: `invite-${index}` });
      expect(inviteHooks.deleteMutate).toHaveBeenCalledWith({ inviteId: `invite-${index}` });
    }
    unmount();
  });
});

describe('OrganizationMembersScreen empty-state precedence', () => {
  it('renders QueryError, not "No members yet", when an error leaves both member arrays empty', async () => {
    withMembersQuery.isError = true;
    withMembersQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

    const texts = await renderScreen();

    expect(texts).toContain('QUERY_ERROR');
    expect(texts).not.toContain('No members yet');
  });

  it('renders "No members yet" outside the list when both member arrays are empty', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );
    const texts = collectText(renderer.toJSON());

    expect(texts).not.toContain('QUERY_ERROR');
    expect(texts).toContain('EMPTY_STATE:No members yet');
    expect(renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
    unmount();
  });

  it('keeps the empty member notice inline above cached invitations after a refetch failure', async () => {
    withMembersQuery.isError = true;
    withMembersQuery.data = {
      settings: {},
      members: [{ status: 'invited', inviteId: 'invite-1', inviteDate: null }],
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );
    const list = renderer.root.find(node => String(node.type) === 'FlashList');
    expect(list.find(node => String(node.type) === 'EmptyState').props).toMatchObject({
      placement: 'top',
    });
    expect(collectText(renderer.toJSON())).not.toContain('QUERY_ERROR');
    unmount();
  });

  it('keeps the loading skeleton ahead of error and empty states', async () => {
    // A fetch-in-flight read is pending: the mock replays the hook's shape,
    // where isLoading implies isPending.
    withMembersQuery.isLoading = true;
    withMembersQuery.isPending = true;
    withMembersQuery.isError = true;
    const texts = await renderScreen();
    expect(texts).not.toContain('QUERY_ERROR');
    expect(texts).not.toContain('EMPTY_STATE:No members yet');
  });

  it('keeps a skeleton over a read with neither data nor an answer yet', async () => {
    // Pending with no fetch in flight and no error: the screen renders no
    // settled body — the list skeleton holds until the read answers.
    withMembersQuery.isPending = true;
    withMembersQuery.isLoading = false;
    withMembersQuery.data = undefined;
    const texts = await renderScreen();
    expect(texts).not.toContain('QUERY_ERROR');
    expect(texts).not.toContain('EMPTY_STATE:No members yet');
  });
});

describe('OrganizationMembersScreen section labels', () => {
  // The ScreenHeader mock renders only headerRight, so a "Members" text node
  // in this tree comes from the list's section eyebrow, never the screen title.
  const activeMember = { status: 'active', id: 'member-1', name: 'Ada', email: 'ada@example.com' };
  const invitedMember = { status: 'invited', inviteId: 'invite-1', inviteDate: null };

  it('starts the member card under the header when active members are the only group', async () => {
    withMembersQuery.data = { settings: {}, members: [activeMember] };
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );

    const texts = collectText(renderer.toJSON());
    expect(texts).not.toContain('Members');
    expect(texts).not.toContain('Pending invitations');

    const cards = renderer.root.findAll(
      node =>
        typeof node.props.className === 'string' && node.props.className.includes('bg-secondary')
    );
    expect(cards).toHaveLength(1);
    const card = cards[0];
    if (!card) {
      throw new Error('member card not found');
    }
    unmount();
  });

  it('keeps both labels when pending invitations follow the members', async () => {
    withMembersQuery.data = { settings: {}, members: [activeMember, invitedMember] };
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );

    const texts = collectText(renderer.toJSON());
    expect(texts).toContain('Members');
    expect(texts).toContain('Pending invitations');
    unmount();
  });
});

describe('OrganizationMembersScreen invite header control', () => {
  it('renders the invite control with at least a 28dp box and a 44pt reach', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );

    const controls = findInviteControl(renderer.root);
    expect(controls).toHaveLength(1);
    const control = controls[0];
    if (!control) {
      throw new Error('invite control not found');
    }

    const height = sideFromClass(control.props.className, 'h');
    const width = sideFromClass(control.props.className, 'w');
    expect(height).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(width).toBeGreaterThanOrEqual(MIN_BOX_DP);

    const slop = hitSlopPerSide(control.props.hitSlop);
    expect(height + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);
    expect(width + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);

    expect(control.props.accessibilityRole).toBe('button');
    unmount();
  });

  it('compiles the invite control box to at least 28dp with a 44pt reach', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );

    const control = findInviteControl(renderer.root)[0];
    if (!control) {
      throw new Error('invite control not found');
    }

    const declarations = (await compiledDimensions(control.props.className as string)) as {
      height?: number;
      width?: number;
    }[];
    const box = Object.assign({}, ...declarations) as { height: number; width: number };
    const slop = hitSlopPerSide(control.props.hitSlop);

    expect(box.height).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(box.width).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(box.height + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);
    expect(box.width + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);
    unmount();
  });

  it('pushes the invite route when the control is pressed', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );

    const control = findInviteControl(renderer.root)[0];
    if (!control) {
      throw new Error('invite control not found');
    }
    act(() => {
      (control.props.onPress as () => void)();
    });

    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/invite-member');
    unmount();
  });

  it('keeps the invite control in place while skeletons swap to rows', async () => {
    withMembersQuery.isLoading = true;
    const loading = await renderWithProviders(createElement(OrganizationMembersScreen));
    const loadingControl = findInviteControl(loading.renderer.root)[0];
    if (!loadingControl) {
      throw new Error('invite control not found while loading');
    }
    const loadingClassName = loadingControl.props.className;
    loading.unmount();

    withMembersQuery.isLoading = false;
    withMembersQuery.data = {
      settings: {},
      members: [{ status: 'active', id: 'member-1', name: 'Ada', email: 'ada@example.com' }],
    };
    const loaded = await renderWithProviders(createElement(OrganizationMembersScreen));
    const loadedControl = findInviteControl(loaded.renderer.root)[0];
    if (!loadedControl) {
      throw new Error('invite control not found after loading');
    }

    expect(loadedControl.props.className).toBe(loadingClassName);
    loaded.unmount();
  });
});

describe('OrganizationMembersScreen removal refusals', () => {
  // The optimistic removal unmounts the row while its request runs, so the
  // screen owns the failure and hands it back on the row's remount. The
  // MemberRow mock records its props, so the channel under test is the last
  // render's props.
  const activeMember = { status: 'active', id: 'member-9', name: 'Ada', email: 'ada@example.com' };

  function lastRowProps(): Record<string, unknown> {
    const props = memberRowProps.at(-1);
    if (!props) {
      throw new Error('member row never rendered');
    }
    return props;
  }

  function removalStart(): (memberId: string) => {
    fail: (failure: { kind: string; message: string }) => boolean;
  } | null {
    const start = lastRowProps().onRemovalStarted;
    if (typeof start !== 'function') {
      throw new TypeError('removal channel missing');
    }
    return start as never;
  }

  it('hands the channel to every row and reports no failure while healthy', async () => {
    withMembersQuery.data = { settings: {}, members: [activeMember] };
    const { unmount } = await renderWithProviders(createElement(OrganizationMembersScreen));

    const props = lastRowProps();
    expect(typeof props.onRemovalStarted).toBe('function');
    expect(props.removalFailure).toBeNull();
    unmount();
  });

  it('publishes a refused removal to the row that owns the member', async () => {
    withMembersQuery.data = { settings: {}, members: [activeMember] };
    const { unmount } = await renderWithProviders(createElement(OrganizationMembersScreen));
    const start = removalStart();
    const attempt = start('member-9');
    if (!attempt) {
      throw new Error('attempt not admitted');
    }
    act(() => {
      attempt.fail({ kind: 'removal-refused', message: 'Organization trial has expired.' });
    });

    expect(lastRowProps().removalFailure).toEqual({
      kind: 'removal-refused',
      message: 'Organization trial has expired.',
    });
    unmount();
  });

  it('admits one attempt per member until it settles', async () => {
    withMembersQuery.data = { settings: {}, members: [activeMember] };
    const { unmount } = await renderWithProviders(createElement(OrganizationMembersScreen));
    const start = removalStart();

    expect(start('member-9')).not.toBeNull();
    expect(start('member-9')).toBeNull();
    unmount();
  });

  it('retires the refusal when the next attempt for the member begins', async () => {
    withMembersQuery.data = { settings: {}, members: [activeMember] };
    const { unmount } = await renderWithProviders(createElement(OrganizationMembersScreen));
    const start = removalStart();
    const first = start('member-9');
    if (!first) {
      throw new Error('first attempt not admitted');
    }
    act(() => {
      first.fail({ kind: 'removal-refused', message: 'Organization trial has expired.' });
    });
    act(() => {
      start('member-9');
    });

    expect(lastRowProps().removalFailure).toBeNull();
    unmount();
  });
});

describe('OrganizationMembersScreen self-row identity gate', () => {
  const ownMember = { status: 'active', id: 'user-1', name: 'Owner', email: 'owner@example.com' };
  const otherMember = { status: 'active', id: 'member-9', name: 'Ada', email: 'ada@example.com' };

  function rowPropsFor(memberId: string): Record<string, unknown> {
    const props = memberRowProps.findLast(row => (row.member as { id: string }).id === memberId);
    if (!props) {
      throw new Error(`member row for ${memberId} never rendered`);
    }
    return props;
  }

  it('keeps the caller row read-only while the identity has no id', async () => {
    withMembersQuery.data = { settings: {}, members: [ownMember, otherMember] };
    currentIdentity.userId = undefined;

    trackMount(await renderWithProviders(createElement(OrganizationMembersScreen)));

    expect(rowPropsFor('user-1').canManage).toBe(false);
    expect(rowPropsFor('user-1').canManageLimit).toBe(false);
    unmountAll();
  });

  it('gates the roster rows while the identity has no id', async () => {
    withMembersQuery.data = { settings: {}, members: [ownMember, otherMember] };
    currentIdentity.userId = undefined;

    trackMount(await renderWithProviders(createElement(OrganizationMembersScreen)));

    expect(rowPropsFor('member-9').canManage).toBe(false);
    expect(rowPropsFor('member-9').canManageLimit).toBe(false);
    expect(rowPropsFor('user-1').canManage).toBe(false);
    unmountAll();
  });

  it('resolves the gates after the identity matches the acting account', async () => {
    withMembersQuery.data = { settings: {}, members: [ownMember, otherMember] };
    currentIdentity.userId = 'user-1';

    trackMount(await renderWithProviders(createElement(OrganizationMembersScreen)));

    // The caller's own row stays read-only on a resolved identity (the server
    // owns self-management); the other member's row becomes manageable.
    expect(rowPropsFor('user-1').canManage).toBe(false);
    expect(rowPropsFor('user-1').canManageLimit).toBe(false);
    expect(rowPropsFor('member-9').canManage).toBe(true);
    unmountAll();
  });
});

describe('OrganizationMembersScreen pending membership read', () => {
  it('renders no settled state while the read is pending and unfetched', async () => {
    withMembersQuery.isPending = true;
    withMembersQuery.isLoading = false;
    withMembersQuery.data = undefined;

    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationMembersScreen)
    );
    const texts = collectText(renderer.toJSON());

    expect(texts).not.toContain('EMPTY_STATE:No members yet');
    expect(texts).not.toContain('QUERY_ERROR');
    expect(renderer.root.findAll(node => String(node.type) === 'Skeleton').length).toBeGreaterThan(
      0
    );
    unmount();
  });
});
