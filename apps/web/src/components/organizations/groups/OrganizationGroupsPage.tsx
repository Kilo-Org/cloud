'use client';

import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Monitor, Plus, ShieldCheck, Trash2, UsersRound } from 'lucide-react';
import type { ElementType, ReactNode } from 'react';
import { toast } from 'sonner';
import {
  OrganizationGroupsDrawerStackProvider,
  useOrganizationGroupsDrawerStack,
} from '@/components/organizations/groups/drawer/OrganizationGroupsDrawerStack';
import { organizationGroupPolicyDefinition } from '@/components/organizations/groups/policies/registry.client';
import {
  namedPolicyKindLabels,
  type NamedPolicyKind,
} from '@/components/organizations/groups/policies/permission-policy/named-policy-ui';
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
import { canManageOrganization } from '@kilocode/app-shared/organizations';

const namedPolicyKindIcons: Record<NamedPolicyKind, ElementType> = {
  agent_permissions: ShieldCheck,
  client_configuration: Monitor,
};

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
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onSelect}
          aria-label={`${namedPolicyKindLabels[kind]}: ${name}`}
          className="focus-visible:ring-ring pointer-events-auto relative z-10 inline-flex cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          <Badge variant="filled" className="pointer-events-none">
            <Icon aria-hidden />
            <span className="leading-none">{name}</span>
          </Badge>
        </button>
      </TooltipTrigger>
      <TooltipContent>{namedPolicyKindLabels[kind]} policy</TooltipContent>
    </Tooltip>
  );
}

function GroupsPageContent({
  organizationId,
  role,
}: {
  organizationId: string;
  role: OrganizationRole;
}) {
  const trpc = useTRPC();
  const drawer = useOrganizationGroupsDrawerStack();
  const queryClient = useQueryClient();
  const canManage = canManageOrganization(role);
  const canViewSettings = canManageOrganization(role) || role === 'billing_manager';
  const groupsQuery = useQuery(trpc.organizations.groups.list.queryOptions({ organizationId }));
  const settingsQuery = useQuery({
    ...trpc.organizations.groups.getPolicySettings.queryOptions({ organizationId }),
    enabled: canViewSettings,
  });
  const organizationQuery = useOrganizationWithMembers(organizationId);
  const isEnterprise = organizationQuery.data?.plan === 'enterprise';
  const namedPolicies = useQuery({
    ...trpc.organizations.groups.adminPermissionPolicy.list.queryOptions({ organizationId }),
    enabled: canViewSettings && isEnterprise,
  });
  const showNamedPolicies = canViewSettings && isEnterprise && namedPolicies.data?.managed === true;
  async function invalidate() {
    await queryClient.invalidateQueries({ queryKey: trpc.organizations.groups.pathKey() });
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
  const defaultNamedPolicy = (kind: 'agent_permissions' | 'client_configuration') =>
    namedPoliciesList.find(
      policy => policy.kind === kind && policy.attachments.some(a => a.type === 'default')
    )?.name;
  const groupNamedPolicies = (groupId: string) =>
    namedPoliciesList
      .filter(policy =>
        policy.attachments.some(a => a.type === 'group' && a.groupId === groupId)
      )
      .sort(
        (a, b) =>
          namedPolicyKindLabels[a.kind].localeCompare(namedPolicyKindLabels[b.kind]) ||
          a.name.localeCompare(b.name)
      );
  const defaultBadges = settingsQuery.data?.defaultPolicies.map(policy => {
    const definition = organizationGroupPolicyDefinition(policy.type);
    return (
      <Badge key={policy.type} variant="outline">
        {definition.label}: {definition.summarize(policy)}
      </Badge>
    );
  });

  return (
    <div className="flex flex-col gap-10">
      <OrganizationPageHeader organizationId={organizationId} title="Groups / Policies" />

      {canViewSettings && (
        <section className="grid gap-4">
          <SectionHeader
            title="Defaults"
            description="Policies applied to every direct member before any group is combined."
            actions={
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={!canManage}
                  onClick={() => drawer.open({ type: 'policy-list', target: { kind: 'default' } })}
                >
                  <ShieldCheck className="size-4" />
                  Manage model access
                </Button>
                {showNamedPolicies && (
                  <>
                    <Button
                      variant="outline"
                      onClick={() =>
                        drawer.open({
                          type: 'named-policy-assignments',
                          scope: { type: 'default' },
                          appliesTo: 'Organization default',
                          canEdit: canManage,
                        })
                      }
                    >
                      Group Defaults
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => drawer.open({ type: 'permission-policy-diagnostics' })}
                    >
                      Inspect member policy
                    </Button>
                  </>
                )}
              </div>
            }
          />
          <div className="grid gap-4 rounded-xl border bg-surface-raised p-4">
            <div className="grid gap-2">
              <p className="type-body font-medium">Model access</p>
              <div className="flex flex-wrap gap-2">{defaultBadges}</div>
            </div>
            {showNamedPolicies && (
              <div className="grid gap-2 border-t pt-4">
                <p className="type-body font-medium">Agent permissions and client configuration</p>
                <dl className="type-label grid gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <dt>Agent permissions</dt>
                    <dd className="text-muted-foreground">
                      {defaultNamedPolicy('agent_permissions') ?? 'None'}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt>Client configuration</dt>
                    <dd className="text-muted-foreground">
                      {defaultNamedPolicy('client_configuration') ?? 'None'}
                    </dd>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </section>
      )}

      <section className="grid gap-4">
        <SectionHeader
          title="Groups"
          description="Assign members to a group to combine the group's policies with the defaults."
          actions={
            canManage ? (
              <Button onClick={() => drawer.open({ type: 'group-details', mode: 'create' })}>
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
                managerGroups.map(group => (
                  <div
                    key={group.id}
                    className="group/row relative flex min-h-14 items-center gap-3 border-b px-4 py-2.5 last:border-b-0 hover:bg-surface-hover"
                  >
                    <button
                      type="button"
                      className="focus-visible:ring-ring absolute inset-0 z-0 cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-default"
                      disabled={!canManage}
                      aria-label={`Edit ${group.name}`}
                      onClick={() =>
                        drawer.open({ type: 'group-details', mode: 'edit', groupId: group.id })
                      }
                    />
                    <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="type-body font-medium">{group.name}</span>
                        <Badge variant="filled">
                          {group.memberIds.length}{' '}
                          {group.memberIds.length === 1 ? 'member' : 'members'}
                        </Badge>
                        {group.policies.length > 0 && (
                          <Badge variant="outline">
                            {group.policies
                              .map(policy => organizationGroupPolicyDefinition(policy.type).label)
                              .join(', ')}
                          </Badge>
                        )}
                      </div>
                      {group.description && (
                        <span className="type-label text-muted-foreground block truncate">
                          {group.description}
                        </span>
                      )}
                    </div>
                    {showNamedPolicies && groupNamedPolicies(group.id).length > 0 && (
                      <div className="pointer-events-none relative z-10 flex flex-wrap items-center justify-end gap-2">
                        {groupNamedPolicies(group.id).map(policy => (
                          <NamedPolicyBadge
                            key={policy.id}
                            kind={policy.kind}
                            name={policy.name}
                            onSelect={() =>
                              drawer.open({
                                type: 'group-details',
                                mode: 'edit',
                                groupId: group.id,
                              })
                            }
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
                ))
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
                <Button
                  onClick={() =>
                    drawer.open({
                      type: 'named-policy-editor',
                      policyId: null,
                      defaultKind: 'agent_permissions',
                    })
                  }
                >
                  <Plus className="size-4" />
                  Create policy
                </Button>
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
                    className="group/row flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 last:border-b-0 hover:bg-surface-hover"
                  >
                    <div className="grid gap-0.5">
                      <p className="type-body font-medium break-words">{policy.name}</p>
                      <p className="type-label text-muted-foreground">
                        {namedPolicyKindLabels[policy.kind]} ·{' '}
                        {policy.attachments.length
                          ? `${policy.attachments.length} ${policy.attachments.length === 1 ? 'attachment' : 'attachments'}`
                          : 'Unlinked'}
                      </p>
                    </div>
                    {canManage && writesEnabled && (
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
                              {policy.attachments.length > 0
                                ? 'Unlink this policy before deleting it.'
                                : 'This removes the named policy.'}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction
                              variant="destructive"
                              disabled={
                                policy.attachments.length > 0 || deletePolicyMutation.isPending
                              }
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

export function OrganizationGroupsPage(props: { organizationId: string; role: OrganizationRole }) {
  return (
    <OrganizationGroupsDrawerStackProvider organizationId={props.organizationId}>
      <GroupsPageContent {...props} />
    </OrganizationGroupsDrawerStackProvider>
  );
}
