import { FlashList } from '@shopify/flash-list';
import { memo, type ReactNode, useCallback } from 'react';
import { View, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';

import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

import { type ResultRow } from './tool-list-model';

const listStyle = { flex: 1 } satisfies ViewStyle;
// Mirrors the sheet's SCREEN_BODY_CLASS horizontal gutter and vertical body
// padding, since FlashList takes style props rather than className.
const listContentStyle = {
  paddingHorizontal: 14,
  paddingTop: 10.5,
  paddingBottom: 21,
} satisfies ViewStyle;

type ToolResultRowsProps = {
  /** The lifted `Found N ...` summary line, rendered muted. */
  caption?: string;
  rows: readonly ResultRow[];
  truncated?: boolean;
  /** Sheet content rendered above the caption (notice, status, attachments). */
  header?: ReactNode;
  /** Sheet content rendered after the truncation marker (error line). */
  footer?: ReactNode;
};

/**
 * One row per result path for the grep/glob/list tool sheets. File-header
 * rows (`path:`) get medium weight; every row stays selectable through the
 * shared `SelectableText`. A truncated model shows the standard marker.
 *
 * Non-empty rows render through a vertical FlashList so only the viewport
 * window mounts native text views when the sheet opens; empty states keep the
 * plain View path.
 */
export const ToolResultRows = memo(function ToolResultRows({
  caption,
  rows,
  truncated = false,
  header,
  footer,
}: Readonly<ToolResultRowsProps>) {
  const { t } = useTranslation();
  const renderItem = useCallback(({ item }: { item: ResultRow | undefined }) => {
    if (!item) {
      return null;
    }
    return (
      <View className="border-b border-hair-soft px-2 py-1.5">
        <SelectableText
          className={cn(
            'font-mono text-xs leading-[1rem] text-foreground',
            item.emphasis && 'font-medium'
          )}
        >
          {item.text}
        </SelectableText>
      </View>
    );
  }, []);
  const keyExtractor = useCallback(
    (item: ResultRow | undefined, index: number | undefined) =>
      item ? `${index ?? 0}:${item.text}` : `missing:${index ?? 0}`,
    []
  );
  const getItemType = useCallback(
    (item: ResultRow | undefined) => (item?.emphasis ? 'emphasized' : 'row'),
    []
  );

  const listHeader =
    !header && !caption ? null : (
      <>
        {header}
        {caption ? (
          <SelectableText className="px-2 pt-1 text-xs text-muted-foreground">
            {caption}
          </SelectableText>
        ) : null}
      </>
    );
  const listFooter =
    !truncated && !footer ? null : (
      <>
        {truncated ? (
          <Text
            accessibilityLabel={t('common.contentTruncated')}
            className="mt-1 text-xs text-muted-foreground"
          >
            {t('common.truncated')}
          </Text>
        ) : null}
        {footer}
      </>
    );

  if (rows.length === 0) {
    return (
      <View className="gap-1">
        {header}
        {caption ? (
          <SelectableText className="px-2 pt-1 text-xs text-muted-foreground">
            {caption}
          </SelectableText>
        ) : null}
        {truncated ? (
          <Text
            accessibilityLabel={t('common.contentTruncated')}
            className="mt-1 text-xs text-muted-foreground"
          >
            {t('common.truncated')}
          </Text>
        ) : null}
        {footer}
      </View>
    );
  }

  return (
    <FlashList<ResultRow>
      nestedScrollEnabled
      style={listStyle}
      contentContainerStyle={listContentStyle}
      data={rows}
      keyExtractor={keyExtractor}
      getItemType={getItemType}
      renderItem={renderItem}
      ListHeaderComponent={listHeader}
      ListFooterComponent={listFooter}
      maintainVisibleContentPosition={{ disabled: true }}
    />
  );
});
