// Read-only diff list for a session's changes. Reuses the PR diff builder and
// rows with a `session` source: no viewed toggles, no gap expansion, no line
// selection, and no pagination (the server returns the whole diff at once).

import { FlashList } from '@shopify/flash-list';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  DiffFontMetricsContext,
  useBoundedDiffFontMetrics,
} from '@/components/pr-review/diff/diff-font-metrics';
import { useDiffRenderItem } from '@/components/pr-review/diff/pr-diff-file-list-render';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import {
  useDetailScreenBottomPadding,
  useSideInsetMarginStyle,
  useSideInsetStyle,
} from '@/lib/screen-insets';
import { buildFileItems } from '@/lib/pr-review/diff/pr-diff-list-builder';
import { itemTypeFor } from '@/lib/pr-review/diff/pr-diff-list-items';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';
import { stickyFileHeaderIndices } from '@/lib/pr-review/diff/sticky-file-headers';

/**
 * A short list with small diffs opens with every file expanded so the reader
 * can scan the changes immediately. Longer lists, or lists whose combined
 * patch size or line count exceed the budgets, keep the PR list's default of
 * all files collapsed; the reader scans paths first and expands on demand.
 */
const AUTO_EXPAND_MAX_FILES = 5;
const AUTO_EXPAND_MAX_PATCH_CHARS = 50_000;
const AUTO_EXPAND_MAX_PATCH_LINES = 500;

function shouldAutoExpand(files: readonly PrReviewFile[]): boolean {
  if (files.length > AUTO_EXPAND_MAX_FILES) {
    return false;
  }
  let chars = 0;
  for (const file of files) {
    if (file.patch !== null) {
      chars += file.patch.length;
      if (chars > AUTO_EXPAND_MAX_PATCH_CHARS) {
        return false;
      }
    }
  }
  let lines = 0;
  for (const file of files) {
    const patch = file.patch;
    if (patch !== null) {
      let index = patch.indexOf('\n');
      while (index !== -1) {
        lines += 1;
        if (lines > AUTO_EXPAND_MAX_PATCH_LINES) {
          return false;
        }
        index = patch.indexOf('\n', index + 1);
      }
    }
  }
  return true;
}

export function SessionDiffFileList({ files }: Readonly<{ files: PrReviewFile[] }>) {
  const { t } = useTranslation();
  const diffFontMetrics = useBoundedDiffFontMetrics();
  const bottomPadding = useDetailScreenBottomPadding();
  const sideInsetStyle = useSideInsetStyle();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() =>
    shouldAutoExpand(files) ? Object.fromEntries(files.map(file => [file.path, true])) : {}
  );

  const items = useMemo(
    () =>
      buildFileItems({
        files,
        expanded,
        changedFiles: files.length,
        source: { kind: 'session' },
      }),
    [files, expanded]
  );
  const stickyHeaderIndices = useMemo(() => stickyFileHeaderIndices(items), [items]);
  const renderItem = useDiffRenderItem({ source: 'session', setExpanded });
  // A file header row is a sticky header, and FlashList paints sticky headers in
  // an overlay that is a sibling of the scroller, so the side insets cannot ride
  // on `contentContainerStyle` — the padding narrows the scroller but not the
  // overlay, and the header rows keep painting at the window edge. Margins on
  // the list's own style narrow the box both of them sit in.
  const contentContainerStyle = useMemo(() => ({ paddingBottom: bottomPadding }), [bottomPadding]);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  }, [files]);

  return (
    <DiffFontMetricsContext.Provider value={diffFontMetrics}>
      <View className="flex-1">
        <View
          className="flex-row items-center gap-2 border-b border-hair-soft bg-background px-4 py-3"
          testID="session-changes-totals"
        >
          <View className="flex-row items-center gap-2" style={sideInsetStyle}>
            <Text className="text-xs font-medium text-foreground">
              {t('agentChat.toolCard.filesBadge', {
                count: files.length,
                displayCount: formatNumber(files.length, i18n.language),
              })}
            </Text>
            {/* Each count is its own run, and a sign is a neutral: an RTL
                paragraph would take it and paint `+3` as `3+`. The isolate
                pins each count's order, while the row itself still mirrors. */}
            <Text variant="muted" className="text-xs tabular-nums">
              {isolateLtrBidiText(`+${formatNumber(totals.additions, i18n.language)}`)}
            </Text>
            <Text variant="muted" className="text-xs tabular-nums">
              {isolateLtrBidiText(`-${formatNumber(totals.deletions, i18n.language)}`)}
            </Text>
          </View>
        </View>
        <FlashList
          data={items}
          renderItem={renderItem}
          keyExtractor={item => item.key}
          getItemType={item => itemTypeFor(item)}
          stickyHeaderIndices={stickyHeaderIndices}
          // Expand / collapse above the viewport misfires mVCP and jumps the
          // list, as on the PR diff list.
          maintainVisibleContentPosition={{ disabled: true }}
          // Re-measure rows when the bounded font scale changes.
          extraData={diffFontMetrics.scale}
          style={sideInsetMarginStyle}
          contentContainerStyle={contentContainerStyle}
          ItemSeparatorComponent={null}
        />
      </View>
    </DiffFontMetricsContext.Provider>
  );
}
