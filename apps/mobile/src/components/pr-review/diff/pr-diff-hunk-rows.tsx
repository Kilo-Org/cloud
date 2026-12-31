// Hunk / expand / pagination / empty-state rows for the PR diff FlashList.
//
// A hunk header is a code literal, so it names its own LTR base direction
// (`LTR_TEXT_DIRECTION`): under an RTL interface's base direction its runs
// reorder — `@@ -0,0 +1,82 @@` draws as `@@ 1,82+ 0,0- @@`. Every other row here
// is interface copy and keeps the interface's direction.

import { Check, ChevronDown, File, GitCommit, X } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';
import { Pressable, type ScrollViewProps, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { useStatusAnnouncement } from '@/lib/a11y/status-announcement';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';
import { cn } from '@/lib/utils';
import { CenteredState } from '@/components/centered-state';
import { type ExpandSeparatorItem } from '@/lib/pr-review/diff/pr-diff-list-items';

const DEFAULT_EXPAND_WINDOW = 20;
const EXPAND_ALL_MAX = 100;

export function HunkHeaderRow({ header }: { header: string }) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  return (
    <View
      className="border-b-[0.5px] border-hair-soft bg-secondary px-4 py-1"
      accessibilityLabel={t('prReview.hunkRows.hunkHeader', { header })}
    >
      <Text
        className="font-mono-medium text-xs"
        // eslint-disable-next-line react-native/no-inline-styles, react-native/no-color-literals -- dynamic muted color + the header's code base direction
        style={{ color: colors.mutedForeground, ...LTR_TEXT_DIRECTION }}
        numberOfLines={1}
      >
        {header}
      </Text>
    </View>
  );
}

export function ExpandSeparatorRow({
  item,
  onLoad,
}: {
  item: ExpandSeparatorItem;
  onLoad: (windowSize: number) => void;
}) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const { startLine, endLine } = item.context;
  const isUnknownEnd = !Number.isFinite(endLine);
  const gapSize = isUnknownEnd ? DEFAULT_EXPAND_WINDOW : endLine - startLine + 1;
  const canExpandAll = !isUnknownEnd && gapSize <= EXPAND_ALL_MAX;
  const isPartial = item.state === 'partial';

  if (item.state === 'unavailable') {
    return (
      <View className="flex-row items-center justify-center gap-2 border-y-[0.5px] border-hair-soft bg-secondary px-4 py-2">
        <X size={12} color={colors.mutedForeground} />
        <Text variant="muted" className="text-xs">
          {t('prReview.hunkRows.contextUnavailable')}
        </Text>
      </View>
    );
  }

  if (item.state === 'error') {
    return (
      <Pressable
        onPress={() => {
          onLoad(DEFAULT_EXPAND_WINDOW);
        }}
        className={cn(
          STATE_ACTION_CLASS,
          'flex-row items-center justify-center gap-2 border-y-[0.5px] border-hair-soft bg-secondary px-4 py-2 active:opacity-70'
        )}
        accessibilityRole="button"
        accessibilityLabel={t('prReview.hunkRows.retryLoadingContext')}
      >
        <Text variant="muted" className="text-xs">
          {t('prReview.hunkRows.failedToLoadContext')}
        </Text>
      </Pressable>
    );
  }

  if (item.state === 'loading') {
    return (
      <View className="flex-row items-center justify-center gap-2 border-y-[0.5px] border-hair-soft bg-secondary px-4 py-2">
        <GitCommit size={12} color={colors.mutedForeground} />
        <Text variant="muted" className="text-xs">
          {isUnknownEnd
            ? t('prReview.hunkRows.loadingContext')
            : t('prReview.hunkRows.loadingLines', {
                loaded: formatNumber(Math.min(gapSize, DEFAULT_EXPAND_WINDOW), i18n.language),
                total: formatNumber(gapSize, i18n.language),
              })}
        </Text>
      </View>
    );
  }

  const windowSize = Math.min(gapSize, DEFAULT_EXPAND_WINDOW);
  let expandText = isPartial
    ? t('prReview.hunkRows.expandMoreContext')
    : t('prReview.hunkRows.expandContext');
  if (!isUnknownEnd) {
    const windowEnd = Math.min(startLine + DEFAULT_EXPAND_WINDOW - 1, endLine);
    // i18n-dup-ok: 'prReview.hunkRows.expandMoreLines_other' and 'prReview.hunkRows.expandLines_other' are these counted messages' plural other categories — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
    expandText = isPartial
      ? t('prReview.hunkRows.expandMoreLines', {
          count: windowSize,
          displayCount: formatNumber(windowSize, i18n.language),
          start: formatNumber(startLine, i18n.language),
          end: formatNumber(windowEnd, i18n.language),
        })
      : t('prReview.hunkRows.expandLines', {
          count: windowSize,
          displayCount: formatNumber(windowSize, i18n.language),
          start: formatNumber(startLine, i18n.language),
          end: formatNumber(windowEnd, i18n.language),
        });
  }
  // The press loads `DEFAULT_EXPAND_WINDOW` and the loader clamps that slice to
  // `endLine`, so a short known gap reveals `windowSize` lines. The label names
  // that same window: a row with loaded context announces the visible message
  // with its range, an untouched row names the window alone.
  // i18n-dup-ok: 'prReview.hunkRows.expandLinesOfContext_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
  const expandLabel =
    isUnknownEnd || isPartial
      ? expandText
      : t('prReview.hunkRows.expandLinesOfContext', {
          count: windowSize,
          displayCount: formatNumber(windowSize, i18n.language),
        });

  return (
    <View className="flex-row items-center justify-center gap-2 border-y-[0.5px] border-hair-soft bg-secondary px-4 py-2">
      <Pressable
        onPress={() => {
          onLoad(DEFAULT_EXPAND_WINDOW);
        }}
        className="flex-row items-center gap-1 active:opacity-70"
        accessibilityRole="button"
        accessibilityLabel={expandLabel}
      >
        <ChevronDown size={12} color={colors.info} />
        {/* eslint-disable-next-line react-native/no-inline-styles, react-native/no-color-literals -- dynamic theme info color */}
        <Text className="text-xs" style={{ color: colors.info }}>
          {expandText}
        </Text>
      </Pressable>
      {canExpandAll ? (
        // i18n-dup-ok: 'prReview.hunkRows.expandAllLines_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
        <Pressable
          onPress={() => {
            onLoad(gapSize);
          }}
          className="ml-3 flex-row items-center gap-1 active:opacity-70"
          accessibilityRole="button"
          accessibilityLabel={t('prReview.hunkRows.expandAllLines', {
            count: gapSize,
            displayCount: formatNumber(gapSize, i18n.language),
          })}
        >
          <ChevronDown size={12} color={colors.info} />
          {/* eslint-disable-next-line react-native/no-inline-styles, react-native/no-color-literals -- dynamic theme info color */}
          <Text className="text-xs" style={{ color: colors.info }}>
            {t('prReview.hunkRows.expandAll')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function PaginationRow({
  state,
  loadedFiles,
  totalFiles,
  onRetry,
  onFetchAll,
}: {
  state: 'loading' | 'error' | 'fetch-to-completion' | 'all-loaded' | 'no-pages';
  loadedFiles: number;
  totalFiles: number | null;
  onRetry: () => void;
  onFetchAll: () => void;
}) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const errorMessage = t('prReview.fileNavigator.failedToLoadMoreFiles');
  useStatusAnnouncement(state === 'error' ? errorMessage : null);
  if (state === 'loading') {
    return (
      <View className="flex-row items-center justify-center gap-2 py-4">
        <Text variant="muted" className="text-xs">
          {t('prReview.fileNavigator.loadingMoreFiles')}
        </Text>
      </View>
    );
  }
  if (state === 'error') {
    return (
      <Pressable
        onPress={onRetry}
        className="flex-row items-center justify-center gap-2 py-4 active:opacity-70"
        accessibilityRole="button"
        accessibilityLabel={t('prReview.fileNavigator.retryLoadingNextPage')}
      >
        {/* eslint-disable-next-line react-native/no-inline-styles, react-native/no-color-literals -- dynamic destructive color */}
        <Text
          className="text-sm"
          style={{ color: colors.destructive }}
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
        >
          {errorMessage}
        </Text>
      </Pressable>
    );
  }
  if (state === 'fetch-to-completion') {
    return (
      <View className="flex-row items-center justify-center gap-2 py-4">
        <Text variant="muted" className="text-xs">
          {totalFiles
            ? t('prReview.fileNavigator.loadingAllFilesOf', {
                loaded: formatNumber(loadedFiles, i18n.language),
                total: formatNumber(totalFiles, i18n.language),
              })
            : t('prReview.fileNavigator.loadingAllFiles', {
                loaded: formatNumber(loadedFiles, i18n.language),
              })}
        </Text>
      </View>
    );
  }
  if (state === 'no-pages') {
    return (
      <View className="flex-row items-center justify-center gap-3 py-4">
        <Text variant="muted" className="text-xs">
          {/* i18n-dup-ok: 'prReview.fileNavigator.loadedOfTotalFiles_one' and 'prReview.fileNavigator.loadedOfTotalFiles_other' are this counted message's plural categories, not two keys for one string — the label reads the same at every count, but Zulu leads its noun before the numbers and inflects the one-form, so the family stays. */}
          {t('prReview.fileNavigator.loadedOfTotalFiles', {
            // The loaded count still selects the plural category, although the
            // copy leads the file noun so that no numeral governs it: the
            // total is the page set, and a catalog whose noun inflects on the
            // trailing total would otherwise read a plural noun at 1.
            count: loadedFiles,
            loaded: formatNumber(loadedFiles, i18n.language),
            total: totalFiles == null ? '?' : formatNumber(totalFiles, i18n.language),
          })}
        </Text>
        <Button
          variant="outline"
          size="sm"
          onPress={onFetchAll}
          accessibilityLabel={t('prReview.fileNavigator.loadAllFiles')}
        >
          <Text>{t('prReview.fileNavigator.loadAll')}</Text>
        </Button>
      </View>
    );
  }
  let loadedLabel = t('prReview.fileNavigator.fileLoadedCount', {
    count: loadedFiles,
    displayCount: formatNumber(loadedFiles, i18n.language),
  });
  if (totalFiles) {
    loadedLabel = t('prReview.fileNavigator.fileLoadedOfTotalCount', {
      count: loadedFiles,
      displayCount: formatNumber(loadedFiles, i18n.language),
      total: formatNumber(totalFiles, i18n.language),
    });
  }
  return (
    <View className="flex-row items-center justify-center gap-2 py-4">
      <Check size={12} color={colors.mutedForeground} />
      <Text variant="muted" className="text-xs">
        {loadedLabel}
      </Text>
    </View>
  );
}

export function EmptyFilesView({
  changedFiles,
  noChangesDescription,
  onRequestOverview,
  refreshControl,
}: {
  changedFiles: number;
  /** Provider wording for the 0-changed-files case; GitHub copy when absent. */
  noChangesDescription?: string;
  onRequestOverview?: () => void;
  refreshControl?: ScrollViewProps['refreshControl'];
}) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  return (
    <CenteredState refreshControl={refreshControl}>
      <View className="items-center gap-3 px-4">
        <File size={28} color={colors.mutedForeground} />
        <Text className="text-lg font-semibold text-foreground">
          {t('prReview.noFilesChanged')}
        </Text>
        <Text variant="muted" className="text-center">
          {changedFiles === 0
            ? (noChangesDescription ?? t('prReview.noFilesChangedDescription'))
            : t('prReview.fileNavigator.filesStillLoading')}
        </Text>
        {onRequestOverview ? (
          <Button
            variant="outline"
            size="sm"
            onPress={onRequestOverview}
            accessibilityLabel={t('prReview.fileNavigator.goToOverviewTab')}
          >
            <Text>{t('prReview.fileNavigator.goToOverview')}</Text>
          </Button>
        ) : null}
      </View>
    </CenteredState>
  );
}
