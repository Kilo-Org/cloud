import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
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
import { RepoOptionRow } from '@/components/profiles/repo-option-row';
import { RepoPickerListFooter, RepoPickerSkeleton } from '@/components/profiles/repo-picker-footer';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { GitBranch, Plug, RotateCcw, SearchX } from '@/components/ui/icons';
import { SearchField } from '@/components/ui/search-field';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { CONTROL_TO_STATE_GAP_CLASS } from '@/lib/layout';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { cn } from '@/lib/utils';

// FlashList takes `style`/`contentContainerStyle` (never `className`), and the
// list fills the sheet's body. The row list owns the padded bottom previously
// carried by the ScrollView's `pb-4`.
const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentStyle = { paddingBottom: 16 } satisfies ViewStyle;

/** How long a server-side search waits after the last keystroke before querying. */
export const REPO_SEARCH_DEBOUNCE_MS = 300;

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
   * Where the empty state sends the reader to connect a repository service: the
   * Connected services screen for this scope, so a person with no repository to
   * pick is not left with an empty list and no way forward.
   */
  connectedServicesHref: Href;
  /**
   * When supplied, the caller filters and pages on the server: the sheet
   * forwards the deferred query here and renders `repositories` as the returned
   * slice without client-side filtering. Without it the sheet keeps filtering
   * the full in-memory list for callers that already hold one.
   */
  onSearchChange?: (search: string) => void;
  /** Whether another server page is available for the current query. */
  hasMore?: boolean;
  /** Load the next server page when the list nears its end. */
  onLoadMore?: () => void;
  /** Retry only the provider whose next page failed from the footer action. */
  onRetryLoadMore?: () => void;
  /** Whether the next server page is currently in flight. */
  isLoadingMore?: boolean;
  /** Whether the last next-page request failed, so the footer Retry shows. */
  isFetchNextPageError?: boolean;
}>;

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
  connectedServicesHref,
  onSearchChange,
  hasMore,
  onLoadMore,
  onRetryLoadMore,
  isLoadingMore,
  isFetchNextPageError = false,
}: Readonly<RepoPickerSheetProps>) {
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const connectivity = useCommittedConnectivityStatus();
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const serverSideSearch = onSearchChange !== undefined;
  // The server only sees a settled query: every keystroke restarts the timer,
  // so a typing burst issues one request pair instead of one per keystroke.
  const [committedSearch, setCommittedSearch] = useState('');
  useEffect(() => {
    if (!serverSideSearch) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setCommittedSearch(search);
    }, REPO_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [search, serverSideSearch]);
  const visibleRepos = useMemo(
    () => (serverSideSearch ? repositories : filterRepositoryOptions(repositories, deferredSearch)),
    [serverSideSearch, repositories, deferredSearch]
  );
  // While a server search waits out the debounce, rows still belong to the
  // previous committed query; keep an empty result pending instead of flashing it.
  const searchPending = serverSideSearch && search !== committedSearch;
  const providerView = providers === undefined ? null : selectRepoPickerView(providers);
  // A succeeded provider with no matching rows must not show the empty state
  // while its sibling is still pending: there may be matching rows on the way.
  const anyProviderPending =
    providers !== undefined && (providers.github.isPending || providers.gitlab.isPending);
  const showLoading =
    providerView === null
      ? isLoading || (visibleRepos.length === 0 && searchPending)
      : providerView.kind === 'loading' ||
        (providerView.kind === 'list' &&
          visibleRepos.length === 0 &&
          (anyProviderPending || searchPending));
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
  const isSearching = (serverSideSearch ? committedSearch : deferredSearch).trim().length > 0;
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

  // Server-side callers own the query and receive the debounced search value,
  // so a typing burst does not fire one request per keystroke.
  useEffect(() => {
    if (onSearchChange !== undefined) {
      onSearchChange(committedSearch);
    }
  }, [onSearchChange, committedSearch]);

  const handleLoadMore = useCallback(() => {
    if (hasMore === true && isLoadingMore !== true) {
      onLoadMore?.();
    }
  }, [hasMore, isLoadingMore, onLoadMore]);

  const handleRetryLoadMore = useCallback(() => {
    if (isLoadingMore !== true && isFetchNextPageError) {
      (onRetryLoadMore ?? onLoadMore)?.();
    }
  }, [isLoadingMore, isFetchNextPageError, onLoadMore, onRetryLoadMore]);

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
        hasText={search !== ''}
        onChangeText={setSearch}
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
          onEndReached={hasMore === true && onLoadMore !== undefined ? handleLoadMore : undefined}
          onEndReachedThreshold={0.5}
          ListFooterComponent={
            <RepoPickerListFooter
              isLoadingMore={isLoadingMore === true}
              isFetchNextPageError={isFetchNextPageError}
              onRetryLoadMore={handleRetryLoadMore}
            />
          }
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
