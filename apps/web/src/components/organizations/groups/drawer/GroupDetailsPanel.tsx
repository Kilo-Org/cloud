'use client';

import type { DrawerStackHelpers } from '@/components/drawer';
import { hasVisibleText } from '@kilocode/app-shared/text';
import {
  findOrganizationGroupPolicy,
  type OrganizationGroupModelAccessPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import {
  MAX_NAMED_POLICY_DRAFTS,
  type NamedPolicyDraft,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';
import {
  modelAccessModeLabels,
  type ModelAccessPolicyTarget,
} from '@/components/organizations/groups/policies/model-access/model-access.definition.client';
import {
  NAMED_POLICY_KINDS,
  namedPolicyKindLabels,
  newNamedPolicy,
  organizationLockChange,
  type NamedPolicyEditorValue,
  type NamedPolicyKind,
} from '@/components/organizations/groups/policies/permission-policy/named-policy-ui';
import { PermissionPolicySupportNotice } from '@/components/organizations/groups/policies/permission-policy/PermissionPolicySupportNotice';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { getQueryErrorCode } from '@/lib/trpc/query-error';
import { useTRPC } from '@/lib/trpc/utils';
import type { OrganizationGroupsDrawerRef } from './types';

const EMPTY_GROUP_ID = '00000000-0000-0000-0000-000000000000';
const MEMBER_SEARCH_DEBOUNCE_MS = 200;
const MEMBER_SEARCH_MAX_LENGTH = 100;

export function toggleVisibleMemberSelection(
  current: string[],
  visibleMemberIds: string[],
  checked: boolean
): string[] {
  return checked
    ? [...new Set([...current, ...visibleMemberIds])]
    : current.filter(id => !visibleMemberIds.includes(id));
}

type GroupModelAccessMode = 'default' | OrganizationGroupModelAccessPolicy['data']['mode'];
type NamedPolicySelections = Partial<Record<NamedPolicyKind, string | null>>;
type PolicyDraft = NamedPolicyEditorValue & {
  id: string;
  isNew: boolean;
  expectedPolicyRevision?: number;
};

function isIncompatiblePolicy(policy: object): policy is { compatible: false } {
  return 'compatible' in policy && policy.compatible === false;
}

function modelPolicyForMode(
  mode: Exclude<GroupModelAccessMode, 'default'>
): OrganizationGroupModelAccessPolicy {
  return {
    type: 'model_access',
    data: mode === 'selected' ? { mode, model_allow_list: [], provider_allow_list: [] } : { mode },
  };
}

export function GroupDetailsPanel({
  organizationId,
  entry,
  helpers,
}: {
  organizationId: string;
  entry: Extract<OrganizationGroupsDrawerRef, { type: 'group-details' }>;
  helpers: DrawerStackHelpers<OrganizationGroupsDrawerRef>;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isDefaults = entry.mode === 'defaults';
  const modelAccessTarget: ModelAccessPolicyTarget = isDefaults ? 'default' : 'group';
  const canEdit = !isDefaults || entry.canEdit;
  const { showNamedPolicies } = entry;
  const groupQuery = useQuery({
    ...trpc.organizations.groups.get.queryOptions({
      organizationId,
      groupId: entry.mode === 'edit' ? entry.groupId : EMPTY_GROUP_ID,
    }),
    enabled: entry.mode === 'edit',
  });
  const settingsQuery = useQuery({
    ...trpc.organizations.groups.getPolicySettings.queryOptions({ organizationId }),
    enabled: isDefaults,
  });
  const namedPolicyApi = trpc.organizations.groups.adminPermissionPolicy;
  const namedPoliciesQuery = useQuery({
    ...namedPolicyApi.list.queryOptions({ organizationId }),
    enabled: showNamedPolicies,
  });
  const group = entry.mode === 'edit' ? groupQuery.data?.group : undefined;
  const namedPolicies = namedPoliciesQuery.data?.policies ?? [];
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [memberSearch, setMemberSearch] = useState('');
  const debouncedMemberSearch = useDebouncedValue(memberSearch.trim(), MEMBER_SEARCH_DEBOUNCE_MS);
  const membersQuery = useQuery({
    ...trpc.organizations.groups.searchMembers.queryOptions({
      organizationId,
      query: debouncedMemberSearch,
    }),
    enabled: !isDefaults,
    placeholderData: keepPreviousData,
  });
  const [draftModelMode, setDraftModelMode] = useState<GroupModelAccessMode>();
  const [draftModelSelection, setDraftModelSelection] =
    useState<OrganizationGroupModelAccessPolicy>();
  const [draftNamedPolicies, setDraftNamedPolicies] = useState<NamedPolicySelections>({});
  const [policyDrafts, setPolicyDrafts] = useState<PolicyDraft[]>([]);
  const policyOptions = [
    ...namedPolicies.map(policy => policyDrafts.find(draft => draft.id === policy.id) ?? policy),
    ...policyDrafts.filter(draft => draft.isNew),
  ];
  const atDraftLimit = policyDrafts.length >= MAX_NAMED_POLICY_DRAFTS;
  const savedModelPolicy = findOrganizationGroupPolicy(
    (isDefaults ? settingsQuery.data?.defaultPolicies : group?.policies) ?? [],
    'model_access'
  );
  const savedModelMode = savedModelPolicy?.data.mode ?? 'default';
  const modelMode = draftModelMode ?? savedModelMode;
  const selectedModelPolicy =
    draftModelSelection ??
    (savedModelPolicy?.data.mode === 'selected'
      ? savedModelPolicy
      : modelPolicyForMode('selected'));
  const selection = selectedModelPolicy.data;
  const modelCount = selection.mode === 'selected' ? selection.model_allow_list.length : 0;
  const providerCount = selection.mode === 'selected' ? selection.provider_allow_list.length : 0;
  const modelCountLabel = `${modelCount} ${modelCount === 1 ? 'model' : 'models'}`;
  const modelAccessSummary = providerCount
    ? `${modelCountLabel}, ${providerCount} ${providerCount === 1 ? 'provider' : 'providers'} enabled`
    : `${modelCountLabel} enabled`;
  const initializedGroupIdRef = useRef<string | null>(null);
  const expectedPolicyRevisionRef = useRef<number | undefined>(undefined);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (entry.mode !== 'create') return;
    const frame = requestAnimationFrame(() => nameInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [entry.mode]);

  useEffect(() => {
    if (
      entry.mode !== 'edit' ||
      !groupQuery.data ||
      initializedGroupIdRef.current === groupQuery.data.group.id
    )
      return;
    initializedGroupIdRef.current = groupQuery.data.group.id;
    expectedPolicyRevisionRef.current = groupQuery.data.policyRevision;
    setName(groupQuery.data.group.name);
    setDescription(groupQuery.data.group.description ?? '');
    setMemberIds(groupQuery.data.group.memberIds);
  }, [entry.mode, groupQuery.data]);

  const createMutation = useMutation(
    trpc.organizations.groups.create.mutationOptions({ onSuccess: invalidate })
  );
  const updateMutation = useMutation(
    trpc.organizations.groups.updateDetails.mutationOptions({ onSuccess: invalidate })
  );
  const updateDefaultsMutation = useMutation(
    trpc.organizations.groups.adminUpdateDefaultPolicies.mutationOptions({ onSuccess: invalidate })
  );
  const isSaving =
    createMutation.isPending || updateMutation.isPending || updateDefaultsMutation.isPending;
  const modelPolicyChanged =
    modelMode !== savedModelMode || (modelMode === 'selected' && draftModelSelection !== undefined);
  const namedPolicyAssignments: NamedPolicySelections = {};
  for (const kind of NAMED_POLICY_KINDS) {
    const policyId = draftNamedPolicies[kind];
    if (policyId !== undefined && policyId !== savedNamedPolicyId(kind)) {
      namedPolicyAssignments[kind] = policyId;
    }
  }

  async function invalidate() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.organizations.groups.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() }),
    ]);
  }

  function openModelEditor() {
    helpers.push({
      type: 'model-access-draft',
      target: modelAccessTarget,
      policy: selectedModelPolicy,
      onApply: setDraftModelSelection,
    });
  }

  function savedNamedPolicyId(kind: NamedPolicyKind) {
    return (
      namedPolicies.find(
        policy =>
          policy.kind === kind &&
          policy.attachments.some(attachment =>
            isDefaults
              ? attachment.type === 'default'
              : attachment.type === 'group' && attachment.groupId === group?.id
          )
      )?.id ?? null
    );
  }

  function selectNamedPolicy(kind: NamedPolicyKind, policyId: string | null) {
    setDraftNamedPolicies(current => ({ ...current, [kind]: policyId }));
  }

  function createPolicyDraft(kind: NamedPolicyKind) {
    const id = crypto.randomUUID();
    setPolicyDrafts(current => [
      ...current,
      {
        ...newNamedPolicy(kind, policyOptions),
        id,
        isNew: true,
      },
    ]);
    selectNamedPolicy(kind, id);
  }

  function openNamedPolicyEditor(policyId: string) {
    const localDraft = policyDrafts.find(draft => draft.id === policyId);
    let draftPolicy:
      | (NamedPolicyEditorValue & { id: string; expectedPolicyRevision?: number })
      | undefined;
    if (localDraft) {
      const { isNew: _isNew, ...rest } = localDraft;
      draftPolicy = rest;
    }
    helpers.push({
      type: 'named-policy-draft',
      policyId,
      ...(draftPolicy ? { policy: draftPolicy } : {}),
      onApply: (edited, expectedPolicyRevision) =>
        setPolicyDrafts(current => {
          const previous = current.find(draft => draft.id === policyId);
          const draft = {
            ...edited,
            id: policyId,
            isNew: previous?.isNew ?? false,
            expectedPolicyRevision,
          };
          return previous
            ? current.map(item => (item.id === draft.id ? draft : item))
            : [...current, draft];
        }),
    });
  }

  async function save() {
    if (!canEdit) return;
    const modelPolicy =
      modelMode === 'default'
        ? null
        : modelMode === 'selected'
          ? selectedModelPolicy
          : modelPolicyForMode(modelMode);
    const organizationLocksEnabled = namedPoliciesQuery.data?.organizationLocksEnabled === true;
    const namedPolicyDrafts = policyDrafts.map(
      ({
        isNew,
        id,
        kind,
        name,
        document,
        restrictToOrganization,
        expectedPolicyRevision,
        schema_version: _schemaVersion,
      }): NamedPolicyDraft => {
        const changes = {
          id,
          name,
          document,
          ...organizationLockChange(organizationLocksEnabled, restrictToOrganization),
        };
        return isNew
          ? { type: 'create', kind, ...changes }
          : {
              type: 'update',
              ...changes,
              ...(expectedPolicyRevision === undefined ? {} : { expectedPolicyRevision }),
            };
      }
    );
    const details = {
      organizationId,
      name,
      description: description || null,
      userIds: memberIds,
      namedPolicyAssignments,
      namedPolicyDrafts,
    };
    try {
      if (entry.mode === 'defaults') {
        await updateDefaultsMutation.mutateAsync({
          organizationId,
          modelPolicy: modelPolicyChanged ? modelPolicy : undefined,
          namedPolicyAssignments,
          namedPolicyDrafts,
        });
        toast.success('Default policies updated');
      } else if (entry.mode === 'create') {
        await createMutation.mutateAsync({
          ...details,
          policies: modelPolicy ? [modelPolicy] : [],
        });
        toast.success('Group created');
      } else {
        await updateMutation.mutateAsync({
          ...details,
          groupId: entry.groupId,
          modelPolicy: modelPolicyChanged ? modelPolicy : undefined,
          ...(expectedPolicyRevisionRef.current === undefined
            ? {}
            : { expectedPolicyRevision: expectedPolicyRevisionRef.current }),
        });
        toast.success('Group updated');
      }
      helpers.pop();
    } catch (error) {
      if (getQueryErrorCode(error) === 'CONFLICT') {
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.groups.pathKey() });
      }
      toast.error(
        error instanceof Error
          ? error.message
          : isDefaults
            ? 'Failed to save default policies'
            : 'Failed to save group'
      );
    }
  }

  if ((entry.mode === 'edit' && groupQuery.isLoading) || (isDefaults && settingsQuery.isLoading)) {
    return (
      <div className="grid gap-3 p-5">
        <Skeleton className="h-10" />
        <Skeleton className="h-40" />
      </div>
    );
  }
  if ((entry.mode === 'edit' && !groupQuery.data) || (isDefaults && !settingsQuery.data)) {
    return (
      <p role="alert" className="type-body text-status-destructive p-5">
        {isDefaults ? 'Unable to load default policies.' : 'Unable to load this group.'}
      </p>
    );
  }

  const visibleMembers = membersQuery.data?.members ?? [];
  const membersHasMore = membersQuery.data?.hasMore ?? false;
  const visibleMemberIds = visibleMembers.map(member => member.id);
  const selectedVisibleCount = visibleMemberIds.filter(id => memberIds.includes(id)).length;
  const allVisibleSelected =
    visibleMembers.length > 0 && selectedVisibleCount === visibleMembers.length;
  const isFilteringMembers = memberSearch.trim().length > 0;
  const isMembersLoading = membersQuery.isLoading || membersQuery.isPlaceholderData === true;
  const isMemberSearchDebouncing = memberSearch.trim() !== debouncedMemberSearch;
  const selectionDisabled =
    isSaving || isMembersLoading || membersQuery.isFetching === true || isMemberSearchDebouncing;
  const selectAllLabel = membersHasMore
    ? 'Select visible matches'
    : isFilteringMembers
      ? 'Select all matches'
      : 'Select all';

  // Selecting all applies to the current search results and leaves selections
  // outside the search window untouched.
  function toggleAllVisibleMembers(checked: boolean) {
    setMemberIds(current => toggleVisibleMemberSelection(current, visibleMemberIds, checked));
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-1 flex-col gap-5 p-5">
        {!isDefaults && (
          <section className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="group-name">Name</Label>
              <Input
                ref={nameInputRef}
                id="group-name"
                value={name}
                disabled={isSaving}
                maxLength={80}
                placeholder="e.g. Engineering"
                onChange={event => setName(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="group-description">Description</Label>
              <Textarea
                id="group-description"
                value={description}
                disabled={isSaving}
                maxLength={500}
                rows={2}
                placeholder="Optional"
                onChange={event => setDescription(event.target.value)}
              />
            </div>
          </section>
        )}

        <section className={isDefaults ? 'grid gap-3' : 'grid gap-3 border-t pt-5'}>
          {!isDefaults && (
            <h3 className="type-label text-muted-foreground uppercase tracking-wide">Policies</h3>
          )}
          {showNamedPolicies && namedPoliciesQuery.data?.managed === true && (
            <PermissionPolicySupportNotice />
          )}
          {!canEdit && <p className="type-label text-muted-foreground">Read only.</p>}
          {showNamedPolicies && namedPoliciesQuery.isError && (
            <p role="alert" className="type-label text-muted-foreground">
              Unable to load named policies.
            </p>
          )}
          {canEdit &&
            showNamedPolicies &&
            namedPoliciesQuery.data?.managed &&
            !namedPoliciesQuery.data.writesEnabled && (
              <p className="type-label text-muted-foreground">
                Agent permissions and client configuration are read only.
              </p>
            )}

          <div className="grid gap-1.5">
            <Label htmlFor="group-model-access">Model access</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={modelMode}
                disabled={!canEdit || isSaving}
                onValueChange={value => {
                  if (
                    value === 'default' ||
                    value === 'all' ||
                    value === 'none' ||
                    value === 'selected'
                  ) {
                    setDraftModelMode(value);
                  }
                }}
              >
                <SelectTrigger id="group-model-access" className="min-w-0 grow basis-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="z-[70]">
                  <SelectItem value="default">Use defaults</SelectItem>
                  <SelectSeparator />
                  {Object.entries(modelAccessModeLabels(modelAccessTarget)).map(([mode, label]) => (
                    <SelectItem key={mode} value={mode}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {modelMode === 'selected' && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canEdit || isSaving}
                  onClick={openModelEditor}
                >
                  Configure ({modelAccessSummary})
                </Button>
              )}
            </div>
          </div>

          {showNamedPolicies &&
            NAMED_POLICY_KINDS.map(kind => {
              const label = namedPolicyKindLabels[kind];
              const draftPolicyId = draftNamedPolicies[kind];
              const policyId =
                draftPolicyId === undefined ? savedNamedPolicyId(kind) : draftPolicyId;
              const options = policyOptions.filter(
                policy =>
                  policy.kind === kind && (!isIncompatiblePolicy(policy) || policy.id === policyId)
              );
              const selected = options.find(policy => policy.id === policyId);
              const editableSelected =
                selected && !isIncompatiblePolicy(selected) ? selected : undefined;
              const disabled = !canEdit || isSaving || !namedPoliciesQuery.data?.writesEnabled;
              return (
                <div key={kind} className="grid gap-1.5">
                  <Label htmlFor={`group-policy-${kind}`}>{label}</Label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      value={policyId ?? 'none'}
                      disabled={disabled}
                      onValueChange={value => {
                        if (value === 'create') createPolicyDraft(kind);
                        else selectNamedPolicy(kind, value === 'none' ? null : value);
                      }}
                    >
                      <SelectTrigger id={`group-policy-${kind}`} className="min-w-0 grow basis-48">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="z-[70]">
                        <SelectItem value="none">Use defaults</SelectItem>
                        <SelectItem value="create" disabled={atDraftLimit}>
                          Create {label.toLowerCase()} policy
                        </SelectItem>
                        {options.length > 0 && <SelectSeparator />}
                        {options.map(policy => (
                          <SelectItem
                            key={policy.id}
                            value={policy.id}
                            disabled={isIncompatiblePolicy(policy)}
                          >
                            {policy.name}
                            {isIncompatiblePolicy(policy) && ` (schema ${policy.schema_version})`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {editableSelected && (
                      <Button
                        type="button"
                        variant="outline"
                        aria-label={`Configure ${label.toLowerCase()} policy`}
                        disabled={
                          disabled ||
                          (atDraftLimit &&
                            !policyDrafts.some(draft => draft.id === editableSelected.id))
                        }
                        onClick={() => openNamedPolicyEditor(editableSelected.id)}
                      >
                        Configure
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          {policyDrafts.length > 0 && (
            <p className="type-label text-muted-foreground">
              {atDraftLimit ? 'Draft limit reached. ' : null}
              Policy drafts are not saved until you save this drawer.
            </p>
          )}
        </section>

        {!isDefaults && (
          <section className="grid gap-2 border-t pt-5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="type-label text-muted-foreground uppercase tracking-wide">Members</h3>
              <span className="type-label text-muted-foreground">{memberIds.length} selected</span>
            </div>
            <Input
              value={memberSearch}
              onChange={event => setMemberSearch(event.target.value)}
              placeholder="Search members"
              aria-label="Search members"
              maxLength={MEMBER_SEARCH_MAX_LENGTH}
            />
            <div className="overflow-hidden rounded-lg border">
              {!isMembersLoading && !membersQuery.isError && visibleMembers.length > 0 && (
                <label className="flex min-h-11 cursor-pointer items-center gap-3 border-b bg-muted/50 px-3 py-2">
                  <Checkbox
                    checked={
                      allVisibleSelected ? true : selectedVisibleCount > 0 ? 'indeterminate' : false
                    }
                    disabled={selectionDisabled}
                    aria-label={selectAllLabel}
                    onCheckedChange={toggleAllVisibleMembers}
                  />
                  <span className="type-label font-medium">{selectAllLabel}</span>
                  <span className="type-label text-muted-foreground ml-auto tabular-nums">
                    {selectedVisibleCount}/{visibleMembers.length}
                  </span>
                </label>
              )}
              {isMembersLoading ? (
                <p className="type-body text-muted-foreground px-3 py-4 text-center">
                  Loading members...
                </p>
              ) : membersQuery.isError ? (
                <p role="alert" className="type-body text-status-destructive px-3 py-4 text-center">
                  Unable to load members.
                </p>
              ) : visibleMembers.length === 0 ? (
                <p className="type-body text-muted-foreground px-3 py-4 text-center">
                  No members match your search.
                </p>
              ) : (
                visibleMembers.map(member => (
                  <label
                    key={member.id}
                    className="flex min-h-11 cursor-pointer items-center gap-3 border-b px-3 py-2 last:border-b-0 hover:bg-surface-hover"
                  >
                    <Checkbox
                      checked={memberIds.includes(member.id)}
                      disabled={selectionDisabled}
                      onCheckedChange={checked =>
                        setMemberIds(current =>
                          checked
                            ? [...new Set([...current, member.id])]
                            : current.filter(id => id !== member.id)
                        )
                      }
                    />
                    <span className="min-w-0">
                      <span className="type-body block truncate">
                        {member.name || member.email}
                      </span>
                      <span className="type-label text-muted-foreground block truncate">
                        {member.email}
                      </span>
                    </span>
                  </label>
                ))
              )}
            </div>
            {membersHasMore && !isMembersLoading && !membersQuery.isError && (
              <p className="type-label text-muted-foreground">
                Showing first 50 matches. Refine your search to see more.
              </p>
            )}
          </section>
        )}
      </div>
      <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-surface-raised px-5 py-3">
        <Button variant="outline" onClick={helpers.closeAll}>
          Close
        </Button>
        {canEdit && (
          <Button
            disabled={
              isSaving ||
              (isDefaults
                ? !modelPolicyChanged &&
                  Object.keys(namedPolicyAssignments).length === 0 &&
                  policyDrafts.length === 0
                : !hasVisibleText(name))
            }
            onClick={() => void save()}
          >
            {isSaving ? 'Saving...' : entry.mode === 'create' ? 'Create group' : 'Save changes'}
          </Button>
        )}
      </div>
    </div>
  );
}
