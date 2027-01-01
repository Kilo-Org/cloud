// File navigator sheet content. The orchestrator mounts this inside the
// `/(app)/pr-review/[owner]/[repo]/[number]/file-navigator` route file
// (which still shows the S4b stub until the orchestrator wires this
// component in at the barrier).
//
// Responsibilities:
//   - share `usePrReviewFileListQuery` with the mounted Files tab so
//     react-query dedupes by key and the navigator and the file list
//     stay in sync
//   - virtualize the file rows with `FlashList`; with no active search,
//     pages load on scroll via `onEndReached`
//   - with an active search, drive `useFetchToCompletion(...).run()` so
//     the filter still searches the full listed set
//   - render a search input (uncontrolled per iOS rules: ref +
//     onChangeText, no `value`) and a list of file rows
//   - on tap, `requestScrollToFile(...)` and dismiss
//   - render the four states: loading, retryable (fetch-to-completion
//     error), empty (0 listed files), happy

/* eslint-disable max-lines -- cohesive navigator component: the four states plus the search and pagination rules */

import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import { Search } from '@/components/ui/icons';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View, type ViewStyle } from 'react-native';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CenteredState } from '@/components/centered-state';
import { EmptyState } from '@/components/empty-state';
import { NavigatorFileRow } from '@/components/pr-review/diff/pr-diff-navigator-file-row';
import { usePrDiffStateCopy } from '@/components/pr-review/diff/pr-diff-state-copy';
import { SearchField } from '@/components/ui/search-field';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { formatNumber } from '@/lib/format';
import { requestScrollToFile } from '@/lib/pr-review/file-navigator-bridge';
import {
  useFetchToCompletion,
  usePrReviewFileListQuery,
  usePrReviewViewedFiles,
} from '@/lib/pr-review/diff/pr-review-file-list-state';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';
import { isPrReviewFileListTruncated } from '@/lib/pr-review/diff/pr-review-truncation';
import {
  countNavigatorViewedFiles,
  filterPreparedNavigatorFiles,
  type PreparedNavigatorFiles,
  prepareNavigatorFiles,
} from '@/lib/pr-review/diff/navigator-file-filter';
import { isProviderRecoveryPlatform, useProviderPrScope } from '@/lib/pr-review/provider-pr-ref';
import { PrReviewUnavailableActions } from '@/components/pr-review/pr-review-unavailable-actions';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSideInsetMarginStyle, useSideInsetStyle } from '@/lib/screen-insets';

// Memoized row so recycled cells do not re-render on every keystroke: `file`
// and `viewed` are stable across a search re-render, and the callbacks below
// are `useCallback`-stable.
const MemoNavigatorFileRow = memo(NavigatorFileRow);

// Identity-stable per-path row callbacks (the row's `onSelect`/`onToggleViewed`
// take no args, so the path is bound once and cached in a ref map).
type RowCallbacks = { handleSelect: () => void; handleToggleViewed: () => void };

type PrDiffFileNavigatorProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  /** Overview `changedFiles` count: the authoritative total for progress + truncation. */
  readonly changedFiles: number;
  readonly onDismiss?: () => void;
  readonly header?: ReactNode;
};

export function PrDiffFileNavigator({
  owner,
  repo,
  number,
  headSha,
  changedFiles,
  onDismiss,
  header,
}: PrDiffFileNavigatorProps) {
  const router = useRouter();
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { t } = useTranslation();
  const searchRef = useRef<string>('');
  // Canceled when an active search clears or the sheet unmounts, so a
  // search-driven fetch-to-completion stops after its in-flight page.
  const searchAbortRef = useRef<AbortController | null>(null);
  // The navigator is a formSheet whose bottom edge sits on the Android system
  // bar, so the list's bottom content padding carries the system inset.
  const { bottom } = useSafeAreaInsets();
  const listContentStyle = useMemo<ViewStyle>(
    () => ({ paddingBottom: 32 + (Platform.OS === 'android' ? bottom : 0), paddingTop: 8 }),
    [bottom]
  );
  // Re-render trigger when the uncontrolled search field changes — refs
  // alone don't cause re-renders, but we don't want to re-mount the
  // TextInput on every keystroke (per iOS rule), so the value lives in
  // a ref and a version counter drives the filtered list.
  const [searchVersion, setSearchVersion] = useState(0);

  const { query, queryKey, files, firstPageErrorState, laterPageError } = usePrReviewFileListQuery({
    owner,
    repo,
    number,
    enabled: true,
  });
  // The viewed set is keyed by the live provider ref (s6, identity rule 17),
  // so the sheet toggling a file here and the diff list behind it read and
  // write the SAME provider-scoped set — and never a same-numbered PR's.
  const scope = useProviderPrScope({ owner, repo, number });
  const viewed = usePrReviewViewedFiles(scope.ref, headSha);
  const fetchAll = useFetchToCompletion(query, queryKey, { files, totalFiles: changedFiles });
  // The terminal states speak the scope's provider: a GitLab merge request
  // never says "pull request", and only GitHub can blame a missing Kilo
  // GitHub App. Same selector the Files tab uses, so the two surfaces cannot
  // drift.
  const copy = usePrDiffStateCopy({ owner, repo, number });

  const hasActiveSearch = searchRef.current.trim().length > 0;

  // Rule 2: an active search drives fetch-to-completion so the filter still
  // searches the full listed set. `run()` no-ops while the first page is in
  // flight, so re-run it reactively once the query becomes eligible (first
  // page settled, more pages remain), and stop once complete or after a
  // surfaced error (the user can then tap the "Failed to load all files"
  // retry to resume). With no active search, pages load on scroll via
  // `onEndReached` instead.
  useEffect(() => {
    if (!hasActiveSearch) {
      return undefined;
    }
    const controller = new AbortController();
    searchAbortRef.current = controller;
    return () => {
      controller.abort();
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
    };
  }, [hasActiveSearch]);

  const fetchAllRun = fetchAll.run;
  const runFetchAll = useCallback(() => {
    const signal = hasActiveSearch ? searchAbortRef.current?.signal : undefined;
    return fetchAllRun(signal);
  }, [fetchAllRun, hasActiveSearch]);

  const runRef = useRef(fetchAllRun);
  runRef.current = fetchAllRun;
  useEffect(() => {
    if (
      hasActiveSearch &&
      !query.isFetching &&
      query.hasNextPage &&
      fetchAll.feedback.status !== 'pending' &&
      fetchAll.failure === null
    ) {
      void runRef.current(searchAbortRef.current?.signal);
    }
  }, [
    hasActiveSearch,
    query.isFetching,
    query.hasNextPage,
    fetchAll.feedback.status,
    fetchAll.failure,
  ]);

  // Fold the file paths once per list update; a search keystroke only folds
  // the query string and scans the already-folded paths. Appended pages reuse
  // the prepared prefix entries and fold only the appended suffix.
  const preparedFilesRef = useRef<PreparedNavigatorFiles | null>(null);
  const preparedFiles = useMemo(() => {
    const prepared = prepareNavigatorFiles(files, preparedFilesRef.current);
    preparedFilesRef.current = prepared;
    return prepared;
  }, [files]);
  const filtered = useMemo(
    () => filterPreparedNavigatorFiles(preparedFiles, searchRef.current),
    // `searchVersion` is the only thing that signals "the ref changed",
    // so it has to be in the dep list even though `preparedFiles` is the only
    // real data input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [preparedFiles, searchVersion]
  );

  // Viewed counts on an appended page only scan the appended suffix; a
  // viewed-set change swaps `isViewed` identity and recounts all loaded files.
  const viewedCountRef = useRef<ReturnType<typeof countNavigatorViewedFiles> | null>(null);
  const viewedCount = useMemo(() => {
    const next = countNavigatorViewedFiles(viewedCountRef.current, files, viewed.isViewed);
    viewedCountRef.current = next;
    return next.count;
  }, [files, viewed]);

  const handleSelectFile = useCallback(
    (path: string) => {
      requestScrollToFile({ owner, repo, number, ref: scope.ref, path });
      if (onDismiss) {
        onDismiss();
        return;
      }
      if (router.canGoBack()) {
        router.back();
      }
    },
    [owner, repo, number, scope.ref, onDismiss, router]
  );

  const handleToggleViewed = useCallback(
    (path: string) => {
      void viewed.toggle(path);
    },
    [viewed]
  );

  // Cache per-path callbacks so `MemoNavigatorFileRow`'s memo hits across a
  // search re-render. The closures read the latest handlers through refs, so
  // they stay identity-stable (memo keeps hitting) but never go stale when
  // `handleSelectFile` / `handleToggleViewed` change identity (e.g. a head-SHA
  // change swaps `viewed.toggle`).
  const handleSelectFileRef = useRef(handleSelectFile);
  handleSelectFileRef.current = handleSelectFile;
  const handleToggleViewedRef = useRef(handleToggleViewed);
  handleToggleViewedRef.current = handleToggleViewed;

  const rowCallbacksRef = useRef(new Map<string, RowCallbacks>());
  const getRowCallbacks = useCallback((path: string) => {
    let callbacks = rowCallbacksRef.current.get(path);
    if (!callbacks) {
      callbacks = {
        handleSelect: () => {
          handleSelectFileRef.current(path);
        },
        handleToggleViewed: () => {
          handleToggleViewedRef.current(path);
        },
      };
      rowCallbacksRef.current.set(path, callbacks);
    }
    return callbacks;
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: PrReviewFile }) => {
      const callbacks = getRowCallbacks(item.path);
      return (
        <MemoNavigatorFileRow
          file={item}
          viewed={viewed.isViewed(item.path)}
          onSelect={callbacks.handleSelect}
          onToggleViewed={callbacks.handleToggleViewed}
        />
      );
    },
    [viewed, getRowCallbacks]
  );

  let body: ReactNode = null;
  if (firstPageErrorState?.kind === 'not-found') {
    // GitLab folds its connection failures into the same NOT_FOUND a deleted
    // merge request produces, so provider scopes offer the read retry and the
    // connection check instead of a dead end (GitHub keeps the terminal copy).
    const isProviderScope = isProviderRecoveryPlatform(scope.ref.platform);
    body = (
      <CenteredState>
        <View className="items-center px-4">
          <Text className="text-center text-lg font-semibold text-foreground">
            {copy.unavailableTitle}
          </Text>
          <Text variant="muted" className="mt-1 text-center">
            {copy.unavailableMessage}
          </Text>
          {isProviderScope ? (
            <PrReviewUnavailableActions
              onRetry={() => {
                void query.refetch();
              }}
              isRetrying={query.isFetching}
            />
          ) : null}
        </View>
      </CenteredState>
    );
  } else if (firstPageErrorState?.kind === 'permission') {
    body = (
      <CenteredState>
        <View className="items-center px-4">
          <Text className="text-center text-lg font-semibold text-foreground">
            {t('common.accessDenied')}
          </Text>
          <Text variant="muted" className="mt-1 text-center">
            {copy.accessDeniedMessage}
          </Text>
        </View>
      </CenteredState>
    );
  } else if (firstPageErrorState) {
    body = (
      <CenteredState>
        <View className="items-center gap-3 px-4">
          <Text className="text-center text-lg font-semibold text-foreground">
            {t('prReview.fileNavigator.couldNotLoadFiles')}
          </Text>
          <Text variant="muted" className="text-center">
            {t('organization.boundary.loadErrorMessage')}
          </Text>
          <Button
            variant="outline"
            size="sm"
            className={STATE_ACTION_CLASS}
            onPress={() => {
              void query.refetch();
            }}
            accessibilityLabel={t('prReview.fileNavigator.retryLoadingFiles')}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      </CenteredState>
    );
  } else if (query.isLoading && files.length === 0) {
    body = (
      <View className="flex-1" style={sideInsetStyle}>
        <View className="flex-1 gap-3 px-4 pt-2">
          {[0, 1, 2, 3, 4].map(index => (
            <View key={`skeleton-${index}`} className="flex-row items-center gap-3 px-2 py-2">
              <Skeleton className="h-5 w-5 rounded-md" />
              <View className="flex-1 gap-1.5">
                <Skeleton className="h-3.5 w-3/4 rounded-md" />
                <Skeleton className="h-3 w-1/4 rounded-md" />
              </View>
            </View>
          ))}
        </View>
      </View>
    );
  } else if (files.length === 0) {
    body = (
      <EmptyState
        icon={Search}
        title={t('prReview.noFilesChanged')}
        description={copy.noChangesDescription ?? t('prReview.noFilesChangedDescription')}
      />
    );
  } else if (filtered.length === 0) {
    body = (
      <CenteredState>
        <View className="px-4">
          <Text variant="muted" className="text-center text-sm">
            {t('prReview.fileNavigator.noMatches', { query: searchRef.current })}
          </Text>
        </View>
      </CenteredState>
    );
  } else {
    body = (
      <FlashList
        data={filtered}
        renderItem={renderItem}
        keyExtractor={file => file.path}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        style={sideInsetMarginStyle}
        contentContainerStyle={listContentStyle}
        onEndReached={() => {
          if (!hasActiveSearch && query.hasNextPage && !query.isFetchingNextPage) {
            void query.fetchNextPage();
          }
        }}
        onEndReachedThreshold={0.5}
      />
    );
  }

  const showLoadAllRetry =
    fetchAll.failure !== null && fetchAll.feedback.status !== 'pending' && query.hasNextPage;
  // A scroll-triggered later-page failure (no search) retries just that page.
  // `fetchAll.failure === null` keeps it mutually exclusive with the load-all banner.
  const showLaterPageRetry = laterPageError && !hasActiveSearch && fetchAll.failure === null;
  const showRetry = showLoadAllRetry || showLaterPageRetry;
  const retryMessage = showLoadAllRetry
    ? t('prReview.fileNavigator.failedToLoadAllFiles')
    : t('prReview.fileNavigator.couldNotLoadMoreFiles');
  const retryLabel = showLoadAllRetry
    ? t('prReview.fileNavigator.retryLoadingAllFiles')
    : t('prReview.fileNavigator.retryLoadingMoreFiles');
  const retryAction = showLoadAllRetry ? runFetchAll : query.fetchNextPage;
  // Truncated when pagination hasn't finished, errored, or GitHub's 3,000-file
  // listing cap left fewer listed files than the overview's changed-file count.
  const isTruncated = isPrReviewFileListTruncated({
    hasNextPage: query.hasNextPage,
    fetchAllFailed: fetchAll.failure !== null,
    changedFiles,
    listedCount: files.length,
  });

  // Two direct children only: react-native-screens honors a formSheet's pinned
  // header when the content is `[header, scroll view]`, so the header and the
  // fixed search column share the first child and the list is the second. The
  // scroller cannot take a padded wrapper, so the insets go on the search
  // column's own wrapper and on the list's own frame
  // (`useSideInsetMarginStyle`). `collapsable={false}` keeps this first child
  // from being flattened away, which would expose `{header}` on its own.
  return (
    <>
      <View collapsable={false} className="bg-background pb-2">
        {header}
        <View style={sideInsetStyle}>
          <SearchField
            className="mx-4 mt-2"
            defaultValue=""
            editable={!query.isLoading || files.length > 0}
            placeholder={t('prReview.fileNavigator.filterPlaceholder')}
            hasText={searchRef.current !== ''}
            onChangeText={value => {
              searchRef.current = value;
              setSearchVersion(version => version + 1);
            }}
          />

          {files.length > 0 && (
            <View className="mx-4 mt-2 flex-row items-center justify-between">
              <Text variant="muted" className="text-xs">
                {/* `count` is the listed total: it selects the plural category
                  whose participle agrees with it, while `total` carries the
                  locale-grouped figure the catalogs interpolate. */}
                {isTruncated
                  ? t('prReview.fileNavigator.viewedOfListed', {
                      count: files.length,
                      viewed: formatNumber(viewedCount, i18n.language),
                      total: formatNumber(files.length, i18n.language),
                    })
                  : t('prReview.fileNavigator.viewedCount', {
                      count: files.length,
                      viewed: formatNumber(viewedCount, i18n.language),
                      total: formatNumber(files.length, i18n.language),
                    })}
              </Text>
              {fetchAll.feedback.status === 'pending' ? (
                <View className="flex-row items-center gap-1.5">
                  <ActivityIndicator size="small" color={colors.mutedForeground} />
                  <Text variant="muted" className="text-xs">
                    {t('prReview.fileNavigator.loadingFilesProgress', {
                      loaded: formatNumber(fetchAll.loadedFiles, i18n.language),
                      total: formatNumber(changedFiles, i18n.language),
                    })}
                  </Text>
                </View>
              ) : null}
            </View>
          )}

          {showRetry ? (
            <Card className="mx-4 mt-2 flex-row items-center justify-between gap-3">
              <AccessibleStatus message={retryMessage} tone="error" className="text-xs" />
              <Button
                variant="outline"
                size="sm"
                className={STATE_ACTION_CLASS}
                onPress={() => void retryAction()}
                accessibilityLabel={retryLabel}
              >
                <Text>{t('common.retry')}</Text>
              </Button>
            </Card>
          ) : null}
        </View>
      </View>
      {body}
    </>
  );
}
