// Read-only patch preview for patch and apply_patch tool cards.
// Renders every retained file as flattened rows in a virtualized FlashList:
// one header row with the path and an Added/Deleted/Updated label, and every
// `ParsedDiffLine` through the shared `DiffLine` component with syntax
// highlighting. Delete files show their header with no rows.
//
// Only the rows in FlashList's active viewport window mount and highlight, so
// opening a large patch never runs syntax highlighting for offscreen rows.
// There is no timer or effect that mounts rows in batches.
//
// No `onTap`, no `isSelected` — the rows are read-only. The model's file
// language comes from `languageForPath`; the token-colored code stays inside
// `DiffLine`'s own RNText, so the header row uses plain `Text` from
// `@/components/ui/text`.

import { FlashList } from '@shopify/flash-list';
import { type ReactElement, useCallback, useMemo } from 'react';
import { View, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';
import { DiffLine } from '@/components/pr-review/diff/diff-line';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';

import { flattenPatchRows, type ToolPatchModel, type ToolPatchRow } from './tool-patch-model';

const listStyle = { flex: 1 } satisfies ViewStyle;
// Mirrors the sheet's SCREEN_BODY_CLASS horizontal gutter and vertical body
// padding, since FlashList takes style props rather than className.
const listContentStyle = {
  paddingHorizontal: 14,
  paddingTop: 10.5,
  paddingBottom: 21,
} satisfies ViewStyle;

type ToolPatchPreviewProps = {
  model: ToolPatchModel;
  partId: string;
  /** Content rendered above the rows (sheet notice, status, and attachments). */
  header?: ReactElement | null;
  /** Content rendered after the rows and the truncation notice (sheet error). */
  footer?: ReactElement | null;
};

function patchRowKey(partId: string, row: ToolPatchRow): string {
  return row.kind === 'header'
    ? `${partId}:${row.fileIndex}`
    : `${partId}:${row.fileIndex}:${row.lineIndex}`;
}

export function ToolPatchPreview({
  model,
  partId,
  header,
  footer,
}: Readonly<ToolPatchPreviewProps>) {
  const { t } = useTranslation();
  const addedLabel = t('common.added');
  const deletedLabel = t('common.deleted');
  const updatedLabel = t('common.updated');
  const operationLabel = useMemo(
    () => ({
      add: addedLabel,
      delete: deletedLabel,
      update: updatedLabel,
    }),
    [addedLabel, deletedLabel, updatedLabel]
  );
  const rows = useMemo(() => flattenPatchRows(model.files), [model.files]);

  // FlashList can ask for a stale index past the end of a shorter rows array
  // from a discarded render, so every callback tolerates a missing row/index.
  const renderItem = useCallback(
    ({ item }: { item: ToolPatchRow | undefined }) => {
      if (!item) {
        return null;
      }
      if (item.kind === 'header') {
        return (
          <View className="flex-row items-center gap-2 px-1 py-1">
            <Text className="font-mono text-xs font-medium text-foreground">
              {cloudAgentFileLabel(item.file.path)}
            </Text>
            <Text className="text-xs text-muted-foreground">
              {operationLabel[item.file.operation]}
            </Text>
          </View>
        );
      }
      const keyId = patchRowKey(partId, item);
      return <DiffLine keyId={keyId} line={item.line} language={item.file.language} />;
    },
    [operationLabel, partId]
  );
  const keyExtractor = useCallback(
    (item: ToolPatchRow | undefined, index: number | undefined) =>
      item ? patchRowKey(partId, item) : `${partId}:missing:${index ?? 0}`,
    [partId]
  );
  const getItemType = useCallback((item: ToolPatchRow | undefined) => item?.kind ?? 'missing', []);

  const truncatedLabel = t('common.truncated');
  const truncationAccessibilityLabel = t('common.contentTruncated');
  const footerComponent = useMemo(() => {
    if (!model.truncated && !footer) {
      return null;
    }
    return (
      <>
        {model.truncated ? (
          <Text
            accessibilityLabel={truncationAccessibilityLabel}
            className="mt-1 text-xs text-muted-foreground"
          >
            {truncatedLabel}
          </Text>
        ) : null}
        {footer}
      </>
    );
  }, [footer, model.truncated, truncationAccessibilityLabel, truncatedLabel]);

  return (
    <FlashList<ToolPatchRow>
      nestedScrollEnabled
      style={listStyle}
      contentContainerStyle={listContentStyle}
      data={rows}
      keyExtractor={keyExtractor}
      getItemType={getItemType}
      renderItem={renderItem}
      ListHeaderComponent={header}
      ListFooterComponent={footerComponent}
      maintainVisibleContentPosition={{ disabled: true }}
    />
  );
}
