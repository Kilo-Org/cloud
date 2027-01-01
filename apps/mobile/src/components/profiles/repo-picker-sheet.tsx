/* eslint-disable max-lines -- the sheet owns its local and server-side search modes, empty/error states, and virtualized list in one surface */
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { type Href, useRouter } from 'expo-router';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState, StateAction } from '@/components/empty-state';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import {
  filterRepositoryOptions,
  type RepoOption,
  type RepoPickerProviders,
  repositoryOptionKey,
  selectRepoPickerView,
} from '@/components/profiles/repo-bindings-model';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Eyebrow } from '@/components/ui/eyebrow';
import { GitBranch, Lock, Plug, RotateCcw, SearchX, Unlock } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { CONTROL_TO_STATE_GAP_CLASS } from '@/lib/layout';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { cn } from '@/lib/utils';

// FlashList takes `style`/`contentContainerStyle` (never `className`), and the
// list fills the sheet's body. The row list owns the padded bottom previously
// carried by the ScrollView's `pb-4`.
const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentStyle = { paddingBottom: 16 } satisfies ViewStyle;

type RepoPickerSheetProps = Readonly<{
  repositories: readonly RepoOption[];
  isLoading: boolean;
  isError: boolean;
  /** The failed read's error, classified by the shared selector. */
  error: unknown;
  /**
   * Per-provider read states when the caller runs both providers. With them the
   * sheet shows whichever provider has succeeded immediately and treats a
   * failed sibling as a non-blocking banner; without them it keeps the
   * aggregate `isLoading`/`isError` gate for a single-provider caller.
   */
  providers?: RepoPickerProviders;
  onRetry: () => void;
  selectedKey: string | null;
  onSelect: (repo: RepoOption) => void;
  onClose: () => void;
  /**
   * Server-side mode: when `onSearchChange` is provided the caller filters and
   * paginates the provider snapshot, so the sheet renders `repositories`
   * directly instead of copying and filtering them in JavaScript.
   */
  search?: string;
  onSearchChange?: (search: string) => void;
  hasMore?: boolean;
  isFetchingMore?: boolean;
  onLoadMore?: () => void;
  /**
   * Where the empty state sends the reader to connect a repository service: the
   * Connected services screen for this scope, so a person with no repository to
   * pick is not left with an empty list and no way forward.
   */
  connectedServicesHref: Href;
}>;

/** Content-shaped rows in the same slot and height as a loaded repo row. */
function RepoPickerSkeleton() {
  return (
    <View className="gap-1">
      {[0, 1, 2, 3].map(index => (
        <RowSkeleton key={index} />
      ))}
    </View>
  );
}

/**
 * One repo option: a private/public lock, the full name, the provider badge and
 * a check on the selected row. The accessible name is the full name — plus the
 * localized privacy qualifier for a private row, because the lock is decorative
 * and a screen reader would otherwise read both kinds of row the same way.
 */
const RepoOptionRow = memo(function RepoOptionRow({
  repo,
  isSelected,
  onSelect,
}: Readonly<{ repo: RepoOption; isSelected: boolean; onSelect: (repo: RepoOption) => void }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const select = useCallback(() => {
    onSelect(repo);
  }, [onSelect, repo]);
  return (
    <ChoiceRow
      accessibleName={
        repo.private ? t('common.privateRepositoryA11y', { name: repo.fullName }) : repo.fullName
      }
      selected={isSelected}
      onPress={select}
    >
      <View className="min-w-0 flex-1 flex-row items-center gap-2">
        <View
          className="shrink-0"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {repo.private ? (
            <Lock size={14} color={colors.mutedForeground} />
          ) : (
            <Unlock size={14} color={colors.mutedForeground} />
          )}
        </View>
        <Text variant="mono" className="min-w-0 flex-1 text-xs" numberOfLines={1}>
          {repo.fullName}
        </Text>
        <Eyebrow>{repo.platform === 'gitlab' ? 'GL' : 'GH'}</Eyebrow>
      </View>
    </ChoiceRow>
  );
});

/**
 * The repo picker sheet: a search field over the merged GitHub + GitLab options
 * and one tap-to-select row per repository. Mounted only while open, so the
 * search text seeds fresh each time and the provider queries run only then.
 *
 * Rendered through `SessionPageSheet`, so it is a real presented sheet from
 * either call site (the bindings screen or the Overview pins section) rather
 * than content laid into the caller's column. The search field stays urgent
 * while the filtered list trails on `useDeferredValue`, so a typing burst over
 * a large repository list does not filter and reconcile rows on every key.
 * Selection is a tap; there is no drag anywhere in the flow.
 */
export function RepoPickerSheet({
  repositories,
  isLoading,
  isError,
  error,
  providers,
  onRetry,
  selectedKey,
  onSelect,
  onClose,
  search,
  onSearchChange,
  hasMore,
  isFetchingMore,
  onLoadMore,
  connectedServicesHref,
}: Readonly<RepoPickerSheetProps>) {
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const connectivity = useCommittedConnectivityStatus();
  const [localSearch, setLocalSearch] = useState('');
  const serverSide = onSearchChange !== undefined;
  const searchText = serverSide ? (search ?? localSearch) : localSearch;
  const deferredSearch = useDeferredValue(searchText);
  const visibleRepos = useMemo(
    () => (serverSide ? repositories : filterRepositoryOptions(repositories, deferredSearch)),
    [serverSide, repositories, deferredSearch]
  );
  const handleSearchChange = useCallback(
    (text: string) => {
      if (onSearchChange !== undefined) {
        onSearchChange(text);
      } else {
        setLocalSearch(text);
      }
    },
    [onSearchChange]
  );
  const handleEndReached = useCallback(() => {
    if (!serverSide || hasMore !== true || isFetchingMore === true) {
      return;
    }
    onLoadMore?.();
  }, [hasMore, isFetchingMore, onLoadMore, serverSide]);
  const providerView = providers === undefined ? null : selectRepoPickerView(providers);
  // A succeeded provider with no matching rows must not show the empty state
  // while its sibling is still pending: there may be matching rows on the way.
  const anyProviderPending =
    providers !== undefined && (providers.github.isPending || providers.gitlab.isPending);
  const showLoading =
    providerView === null
      ? isLoading
      : providerView.kind === 'loading' ||
        (providerView.kind === 'list' && visibleRepos.length === 0 && anyProviderPending);
  const showError = providerView === null ? isError : providerView.kind === 'error';
  const effectiveError = providerView?.kind === 'error' ? providerView.error : error;
  const readError = selectProfileReadErrorView({ error: effectiveError, connectivity });
  const showPartialErrorBanner =
    !showLoading &&
    providerView?.kind === 'list' &&
    providers !== undefined &&
    (providers.github.isError || providers.gitlab.isError);
  // The sheet presents in place and the caller unmounts it from `onClose`, so
  // the dismissal animation needs a `visible` of its own: closing sets it false,
  // the native sheet slides out, and the caller's close runs from the dismissal
  // report. The sheet therefore stays mounted through that animation.
  const [visible, setVisible] = useState(true);
  // A navigation waits for the same report: pushing while the native sheet is
  // still presented leaves the tap looking dead, because the push lands under a
  // sheet the reader cannot see past (`review-memory-proposal-sheet` and
  // `backend-settings-sheet` hand a route over this way too).
  const afterDismissRef = useRef<Href | null>(null);
  const listRef = useRef<FlashListRef<RepoOption>>(null);
  // `Sheet` forwards its own close edge — the finish of the close asked for
  // here — before the finished-dismissal report, so that edge only withdraws
  // the sheet. Clearing the queued route there would drop the navigation the
  // press asked for; `dismissed` owns it.
  const hide = () => {
    setVisible(false);
  };
  const close = (then?: Href) => {
    afterDismissRef.current = then ?? null;
    hide();
  };
  const dismissed = () => {
    const then = afterDismissRef.current;
    afterDismissRef.current = null;
    onClose();
    if (then !== null) {
      router.push(then);
    }
  };
  const isSearching = (serverSide ? searchText : deferredSearch).trim().length > 0;
  const handleSelect = useCallback(
    (repo: RepoOption) => {
      dismissSearchPickerKeyboard();
      onSelect(repo);
    },
    [onSelect]
  );
  // Hoisted so the virtualized list keeps one renderer identity across
  // unrelated sheet renders; FlashList's memoized cell compares `renderItem`
  // by identity before re-rendering a mounted row.
  const keyExtractor = useCallback(
    (repo: RepoOption | undefined, index: number) =>
      repo === undefined ? String(index) : repositoryOptionKey(repo),
    []
  );
  const renderItem = useCallback(
    ({ item }: { item: RepoOption | undefined }) => {
      // A stale index past the end of the rows when FlashList asks for one.
      if (item === undefined) {
        return null;
      }
      return (
        <RepoOptionRow
          repo={item}
          isSelected={repositoryOptionKey(item) === selectedKey}
          onSelect={handleSelect}
        />
      );
    },
    [handleSelect, selectedKey]
  );

  // Narrowing a scrolled list can leave the matching rows above the viewport,
  // so a changed query starts the results at the top.
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [deferredSearch]);

  let body = null;
  if (showLoading) {
    body = <RepoPickerSkeleton />;
  } else if (showError) {
    body = (
      <QueryError
        variant={readError.variant}
        placement="top"
        inset="gutter"
        // This sheet lists repositories, so the read's own load-failure title
        // names the repository list instead of the profiles one it defaults to.
        title={readError.titleKey === null ? undefined : t('common.couldNotLoadRepositories')}
        message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
        onRetry={readError.showRetry ? onRetry : undefined}
      />
    );
  } else if (visibleRepos.length === 0) {
    body = (
      <EmptyState
        placement="top"
        compact
        inset="gutter"
        className={CONTROL_TO_STATE_GAP_CLASS}
        icon={isSearching ? SearchX : GitBranch}
        title={
          isSearching ? t('common.noRepositoriesFound') : t('agentChat.repoPicker.noRepositories')
        }
        description={
          isSearching
            ? t('agents.sessionList.tryDifferentSearch')
            : t('agentChat.repoPicker.noRepositoriesDescription')
        }
        action={
          isSearching ? undefined : (
            <StateAction
              label={t('integrations.sectionTitle')}
              icon={Plug}
              onPress={() => {
                close(connectedServicesHref);
              }}
            />
          )
        }
      />
    );
  }

  return (
    <SessionPageSheet visible={visible} onClose={hide} onDismiss={dismissed}>
      <SheetHeader
        title={t('profiles.repoBindings.repo')}
        onDone={() => {
          close();
        }}
        onCancel={() => {
          close();
        }}
        doneLabel={t('common.done')}
        cancelLabel={t('common.cancel')}
        topInset="ios-page-sheet"
      />
      <SearchField
        className="mx-4 my-3"
        placeholder={t('profiles.repoBindings.search')}
        hasText={searchText !== ''}
        onChangeText={handleSearchChange}
      />
      {providers === undefined ? null : (
        // The slot stays mounted at the height of its row and Retry, so a
        // sibling failing or recovering never shifts the list below it.
        <View
          className={cn(
            'mx-4 mb-3 flex-row items-center justify-between gap-2',
            STATE_ACTION_CLASS
          )}
        >
          {showPartialErrorBanner ? (
            <>
              <AccessibleStatus
                message={t('common.couldNotLoadRepositories')}
                tone="status"
                className="min-w-0 flex-1 text-xs"
              />
              {readError.showRetry ? (
                <StateAction
                  label={t('common.retry')}
                  icon={RotateCcw}
                  emphasis="quiet"
                  onPress={onRetry}
                />
              ) : null}
            </>
          ) : null}
        </View>
      )}
      {body === null ? (
        <FlashList<RepoOption>
          ref={listRef}
          nestedScrollEnabled
          style={listStyle}
          contentContainerStyle={listContentStyle}
          data={visibleRepos}
          {...SEARCHABLE_PICKER_LIST_PROPS}
          showsVerticalScrollIndicator={false}
          maintainVisibleContentPosition={{ disabled: true }}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          onEndReached={handleEndReached}
        />
      ) : (
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentContainerClassName="pb-4"
          {...SEARCHABLE_PICKER_LIST_PROPS}
          showsVerticalScrollIndicator={false}
        >
          {body}
        </ScrollView>
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
