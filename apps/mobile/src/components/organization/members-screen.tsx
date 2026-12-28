import {
  canManageOrganization,
  canManageOrganizationOwners,
} from '@kilocode/app-shared/organizations';
import { FlashList } from '@shopify/flash-list';
import { type Href, useRouter } from 'expo-router';
import { UserPlus, Users } from '@/components/ui/icons';
import { type ReactNode, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { InvitedMemberRow } from '@/components/organization/invited-member-row';
import { MemberRow } from '@/components/organization/member-row';
import {
  type MemberRemovalStore,
  useMemberRemovalFeedback,
} from '@/components/organization/member-removal-feedback';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeader } from '@/components/ui/section-header';
import { useTabBarBottomPadding } from '@/components/tab-screen';
import { i18n } from '@/i18n';
import { collator } from '@/lib/intl-cache';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useOrganizationMutations } from '@/lib/hooks/use-organization-mutations';
import {
  type ActiveOrgMember,
  type InvitedOrgMember,
  isActiveOrgMember,
  isInvitedOrgMember,
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import { firstNonEmpty, parseTimestamp } from '@/lib/utils';

import { useResendInvite } from './invited-member-row-state';
import { buildMembersListItems, type MembersListItem } from './members-list-items';
import { selectOrgListErrorView } from './org-list-error-view';

function sortActiveMembers(members: ActiveOrgMember[]): ActiveOrgMember[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...members].sort((a, b) =>
    collator(i18n.language, { sensitivity: 'base' }).compare(
      firstNonEmpty(a.name, a.email),
      firstNonEmpty(b.name, b.email)
    )
  );
}

function sortInvitedMembers(invites: InvitedOrgMember[]): InvitedOrgMember[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...invites].sort((a, b) => {
    if (a.inviteDate == null) {
      return b.inviteDate == null ? 0 : 1;
    }
    if (b.inviteDate == null) {
      return -1;
    }
    return parseTimestamp(b.inviteDate).getTime() - parseTimestamp(a.inviteDate).getTime();
  });
}

const ListTopPad = () => <View className="pt-3" />;

const listStyle = { flex: 1 } satisfies ViewStyle;

/** The refused removal this row must state, read from the screen-level store. */
function readRemovalFailure(snapshot: MemberRemovalStore['snapshot'], memberId: string) {
  const phase = snapshot.states.get(memberId);
  return phase?.status === 'failed' ? phase.failure : null;
}

/** One admission per member; the store refuses a second concurrent attempt. */
function admitRemoval(removals: MemberRemovalStore, memberId: string) {
  return removals.begin(memberId);
}

export function OrganizationMembersScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const colors = useThemeColors();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const orgWithMembers = useOrgWithMembers(organizationId);
  const { userId: currentUserId } = useCurrentUserId();
  const paddingBottom = useTabBarBottomPadding();
  const removals = useMemberRemovalFeedback();
  // Shared organization-wide mutations and their role/billing reads are owned
  // here once per screen rather than once per invitation row in the list.
  const { deleteInvite } = useOrganizationMutations(organizationId ?? '');
  const { mutate: resendInvite } = useResendInvite(organizationId ?? '');
  const { mutate: revokeInvite } = deleteInvite;
  const handleResendInvite = useCallback(
    (inviteId: string) => {
      resendInvite({ inviteId });
    },
    [resendInvite]
  );
  const handleRevokeInvite = useCallback(
    (inviteId: string) => {
      revokeInvite({ inviteId });
    },
    [revokeInvite]
  );

  const members = orgWithMembers.data?.members ?? [];
  const activeMembers = sortActiveMembers(members.filter(m => isActiveOrgMember(m)));
  const invitedMembers = sortInvitedMembers(members.filter(m => isInvitedOrgMember(m)));

  const items = useMemo(
    () => buildMembersListItems({ activeMembers, invitedMembers }),
    [activeMembers, invitedMembers]
  );

  const handleRemovalStarted = (memberId: string) => admitRemoval(removals, memberId);
  // A refused removal renders until the row's next action for that member
  // supersedes it. The store retires only a failed entry with this match; a
  // pending attempt is left alone. The failure family has one kind, so any
  // failure is this row's refusal.
  const handleRemovalCleared = (memberId: string) => {
    removals.clear(memberId, () => true);
  };

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.members.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  // isPending (no data AND no error) rather than isLoading: an offline paused
  // fetch has isLoading false but no data — it must keep the list skeleton
  // instead of rendering a settled body, until the read answers (reconnect)
  // or the person retries, while a real error still reaches QueryError (the
  // invariant low-balance-alert-screen states for the same read).
  const isMembersPending = orgWithMembers.isPending;
  const isError = orgWithMembers.isError && !orgWithMembers.data;
  const enableUsageLimits = orgWithMembers.data?.settings.enable_usage_limits !== false;
  // Web's member card only pairs spend with the limit for a sales-demo
  // organization, so the row takes the same flag rather than deciding itself.
  const isSalesDemo = orgWithMembers.data?.settings.is_sales_demo === true;
  const childOrganizations = orgWithMembers.data?.childOrganizations ?? [];
  const canInvite = isMoneyRole(role);
  // Membership management is owner-and-admin; owner management stays owner-only,
  // mirroring the server's `assertOwnerAuthority` and the web's role dropdowns.
  const canManageMembers = canManageOrganization(role);
  const canManageOwners = canManageOrganizationOwners(role);
  // The self-row gates compare a row's id against the acting id, so they need
  // a resolved identity: a row whose comparison runs while the identity read
  // is unresolved (a paused or failed read with no id yet) would read
  // "not me" for every id, so both gates stay closed until the id exists. The
  // server still refuses a self role change or self removal; this keeps the
  // client from offering them.
  const canManageRow = canManageMembers && currentUserId != null;

  const errorView = isError ? selectOrgListErrorView(orgWithMembers.error) : null;

  const emptyState = (
    <EmptyState
      icon={Users}
      placement={items.length > 0 ? 'top' : 'center'}
      inset="gutter"
      title={t('organization.members.emptyTitle')}
      description={
        canInvite
          ? t('organization.members.emptyDescriptionCanInvite')
          : t('organization.members.emptyDescriptionCannotInvite')
      }
      action={
        canInvite ? (
          <StateAction
            label={t('organization.inviteMember.title')}
            icon={UserPlus}
            onPress={() => {
              router.push('/(app)/(tabs)/(3_profile)/organization/invite-member' as Href);
            }}
          />
        ) : undefined
      }
    />
  );

  // A member's or invite's rounded corners follow its run inside one group: the
  // rows after a section header start the run, and the last row of the group
  // closes it. The group is a card, so it keeps the 14pt page gutter inside the
  // full-bleed list rather than running to the screen edge.
  const positionOf = (index: number, last: boolean) =>
    rowGroupPosition({ first: index === 0 || items[index - 1]?.kind === 'section', last });

  const renderItem = ({ item, index }: { item: MembersListItem; index: number }) => {
    switch (item.kind) {
      case 'section': {
        return <SectionHeader label={item.title} inset />;
      }
      case 'members-empty': {
        return emptyState;
      }
      case 'member': {
        return (
          <RowGroupItem position={positionOf(index, item.last)} className="mx-4">
            <MemberRow
              member={item.member}
              canManage={
                canManageRow &&
                item.member.id !== currentUserId &&
                (item.member.role !== 'owner' || canManageOwners)
              }
              canManageLimit={canManageRow && item.member.id !== currentUserId}
              canManageChildOrganizations={
                canInvite &&
                (childOrganizations.length > 0 ||
                  (item.member.childOrganizationMemberships?.length ?? 0) > 0)
              }
              canManageBilling={isMoneyRole(role)}
              callerRole={role}
              enableUsageLimits={enableUsageLimits}
              isSalesDemo={isSalesDemo}
              organizationId={organizationId}
              removalFailure={readRemovalFailure(removals.snapshot, item.member.id)}
              onRemovalStarted={handleRemovalStarted}
              onRemovalCleared={handleRemovalCleared}
            />
          </RowGroupItem>
        );
      }
      case 'invite': {
        return (
          <RowGroupItem position={positionOf(index, item.last)} className="mx-4">
            <InvitedMemberRow
              invite={item.invite}
              canManage={canManageMembers && (item.invite.role !== 'owner' || canManageOwners)}
              onResendInvite={handleResendInvite}
              onRevokeInvite={handleRevokeInvite}
            />
          </RowGroupItem>
        );
      }
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  let emptyBody: ReactNode = null;
  if (!isMembersPending && errorView) {
    emptyBody = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? () => void orgWithMembers.refetch() : undefined}
        isRetrying={orgWithMembers.isFetching}
      />
    );
  } else if (!isMembersPending && items.length === 0) {
    emptyBody = emptyState;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.members.title')}
        backFallback={ORGANIZATION_HUB_PATH}
        headerRight={
          canInvite ? (
            <IconButton
              onPress={() => {
                router.push('/(app)/(tabs)/(3_profile)/organization/invite-member' as Href);
              }}
              accessibilityLabel={t('organization.inviteMember.title')}
            >
              <UserPlus size={22} color={colors.foreground} />
            </IconButton>
          ) : undefined
        }
      />
      {emptyBody ?? (
        <FlashList
          style={[listStyle, sideInsetMarginStyle]}
          // The design gate's proof readiness marker for this route.
          testID="organization-members-list"
          data={items}
          renderItem={renderItem}
          keyExtractor={item => {
            switch (item.kind) {
              case 'section': {
                return `section:${item.title}`;
              }
              case 'members-empty': {
                return 'members-empty';
              }
              case 'member': {
                return item.member.id;
              }
              case 'invite': {
                return item.invite.inviteId;
              }
              default: {
                const _exhaustive: never = item;
                return _exhaustive;
              }
            }
          }}
          getItemType={item => item.kind}
          ListHeaderComponent={<ListTopPad />}
          ListEmptyComponent={
            <RowGroup className="mx-4">
              <RowSkeleton subtitle />
              <RowSkeleton subtitle />
              <RowSkeleton subtitle />
            </RowGroup>
          }
          ListFooterComponent={<View style={{ height: paddingBottom }} pointerEvents="none" />}
          showsVerticalScrollIndicator={false}
        />
      )}
    </View>
  );
}
