// Read-only patch preview for patch and apply_patch tool cards.
// Renders one section per parsed file: a header row with the path and an
// Added/Deleted/Updated label, then every `ParsedDiffLine` through the shared
// `DiffLine` component with syntax highlighting. Delete files show their
// header with no rows.
//
// No `onTap`, no `isSelected`, no scroll view — the transcript `FlashList`
// owns all vertical scrolling, and the diff rows are read-only.
//
// The model's file language comes from `languageForPath`; the token-colored
// code stays inside `DiffLine`'s own RNText, so the header row uses plain
// `Text` from `@/components/ui/text`.

import { memo, useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';
import { DiffLine } from '@/components/pr-review/diff/diff-line';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';

import {
  countPatchRows,
  nextPatchRowMountCount,
  PATCH_FIRST_PAINT_ROWS,
  slicePatchFiles,
  type ToolPatchFile,
  type ToolPatchModel,
  type ToolPatchVisibleFile,
} from './tool-patch-model';

type ToolPatchPreviewProps = {
  model: ToolPatchModel;
  partId: string;
};

type ToolPatchFileSectionProps = {
  partId: string;
  fileIndex: number;
  file: ToolPatchFile;
  lines: ToolPatchVisibleFile['lines'];
  operationLabel: string;
};

// Memoized per file so completed sections keep their element tree as later
// batches land; the partially mounted tail file rebuilds its slice, while the
// memoized `DiffLine`s inside it skip unchanged rows.
const ToolPatchFileSection = memo(function ToolPatchFileSection({
  partId,
  fileIndex,
  file,
  lines,
  operationLabel,
}: Readonly<ToolPatchFileSectionProps>) {
  return (
    <View>
      <View className="flex-row items-center gap-2 px-1 py-1">
        <Text className="font-mono text-xs font-medium text-foreground">
          {cloudAgentFileLabel(file.path)}
        </Text>
        <Text className="text-xs text-muted-foreground">{operationLabel}</Text>
      </View>
      {lines.map((line, lineIndex) => (
        <DiffLine
          key={`${partId}:${fileIndex}:${lineIndex}`}
          keyId={`${partId}:${fileIndex}:${lineIndex}`}
          line={line}
          language={file.language}
        />
      ))}
    </View>
  );
});

export function ToolPatchPreview({ model, partId }: Readonly<ToolPatchPreviewProps>) {
  const { t } = useTranslation();
  const operationLabel = {
    add: t('common.added'),
    delete: t('common.deleted'),
    update: t('common.updated'),
  } satisfies Record<ToolPatchFile['operation'], string>;
  const totalRows = countPatchRows(model.files);
  // Mount a screen-sized front on first paint, then append rows in bounded
  // batches so a large patch never mounts and highlights every capped line in
  // one frame. A different part resets during render so a newly opened patch
  // never inherits a high row budget from the previously viewed one.
  const [mountProgress, setMountProgress] = useState({
    partId,
    rows: PATCH_FIRST_PAINT_ROWS,
  });
  const samePart = mountProgress.partId === partId;
  if (!samePart) {
    setMountProgress({ partId, rows: PATCH_FIRST_PAINT_ROWS });
  }
  const mountedRows = samePart ? mountProgress.rows : PATCH_FIRST_PAINT_ROWS;
  const visibleFiles = useMemo(
    () => slicePatchFiles(model.files, mountedRows),
    [model.files, mountedRows]
  );
  const hasMoreRows = mountedRows < totalRows;

  useEffect(() => {
    if (!hasMoreRows) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setMountProgress({
        partId,
        rows: nextPatchRowMountCount(mountedRows, totalRows),
      });
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [partId, mountedRows, totalRows, hasMoreRows]);

  return (
    <View className="gap-2">
      {visibleFiles.map(({ file, fileIndex, lines }) => (
        <ToolPatchFileSection
          key={`${partId}:${fileIndex}`}
          partId={partId}
          fileIndex={fileIndex}
          file={file}
          lines={lines}
          operationLabel={operationLabel[file.operation]}
        />
      ))}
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
