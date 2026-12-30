/* eslint-disable max-lines -- one sheet keeps its four data states and locked child-role form together. */
import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CenteredState } from '@/components/centered-state';
import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Building2 } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { notificationHaptic } from '@/lib/haptics';
import { useOrganizationMutations } from '@/lib/hooks/use-organization-mutations';
import {
  type ActiveOrgMember,
  isActiveOrgMember,
  isMoneyRole,
  type OrgMember,
  type OrgRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { firstNonEmpty } from '@/lib/utils';

type ChildOrganizationSummary = Readonly<{ id: string; name: string }>;
type ChildOrganizationMembership = Readonly<{ id: string; name: string; role: OrgRole }>;

type MemberChildOrgsPhase =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'permission-denied' }>
  | Readonly<{ kind: 'error'; isRetrying: boolean; onRetry: () => void }>
  | Readonly<{
      kind: 'form';
      childOrganizations: readonly ChildOrganizationSummary[];
      memberships: readonly ChildOrganizationMembership[];
      isSaving: boolean;
      onSave: (childOrganizationIds: string[]) => void;
    }>;

type MemberChildOrgsViewProps = Readonly<{
  title: string;
  memberLabel?: string;
  phase: MemberChildOrgsPhase;
  onCancel: () => void;
}>;

const ROLE_LABEL_KEYS = {
  owner: 'organization.members.roles.owner',
  admin: 'organization.members.roles.admin',
  member: 'organization.members.roles.member',
  billing_manager: 'organization.members.roles.billingManager',
} as const satisfies Record<OrgRole, string>;

const SKELETON_ROWS = [0, 1, 2] as const;

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const id of left) {
    if (!right.has(id)) {
      return false;
    }
  }
  return true;
}

function MemberChildOrgsForm({
  title,
  memberLabel,
  childOrganizations,
  memberships,
  isSaving,
  onSave,
  onCancel,
}: Readonly<{
  title: string;
  memberLabel?: string;
  childOrganizations: readonly ChildOrganizationSummary[];
  memberships: readonly ChildOrganizationMembership[];
  isSaving: boolean;
  onSave: (childOrganizationIds: string[]) => void;
  onCancel: () => void;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  const initialIds = new Set(memberships.map(membership => membership.id));
  const lockedRoles = new Map<string, OrgRole>();
  for (const membership of memberships) {
    if (membership.role !== 'member') {
      lockedRoles.set(membership.id, membership.role);
    }
  }
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set(initialIds));
  const dirty = !sameIds(selectedIds, initialIds);

  function setChildChecked(childOrganizationId: string, checked: boolean) {
    if (lockedRoles.has(childOrganizationId)) {
      return;
    }
    setSelectedIds(previous => {
      if (previous.has(childOrganizationId) === checked) {
        return previous;
      }
      const next = new Set(previous);
      if (checked) {
        next.add(childOrganizationId);
      } else {
        next.delete(childOrganizationId);
      }
      return next;
    });
  }

  function save() {
    const ids = new Set<string>();
    for (const child of childOrganizations) {
      if (selectedIds.has(child.id)) {
        ids.add(child.id);
      }
    }
    // Elevated child memberships stay in the payload even if they were never
    // toggleable, so the server keeps every locked assignment.
    for (const lockedId of lockedRoles.keys()) {
      ids.add(lockedId);
    }
    onSave([...ids]);
  }

  return (
    <>
      <SheetHeader
        title={title}
        eyebrow={memberLabel}
        onDone={save}
        onCancel={onCancel}
        doneLabel={t('common.save')}
        doneDisabled={!dirty || isSaving}
        doneBusy={isSaving}
        topInset={headerTopInset}
      />
      <SheetScrollView
        className="flex-1 bg-background"
        contentContainerClassName={SCREEN_BODY_CLASS}
      >
        <Text variant="muted">{t('organization.memberChildOrgs.description')}</Text>
        <RowGroup>
          {childOrganizations.map(child => {
            const lockedRole = lockedRoles.get(child.id);
            return (
              <PreferenceRow
                key={child.id}
                title={child.name}
                subtitle={
                  lockedRole === undefined
                    ? undefined
                    : t('organization.memberChildOrgs.roleInChildTeam', {
                        role: t(ROLE_LABEL_KEYS[lockedRole]),
                      })
                }
                value={selectedIds.has(child.id)}
                disabled={lockedRole !== undefined || isSaving}
                onValueChange={checked => {
                  setChildChecked(child.id, checked);
                }}
                testID={`member-child-org-${child.id}`}
              />
            );
          })}
        </RowGroup>
      </SheetScrollView>
    </>
  );
}

export function MemberChildOrgsView({
  title,
  memberLabel,
  phase,
  onCancel,
}: MemberChildOrgsViewProps) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();

  if (phase.kind === 'loading') {
    return (
      <>
        <SheetHeader title={title} variant="close" onDone={onCancel} topInset={headerTopInset} />
        <SheetScrollView
          className="flex-1 bg-background"
          contentContainerClassName={SCREEN_BODY_CLASS}
        >
          <RowGroup>
            {SKELETON_ROWS.map(index => (
              <RowSkeleton key={index} trailing="switch" />
            ))}
          </RowGroup>
        </SheetScrollView>
      </>
    );
  }

  if (phase.kind === 'form') {
    return (
      <MemberChildOrgsForm
        title={title}
        memberLabel={memberLabel}
        childOrganizations={phase.childOrganizations}
        memberships={phase.memberships}
        isSaving={phase.isSaving}
        onSave={childOrganizationIds => {
          phase.onSave(childOrganizationIds);
        }}
        onCancel={onCancel}
      />
    );
  }

  if (phase.kind === 'error') {
    return (
      <>
        <SheetHeader title={title} variant="close" onDone={onCancel} topInset={headerTopInset} />
        <QueryError
          className="bg-background"
          onRetry={() => {
            phase.onRetry();
          }}
          isRetrying={phase.isRetrying}
        />
      </>
    );
  }

  if (phase.kind === 'empty') {
    return (
      <>
        <SheetHeader title={title} variant="close" onDone={onCancel} topInset={headerTopInset} />
        <EmptyState
          className="bg-background"
          icon={Building2}
          title={t('organization.memberChildOrgs.emptyTitle')}
          description={t('organization.memberChildOrgs.emptyDescription')}
        />
      </>
    );
  }

  if (phase.kind === 'permission-denied') {
    return (
      <View className="flex-1 bg-background">
        <SheetHeader title={title} variant="close" onDone={onCancel} topInset={headerTopInset} />
        <PermissionDenied
          description={t('organization.memberChildOrgs.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  return (
    <>
      <SheetHeader title={title} variant="close" onDone={onCancel} topInset={headerTopInset} />
      <CenteredState className="bg-background" contentContainerClassName="px-4">
        <Text variant="muted" className="text-center">
          {t('organization.memberLimit.memberNotFound')}
        </Text>
      </CenteredState>
    </>
  );
}

export function MemberChildOrgsSheet({ memberId }: Readonly<{ memberId: string }>) {
  const { t } = useTranslation();
  const closeSheet = usePopOnce();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const canManageBilling = isMoneyRole(role);
  const orgWithMembers = useOrgWithMembers(organizationId, canManageBilling);
  const mutations = useOrganizationMutations(organizationId ?? '');
  const title = t('organization.memberChildOrgs.title');
  const members: OrgMember[] = orgWithMembers.data?.members ?? [];
  const member = members.find(
    (candidate): candidate is ActiveOrgMember =>
      isActiveOrgMember(candidate) && candidate.id === memberId
  );

  if (isResolving || (organizationId != null && canManageBilling && orgWithMembers.isPending)) {
    return <MemberChildOrgsView title={title} phase={{ kind: 'loading' }} onCancel={closeSheet} />;
  }

  if (organizationId == null || org == null) {
    return <OrganizationBoundary />;
  }

  if (!canManageBilling) {
    return (
      <MemberChildOrgsView
        title={title}
        phase={{ kind: 'permission-denied' }}
        onCancel={closeSheet}
      />
    );
  }

  const loadFailed = orgWithMembers.isError && !orgWithMembers.data;
  if (loadFailed) {
    return (
      <MemberChildOrgsView
        title={title}
        phase={{
          kind: 'error',
          isRetrying: orgWithMembers.isFetching,
          onRetry: () => void orgWithMembers.refetch(),
        }}
        onCancel={closeSheet}
      />
    );
  }

  if (!member) {
    return (
      <MemberChildOrgsView title={title} phase={{ kind: 'not-found' }} onCancel={closeSheet} />
    );
  }

  const memberLabel = firstNonEmpty(member.name, member.email);
  const childOrganizations = orgWithMembers.data?.childOrganizations ?? [];
  if (childOrganizations.length === 0) {
    return (
      <MemberChildOrgsView
        title={title}
        memberLabel={memberLabel}
        phase={{ kind: 'empty' }}
        onCancel={closeSheet}
      />
    );
  }

  return (
    <MemberChildOrgsView
      title={title}
      memberLabel={memberLabel}
      phase={{
        kind: 'form',
        childOrganizations,
        memberships: member.childOrganizationMemberships ?? [],
        isSaving: mutations.setChildMemberships.isPending,
        onSave: childOrganizationIds => {
          mutations.setChildMemberships.mutate(
            { memberId, childOrganizationIds },
            {
              onSuccess: () => {
                notificationHaptic(Haptics.NotificationFeedbackType.Success);
                closeSheet();
              },
            }
          );
        },
      }}
      onCancel={closeSheet}
    />
  );
}
