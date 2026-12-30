// Read-only diff preview for edit tool cards.
// Renders every `ParsedDiffLine` from the model through the shared
// `DiffLine` component with syntax highlighting.
//
// Does not use `parsePatch` because the tool inputs are not unified
// patches. No hunk headers, no selection handlers, no scroll view —
// the transcript `FlashList` owns all vertical scrolling.

import { useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';
import { DiffLine } from '@/components/pr-review/diff/diff-line';

import {
  DIFF_FIRST_PAINT_ROWS,
  DIFF_MOUNT_BATCH_ROWS,
  type ToolDiffModel,
} from './tool-diff-model';

type ToolDiffPreviewProps = {
  model: ToolDiffModel;
  partId: string;
};

// Diff rows are a code grid: the gutter and code stay in LTR order even in an
// RTL interface so the marker, line number, and code remain grouped together.
const TOOL_DIFF_DIRECTION = { direction: 'ltr' } as const;

export function ToolDiffPreview({ model, partId }: Readonly<ToolDiffPreviewProps>) {
  const { t } = useTranslation();
  const totalRows = model.lines.length;
  // Mount a screen-sized front on first paint, then append rows in bounded
  // batches so a large diff never mounts and highlights every capped line in
  // one frame. A different part resets during render so a newly opened diff
  // never inherits a high row budget from the previously viewed one.
  const [mountProgress, setMountProgress] = useState({
    partId,
    rows: DIFF_FIRST_PAINT_ROWS,
  });
  const samePart = mountProgress.partId === partId;
  if (!samePart) {
    setMountProgress({ partId, rows: DIFF_FIRST_PAINT_ROWS });
  }
  const mountedRows = samePart ? mountProgress.rows : DIFF_FIRST_PAINT_ROWS;
  const visibleLines = useMemo(() => model.lines.slice(0, mountedRows), [model.lines, mountedRows]);
  const hasMoreRows = mountedRows < totalRows;

  useEffect(() => {
    if (!hasMoreRows) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setMountProgress({
        partId,
        rows: Math.min(mountedRows + DIFF_MOUNT_BATCH_ROWS, totalRows),
      });
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [partId, mountedRows, totalRows, hasMoreRows]);

  return (
    <View className="gap-0">
      <View style={TOOL_DIFF_DIRECTION}>
        {visibleLines.map((line, index) => (
          <DiffLine
            key={`${partId}:${index}`}
            keyId={`${partId}:${index}`}
            line={line}
            language={model.language}
          />
        ))}
      </View>
      {model.truncated && !hasMoreRows ? (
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
