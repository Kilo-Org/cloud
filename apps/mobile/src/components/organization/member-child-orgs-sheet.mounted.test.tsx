/* eslint-disable max-lines -- the sheet states and locked-role checks share one mounted harness. */
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { MemberChildOrgsSheet } from './member-child-orgs-sheet';

type FixtureMember = {
  id: string;
  status: 'active';
  name: string;
  email: string;
  role: string;
  dailyUsageLimitUsd?: number | null;
  childOrganizationMemberships?: { id: string; name: string; role: string }[];
};

type FixtureData = {
  members: FixtureMember[];
  childOrganizations: { id: string; name: string }[];
};

const boundary = vi.hoisted(
  (): {
    organizationId: string | null;
    role: string;
    org: { organizationId: string } | null;
    isResolving: boolean;
  } => ({
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1' },
    isResolving: false,
  })
);

const query = vi.hoisted(() => ({
  data: undefined as FixtureData | undefined,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
  enabledCalls: [] as (boolean | undefined)[],
}));

const mutations = vi.hoisted(() => ({
  setChildMemberships: {
    mutate: vi.fn(),
    isPending: false,
  },
}));

const popOnce = vi.hoisted(() => vi.fn());
const notification = vi.hoisted(() => vi.fn());

vi.mock('expo-haptics', () => ({
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/tab-screen', () => ({ SheetScrollView: 'ScrollView' }));
vi.mock('@/components/ui/icons', () => ({ Building2: 'Building2' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/haptics', () => ({ notificationHaptic: notification }));
vi.mock('@/lib/navigation/pop-once', () => ({ usePopOnce: () => popOnce }));
vi.mock('@/lib/navigation/sheet-header-top-inset', () => ({
  useFormSheetHeaderTopInset: () => 'never',
}));
vi.mock('@/lib/hooks/use-organization-mutations', () => ({
  useOrganizationMutations: () => mutations,
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isActiveOrgMember: (member: { status: string }) => member.status === 'active',
  isMoneyRole: canManageOrganizationBilling,
  useOrgBoundary: () => boundary,
  useOrgWithMembers: (_organizationId: string | null, enabled?: boolean) => {
    query.enabledCalls.push(enabled);
    return query;
  },
}));
vi.mock('@/lib/utils', () => ({
  firstNonEmpty: (...args: (string | null | undefined)[]) =>
    args.find(value => value != null && value !== '') ?? '',
}));

const LOCKED_ID = '00000000-0000-4000-8000-000000000011';
const MEMBER_CHILD_ID = '00000000-0000-4000-8000-000000000012';
const FREE_CHILD_ID = '00000000-0000-4000-8000-000000000013';

const CHILD_ORGANIZATIONS = [
  { id: LOCKED_ID, name: 'Northwind Lab' },
  { id: MEMBER_CHILD_ID, name: 'Contoso Field' },
  { id: FREE_CHILD_ID, name: 'Fabrikam Ops' },
];

const MEMBER: FixtureMember = {
  id: 'membership-1',
  status: 'active',
  name: 'Dana Member',
  email: 'dana@example.com',
  role: 'member',
  dailyUsageLimitUsd: null,
  childOrganizationMemberships: [
    { id: LOCKED_ID, name: 'Northwind Lab', role: 'admin' },
    { id: MEMBER_CHILD_ID, name: 'Contoso Field', role: 'member' },
  ],
};

const HAPPY_DATA: FixtureData = {
  members: [MEMBER],
  childOrganizations: CHILD_ORGANIZATIONS,
};

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.org = { organizationId: 'org-1' };
  boundary.isResolving = false;
  query.data = undefined;
  query.isPending = false;
  query.isError = false;
  query.isFetching = false;
  query.refetch.mockReset();
  query.enabledCalls.length = 0;
  mutations.setChildMemberships.mutate.mockReset();
  mutations.setChildMemberships.isPending = false;
  popOnce.mockReset();
  notification.mockReset();
});

function propsOf(instance: TestRenderer.ReactTestInstance): Record<string, unknown> {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props as Record<string, unknown>;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function nodesOf(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function headerOf(renderer: TestRenderer.ReactTestRenderer) {
  return propsOf(renderer.root.find(node => String(node.type) === 'SheetHeader'));
}

type RowProps = {
  title: string;
  subtitle?: string;
  value: boolean;
  disabled: boolean;
  onValueChange: (checked: boolean) => void;
  testID?: string;
};

function rowsOf(renderer: TestRenderer.ReactTestRenderer): RowProps[] {
  return nodesOf(renderer, 'PreferenceRow').map(node => propsOf(node)) as unknown as RowProps[];
}

function renderSheet(memberId = 'membership-1') {
  return renderWithProviders(createElement(MemberChildOrgsSheet, { memberId }));
}

describe('MemberChildOrgsSheet states', () => {
  it('shows the loading skeleton while the membership read is pending', async () => {
    query.isPending = true;
    const { renderer, unmount } = await renderSheet();

    expect(headerOf(renderer).variant).toBe('close');
    expect(nodesOf(renderer, 'RowSkeleton')).toHaveLength(3);
    expect(nodesOf(renderer, 'PreferenceRow')).toHaveLength(0);
    unmount();
  });

  it('renders the empty child-team state when the organization has no children', async () => {
    query.data = { members: [MEMBER], childOrganizations: [] };
    const { renderer, unmount } = await renderSheet();

    const empty = propsOf(renderer.root.find(node => String(node.type) === 'EmptyState'));
    expect(empty.title).toBe(i18n.t('organization.memberChildOrgs.emptyTitle'));
    expect(empty.description).toBe(i18n.t('organization.memberChildOrgs.emptyDescription'));
    expect(nodesOf(renderer, 'PreferenceRow')).toHaveLength(0);
    unmount();
  });

  it('renders the retryable error state and refetches on retry', async () => {
    query.isError = true;
    const { renderer, unmount } = await renderSheet();

    const error = propsOf(renderer.root.find(node => String(node.type) === 'QueryError'));
    expect(typeof error.onRetry).toBe('function');
    (error.onRetry as () => void)();
    expect(query.refetch).toHaveBeenCalledOnce();
    unmount();
  });

  it('denies a member role and allows a billing manager', async () => {
    boundary.role = 'member';
    query.data = HAPPY_DATA;
    const denied = await renderSheet();
    expect(nodesOf(denied.renderer, 'PermissionDenied')).toHaveLength(1);
    expect(nodesOf(denied.renderer, 'PreferenceRow')).toHaveLength(0);
    expect(query.enabledCalls).toEqual([false]);
    denied.unmount();

    boundary.role = 'billing_manager';
    query.enabledCalls.length = 0;
    const allowed = await renderSheet();
    expect(nodesOf(allowed.renderer, 'PreferenceRow')).toHaveLength(3);
    expect(query.enabledCalls).toEqual([true]);
    allowed.unmount();
  });

  it('denies a non-billing role even while a disabled membership query is pending', async () => {
    boundary.role = 'member';
    query.isPending = true;
    const { renderer, unmount } = await renderSheet();

    expect(query.enabledCalls).toEqual([false]);
    expect(nodesOf(renderer, 'PermissionDenied')).toHaveLength(1);
    expect(nodesOf(renderer, 'RowSkeleton')).toHaveLength(0);
    unmount();
  });

  it('keeps the context boundary outside a scroller when the org is unavailable', async () => {
    boundary.organizationId = null;
    boundary.org = null;
    const { renderer, unmount } = await renderSheet();

    expect(nodesOf(renderer, 'OrganizationBoundary')).toHaveLength(1);
    expect(nodesOf(renderer, 'ScrollView')).toHaveLength(0);
    unmount();
  });
});

describe('MemberChildOrgsSheet locked child roles', () => {
  it('renders every child team with its current selection', async () => {
    boundary.role = 'owner';
    query.data = HAPPY_DATA;
    const { renderer, unmount } = await renderSheet();

    const rows = rowsOf(renderer);
    expect(rows.map(row => row.title)).toEqual(['Northwind Lab', 'Contoso Field', 'Fabrikam Ops']);
    expect(rows.map(row => row.value)).toEqual([true, true, false]);
    expect(rows.map(row => row.disabled)).toEqual([true, false, false]);
    expect(rows[0]?.subtitle).toBe(
      i18n.t('organization.memberChildOrgs.roleInChildTeam', {
        role: i18n.t('organization.members.roles.admin'),
      })
    );
    expect(headerOf(renderer).doneDisabled).toBe(true);
    unmount();
  });

  it('refuses to toggle a locked non-member child role and keeps it in the payload', async () => {
    boundary.role = 'owner';
    query.data = HAPPY_DATA;
    const { renderer, unmount } = await renderSheet();

    const freeRow = rowsOf(renderer).find(
      row => row.testID === `member-child-org-${FREE_CHILD_ID}`
    );
    if (!freeRow) {
      throw new Error('missing free child row');
    }
    await act(() => {
      freeRow.onValueChange(true);
    });
    expect(headerOf(renderer).doneDisabled).toBe(false);

    const lockedRow = rowsOf(renderer).find(row => row.testID === `member-child-org-${LOCKED_ID}`);
    if (!lockedRow) {
      throw new Error('missing locked child row');
    }
    await act(() => {
      lockedRow.onValueChange(false);
    });
    expect(
      rowsOf(renderer).find(row => row.testID === `member-child-org-${LOCKED_ID}`)?.value
    ).toBe(true);

    const header = headerOf(renderer);
    await act(() => {
      (header.onDone as () => void)();
    });

    expect(mutations.setChildMemberships.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        memberId: 'membership-1',
        childOrganizationIds: [LOCKED_ID, MEMBER_CHILD_ID, FREE_CHILD_ID],
      },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
    const options = mutations.setChildMemberships.mutate.mock.calls[0]?.[1] as {
      onSuccess: () => void;
    };
    await act(() => {
      options.onSuccess();
    });
    expect(notification).toHaveBeenCalledWith('success');
    expect(popOnce).toHaveBeenCalledOnce();
    unmount();
  });

  it('marks the header busy and disables rows while saving', async () => {
    mutations.setChildMemberships.isPending = true;
    query.data = HAPPY_DATA;
    const { renderer, unmount } = await renderSheet();

    expect(headerOf(renderer).doneBusy).toBe(true);
    expect(rowsOf(renderer).every(row => row.disabled)).toBe(true);
    unmount();
  });
});
