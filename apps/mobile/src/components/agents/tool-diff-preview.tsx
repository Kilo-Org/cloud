// Read-only diff preview for edit tool cards.
// Renders every `ParsedDiffLine` from the model through the shared
// `DiffLine` component with syntax highlighting.
//
// Does not use `parsePatch` because the tool inputs are not unified
// patches. No hunk headers, no selection handlers, no scroll view —
// the transcript `FlashList` owns all vertical scrolling.

import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';
import { DiffLine } from '@/components/pr-review/diff/diff-line';

import { type ToolDiffModel } from './tool-diff-model';

/**
 * Rows mounted in the render that opens the sheet. A large edit diff is capped
 * at 1,000 lines, and every `DiffLine` runs syntax highlighting and creates
 * native views, so mounting the whole diff synchronously blocks the first
 * paint.
 */
export const DIFF_FIRST_PAINT_LINES = 40;

/** Additional rows mounted per commit after the first paint. */
export const DIFF_LINE_MOUNT_BATCH = 80;

type ToolDiffPreviewProps = {
  model: ToolDiffModel;
  partId: string;
};

type MountProgress = {
  partId: string;
  lines: ToolDiffModel['lines'];
  count: number;
};

function initialCount(lines: ToolDiffModel['lines']): number {
  return Math.min(lines.length, DIFF_FIRST_PAINT_LINES);
}

export function ToolDiffPreview({ model, partId }: Readonly<ToolDiffPreviewProps>) {
  const { t } = useTranslation();
  const [mountProgress, setMountProgress] = useState<MountProgress>(() => ({
    partId,
    lines: model.lines,
    count: initialCount(model.lines),
  }));

  // A different part or a replaced line array starts from the bounded first
  // paint. Applying the reset during render keeps the reset commit itself
  // bounded instead of leaving it to the batch effect.
  const sameDiff = mountProgress.partId === partId && mountProgress.lines === model.lines;
  if (!sameDiff) {
    setMountProgress({
      partId,
      lines: model.lines,
      count: initialCount(model.lines),
    });
  }
  const mountedLineCount = sameDiff ? mountProgress.count : initialCount(model.lines);
  const hasMoreLines = mountedLineCount < model.lines.length;

  // Add one bounded batch per commit until every row is mounted. Each batch is
  // one timer tick, so the rows already mounted stay untouched (DiffLine is
  // memoized) while the new rows stay within one frame's work budget.
  useEffect(() => {
    if (!hasMoreLines) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setMountProgress(prev => {
        if (prev.partId !== partId || prev.lines !== model.lines) {
          return prev;
        }
        return {
          ...prev,
          count: Math.min(prev.count + DIFF_LINE_MOUNT_BATCH, model.lines.length),
        };
      });
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [partId, model.lines, mountedLineCount, hasMoreLines]);

  const allMounted = mountedLineCount >= model.lines.length;

  return (
    <View className="gap-0">
      {model.lines.slice(0, mountedLineCount).map((line, index) => (
        <DiffLine
          key={`${partId}:${index}`}
          keyId={`${partId}:${index}`}
          line={line}
          language={model.language}
        />
      ))}
      {model.truncated && allMounted ? (
        <Text
          accessibilityLabel={t('common.contentTruncated')}
          className="mt-1 text-xs text-muted-foreground"
        >
          {t('common.truncated')}
        </Text>
      ) : null}
    </View>
  );
}
