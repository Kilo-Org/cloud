/* eslint-disable max-lines -- one form: the wrapper that owns the durable draft, the loading shape it gates a create on, and the body that seeds from it */
import { type Href, useNavigation, useRouter } from 'expo-router';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  GroupModelAccessField,
  GroupModelAccessSheet,
} from '@/components/organization/group-model-access-sheet';
import { GroupMemberPicker } from '@/components/organization/group-member-picker';
import {
  canonicalOrgGroupModelAccessDraft,
  isOrgGroupFormDirty,
  isOrgGroupFormDraft,
  normalizeOrgGroupMemberSearchQuery,
  ORG_GROUP_DESCRIPTION_MAX_LENGTH,
  ORG_GROUP_MEMBER_SEARCH_DEBOUNCE_MS,
  ORG_GROUP_NAME_MAX_LENGTH,
  type OrgGroupFormDraft,
  orgGroupFormExit,
  type OrgGroupModelAccessDraft,
  orgGroupModelAccessPoliciesForCreate,
  orgGroupModelAccessUpdate,
  orgGroupNameError,
  savedOrgGroupModelAccess,
  selectOrgGroupMemberPickerState,
  sortOrgGroupMemberIds,
  toggleOrgGroupMember,
  toggleOrgGroupMembers,
} from '@/components/organization/org-group-form-model';
import { OrgFormActions } from '@/components/organization/org-form-actions';
import { useMetadataLeaveGuard } from '@/components/profiles/use-metadata-leave-guard';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { SearchField } from '@/components/ui/search-field';
import { Skeleton } from '@/components/ui/skeleton';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useFormFieldScroll } from '@/lib/hooks/use-form-field-scroll';
import {
  type OrgGroup,
  useOrgGroupMemberSearch,
  useOrgGroupMutations,
} from '@/lib/hooks/use-org-groups-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { armLeaveSettle } from '@/lib/navigation/leave-settle';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { dedupeById } from '@/lib/query/dedupe-by-id';
import { orgGroupFormDraftKey } from '@/lib/persist/drafts';
import { type FormDraftState, useFormDraft } from '@/lib/persist/use-form-draft';

const GROUPS_LIST_PATH = '/(app)/(tabs)/(3_profile)/organization/groups' as const;
const GROUP_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/group-form' as const;

/**
 * The route name the Groups list registers in the profile tab's Stack. Expo
 * Router names a screen after its file below the declaring layout, the way the
 * organization hub resolves its `index` name (`organization-navigation.ts`).
 */
const GROUPS_LIST_ROUTE_NAME = 'groups';

/** The navigation object a screen of a Stack sees. */
type StackNavigation = {
  getState: () => { index: number; routes: { key: string; name: string }[] };
  isFocused: () => boolean;
};

/** The branch of `useFormDraft` a mounted body reads. */
type FormDraft<T> = Extract<FormDraftState<T>, { kind: 'ready' }>;

type GroupFormProps = Readonly<{
  organizationId: string;
  /** Whether the reader may change the plan; it picks the refusal's sentence. */
  canManageBilling?: boolean;
  /** The group being edited, or undefined to create one. */
  group: OrgGroup | undefined;
}>;

/**
 * One organization group, created or edited, on top of the form's durable draft.
 *
 * A device language change that flips the text direction reloads the JS bundle
 * (`apply-language.ts`), which kills the React tree without running its cleanup,
 * so the fields' text and the member selection live in the encrypted draft store
 * as well as in their refs. This wrapper owns that store: it loads the draft
 * under the current account and the group's own key, and hands the body the
 * loaded value.
 */
export function GroupForm({ organizationId, canManageBilling = false, group }: GroupFormProps) {
  const { userId, isLoading: isIdentityLoading } = useCurrentUserId();
  const draft = useFormDraft<OrgGroupFormDraft>({
    userId,
    isIdentityLoading,
    entityKey: orgGroupFormDraftKey(organizationId, group?.id ?? null),
    validate: isOrgGroupFormDraft,
  });
  // A create gated on the draft and an edit does not: a create has nothing to
  // show without it — there is no server record — so it holds its loading state
  // until the store answers and its uncontrolled fields seed once, never
  // twice; an edit already has the server row, so it shows that at once and the
  // body applies a restored draft only while the person has not typed.
  if (group === undefined && draft.kind === 'loading') {
    return <GroupFormSkeleton />;
  }

  return (
    <GroupFormBody
      organizationId={organizationId}
      canManageBilling={canManageBilling}
      group={group}
      draft={{
        kind: 'ready',
        value: draft.kind === 'ready' ? draft.value : null,
        save: draft.save,
        clear: draft.clear,
      }}
    />
  );
}

/**
 * The create form's shape while its stored draft loads: the name row, the
 * description block, the model access control, then the action bar.
 */
function GroupFormSkeleton() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.groups.create')} />
      <View className={SCREEN_BODY_CLASS}>
        <Skeleton className="h-11 rounded-lg" />
        <Skeleton className="h-20 rounded-lg" />
        <Skeleton className="h-12 rounded-lg" />
        <Skeleton className="h-11 rounded-lg" />
      </View>
    </View>
  );
}

type GroupFormBodyProps = Readonly<{
  organizationId: string;
  /** Whether the reader may change the plan; it picks the refusal's sentence. */
  canManageBilling: boolean;
  group: OrgGroup | undefined;
  draft: FormDraft<OrgGroupFormDraft>;
}>;

/**
 * One organization group, created or edited.
 *
 * A create carries the name, description and any chosen model access policy;
 * the members belong to a record that exists, so the form offers them once the
 * group is saved and opens the new group for exactly that step. An edit saves
 * the metadata together with the member selection and any changed model access
 * policy in the one `updateDetails` call the web panel makes.
 *
 * The route admits an owner or admin only — the mutations are
 * `organizationAdminMutationProcedure` — and hands this form the group it resolves.
 */
function GroupFormBody({ organizationId, canManageBilling, group, draft }: GroupFormBodyProps) {
  const { save: saveDraft } = draft;
  const router = useRouter();
  const navigation = useNavigation<StackNavigation>();
  const popOnce = usePopOnce();
  const stackSafeReplace = useStackSafeReplace();
  const { t } = useTranslation();
  const mutations = useOrgGroupMutations(organizationId, canManageBilling);
  const initialModelAccess = useMemo(() => savedOrgGroupModelAccess(group), [group]);
  const initial = useMemo(
    () =>
      group === undefined
        ? null
        : {
            name: group.name,
            description: group.description ?? '',
            memberIds: sortOrgGroupMemberIds(group.memberIds),
            modelAccess: initialModelAccess,
          },
    [group, initialModelAccess]
  );
  // The best content this body already has: the restored draft, else the group
  // it edits, else an empty create form.
  const restored = draft.value;
  const seedModelAccess = canonicalOrgGroupModelAccessDraft(
    restored?.modelAccess ?? initialModelAccess
  );
  const seed: OrgGroupFormDraft = {
    name: restored?.name ?? initial?.name ?? '',
    description: restored?.description ?? initial?.description ?? '',
    memberIds: sortOrgGroupMemberIds(restored?.memberIds ?? initial?.memberIds ?? []),
    memberQuery: restored?.memberQuery ?? '',
    modelAccess: seedModelAccess,
  };
  const nameRef = useRef(seed.name);
  const descriptionRef = useRef(seed.description);
  const memberSearchRef = useRef(seed.memberQuery);
  const [memberIds, setMemberIds] = useState<readonly string[]>(seed.memberIds);
  const memberIdsRef = useRef(memberIds);
  const [modelAccess, setModelAccess] = useState<OrgGroupModelAccessDraft>(seedModelAccess);
  const modelAccessRef = useRef(seedModelAccess);
  const [modelAccessSheetOpen, setModelAccessSheetOpen] = useState(false);
  const [memberQuery, setMemberQuery] = useState(seed.memberQuery);
  const [searchQuery, setSearchQuery] = useState(
    normalizeOrgGroupMemberSearchQuery(seed.memberQuery)
  );
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [nameError, setNameError] = useState<'required' | 'tooLong' | null>(null);
  const [dirty, setDirty] = useState(false);
  // A restored draft that arrived after this body mounted re-seeds the
  // uncontrolled fields and the search by remounting them under this key.
  const [applyGeneration, setApplyGeneration] = useState(0);
  // Set by the first edit of any field: a restored draft never overwrites text
  // the person typed.
  const touchedRef = useRef(false);
  // A draft that already seeded the mount (or the create's gate) is applied.
  const appliedRef = useRef(draft.value !== null);
  const { scrollRef, fieldLayout, scrollToField } = useFormFieldScroll<'name'>();
  const saving = mutations.create.isPending || mutations.updateDetails.isPending;
  const removing = mutations.remove.isPending;
  const busy = saving || removing;
  const guard = useMetadataLeaveGuard({ enabled: true, saving: busy, onDiscard: draft.clear });
  const handleDirtyChange = guard.handleDirtyChange;
  const { confirm, dialog } = useConfirmDialog();
  const memberSearch = useOrgGroupMemberSearch({
    organizationId,
    query: searchQuery,
    enabled: group !== undefined,
  });

  const syncDirty = useCallback(
    (
      nextMemberIds: readonly string[] = memberIdsRef.current,
      nextModelAccess: OrgGroupModelAccessDraft = modelAccessRef.current
    ) => {
      const next = isOrgGroupFormDirty(
        {
          name: nameRef.current,
          description: descriptionRef.current,
          memberIds: nextMemberIds,
          modelAccess: nextModelAccess,
        },
        initial
      );
      setDirty(next);
      // Reported on every edit, not only on a change of this form's own verdict: a
      // caller-driven leave whose pop the navigator dropped leaves the form mounted
      // with `dirty` still true while the guard stands down, so a gated report would
      // never re-arm it and a later Back would leave silently with the draft. The
      // hook's `setState` bails out on an unchanged value, so repeating the verdict
      // costs nothing.
      handleDirtyChange(next);
    },
    [handleDirtyChange, initial]
  );

  /** The whole form into the durable draft, since a reload runs no cleanup. */
  const saveDraftValues = useCallback(
    (
      nextMemberIds: readonly string[] = memberIdsRef.current,
      nextMemberQuery: string = memberSearchRef.current,
      nextModelAccess: OrgGroupModelAccessDraft = modelAccessRef.current
    ) => {
      touchedRef.current = true;
      saveDraft({
        name: nameRef.current,
        description: descriptionRef.current,
        memberIds: nextMemberIds,
        memberQuery: nextMemberQuery,
        modelAccess: nextModelAccess,
      });
    },
    [saveDraft]
  );

  /** One edit of the saved fields: the guard's verdict, then the draft. */
  const editValues = useCallback(
    (
      nextMemberIds: readonly string[] = memberIdsRef.current,
      nextModelAccess: OrgGroupModelAccessDraft = modelAccessRef.current
    ) => {
      syncDirty(nextMemberIds, nextModelAccess);
      saveDraftValues(nextMemberIds, memberSearchRef.current, nextModelAccess);
    },
    [saveDraftValues, syncDirty]
  );

  const cancelPendingSearch = useCallback(() => {
    if (searchTimerRef.current !== null) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingSearch, [cancelPendingSearch]);

  /**
   * Commit the member search after a pause; an empty or restored query commits
   * at once so clearing the field or reopening a draft never waits on a timer.
   */
  const commitMemberSearch = useCallback(
    (rawQuery: string, immediate: boolean) => {
      cancelPendingSearch();
      const normalized = normalizeOrgGroupMemberSearchQuery(rawQuery);
      if (immediate || normalized.length === 0) {
        setSearchQuery(normalized);
        return;
      }
      searchTimerRef.current = setTimeout(() => {
        searchTimerRef.current = null;
        setSearchQuery(normalized);
      }, ORG_GROUP_MEMBER_SEARCH_DEBOUNCE_MS);
    },
    [cancelPendingSearch]
  );

  // The guard arms from the mount, not from the first keystroke: a body that
  // opened on a restored draft (the reload this draft exists for) would
  // otherwise let a Back leave without asking.
  useEffect(() => {
    syncDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one mount verdict over the content the body opened with
  }, []);

  // The restored draft that arrived after an edit body mounted: applied once,
  // and only while the person has not typed into any field.
  useEffect(() => {
    const arrived = draft.value;
    if (arrived === null || touchedRef.current || appliedRef.current) {
      return;
    }
    appliedRef.current = true;
    const arrivedMemberIds = sortOrgGroupMemberIds(arrived.memberIds);
    const arrivedModelAccess = canonicalOrgGroupModelAccessDraft(
      arrived.modelAccess ?? initialModelAccess
    );
    nameRef.current = arrived.name;
    descriptionRef.current = arrived.description;
    memberSearchRef.current = arrived.memberQuery;
    memberIdsRef.current = arrivedMemberIds;
    modelAccessRef.current = arrivedModelAccess;
    setMemberIds(arrivedMemberIds);
    setModelAccess(arrivedModelAccess);
    setMemberQuery(arrived.memberQuery);
    commitMemberSearch(arrived.memberQuery, true);
    setApplyGeneration(generation => generation + 1);
    syncDirty(arrivedMemberIds, arrivedModelAccess);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the restored value: the refs are one mutable object and the setters are stable
  }, [draft.value]);

  const leaveToList = () => {
    guard.leaveWithoutAsking(() => {
      // A save can settle after the reader left for another tab, which keeps
      // this stack mounted but blurred. Leaving then would arm the global
      // one-Back window the blurred tab never spends and dismiss a route that
      // is not the app's focused scene, swallowing the reader's Back; the
      // group already landed, so the settle needs no navigation.
      if (!navigation.isFocused()) {
        return;
      }
      const state = navigation.getState();
      const exit = orgGroupFormExit({
        routes: state.routes,
        currentIndex: state.index,
        listRouteName: GROUPS_LIST_ROUTE_NAME,
      });
      // The save or delete landed, so the leave targets the list. A pop-to over
      // the list beneath truncates every screen above it — including a create
      // form this screen replaced on the first save, whose retire can be lost —
      // so the reader never lands on a stale New-group form. The dismissal arms
      // the same one-Back window a self-pop arms (`usePopOnce`), naming the
      // list route the pop-to reveals: a press that lands while this pop
      // animates belongs to the form that is leaving, so one Back still closes
      // one screen.
      if (exit.kind === 'list') {
        armLeaveSettle(exit.listRouteKey);
        router.dismissTo(GROUPS_LIST_PATH as Href);
        return;
      }
      if (exit.kind === 'back') {
        popOnce();
        return;
      }
      stackSafeReplace.replace(GROUPS_LIST_PATH as Href);
    });
  };

  // The draft became the saved record (or the record is gone), so its stored
  // copy goes before the screen leaves.
  const leaveAfterSave = () => {
    draft.clear();
    leaveToList();
  };

  const visibleMembers = useMemo(
    () => dedupeById((memberSearch.data?.pages ?? []).flatMap(page => page.members)),
    [memberSearch.data]
  );
  const visibleMemberIds = useMemo(() => visibleMembers.map(member => member.id), [visibleMembers]);
  const selectedMemberIds = useMemo(() => new Set(memberIds), [memberIds]);
  const allVisibleSelected = useMemo(
    () => visibleMembers.length > 0 && visibleMemberIds.every(id => selectedMemberIds.has(id)),
    [selectedMemberIds, visibleMemberIds, visibleMembers.length]
  );
  const memberPicker = useMemo(
    () =>
      selectOrgGroupMemberPickerState(
        {
          isPending: memberSearch.isPending,
          isError: memberSearch.isError,
          hasData: memberSearch.data !== undefined,
        },
        visibleMembers.length
      ),
    [memberSearch.data, memberSearch.isError, memberSearch.isPending, visibleMembers.length]
  );
  const onToggleAll = useCallback(
    (selected: boolean) => {
      const toggled = toggleOrgGroupMembers(memberIdsRef.current, visibleMemberIds, selected);
      memberIdsRef.current = toggled;
      setMemberIds(toggled);
      editValues(toggled);
    },
    [editValues, visibleMemberIds]
  );
  const onToggleMember = useCallback(
    (memberId: string, selected: boolean) => {
      const toggled = toggleOrgGroupMember(memberIdsRef.current, memberId, selected);
      memberIdsRef.current = toggled;
      setMemberIds(toggled);
      editValues(toggled);
    },
    [editValues]
  );
  const onModelAccessChange = useCallback(
    (next: OrgGroupModelAccessDraft) => {
      modelAccessRef.current = next;
      setModelAccess(next);
      editValues(memberIdsRef.current, next);
    },
    [editValues]
  );
  const { fetchNextPage, isFetchingNextPage } = memberSearch;
  const onLoadMore = useCallback(() => {
    if (isFetchingNextPage) {
      return;
    }
    void fetchNextPage();
  }, [fetchNextPage, isFetchingNextPage]);
  const save = () => {
    const name = nameRef.current.trim();
    const description = descriptionRef.current.trim();
    const found = orgGroupNameError(name);
    setNameError(found);
    if (found !== null) {
      scrollToField('name');
      return;
    }
    const payload = { name, description: description.length === 0 ? null : description };
    if (group === undefined) {
      const policies = orgGroupModelAccessPoliciesForCreate(modelAccessRef.current);
      mutations.create.mutate(
        { ...payload, ...(policies.length > 0 ? { policies } : {}) },
        {
          onSuccess: created => {
            draft.clear();
            // Members belong to a group that exists, so the created group opens
            // its own form for that step instead of dropping the selection. The
            // form it replaces is retired once that push has landed: swapping two
            // screens of one native stack in a single commit is the other Android
            // Fabric crash that `stack-safe-replace` exists for.
            guard.leaveWithoutAsking(() => {
              stackSafeReplace.replace({
                pathname: GROUP_FORM_PATH,
                params: { groupId: created.result.id },
              });
            });
          },
        }
      );
      return;
    }
    const modelPolicy = orgGroupModelAccessUpdate(initialModelAccess, modelAccessRef.current);
    mutations.updateDetails.mutate(
      {
        groupId: group.id,
        ...payload,
        userIds: memberIds,
        ...(modelPolicy === undefined ? {} : { modelPolicy }),
      },
      { onSuccess: leaveAfterSave }
    );
  };

  const remove = () => {
    if (group === undefined) {
      return;
    }
    confirm({
      title: t('organization.groups.deleteTitle'),
      message: t('organization.groups.deleteMessage'),
      confirmLabel: t('organization.groups.deleteAction'),
      onConfirm: () => {
        mutations.remove.mutate({ groupId: group.id }, { onSuccess: leaveAfterSave });
      },
    });
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={group === undefined ? t('organization.groups.create') : group.name} />
      <TabScreenScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        {/* Keyed by the applied draft: a remount re-reads every `defaultValue`
            from the refs and re-arms the search, which a live uncontrolled
            input would ignore. */}
        <Fragment key={applyGeneration}>
          <FormField
            label={t('organization.groups.nameLabel')}
            required
            containerOnLayout={fieldLayout('name')}
            defaultValue={nameRef.current}
            maxLength={ORG_GROUP_NAME_MAX_LENGTH}
            disabled={busy}
            error={
              nameError === null
                ? undefined
                : t(
                    nameError === 'required'
                      ? 'organization.groups.nameRequired'
                      : 'organization.groups.nameTooLong'
                  )
            }
            onChangeText={value => {
              nameRef.current = value;
              editValues();
              if (nameError !== null && orgGroupNameError(value) === null) {
                setNameError(null);
              }
            }}
          />
          <FormField
            label={t('organization.groups.descriptionLabel')}
            defaultValue={descriptionRef.current}
            multiline
            textAlignVertical="top"
            maxLength={ORG_GROUP_DESCRIPTION_MAX_LENGTH}
            className="min-h-20 leading-[1.25rem]"
            disabled={busy}
            onChangeText={value => {
              descriptionRef.current = value;
              editValues();
            }}
          />

          <GroupModelAccessField
            value={modelAccess}
            onChange={onModelAccessChange}
            onOpenSheet={() => {
              setModelAccessSheetOpen(true);
            }}
            disabled={busy}
          />

          {group === undefined ? null : (
            <View className="gap-2">
              <FormFieldLabel label={t('organization.groups.membersLabel')} />
              <SearchField
                accessibilityLabel={t('organization.groups.membersLabel')}
                placeholder={t('organization.groups.searchMembers')}
                defaultValue={memberSearchRef.current}
                hasText={memberQuery !== ''}
                onChangeText={value => {
                  memberSearchRef.current = value;
                  setMemberQuery(value);
                  commitMemberSearch(value, false);
                  // The search is not a saved field, so the guard's verdict stays
                  // the metadata's; the draft still records it, because a reload
                  // that lost the filter would look like a different list.
                  saveDraftValues(memberIdsRef.current, value);
                }}
              />
              <GroupMemberPicker
                picker={memberPicker}
                error={memberSearch.error}
                isRetrying={memberSearch.isFetching}
                onRetry={() => void memberSearch.refetch()}
                searchQuery={searchQuery}
                visibleMembers={visibleMembers}
                memberIds={memberIds}
                allVisibleSelected={allVisibleSelected}
                busy={busy}
                hasMore={memberSearch.hasNextPage}
                isLoadingMore={memberSearch.isFetchingNextPage}
                loadMoreFailed={memberSearch.isFetchNextPageError}
                onLoadMore={onLoadMore}
                onToggleAll={onToggleAll}
                onToggleMember={onToggleMember}
              />
            </View>
          )}
        </Fragment>

        <OrgFormActions
          saving={saving}
          removing={removing}
          disabled={busy || !dirty}
          deleteLabel={group === undefined ? undefined : t('organization.groups.deleteAction')}
          onSave={save}
          onDelete={remove}
        />
      </TabScreenScrollView>
      <GroupModelAccessSheet
        visible={modelAccessSheetOpen}
        initial={modelAccess}
        onApply={onModelAccessChange}
        onClose={() => {
          setModelAccessSheetOpen(false);
        }}
      />
      {dialog}
      {guard.dialog}
    </View>
  );
}
