'use client';

import { useId, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { getInitialsFromName } from '@/lib/utils';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Plus, Copy, Users, Gauge, UserPen, ChevronRight, UserCog, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { AddMemberDialog } from '../../app/admin/components/OrganizationAdmin/AddMemberDialog';
import { InviteMemberDialog } from './members/InviteMemberDialog';
import { MemberRoleDropdown } from './members/MemberRoleDropdown';
import { EditMemberSpendLimitsDialog } from './members/EditMemberSpendLimitsDialog';
import { InlineDeleteConfirmation } from '@/components/ui/inline-delete-confirmation';
import {
  useOrganizationWithMembers,
  useDeleteOrganizationInvitation,
  useRemoveMember,
  useSetChildMemberships,
} from '@/app/api/organizations/hooks';
import { ErrorCard } from '../ErrorCard';
import { LoadingCard } from '../LoadingCard';
import type {
  OrganizationRole,
  OrganizationMemberResponse,
  OrganizationWithMembersResponse,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  useIsKiloAdmin,
  useUserOrganizationRole,
} from '@/components/organizations/OrganizationContext';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { toast } from 'sonner';
import { useOrganizationReadOnly } from '@/lib/organizations/use-organization-read-only';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { invitedEmailStatusLabel } from './members/invited-email-status';
import {
  assignableOrganizationRoles,
  invitableOrganizationRoles,
  memberSpendLimitsEnabled,
} from '@kilocode/app-shared/organizations';

const formatDate = (dateString: string) => {
  return new Date(dateString).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
};

const formatUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function UsageLimitDisplay({
  period,
  limit,
  usage,
}: {
  period: 'Daily' | 'Monthly';
  limit?: number | null;
  usage?: number | null;
}) {
  if (limit == null) return null;

  return (
    <span className="whitespace-nowrap tabular-nums">
      {usage == null
        ? `${period} limit: ${formatUsd.format(limit)}`
        : `${period}: ${formatUsd.format(usage)} / ${formatUsd.format(limit)}`}
    </span>
  );
}

const canManageMembers = (role: OrganizationRole, isKiloAdmin: boolean): boolean =>
  assignableOrganizationRoles(role, { isKiloAdmin }).length > 0;

const canInviteMembers = (role: OrganizationRole, isKiloAdmin: boolean): boolean =>
  invitableOrganizationRoles(role, { isKiloAdmin }).length > 0;

/**
 * True when the viewer may act on `targetRole`'s membership or invitation.
 * Owner management is reserved for owners, so an admin must not be offered
 * controls the server rejects with FORBIDDEN.
 */
const canActOnMemberRole = (
  currentUserRole: OrganizationRole,
  isKiloAdmin: boolean,
  targetRole: OrganizationRole
): boolean => assignableOrganizationRoles(currentUserRole, { isKiloAdmin }).includes(targetRole);

// Business rules for member removal:
// - Kilo admins can remove anyone
// - Owners can remove anyone except themselves
// - Admins can remove anyone except themselves and owners
// - Billing managers and members cannot remove anyone
const canRemoveMember = (
  currentUserRole: OrganizationRole,
  isKiloAdmin: boolean,
  isCurrentUser: boolean,
  targetRole: OrganizationRole
): boolean => {
  // Kilo admin can remove anyone including themselves
  if (isKiloAdmin) return true;

  // Cannot remove yourself
  if (isCurrentUser) return false;

  if (!canActOnMemberRole(currentUserRole, isKiloAdmin, targetRole)) return false;

  if (canManageMembers(currentUserRole, isKiloAdmin)) return true;

  // Billing managers and members cannot remove anyone
  return false;
};

type DeleteMemberButtonProps = {
  organizationId: string;
  member: OrganizationMemberResponse;
};

function DeleteMemberButton({ organizationId, member }: DeleteMemberButtonProps) {
  const currentUserRole = useUserOrganizationRole();
  const isKiloAdmin = useIsKiloAdmin();
  const { id: kiloUserId, email: kiloUserEmail, identityPending } = useBrowserViewer();
  const removeMember = useRemoveMember();

  // Check if this member is the current user by comparing both ID and email
  const isCurrentUser =
    (member.status === 'active' && member.id === kiloUserId) || member.email === kiloUserEmail;

  // Only show delete button for active members and if user has permission to remove
  const canRemove = canRemoveMember(currentUserRole, isKiloAdmin, isCurrentUser, member.role);

  if (identityPending || member.status !== 'active' || !canRemove) {
    return null;
  }

  const handleDelete = async () => {
    if (member.status !== 'active') {
      toast.error('Invalid member');
      return;
    }

    try {
      await removeMember.mutateAsync({ organizationId, memberId: member.id });
      toast.success(`Successfully removed ${member.name || member.email} from the organization`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to remove member');
    }
  };

  return <InlineDeleteConfirmation onDelete={handleDelete} isLoading={removeMember.isPending} />;
}

type DeleteInvitationButtonProps = {
  organizationId: string;
  member: OrganizationMemberResponse;
};

function DeleteInvitationButton({ organizationId, member }: DeleteInvitationButtonProps) {
  const currentUserRole = useUserOrganizationRole();
  const isKiloAdmin = useIsKiloAdmin();
  const deleteInvitation = useDeleteOrganizationInvitation();

  // Only show delete button for pending invitations
  if (member.status !== 'invited') {
    return null;
  }

  // An admin cannot revoke a pending owner invitation, so don't offer the control.
  const canDelete =
    canManageMembers(currentUserRole, isKiloAdmin) &&
    canActOnMemberRole(currentUserRole, isKiloAdmin, member.role);

  if (!canDelete) {
    return null;
  }

  const handleDelete = async () => {
    if (member.status !== 'invited') {
      toast.error('Invalid invitation');
      return;
    }

    try {
      await deleteInvitation.mutateAsync({ organizationId, inviteId: member.inviteId });
      toast.success('Invitation deleted successfully');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to delete invitation');
    }
  };

  return (
    <InlineDeleteConfirmation onDelete={handleDelete} isLoading={deleteInvitation.isPending} />
  );
}

type InvitedBadgeProps = {
  member: OrganizationMemberResponse;
};

function InvitedBadge({ member }: InvitedBadgeProps) {
  const currentUserRole = useUserOrganizationRole();
  const isKiloAdmin = useIsKiloAdmin();

  if (member.status !== 'invited') {
    return null;
  }

  const label = invitedEmailStatusLabel(member.emailStatus);
  if (label === null) {
    return null; // delivered → no badge
  }

  const isFailed = member.emailStatus === 'failed';
  const variant = isFailed ? 'destructive' : 'secondary';

  const canCopy =
    canManageMembers(currentUserRole, isKiloAdmin) &&
    'inviteUrl' in member &&
    member.inviteUrl !== undefined;

  const handleCopy = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // The member variant strips the invite URL, so the copy action is only
    // available on the admin-and-above variant that still carries it.
    if (!('inviteUrl' in member) || member.inviteUrl === undefined) {
      return;
    }

    try {
      await navigator.clipboard.writeText(member.inviteUrl);
      toast.success('Invite URL copied to clipboard');
    } catch (_error) {
      toast.error('Failed to copy invite URL');
    }
  };

  if (!canCopy || isFailed) {
    return <Badge variant={variant}>{label}</Badge>;
  }

  return (
    <Badge
      variant={variant}
      className="group hover:bg-secondary/80 relative cursor-pointer transition-colors"
      onClick={handleCopy}
    >
      {label}
      <span title="Copy invite URL to clipboard">
        <Copy className="ml-1 hidden h-3 w-3 transition-all group-hover:inline" />
      </span>
    </Badge>
  );
}

type ResendInvitationButtonProps = {
  organizationId: string;
  member: OrganizationMemberResponse;
};

function ResendInvitationButton({ organizationId, member }: ResendInvitationButtonProps) {
  const currentUserRole = useUserOrganizationRole();
  const isKiloAdmin = useIsKiloAdmin();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const resendInvitation = useMutation(
    trpc.organizations.members.resendInvite.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
        });
      },
    })
  );

  if (member.status !== 'invited' || member.emailStatus !== 'failed') {
    return null;
  }

  // An admin cannot resend an owner invitation, so don't offer the control.
  const canResend =
    canManageMembers(currentUserRole, isKiloAdmin) &&
    canActOnMemberRole(currentUserRole, isKiloAdmin, member.role);

  if (!canResend) {
    return null;
  }

  const handleResend = async () => {
    try {
      await resendInvitation.mutateAsync({ organizationId, inviteId: member.inviteId });
      toast.success('Invite queued for resend');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to resend invitation');
    }
  };

  return (
    <Button
      variant="outline"
      size="sm"
      className="h-7 px-2 text-xs"
      onClick={handleResend}
      disabled={resendInvitation.isPending}
    >
      {resendInvitation.isPending ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : null}
      Resend
    </Button>
  );
}

const CHILD_ROLE_LABELS = {
  owner: { badge: 'Owner', detail: 'Owner' },
  admin: { badge: 'Admin', detail: 'Admin' },
  billing_manager: { badge: 'Billing', detail: 'Billing manager' },
  member: { badge: '', detail: 'Member' },
} satisfies Record<OrganizationRole, { badge: string; detail: string }>;

type ChildTeamsControlProps = {
  organization: OrganizationWithMembersResponse;
  member: OrganizationMemberResponse;
  editable: boolean;
  canOpenChildOrganizations: boolean;
};

function ChildTeamsControl({
  organization,
  member,
  editable,
  canOpenChildOrganizations,
}: ChildTeamsControlProps) {
  const mutation = useSetChildMemberships();

  if (member.status !== 'active') return null;

  const childMemberships = member.childOrganizationMemberships ?? [];
  const childMembershipsById = new Map(childMemberships.map(child => [child.id, child]));

  if (organization.childOrganizations.length === 0 && childMemberships.length === 0) return null;

  const handleToggleChildOrganization = (childOrganizationId: string, checked: boolean) => {
    const currentChildOrganizationIds = new Set(childMemberships.map(child => child.id));
    if (checked) {
      currentChildOrganizationIds.add(childOrganizationId);
    } else {
      currentChildOrganizationIds.delete(childOrganizationId);
    }

    mutation.mutate(
      {
        organizationId: organization.id,
        memberId: member.id,
        childOrganizationIds: Array.from(currentChildOrganizationIds),
      },
      {
        onSuccess: () => {
          toast.success(`Updated child teams for ${member.name || member.email}`);
        },
        onError: error => {
          toast.error(error instanceof Error ? error.message : 'Failed to update child teams');
        },
      }
    );
  };

  const labels =
    childMemberships.length > 0 ? (
      <div className="flex flex-wrap gap-1">
        {childMemberships.map(child => {
          const roleLabel = CHILD_ROLE_LABELS[child.role].badge;
          const label = `${child.name}${roleLabel ? ` · ${roleLabel}` : ''}`;

          if (!canOpenChildOrganizations) {
            return (
              <Badge key={child.id} variant="outline" className="text-xs font-normal">
                {label}
              </Badge>
            );
          }

          return (
            <Badge
              key={child.id}
              variant="outline"
              asChild
              className="text-xs font-normal hover:bg-accent focus-visible:ring-ring/50 focus-visible:ring-[3px]"
            >
              <Link href={`/organizations/${encodeURIComponent(child.id)}`}>{label}</Link>
            </Badge>
          );
        })}
      </div>
    ) : (
      <span className="text-muted-foreground text-xs">No child teams</span>
    );

  if (!editable) return labels;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 gap-2">
          {mutation.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          Child teams
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="end">
        <div className="border-b p-3">
          <p className="text-sm font-medium">Child teams</p>
          <p className="text-muted-foreground text-xs">Assign this parent member to child teams.</p>
        </div>
        <div className="max-h-72 overflow-y-auto p-2">
          {organization.childOrganizations.length === 0 ? (
            <p className="text-muted-foreground px-2 py-4 text-sm">No child teams found.</p>
          ) : (
            organization.childOrganizations.map(childOrganization => {
              const membership = childMembershipsById.get(childOrganization.id);
              const checked = Boolean(membership);
              const locked = membership && membership.role !== 'member';
              return (
                <label
                  key={childOrganization.id}
                  className="hover:bg-accent flex cursor-pointer items-start gap-2 rounded-md px-2 py-2 text-sm"
                >
                  <Checkbox
                    checked={checked}
                    disabled={mutation.isPending || locked}
                    onCheckedChange={nextChecked =>
                      handleToggleChildOrganization(childOrganization.id, nextChecked)
                    }
                    className="mt-0.5"
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{childOrganization.name}</span>
                    {locked ? (
                      <span className="text-muted-foreground text-xs">
                        {CHILD_ROLE_LABELS[membership.role].detail} in child team
                      </span>
                    ) : null}
                  </span>
                </label>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function OrganizationAdminMembers({
  organizationId,
  showAdminLinks = false,
}: {
  organizationId: string;
  showAdminLinks?: boolean;
}) {
  const [isAddMemberDialogOpen, setIsAddMemberDialogOpen] = useState(false);
  const [isInviteMemberDialogOpen, setIsInviteMemberDialogOpen] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [limitMemberId, setLimitMemberId] = useState<string | null>(null);
  const limitsDescriptionId = useId();
  const byokDescriptionId = useId();

  const isKiloAdmin = useIsKiloAdmin();
  const currentUserRole = useUserOrganizationRole();
  const { id: kiloUserId, email: kiloUserEmail, identityPending } = useBrowserViewer();
  const isReadOnly = useOrganizationReadOnly(organizationId);

  const {
    data: organizationData,
    isLoading,
    error,
    refetch,
  } = useOrganizationWithMembers(organizationId);
  const trpc = useTRPC();
  const groupsQuery = useQuery({
    ...trpc.organizations.groups.list.queryOptions({ organizationId }),
    enabled: organizationData?.plan === 'enterprise',
  });
  const updateLimits = useMutation(
    trpc.organizations.settings.updateMemberSpendLimits.mutationOptions({
      onSuccess: async () => {
        await refetch();
      },
      onError: error => toast.error(error.message),
    })
  );

  const handleMemberAdded = () => {
    void refetch();
  };

  if (isLoading) {
    return <LoadingCard title="Members" description="Loading organization members..." />;
  }

  if (error) {
    return (
      <ErrorCard
        title="Members"
        description="Error loading organization members"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }

  if (!organizationData) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Members</CardTitle>
          <CardDescription>Organization not found</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm">No organization data available</p>
        </CardContent>
      </Card>
    );
  }

  const members: OrganizationMemberResponse[] = [...organizationData.members];
  members.sort((a, b) => {
    // Extract first name (everything before the first space, or the full name if no space)
    const getFirstName = (member: typeof a) => {
      const name = (member.status === 'active' ? member.name : '') || member.email || '';
      return name.split(' ')[0].toLowerCase();
    };

    const firstNameA = getFirstName(a);
    const firstNameB = getFirstName(b);

    return firstNameA.localeCompare(firstNameB);
  });

  // Show "Add Member" button only for Kilo admins
  const showAddMemberButton = isKiloAdmin;

  const showInviteMemberButton = canInviteMembers(currentUserRole, isKiloAdmin);
  const canManageLimits = canManageMembers(currentUserRole, isKiloAdmin);
  const limitsEnabled = memberSpendLimitsEnabled(
    organizationData.require_seats,
    organizationData.settings.enable_usage_limits
  );
  const includeByok = organizationData.settings.include_byok_in_usage_limits === true;
  const showRecordedSpend = limitsEnabled && organizationData.settings.is_sales_demo === true;
  const limitMember =
    limitMemberId && members.find(m => m.status === 'active' && m.id === limitMemberId);

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle>
                <Users className="mr-2 inline h-4 w-4" />
                Members ({members.length})
              </CardTitle>
              <CardDescription>Team members and pending invitations</CardDescription>
            </div>
            <div className="flex items-center gap-2">
              {showAddMemberButton && (
                <Button
                  onClick={() => setIsAddMemberDialogOpen(true)}
                  size="sm"
                  className="flex items-center gap-2"
                >
                  <Plus className="h-4 w-4" />
                  Add Member
                </Button>
              )}
              {showInviteMemberButton && (
                <Button
                  onClick={() => setIsInviteMemberDialogOpen(true)}
                  size="sm"
                  variant="outline"
                  className="flex items-center gap-2"
                  disabled={isReadOnly}
                  title={isReadOnly ? 'Upgrade to enable' : undefined}
                >
                  <Plus className="h-4 w-4" />
                  Invite Member
                </Button>
              )}
            </div>
          </div>
          {canManageLimits && organizationData.require_seats && (
            <div className="mt-3 space-y-4 border-t pt-4">
              <div className="flex items-start justify-between gap-4">
                <div className="max-w-2xl space-y-1">
                  <p className="text-sm font-medium">Member spending limits</p>
                  <p id={limitsDescriptionId} className="text-muted-foreground text-sm">
                    {limitsEnabled
                      ? 'Set daily or monthly limits, or both. Turning this off keeps saved limits.'
                      : 'Turn on to set or resume daily and monthly guardrails. Spending can exceed these limits.'}
                  </p>
                </div>
                <Switch
                  aria-label="Member spending limits"
                  aria-describedby={limitsDescriptionId}
                  checked={limitsEnabled}
                  disabled={isReadOnly || updateLimits.isPending}
                  onCheckedChange={enabled => updateLimits.mutate({ organizationId, enabled })}
                />
              </div>
              {limitsEnabled && (
                <>
                  <p className="text-muted-foreground max-w-2xl text-sm">
                    These are guardrails, not hard caps. A paid request can start while the credit
                    balance and each remaining allowance are above $0. A single request, concurrent
                    requests or delayed usage reports can push spending past those amounts.
                  </p>
                  <div className="flex items-start justify-between gap-4">
                    <div className="max-w-2xl space-y-1">
                      <p className="text-sm font-medium">Include estimated BYOK costs</p>
                      <p id={byokDescriptionId} className="text-muted-foreground text-sm">
                        Only models with a cost-tracking checkmark in the{' '}
                        <Link
                          href={`/organizations/${encodeURIComponent(organizationId)}/byok`}
                          className="underline underline-offset-4"
                        >
                          BYOK model list
                        </Link>{' '}
                        count. Estimates may differ from provider bills and never use Kilo credits.
                      </p>
                    </div>
                    <Switch
                      aria-label="Include estimated BYOK costs"
                      aria-describedby={byokDescriptionId}
                      checked={includeByok}
                      disabled={isReadOnly || updateLimits.isPending}
                      onCheckedChange={includeByok =>
                        updateLimits.mutate({ organizationId, enabled: true, includeByok })
                      }
                    />
                  </div>
                </>
              )}
            </div>
          )}
        </CardHeader>
        <CardContent className="p-0">
          {members.length === 0 ? (
            <p className="text-muted-foreground p-6 text-sm">No members found</p>
          ) : (
            <div className="max-h-[800px] overflow-y-auto">
              <div className="space-y-4 p-6">
                {members.map(member => {
                  const memberId = member.status === 'active' ? member.id : member.inviteId;
                  const isEditing = editingMemberId === memberId;
                  const isCurrentUser =
                    (member.status === 'active' && member.id === kiloUserId) ||
                    member.email === kiloUserEmail;

                  // Determine what actions are available for this member
                  const canEditRole =
                    !identityPending &&
                    member.status === 'active' &&
                    canManageMembers(currentUserRole, isKiloAdmin) &&
                    canActOnMemberRole(currentUserRole, isKiloAdmin, member.role) &&
                    (!isCurrentUser || isKiloAdmin);
                  // Admins may set an owner's limit. Billing managers cannot spend credits.
                  const canEditLimit =
                    !identityPending &&
                    !isCurrentUser &&
                    limitsEnabled &&
                    canManageLimits &&
                    !isReadOnly &&
                    member.status === 'active' &&
                    member.role !== 'billing_manager';
                  const hasSpendLimits =
                    member.status === 'active' &&
                    member.role !== 'billing_manager' &&
                    (member.dailyUsageLimitUsd != null ||
                      (organizationData.require_seats && member.monthlyUsageLimitUsd != null));
                  const limitAction = hasSpendLimits ? 'Edit limits' : 'Set limits';
                  const canDelete =
                    !identityPending &&
                    (member.status === 'active'
                      ? canRemoveMember(currentUserRole, isKiloAdmin, isCurrentUser, member.role)
                      : canManageMembers(currentUserRole, isKiloAdmin) &&
                        canActOnMemberRole(currentUserRole, isKiloAdmin, member.role));
                  const canEditChildTeams =
                    member.status === 'active' && canInviteMembers(currentUserRole, isKiloAdmin);

                  const hasAnyEditableActions = canEditRole || canDelete || canEditChildTeams;

                  return (
                    <div
                      key={memberId}
                      className="flex flex-col items-start gap-3 border-b pb-4 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="flex w-full min-w-0 flex-1 items-center gap-4 sm:w-auto">
                        {member.status === 'active' && (
                          <Avatar className="size-8 shrink-0">
                            <AvatarImage src={member.imageUrl ?? undefined} alt={member.name} />
                            <AvatarFallback>{getInitialsFromName(member.name)}</AvatarFallback>
                          </Avatar>
                        )}
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-2">
                            {member.status === 'active' && member.name ? (
                              showAdminLinks ? (
                                <Link
                                  href={`/admin/users/${encodeURIComponent(member.id)}`}
                                  className="flex items-center gap-1 font-medium hover:underline"
                                >
                                  {member.name}
                                  <UserCog className="h-3 w-3" />
                                </Link>
                              ) : (
                                <span className="min-w-0 truncate font-medium">{member.name}</span>
                              )
                            ) : (
                              <span className="text-muted-foreground italic">
                                Pending invitation
                              </span>
                            )}
                            <InvitedBadge member={member} />
                            <ResendInvitationButton
                              organizationId={organizationId}
                              member={member}
                            />
                          </div>
                          <p className="text-muted-foreground min-w-0 truncate text-sm">
                            {member.email}
                          </p>
                          {member.status === 'active' && groupsQuery.data?.access === 'manager' && (
                            <div className="flex flex-wrap gap-1 pt-1">
                              {groupsQuery.data.groups
                                .filter(group => group.memberIds.includes(member.id))
                                .map(group => (
                                  <Badge key={group.id} variant="outline">
                                    {group.name}
                                  </Badge>
                                ))}
                            </div>
                          )}
                          <p className="text-muted-foreground text-xs">
                            Joined: {member.inviteDate ? formatDate(member.inviteDate) : 'N/A'}
                          </p>
                          {hasSpendLimits && (limitsEnabled || canManageLimits) && (
                            <div className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 text-xs">
                              {!limitsEnabled && <span>Limits paused</span>}
                              <UsageLimitDisplay
                                period="Daily"
                                limit={member.dailyUsageLimitUsd}
                                usage={
                                  showRecordedSpend && 'currentDailyUsageUsd' in member
                                    ? member.currentDailyUsageUsd
                                    : undefined
                                }
                              />
                              {organizationData.require_seats && (
                                <UsageLimitDisplay
                                  period="Monthly"
                                  limit={member.monthlyUsageLimitUsd}
                                  usage={
                                    showRecordedSpend && 'currentMonthlyUsageUsd' in member
                                      ? member.currentMonthlyUsageUsd
                                      : undefined
                                  }
                                />
                              )}
                            </div>
                          )}
                          <ChildTeamsControl
                            organization={organizationData}
                            member={member}
                            editable={false}
                            canOpenChildOrganizations={showInviteMemberButton}
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                        {!isEditing ? (
                          // Non-editing mode: show role badge and edit button
                          <>
                            {canEditLimit && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setLimitMemberId(member.id)}
                                className="h-8 gap-1.5 px-2"
                                aria-label={`${limitAction} for ${member.name || member.email}`}
                              >
                                <Gauge className="size-4" />
                                {limitAction}
                              </Button>
                            )}
                            <MemberRoleDropdown
                              organizationId={organizationId}
                              member={member}
                              showAsReadOnly={true}
                            />
                            {hasAnyEditableActions && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setEditingMemberId(memberId)}
                                className="h-8 w-8 p-0"
                                title="Edit member"
                              >
                                <UserPen className="h-4 w-4" />
                              </Button>
                            )}
                          </>
                        ) : (
                          // Editing mode: show all controls plus cancel button
                          <>
                            <MemberRoleDropdown
                              organizationId={organizationId}
                              member={member}
                              showAsReadOnly={false}
                            />
                            {canEditChildTeams && (
                              <ChildTeamsControl
                                organization={organizationData}
                                member={member}
                                editable={true}
                                canOpenChildOrganizations={showInviteMemberButton}
                              />
                            )}
                            <DeleteMemberButton organizationId={organizationId} member={member} />
                            <DeleteInvitationButton
                              organizationId={organizationId}
                              member={member}
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingMemberId(null)}
                              className="h-8 w-8 p-0"
                              title="Cancel editing"
                            >
                              <ChevronRight className="h-4 w-4" />
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {limitMember &&
        limitMember.status === 'active' &&
        limitMember.role !== 'billing_manager' &&
        limitsEnabled &&
        canManageLimits &&
        !isReadOnly && (
          <EditMemberSpendLimitsDialog
            key={limitMember.id}
            onClose={() => setLimitMemberId(null)}
            organizationId={organizationId}
            member={limitMember}
            allowMonthlyLimit={organizationData.require_seats}
          />
        )}

      {isKiloAdmin && (
        <AddMemberDialog
          open={isAddMemberDialogOpen}
          onOpenChange={setIsAddMemberDialogOpen}
          organizationId={organizationId}
          onMemberAdded={handleMemberAdded}
        />
      )}

      {showInviteMemberButton && (
        <InviteMemberDialog
          open={isInviteMemberDialogOpen}
          onOpenChange={setIsInviteMemberDialogOpen}
          organizationId={organizationId}
          onMemberInvited={handleMemberAdded}
        />
      )}
    </>
  );
}
