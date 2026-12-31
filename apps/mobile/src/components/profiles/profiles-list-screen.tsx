import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type Href, useRouter } from 'expo-router';
import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';

import { EmptyState, StateAction } from '@/components/empty-state';
import {
  buildProfileListItems,
  buildProfileSections,
  type ProfileListItem,
} from '@/components/profiles/profile-list-model';
import { useProfileOwnerLabel } from '@/components/profiles/profile-owner-heading';
import { profileOrganizationId, profileOwnerType } from '@/components/profiles/profile-owner-model';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  TAB_SCREEN_TRAILING_GAP,
  TabScreenScrollView,
  useTabScreenFrame,
} from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { IconButton } from '@/components/ui/icon-button';
import {
  Building2,
  GitBranch,
  type LucideIcon,
  Plus,
  SlidersHorizontal,
  Star,
  User,
} from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RowGroup, RowGroupItem } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeader } from '@/components/ui/section-header';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type AgentProfileListItem, useAgentProfileList } from '@/lib/hooks/use-agent-profiles';
import { useOrganization } from '@/lib/organization-context';
import {
  getNewProfilePath,
  getProfileOverviewPath,
  getRepoBindingsPath,
  type ProfileManagementStack,
} from '@/lib/profile-agent-navigation';
import { cn } from '@/lib/utils';

type ProfileItem = Extract<ProfileListItem<AgentProfileListItem>, { kind: 'profile' }>;

const listStyle = { flex: 1 } satisfies ViewStyle;

/**
 * The row's leading icon names its owner, as the web list row does: a building
 * for an organization profile, a person for a personal one.
 */
function ownerIcon(profile: AgentProfileListItem): LucideIcon {
  return profileOwnerType(profile) === 'organization' ? Building2 : User;
}

/**
 * Content-shaped loading rows: the row primitive's own skeleton, so the swap to
 * real rows does not move the screen.
 */
function ProfileListSkeleton() {
  return (
    <RowGroup>
      {[0, 1, 2].map(index => (
        <RowSkeleton key={index} tile subtitle />
      ))}
    </RowGroup>
  );
}
const ProfileRowCell = memo(function ProfileRowCell({
  item,
  primaryColor,
  onOpenProfile,
}: Readonly<{
  item: ProfileItem;
  primaryColor: string;
  onOpenProfile: (profile: AgentProfileListItem) => void;
}>) {
  const { profile } = item;
  const handlePress = useCallback(() => {
    onOpenProfile(profile);
  }, [onOpenProfile, profile]);
  return (
    <View className="px-4">
      <RowGroupItem position={item.position} leadingTile>
        <ConfigureRow
          icon={ownerIcon(profile)}
          title={profile.name}
          // The default mark sits beside the name, so the row keeps its
          // chevron: the destination and the state are two different things,
          // and the star had replaced the one cue that said the row opens.
          titleBadge={
            item.isDefault ? <Star size={14} color={primaryColor} fill={primaryColor} /> : undefined
          }
          subtitle={item.subtitle || undefined}
          subtitleNumberOfLines={2}
          accessibilityLabel={item.accessibilityLabel}
          onPress={handlePress}
        />
      </RowGroupItem>
    </View>
  );
});

const RepoDefaultsRowCell = memo(function RepoDefaultsRowCell({
  title,
  accessibilityLabel,
  onPress,
}: Readonly<{ title: string; accessibilityLabel: string; onPress: () => void }>) {
  return (
    <View className="px-4">
      <RowGroupItem position="only" leadingTile>
        <ConfigureRow
          icon={GitBranch}
          title={title}
          // The visible label is shortened under the section header, so the
          // row's own name carries the full destination instead.
          accessibilityLabel={accessibilityLabel}
          onPress={onPress}
        />
      </RowGroupItem>
    </View>
  );
});

export function ProfilesListScreen({
  stack,
  backFallback,
}: Readonly<{
  /** The Stack this screen is mounted in; the rows it opens stay in it. */
  stack: ProfileManagementStack;
  /** Where the header's Back lands when the list opens with no history to pop. */
  backFallback?: Href;
}>) {
  const router = useRouter();
  const { t } = useTranslation();
  const ownerLabel = useProfileOwnerLabel();
  const colors = useThemeColors();
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const { organizationId: storedOrganizationId, isLoaded } = useOrganization();
  const organizationId = storedOrganizationId ?? undefined;
  const isOrgContext = organizationId !== undefined;
  const {
    orgProfiles,
    personalProfiles,
    effectiveDefaultId,
    isLoading,
    isError,
    error,
    isRefetching,
    refetch,
  } = useAgentProfileList(organizationId, { enabled: isLoaded });
  // Reactive: a connectivity commit re-renders the error variant selection.
  const committedConnectivity = useCommittedConnectivityStatus();
  // An access outcome is terminal: naming it keeps the screen from reporting a
  // server fault and offering a Retry that cannot succeed.
  const listError = selectProfileReadErrorView({
    error: isError ? error : undefined,
    connectivity: committedConnectivity,
  });

  const sections = useMemo(
    () => buildProfileSections({ orgProfiles, personalProfiles, isOrgContext }),
    [orgProfiles, personalProfiles, isOrgContext]
  );
  const items = useMemo(
    () => buildProfileListItems({ sections, organizationId, effectiveDefaultId, t, ownerLabel }),
    [sections, organizationId, effectiveDefaultId, t, ownerLabel]
  );
  // Wait for the stored organization before choosing the list context, so a
  // personal list never flashes before the organization list.
  // A manual refetch bypasses `enabled`, so both refresh gestures stay inert
  // until the organization selection settles.
  const refreshList = useCallback(() => {
    if (isLoaded) {
      void refetch();
    }
  }, [isLoaded, refetch]);

  const openNewProfile = useCallback(() => {
    router.push(getNewProfilePath(stack));
  }, [router, stack]);

  const openProfile = useCallback(
    (profile: AgentProfileListItem) => {
      router.push(
        getProfileOverviewPath(profile.id, {
          organizationId: profileOrganizationId(organizationId, profile),
          stack,
        })
      );
    },
    [router, organizationId, stack]
  );

  /**
   * The repo-defaults screen lists this context's bindings, so the list that
   * names the context opens it. The list is the route's parent, so its stack
   * repair finds it beneath and Back returns here; only the composer passes
   * `openedFrom`, which is what opts a caller out of that repair.
   */
  const openRepoBindings = useCallback(() => {
    router.push(getRepoBindingsPath({ organizationId, stack }));
  }, [router, organizationId, stack]);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ProfileListItem<AgentProfileListItem> | undefined>) => {
      if (!item) {
        return null;
      }
      switch (item.kind) {
        case 'section-heading':
        case 'repo-heading': {
          return (
            <View className={cn('px-4 pb-3', index > 0 && 'pt-6')}>
              <SectionHeader label={item.label} />
            </View>
          );
        }
        case 'profile': {
          return (
            <ProfileRowCell item={item} primaryColor={colors.primary} onOpenProfile={openProfile} />
          );
        }
        case 'repo-defaults': {
          return (
            <RepoDefaultsRowCell
              title={item.title}
              accessibilityLabel={item.accessibilityLabel}
              onPress={openRepoBindings}
            />
          );
        }
        default: {
          const _exhaustive: never = item;
          return _exhaustive;
        }
      }
    },
    [colors.primary, openProfile, openRepoBindings]
  );

  const keyExtractor = useCallback(
    (item: ProfileListItem<AgentProfileListItem> | undefined, index: number) =>
      item?.key ?? String(index),
    []
  );

  const getItemType = useCallback((item: ProfileListItem<AgentProfileListItem>) => item.kind, []);

  const errorBanner = isError ? (
    <QueryError
      variant={listError.variant}
      placement="top"
      className="pt-0"
      title={listError.titleKey ? t(listError.titleKey) : undefined}
      message={listError.descriptionKey ? t(listError.descriptionKey) : undefined}
      onRetry={listError.showRetry ? refreshList : undefined}
      isRetrying={isRefetching}
    />
  ) : null;

  const refreshControl = (
    <RefreshControl
      refreshing={isRefetching}
      onRefresh={refreshList}
      colors={[colors.mutedForeground]}
      tintColor={colors.mutedForeground}
    />
  );

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('profiles.title')}
        backFallback={backFallback}
        headerRight={
          <IconButton onPress={openNewProfile} accessibilityLabel={t('profiles.newProfile')}>
            <Plus size={22} color={colors.foreground} />
          </IconButton>
        }
      />
      {isLoaded && !isLoading && sections.length > 0 ? (
        <Animated.View className="flex-1" style={frameStyle} onLayout={measureFrame}>
          <FlashList
            style={listStyle}
            data={items}
            renderItem={renderItem}
            keyExtractor={keyExtractor}
            getItemType={getItemType}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            refreshControl={refreshControl}
            ListHeaderComponent={
              isError ? (
                <View className="px-4 pb-6 pt-3">{errorBanner}</View>
              ) : (
                <View className="pt-3" />
              )
            }
            ListFooterComponent={
              <View style={{ height: TAB_SCREEN_TRAILING_GAP }} pointerEvents="none" />
            }
          />
        </Animated.View>
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {/* A failed refetch keeps the cached rows usable: the error banner
              sits above the content and only replaces it when there is nothing
              to show. The variant comes from the tRPC code, so an access denial
              is never reported as a server fault, and a terminal code offers
              no Retry action. */}
          {errorBanner}
          {!isError && (!isLoaded || isLoading) && <ProfileListSkeleton />}
          {!isError && isLoaded && !isLoading && sections.length === 0 && (
            <EmptyState
              icon={SlidersHorizontal}
              title={t('profiles.emptyTitle')}
              description={t('profiles.emptyDescription')}
              placement="top"
              action={
                <StateAction
                  label={t('profiles.newProfile')}
                  icon={Plus}
                  onPress={openNewProfile}
                />
              }
            />
          )}
        </TabScreenScrollView>
      )}
    </View>
  );
}
