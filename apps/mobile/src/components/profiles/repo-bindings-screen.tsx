/* eslint-disable max-lines -- one screen owns the virtualized bindings list, the Add flow, both pickers, and the permission-gated read-error states */
import { FlashList } from '@shopify/flash-list';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';
import { toast } from 'sonner-native';

import { EmptyState } from '@/components/empty-state';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import { type ProfileOwnerChoice } from '@/components/profiles/profile-owner-model';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { RepoBindingsAddForm } from '@/components/profiles/repo-bindings-add-form';
import {
  chosenProfileOf,
  type ChosenRepo,
  pickerEmptyDescriptionKey,
} from '@/components/profiles/repo-bindings-add-model';
import { ProfilePickerSheet } from '@/components/profiles/repo-bindings-profile-sheet';
import { type RepoOption, repositoryOptionKey } from '@/components/profiles/repo-bindings-model';
import {
  repoBindingKey,
  RepoBindingRow,
  RepoBindingsSkeleton,
  useRepoBindingRowUnbind,
} from '@/components/profiles/repo-bindings-rows';
import { RepoPickerSheet } from '@/components/profiles/repo-picker-sheet';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  TAB_SCREEN_TRAILING_GAP,
  TabScreenScrollView,
  useTabScreenFrame,
} from '@/components/tab-screen';
import { GitBranch, Plus } from '@/components/ui/icons';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { useAgentProfileMetadataList } from '@/lib/hooks/use-agent-profiles';
import { useOrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import {
  useRepoBindingMutations,
  useRepoBindings,
  useRepoOptions,
} from '@/lib/hooks/use-repo-bindings';
import { useRepoPickerSearch } from '@/lib/hooks/use-repo-picker-search';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_DP } from '@/lib/layout';
import { getNewProfilePath, type ProfileManagementStack } from '@/lib/profile-agent-navigation';
import { connectedServicesHref } from '@/lib/profile-navigation';
import { type ProfileExternalOpener } from '@/lib/profile-route-stack';
import { hasUsableMessage } from '@/lib/usable-error-message';

type RepoBindingListItem = Readonly<{
  repoFullName: string;
  platform: string;
  profileName: string;
}>;

const listStyle = { flex: 1 } satisfies ViewStyle;
// FlashList ignores `contentContainerClassName`, and passing a content style
// suppresses NativeWind's content-container classes, so the body's 14pt gutter
// and 10.5pt (`pt-3`) top pad live on the numeric content style.
const listContentStyle = {
  paddingHorizontal: SCREEN_GUTTER_DP,
  paddingTop: 10.5,
  paddingBottom: TAB_SCREEN_TRAILING_GAP,
} satisfies ViewStyle;

/**
 * The repo bindings screen: every default profile binding for the context, with
 * a per-row remove and an Add default form (repo picker + profile picker). The
 * Add action stays disabled until both a repo and a profile are chosen — the
 * web dialog's behaviour — so no invalid submit is possible. Selection is a tap
 * in a native sheet; there is no drag anywhere.
 */
export function RepoBindingsScreen({
  organizationId,
  stack,
  openedFrom,
  backFallback,
}: Readonly<{
  organizationId?: string;
  /** The Stack this screen is mounted in; its create screen opens in it too. */
  stack: ProfileManagementStack;
  /**
   * The outside screen that opened this one. The create form it opens carries
   * the same marker, so the form returns to it on `back` and is not given a
   * profiles list this screen never had.
   */
  openedFrom?: ProfileExternalOpener;
  /** Where the header's Back lands when the screen opens with no history to pop. */
  backFallback?: Href;
}>) {
  const router = useRouter();
  const { t } = useTranslation();
  const colors = useThemeColors();
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const bindingsQuery = useRepoBindings(organizationId);
  const committedConnectivity = useCommittedConnectivityStatus();
  const readError = selectProfileReadErrorView({
    error: bindingsQuery.error,
    connectivity: committedConnectivity,
  });
  const { bind, unbind } = useRepoBindingMutations(organizationId);
  // Personal scope is always manageable; an organization bind, unbind or
  // profile create needs a manage role, and the server rejects them without
  // one. `resolving` is not yet a refusal, so the slot that holds those actions
  // waits for the role instead of claiming the read-only sentence.
  const profilePermission = useOrganizationProfilePermission(organizationId);
  // The server refuses an organization bind and unbind without the manage role
  // (`ensureOrganizationManageAccess`), so the screen withholds those controls
  // instead of offering a write that comes back rejected.
  const canManage = profilePermission === 'allowed';
  // A terminal read failure means the screen is not showing this profile's
  // bindings at all, so the header must not offer to add one.
  const readErrorTerminal = bindingsQuery.isError && !readError.showRetry;

  const [isAdding, setIsAdding] = useState(false);
  // The picker needs the active scope's profile metadata only while the Add
  // flow is open, so the screen does not read a profile list on mount, while
  // viewing or unbinding rows, or for a member who cannot open Add.
  const profileList = useAgentProfileMetadataList(organizationId, isAdding);
  const [selectedRepo, setSelectedRepo] = useState<RepoOption | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [profilePickerOpen, setProfilePickerOpen] = useState(false);

  // The Add flow belongs to the permission and the read it opened under, and
  // the screen can learn either while that flow is on screen: the sheets are
  // native sheets over this route, so the route keeps focus and nothing else
  // closes them. The flow therefore lasts only as long as the permission that
  // allows it and a read that was not answered terminally, and closing it here
  // keeps every control it presents in step with the slot that decides whether
  // Add is offered. A terminal read failure removes the form and the header's
  // create control, so an open sheet would sit over a state that no longer
  // offers it.
  useEffect(() => {
    if (canManage && !readErrorTerminal) {
      return;
    }
    setSelectedRepo(null);
    setSelectedProfileId('');
    setIsAdding(false);
    setRepoPickerOpen(false);
    setProfilePickerOpen(false);
  }, [canManage, readErrorTerminal]);

  const repoPickerSearch = useRepoPickerSearch(repoPickerOpen);
  const repoOptions = useRepoOptions(organizationId, repoPickerOpen, {
    search: repoPickerSearch.query,
  });
  const handleRepoSearchChange = repoPickerSearch.onSearchChange;
  const handleRepoLoadMore = repoOptions.loadMore;
  const profileChoices = profileList.profiles;
  const selectedRepoKey = selectedRepo === null ? null : repositoryOptionKey(selectedRepo);
  const chosenRepo: ChosenRepo =
    selectedRepo === null ? { kind: 'none' } : { kind: 'chosen', repo: selectedRepo };
  const chosenProfile = chosenProfileOf(selectedProfileId, profileChoices);
  const canAdd = chosenRepo.kind === 'chosen' && chosenProfile.kind === 'chosen' && !bind.isPending;
  // The picker opens only from the Add control, which the slot withholds
  // without the manage role, so its empty state names the profile this
  // context lists and never who may create one.
  const pickerEmptyDescription = t(pickerEmptyDescriptionKey(organizationId));
  // The create form starts on the owner whose profiles this context lists.
  const createOwner: ProfileOwnerChoice =
    organizationId === undefined ? 'personal' : 'organization';

  const openProfileCreator = () => {
    setProfilePickerOpen(false);
    router.push(
      getNewProfilePath(stack, {
        owner: createOwner,
        returnTo: 'back',
        // The form must create the profile in the organization whose list this
        // picker shows, which is this screen's scope, not necessarily the
        // account that is active elsewhere in the app.
        ...(organizationId === undefined ? {} : { organizationId }),
        ...(openedFrom === undefined ? {} : { openedFrom }),
      })
    );
  };

  const resetAdd = () => {
    setSelectedRepo(null);
    setSelectedProfileId('');
    setIsAdding(false);
  };

  const handleAdd = async () => {
    if (chosenRepo.kind !== 'chosen' || chosenProfile.kind !== 'chosen') {
      return;
    }
    const { repo } = chosenRepo;
    const { profile } = chosenProfile;
    try {
      await bind.mutateAsync({
        profileId: profile.id,
        repoFullName: repo.fullName,
        platform: repo.platform,
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.repoBindings.addFailed'));
      }
      return;
    }
    toast.success(t('profiles.repoBindings.addedToast', { repo: repo.fullName }));
    resetAdd();
  };

  const handleRowUnbind = useRepoBindingRowUnbind(unbind, t);

  const bindings = bindingsQuery.bindings;
  const hasBindings = !bindingsQuery.isError && !bindingsQuery.isLoading && bindings.length > 0;
  const isRemoving = unbind.isPending;
  const renderItem = useCallback(
    ({ item, index }: { item: RepoBindingListItem | undefined; index: number }) => {
      if (item === undefined) {
        return null;
      }
      return (
        <RowGroupItem
          leadingTile
          position={rowGroupPosition({ first: index === 0, last: index === bindings.length - 1 })}
        >
          <RepoBindingRow
            repoFullName={item.repoFullName}
            platform={item.platform}
            profileName={item.profileName}
            isRemoving={isRemoving}
            {...(canManage ? { onRemove: handleRowUnbind } : {})}
          />
        </RowGroupItem>
      );
    },
    [bindings.length, canManage, handleRowUnbind, isRemoving]
  );

  const isEmpty = !bindingsQuery.isError && !bindingsQuery.isLoading && bindings.length === 0;
  // An empty list with no form open is the whole surface: its own state carries
  // the Add action, and a member's state says why it has none instead of a
  // second sentence under the copy.
  const emptySurface = isEmpty && !isAdding;
  // A read-only viewer is told the rule instead of an action the screen withholds.
  const readOnlyDescription =
    profilePermission === 'read-only' ? t('profiles.organizationRoleRequired') : undefined;

  // A read-only member's retryable failure keeps the manage sentence under the
  // error, so that case stays a banner in the body; a terminal read hides that
  // slot and the manager's own read has none, so the error owns the surface.
  // The add form lives in the body too, so an open one keeps it.
  const readErrorOwnsSurface =
    bindingsQuery.isError && (readErrorTerminal || profilePermission !== 'read-only') && !isAdding;
  const errorState = (
    <QueryError
      variant={readError.variant}
      placement={readErrorOwnsSurface ? 'center' : 'top'}
      title={readError.titleKey ? t(readError.titleKey) : undefined}
      message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
      onRetry={readError.showRetry ? () => void bindingsQuery.refetch() : undefined}
      isRetrying={bindingsQuery.isRefetching}
    />
  );
  const addFormProps = {
    chosenRepo,
    chosenProfile,
    isPending: bind.isPending,
    canAdd,
    onPickRepo: () => {
      setRepoPickerOpen(true);
    },
    onPickProfile: () => {
      setProfilePickerOpen(true);
    },
    onCancel: resetAdd,
    onAdd: () => void handleAdd(),
  };
  const manageSlot = readErrorTerminal ? null : (
    <ProfileManageSlot permission={profilePermission}>
      {isAdding ? <RepoBindingsAddForm {...addFormProps} /> : null}
    </ProfileManageSlot>
  );
  const manageFooter =
    !readErrorTerminal && (isAdding || profilePermission === 'read-only') ? (
      <View className="pt-6">{manageSlot}</View>
    ) : null;
  const listOrBody = hasBindings ? (
    <Animated.View className="flex-1" style={frameStyle} onLayout={measureFrame}>
      <FlashList<RepoBindingListItem>
        style={listStyle}
        data={bindings}
        keyExtractor={repoBindingKey}
        renderItem={renderItem}
        contentContainerStyle={listContentStyle}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        ListFooterComponent={manageFooter}
      />
    </Animated.View>
  ) : (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
      showsVerticalScrollIndicator={false}
    >
      {bindingsQuery.isError ? errorState : null}
      {!bindingsQuery.isError && bindingsQuery.isLoading ? <RepoBindingsSkeleton /> : null}
      {manageSlot}
    </TabScreenScrollView>
  );

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('profiles.repoBindings.title')}
        backFallback={backFallback}
        headerRight={
          canManage && !readErrorTerminal ? (
            <IconButton
              accessibilityLabel={t('profiles.repoBindings.add')}
              onPress={() => {
                setIsAdding(true);
              }}
            >
              <Plus size={22} color={colors.foreground} />
            </IconButton>
          ) : undefined
        }
      />
      {emptySurface ? (
        <EmptyState
          icon={GitBranch}
          title={t('profiles.repoBindings.empty')}
          // The empty state must not name an action the screen withholds: a
          // member cannot add a default, so its state names the role instead.
          description={
            canManage ? t('profiles.repoBindings.emptyDescription') : readOnlyDescription
          }
        />
      ) : null}
      {/* Nothing sits under a read that owns the surface, so it centres in the
          band the header and the bottom band leave. */}
      {readErrorOwnsSurface ? errorState : null}
      {emptySurface || readErrorOwnsSurface ? null : listOrBody}

      {repoPickerOpen ? (
        <RepoPickerSheet
          repositories={repoOptions.repositories}
          providers={repoOptions.providers}
          isLoading={repoOptions.isLoading}
          isError={repoOptions.isError}
          error={repoOptions.error}
          onRetry={() => {
            repoOptions.refetch();
          }}
          selectedKey={selectedRepoKey}
          search={repoPickerSearch.search}
          onSearchChange={handleRepoSearchChange}
          hasMore={repoOptions.hasMore}
          isFetchingMore={repoOptions.isFetchingMore}
          onLoadMore={handleRepoLoadMore}
          onSelect={repo => {
            setSelectedRepo(repo);
            repoPickerSearch.reset();
            setRepoPickerOpen(false);
          }}
          onClose={() => {
            repoPickerSearch.reset();
            setRepoPickerOpen(false);
          }}
          connectedServicesHref={connectedServicesHref(organizationId)}
        />
      ) : null}

      {profilePickerOpen ? (
        <ProfilePickerSheet
          profiles={profileChoices}
          isLoading={profileList.isLoading}
          isError={profileList.isError}
          error={profileList.error}
          isRefetching={profileList.isRefetching}
          selectedProfileId={selectedProfileId}
          emptyDescription={pickerEmptyDescription}
          onCreateProfile={canManage ? openProfileCreator : undefined}
          onRetry={() => {
            void profileList.refetch();
          }}
          onSelect={profileId => {
            setSelectedProfileId(profileId);
            setProfilePickerOpen(false);
          }}
          onClose={() => {
            setProfilePickerOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}
