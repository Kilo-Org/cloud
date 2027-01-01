import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { toast } from 'sonner-native';

import { RepoPickerSheet } from '@/components/profiles/repo-picker-sheet';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { ProfileRowIdentity, profileRowLabel } from '@/components/profiles/profile-row-identity';
import {
  PROFILE_REPO_PINS_PAGE_SIZE,
  type RepoBindingPlatform,
  type RepoOption,
  repoPlatformBadge,
  repoPlatformLabelKey,
  visibleRepoBindings,
} from '@/components/profiles/repo-bindings-model';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Link2, Trash2 } from '@/components/ui/icons';
import { ROW_FRAME_CLASS } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  useRepoBindingMutations,
  useRepoBindings,
  useRepoOptions,
} from '@/lib/hooks/use-repo-bindings';
import { useRepoPickerSearch } from '@/lib/hooks/use-repo-picker-search';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { connectedServicesHref } from '@/lib/profile-navigation';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import {
  COMPACT_CONTROL_BOX_CLASS,
  COMPACT_CONTROL_HIT_SLOP_DP,
  ROW_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import { hasUsableMessage } from '@/lib/usable-error-message';
import { cn } from '@/lib/utils';

/** The section's label, description and first row while the bindings load. */
function RepoPinsSkeleton() {
  return (
    <View className="gap-3">
      {/* The shared header twin holds the header's own row and the action's
          band, so the section cannot grow when the bindings land. */}
      <SectionHeaderSkeleton action />
      <Skeleton className="h-3 w-56 rounded bg-muted-soft" />
      <RowGroup>
        <RowSkeleton subtitle trailingControl />
      </RowGroup>
    </View>
  );
}

/**
 * The `Pinned to repositories` section on the profile Overview: the repos this
 * profile is bound to, with a `Pin a repo` action and a per-row unbind. Ports
 * the web `RepoPinsSection` (`ProfilesListDialog.tsx:895-1144`) to the phone:
 * tap-to-pick, no drag. The loading skeleton reserves the section's space so
 * the Overview does not jump when the bindings land.
 */
export function ProfileRepoPinsSection({
  profileId,
  organizationId,
  canManage,
}: Readonly<{ profileId: string; organizationId?: string; canManage: boolean }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const bindingsQuery = useRepoBindings(organizationId, profileId);
  const committedConnectivity = useCommittedConnectivityStatus();
  const readError = selectProfileReadErrorView({
    error: bindingsQuery.error,
    connectivity: committedConnectivity,
  });
  const { bind, unbind } = useRepoBindingMutations(organizationId);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerSearch = useRepoPickerSearch(pickerOpen);
  const repoOptions = useRepoOptions(organizationId, pickerOpen, {
    search: pickerSearch.query,
  });
  const handleRepoSearchChange = pickerSearch.onSearchChange;
  const handleRepoLoadMore = repoOptions.loadMore;
  // Keyed by profile so a reused screen starts the new profile at the first
  // page during this render, without briefly mounting the previous expanded
  // page count.
  const [pageState, setPageState] = useState({
    profileId,
    visibleCount: PROFILE_REPO_PINS_PAGE_SIZE,
  });
  const visibleCount =
    pageState.profileId === profileId ? pageState.visibleCount : PROFILE_REPO_PINS_PAGE_SIZE;
  const pinnedPage = visibleRepoBindings(bindingsQuery.bindings, visibleCount);
  const pinned = pinnedPage.visible;
  const showLoadMore = pinnedPage.hasMore;

  const loadMore = () => {
    setPageState(previous => ({
      profileId,
      visibleCount:
        (previous.profileId === profileId ? previous.visibleCount : PROFILE_REPO_PINS_PAGE_SIZE) +
        PROFILE_REPO_PINS_PAGE_SIZE,
    }));
  };

  // A terminal read failure means the section is not showing this profile's
  // pins at all, so its action and the sheet it opens are withheld. The sheet's
  // own state closes with the read that offered it: leaving it set would
  // reopen it without a tap if the same key later answered successfully.
  const readErrorTerminal = bindingsQuery.isError && !readError.showRetry;
  useEffect(() => {
    if (readErrorTerminal) {
      setPickerOpen(false);
    }
  }, [readErrorTerminal]);

  const handlePin = async (repo: RepoOption) => {
    pickerSearch.reset();
    setPickerOpen(false);
    try {
      await bind.mutateAsync({
        profileId,
        repoFullName: repo.fullName,
        platform: repo.platform,
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.repoBindings.pinFailed'));
      }
      return;
    }
    toast.success(t('profiles.repoBindings.pinnedToast', { repo: repo.fullName }));
  };

  const handleUnbind = async (repoFullName: string, platform: RepoBindingPlatform) => {
    try {
      await unbind.mutateAsync({ repoFullName, platform });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.repoBindings.unbindFailed'));
      }
      return;
    }
    toast.success(t('profiles.repoBindings.unboundToast'));
  };

  if (bindingsQuery.isLoading && !bindingsQuery.isError) {
    return <RepoPinsSkeleton />;
  }

  let body = null;
  if (bindingsQuery.isError) {
    body = (
      <QueryError
        variant={readError.variant}
        placement="top"
        title={readError.titleKey ? t(readError.titleKey) : undefined}
        message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
        onRetry={readError.showRetry ? () => void bindingsQuery.refetch() : undefined}
        isRetrying={bindingsQuery.isRefetching}
      />
    );
  } else if (pinned.length === 0) {
    // An empty section still draws its card: the message sits in the row the
    // first pin would take, so the surface reads as a group with nothing in it
    // rather than two loose lines between the cards around it.
    body = (
      <RowGroup>
        <View className={ROW_FRAME_CLASS}>
          <Text variant="caption">{t('profiles.repoBindings.pinnedEmpty')}</Text>
        </View>
      </RowGroup>
    );
  } else {
    body = (
      <>
        <RowGroup>
          {pinned.map(binding => (
            <View
              key={`${binding.repoFullName}-${binding.platform}`}
              className={cn(ROW_TARGET_CLASS, 'flex-row items-center gap-3 px-4 py-3')}
            >
              <Link2 size={14} color={colors.mutedForeground} />
              {/* One identity element, first, as the profile's bindings rows read:
                  the repository and its provider, then the control that unbinds it. */}
              <ProfileRowIdentity
                label={profileRowLabel(
                  binding.repoFullName,
                  t(repoPlatformLabelKey(binding.platform))
                )}
              >
                <Text variant="mono" className="text-xs" numberOfLines={1}>
                  {binding.repoFullName}
                </Text>
              </ProfileRowIdentity>
              <Eyebrow>{repoPlatformBadge(binding.platform)}</Eyebrow>
              {canManage ? (
                <Pressable
                  className={cn(COMPACT_CONTROL_BOX_CLASS, '-me-2 active:opacity-70')}
                  // The compact box pulls its own end margin, so the glyph ends
                  // level with the leading icon's inset while the row keeps one
                  // text line; the slop carries the touch reach to 48 dp inside
                  // the row.
                  hitSlop={COMPACT_CONTROL_HIT_SLOP_DP}
                  accessibilityRole="button"
                  accessibilityLabel={t('profiles.repoBindings.removeForRepo', {
                    repo: binding.repoFullName,
                  })}
                  disabled={unbind.isPending}
                  onPress={() => {
                    void handleUnbind(
                      binding.repoFullName,
                      binding.platform as RepoBindingPlatform
                    );
                  }}
                >
                  <Trash2 size={16} color={colors.mutedForeground} />
                </Pressable>
              ) : null}
            </View>
          ))}
        </RowGroup>
        {showLoadMore ? (
          <View className="items-center pt-1">
            <Button
              size="sm"
              variant="outline"
              onPress={loadMore}
              accessibilityLabel={t('common.loadMore')}
            >
              <Text>{t('common.loadMore')}</Text>
            </Button>
          </View>
        ) : null}
      </>
    );
  }

  return (
    <Section
      label={t('profiles.repoBindings.pinnedTitle')}
      actionLabel={t('profiles.repoBindings.pinRepo')}
      actionHidden={!canManage || readErrorTerminal}
      actionDisabled={bind.isPending}
      onActionPress={() => {
        if (!bind.isPending) {
          setPickerOpen(true);
        }
      }}
    >
      <Text variant="caption">{t('profiles.repoBindings.pinnedDescription')}</Text>
      {body}
      {pickerOpen && !readErrorTerminal ? (
        <RepoPickerSheet
          repositories={repoOptions.repositories}
          providers={repoOptions.providers}
          isLoading={repoOptions.isLoading}
          isError={repoOptions.isError}
          error={repoOptions.error}
          onRetry={() => {
            repoOptions.refetch();
          }}
          selectedKey={null}
          search={pickerSearch.search}
          onSearchChange={handleRepoSearchChange}
          hasMore={repoOptions.hasMore}
          isFetchingMore={repoOptions.isFetchingMore}
          onLoadMore={handleRepoLoadMore}
          onSelect={repo => {
            void handlePin(repo);
          }}
          onClose={() => {
            pickerSearch.reset();
            setPickerOpen(false);
          }}
          connectedServicesHref={connectedServicesHref(organizationId)}
        />
      ) : null}
    </Section>
  );
}
