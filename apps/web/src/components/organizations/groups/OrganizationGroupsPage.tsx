'use client';

import type {
  OrganizationRole,
  OrganizationPlan,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Monitor, Plus, ShieldCheck, Trash2, UsersRound } from 'lucide-react';
import { createElement, type ElementType, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  OrganizationGroupsDrawerStackProvider,
  useOrganizationGroupsDrawerActions,
} from '@/components/organizations/groups/drawer/OrganizationGroupsDrawerStack';
import { modelAccessPolicyClientDefinition as modelAccessDefinition } from './policies/model-access/model-access.definition.client';
import {
  NAMED_POLICY_KINDS,
  namedPolicyKindLabels,
  type NamedPolicyKind,
} from '@/components/organizations/groups/policies/permission-policy/named-policy-ui';
import { NamedPolicyKindPicker } from '@/components/organizations/groups/policies/permission-policy/NamedPolicyKindPicker';
import { PermissionPolicySupportNotice } from '@/components/organizations/groups/policies/permission-policy/PermissionPolicySupportNotice';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { OrganizationPageHeader } from '@/components/organizations/OrganizationPageHeader';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTRPC } from '@/lib/trpc/utils';
import {
  canManageOrganization,
  isOrganizationGroupsEnabled,
} from '@kilocode/app-shared/organizations';
import { useEffectiveOrganizationRole } from '../OrganizationContextWrapper';
import { findOrganizationGroupPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';

const namedPolicyKindIcons = {
  agent_permissions: ShieldCheck,
  client_configuration: Monitor,
} satisfies Record<NamedPolicyKind, ElementType>;

function PolicyBadgeContent({ Icon, text }: { Icon: ElementType; text: string }) {
  return (
    <Badge variant="filled" className="pointer-events-none">
      <Icon aria-hidden />
      <span className="leading-none">{text}</span>
    </Badge>
  );
}

function PolicyBadge({
  Icon,
  tooltip,
  text,
  onSelect,
}: {
  Icon: ElementType;
  tooltip: string;
  text: string;
  onSelect?: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onSelect}
          aria-disabled={!onSelect}
          aria-label={`${tooltip}: ${text}`}
          className="focus-visible:ring-ring pointer-events-auto relative z-10 inline-flex cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default"
        >
          <PolicyBadgeContent Icon={Icon} text={text} />
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function NamedPolicyBadge({
  kind,
  name,
  onSelect,
}: {
  kind: NamedPolicyKind;
  name: string;
  onSelect?: () => void;
}) {
  const Icon = namedPolicyKindIcons[kind];
  return (
    <PolicyBadge
      Icon={Icon}
      tooltip={`${namedPolicyKindLabels[kind]} policy`}
      text={name}
      onSelect={onSelect}
    />
  );
}

function DefaultPolicyRow({
  Icon,
  label,
  summary,
  onSelect,
}: {
  Icon: ElementType;
  label: string;
  summary?: string;
  onSelect: () => void;
}) {
  return (
    <li className="border-b last:border-b-0">
      <button
        type="button"
        onClick={onSelect}
        className="flex min-h-14 w-full cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="flex items-center gap-3">
          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="type-body font-medium">{label}</span>
        </span>
        {summary && <PolicyBadgeContent Icon={Icon} text={summary} />}
      </button>
    </li>
  );
}

function GroupsPageContent({
  organizationId,
  role,
  plan,
}: {
  organizationId: string;
  role: OrganizationRole;
  plan?: OrganizationPlan;
}) {
  const { userRole: currentRole } = useEffectiveOrganizationRole(role);
  const trpc = useTRPC();
  const drawer = useOrganizationGroupsDrawerActions();
  const queryClient = useQueryClient();
  const canManage = canManageOrganization(currentRole);
  const canViewSettings = canManageOrganization(currentRole) || currentRole === 'billing_manager';
  const groupsQuery = useQuery(trpc.organizations.groups.list.queryOptions({ organizationId }));
  const settingsQuery = useQuery({
    ...trpc.organizations.groups.getPolicySettings.queryOptions({ organizationId }),
    enabled: canViewSettings,
  });
  const organizationQuery = useOrganizationWithMembers(organizationId, {
    enabled: plan === undefined,
  });
  const isEnterprise = isOrganizationGroupsEnabled(plan ?? organizationQuery.data?.plan);
  const namedPolicies = useQuery({
    ...trpc.organizations.groups.adminPermissionPolicy.list.queryOptions({ organizationId }),
    enabled: canViewSettings && isEnterprise,
  });
  const showNamedPolicies = canViewSettings && isEnterprise && namedPolicies.data?.managed === true;
  async function invalidate() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.organizations.groups.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() }),
    ]);
  }

  const deleteMutation = useMutation(
    trpc.organizations.groups.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Group deleted');
        void invalidate();
      },
      onError: error => toast.error(error.message || 'Failed to delete group'),
    })
  );

  const deletePolicyMutation = useMutation(
    trpc.organizations.groups.adminPermissionPolicy.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Policy deleted');
        void invalidate();
      },
      onError: error => toast.error(error.message || 'Failed to delete policy'),
    })
  );

  const managerGroups = groupsQuery.data?.access === 'manager' ? groupsQuery.data.groups : [];
  const memberGroups = groupsQuery.data?.access === 'member' ? groupsQuery.data.groups : [];
  const namedPoliciesList = namedPolicies.data?.policies ?? [];
  const writesEnabled = namedPolicies.data?.writesEnabled === true;
  const defaultNamedPolicy = (kind: NamedPolicyKind) =>
    namedPoliciesList.find(
      policy => policy.kind === kind && policy.attachments.some(a => a.type === 'default')
    )?.name;
  const groupNamedPolicies = (groupId: string) =>
    namedPoliciesList
      .filter(policy => policy.attachments.some(a => a.type === 'group' && a.groupId === groupId))
      .sort(
        (a, b) =>
          namedPolicyKindLabels[a.kind].localeCompare(namedPolicyKindLabels[b.kind]) ||
          a.name.localeCompare(b.name)
      );
  const defaultModelPolicy = findOrganizationGroupPolicy(
    settingsQuery.data?.defaultPolicies ?? [],
    'model_access'
  );
  const openDefaults = () =>
    drawer.open({
      type: 'group-details',
      mode: 'defaults',
      canEdit: canManage,
      showNamedPolicies,
    });

  return (
    <div className="flex flex-col gap-10">
      <div className="grid gap-3">
        <OrganizationPageHeader organizationId={organizationId} title="Groups / Policies" />
        {showNamedPolicies && <PermissionPolicySupportNotice />}
      </div>

      {canViewSettings && (
        <section className="grid gap-4">
          <SectionHeader
            title="Defaults"
            description="Policies applied to every direct member before any group is combined."
            actions={
              showNamedPolicies && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => drawer.open({ type: 'permission-policy-diagnostics' })}
                >
                  Inspect member policy
                </Button>
              )
            }
          />
          <ul
            aria-label="Default policies"
            className="overflow-hidden rounded-xl border bg-surface-raised"
          >
            <DefaultPolicyRow
              Icon={modelAccessDefinition.Icon}
              label={modelAccessDefinition.label}
              summary={
                defaultModelPolicy && modelAccessDefinition.summarize(defaultModelPolicy, 'default')
              }
              onSelect={openDefaults}
            />
            {showNamedPolicies &&
              NAMED_POLICY_KINDS.map(kind => (
                <DefaultPolicyRow
                  key={kind}
                  Icon={namedPolicyKindIcons[kind]}
                  label={namedPolicyKindLabels[kind]}
                  summary={defaultNamedPolicy(kind)}
                  onSelect={openDefaults}
                />
              ))}
          </ul>
        </section>
      )}

      <section className="grid gap-4">
        <SectionHeader
          title="Groups"
          description="Assign members to a group to combine the group's policies with the defaults."
          actions={
            canManage ? (
              <Button
                onClick={() =>
                  drawer.open({ type: 'group-details', mode: 'create', showNamedPolicies })
                }
              >
                <Plus className="size-4" />
                Create group
              </Button>
            ) : undefined
          }
        />
        <div className="overflow-hidden rounded-xl border bg-surface-raised">
          {groupsQuery.isLoading ? (
            <div className="grid gap-3 p-4">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : groupsQuery.isError ? (
            <p role="alert" className="type-body text-status-destructive p-4">
              {groupsQuery.error.message}
            </p>
          ) : groupsQuery.data?.access === 'member' ? (
            <div className="grid gap-2 p-4">
              {memberGroups.length === 0 ? (
                <p className="type-body text-muted-foreground">
                  You are not assigned to any groups.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {memberGroups.map(group => (
                    <Badge key={group.id} variant="outline">
                      {group.name}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {managerGroups.length === 0 ? (
                <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
                  <UsersRound className="size-8 text-muted-foreground" />
                  <div>
                    <p className="type-heading">No groups yet</p>
                    <p className="type-body text-muted-foreground">
                      Create a group, then add members and policies.
                    </p>
                  </div>
                </div>
              ) : (
                managerGroups.map(group => {
                  const modelPolicy = findOrganizationGroupPolicy(group.policies, 'model_access');
                  const groupPolicies = groupNamedPolicies(group.id);
                  const openGroup = () =>
                    drawer.open({
                      type: 'group-details',
                      mode: 'edit',
                      groupId: group.id,
                      showNamedPolicies,
                    });
                  return (
                    <div
                      key={group.id}
                      className="group/row relative flex min-h-14 items-center gap-3 border-b px-4 py-2.5 last:border-b-0 hover:bg-surface-hover"
                    >
                      <button
                        type="button"
                        className="focus-visible:ring-ring absolute inset-0 z-0 cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-default"
                        disabled={!canManage}
                        aria-label={`Edit ${group.name}`}
                        onClick={openGroup}
                      />
                      <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="type-body font-medium">{group.name}</span>
                          <Badge variant="filled">
                            {group.memberIds.length}{' '}
                            {group.memberIds.length === 1 ? 'member' : 'members'}
                          </Badge>
                        </div>
                        {group.description && (
                          <span className="type-label text-muted-foreground block truncate">
                            {group.description}
                          </span>
                        )}
                      </div>
                      {(modelPolicy || (showNamedPolicies && groupPolicies.length > 0)) && (
                        <div className="pointer-events-none relative z-10 flex flex-wrap items-center justify-end gap-2">
                          {modelPolicy && (
                            <PolicyBadge
                              Icon={modelAccessDefinition.Icon}
                              tooltip={`${modelAccessDefinition.label} policy`}
                              text={modelAccessDefinition.summarize(modelPolicy, 'group')}
                              onSelect={canManage ? openGroup : undefined}
                            />
                          )}
                          {showNamedPolicies &&
                            groupPolicies.map(policy => (
                              <NamedPolicyBadge
                                key={policy.id}
                                kind={policy.kind}
                                name={policy.name}
                                onSelect={canManage ? openGroup : undefined}
                              />
                            ))}
                        </div>
                      )}
                      {canManage && (
                        <div className="relative z-10 flex items-center gap-1">
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Delete ${group.name}`}
                                className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100"
                              >
                                <Trash2 className="size-4" />
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Delete {group.name}?</AlertDialogTitle>
                                <AlertDialogDescription>
                                  This removes the group, its policies, and member assignments.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                  variant="destructive"
                                  onClick={() =>
                                    deleteMutation.mutate({ organizationId, groupId: group.id })
                                  }
                                >
                                  Delete group
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )}
        </div>
      </section>

      {showNamedPolicies && (
        <section className="grid gap-4">
          <SectionHeader
            title="Policies"
            description="Name a policy once, then attach it to the defaults or any group."
            actions={
              canManage && writesEnabled ? (
                <NamedPolicyKindPicker
                  trigger={
                    <Button>
                      <Plus className="size-4" />
                      Create policy
                    </Button>
                  }
                  onSelect={kind =>
                    drawer.open({ type: 'named-policy-editor', policyId: null, defaultKind: kind })
                  }
                />
              ) : undefined
            }
          />
          <div className="rounded-xl border bg-surface-raised">
            {namedPoliciesList.length === 0 ? (
              <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
                <ShieldCheck className="size-8 text-muted-foreground" />
                <div>
                  <p className="type-heading">No policies yet</p>
                  <p className="type-body text-muted-foreground">
                    Create a policy, then attach it to the defaults or any group.
                  </p>
                </div>
              </div>
            ) : (
              <ul>
                {namedPoliciesList.map(policy => (
                  <li
                    key={policy.id}
                    className="group/row relative flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 last:border-b-0 hover:bg-surface-hover"
                  >
                    <button
                      type="button"
                      className="focus-visible:ring-ring absolute inset-0 z-0 cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-default"
                      disabled={!canManage || !writesEnabled || !policy.compatible}
                      aria-label={`Edit ${policy.name}`}
                      onClick={() =>
                        drawer.open({
                          type: 'named-policy-editor',
                          policyId: policy.id,
                          defaultKind: policy.kind,
                        })
                      }
                    />
                    <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-3">
                      {createElement(namedPolicyKindIcons[policy.kind], {
                        'aria-hidden': true,
                        className: 'size-4 shrink-0 text-muted-foreground',
                      })}
                      <div className="grid min-w-0 gap-0.5">
                        <p className="type-body font-medium break-words">{policy.name}</p>
                        <p className="type-label text-muted-foreground">
                          {namedPolicyKindLabels[policy.kind]} ·{' '}
                          {policy.attachments.length
                            ? `${policy.attachments.length} ${policy.attachments.length === 1 ? 'attachment' : 'attachments'}`
                            : 'Unlinked'}
                          {!policy.compatible && ` · Inactive schema ${policy.schema_version}`}
                        </p>
                      </div>
                    </div>
                    {canManage && writesEnabled && (
                      <div className="relative z-10 flex items-center gap-1">
                        <AlertDialog>
                          <AlertDialogTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Delete ${policy.name}`}
                              className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Delete {policy.name}?</AlertDialogTitle>
                              <AlertDialogDescription>
                                {policy.attachments.some(
                                  attachment => attachment.type === 'default'
                                )
                                  ? 'This removes the policy from the organization defaults and any groups using it.'
                                  : policy.attachments.length > 0
                                    ? 'This removes the policy. Any groups using it will fall back to the defaults.'
                                    : 'This removes the named policy.'}
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>Cancel</AlertDialogCancel>
                              <AlertDialogAction
                                variant="destructive"
                                disabled={deletePolicyMutation.isPending}
                                onClick={() =>
                                  deletePolicyMutation.mutate({
                                    organizationId,
                                    policyId: policy.id,
                                  })
                                }
                              >
                                Delete policy
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

function SectionHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <h2 className="text-xl font-bold">{title}</h2>
        <p className="text-muted-foreground mt-1 text-sm">{description}</p>
      </div>
      {actions}
    </div>
  );
}

export function OrganizationGroupsPage(props: {
  organizationId: string;
  role: OrganizationRole;
  plan?: OrganizationPlan;
}) {
  return (
    <OrganizationGroupsDrawerStackProvider organizationId={props.organizationId}>
      <GroupsPageContent {...props} />
    </OrganizationGroupsDrawerStackProvider>
  );
}
