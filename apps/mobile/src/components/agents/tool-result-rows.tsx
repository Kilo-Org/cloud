import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { SCREEN_GUTTER_DP } from '@/lib/layout';
import { cn } from '@/lib/utils';

import { type ResultRow } from './tool-list-model';

type ToolResultRowsProps = {
  /** The lifted `Found N ...` summary line, rendered muted. */
  caption?: string;
  rows: readonly ResultRow[];
  truncated?: boolean;
  /** Optional content above the caption, such as the preview detail notice. */
  header?: ReactNode;
  /**
   * Render through FlashList as a standalone bounded list. Inline callers
   * (tool cards inside a ScrollView or centered state) keep the plain View
   * layout because an inline FlashList needs a concrete height.
   */
  virtualized?: boolean;
};

const RESULT_LIST_STYLE = { flex: 1 };
// Mirrors the sheet body's `SCREEN_BODY_CLASS` gutters (px-4 pt-3 pb-6) at the
// app's 14pt rem.
const RESULT_LIST_CONTENT_STYLE = {
  paddingHorizontal: SCREEN_GUTTER_DP,
  paddingTop: 10.5,
  paddingBottom: 21,
};

function keyResultRow(_item: ResultRow | undefined, index: number): string {
  return String(index);
}

function renderResultRow({ item }: ListRenderItemInfo<ResultRow | undefined>) {
  if (!item) {
    return null;
  }
  return (
    <View className="mb-1 border-b border-hair-soft px-2 py-1.5">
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
}

/**
 * One row per result path for the grep/glob/list tool sheets. Standalone
 * sheet bodies virtualize through FlashList so opening a sheet only mounts
 * the viewport window of selectable rows; inline callers render the same rows
 * in a plain View inside their parent scroller. File-header rows (`path:`)
 * get medium weight; every row stays selectable through the shared
 * `SelectableText`. A truncated model shows the standard marker.
 */
export function ToolResultRows({
  caption,
  rows,
  truncated = false,
  header,
  virtualized = false,
}: Readonly<ToolResultRowsProps>) {
  const { t } = useTranslation();
  if (!virtualized) {
    return (
      <View className="gap-1">
        {header ? <View className="pb-5">{header}</View> : null}
        {caption ? (
          <SelectableText className="px-2 pt-1 text-xs text-muted-foreground">
            {caption}
          </SelectableText>
        ) : null}
        {rows.map((row, index) => (
          <View key={index} className="border-b border-hair-soft px-2 py-1.5">
            <SelectableText
              className={cn(
                'font-mono text-xs leading-[1rem] text-foreground',
                row.emphasis && 'font-medium'
              )}
            >
              {row.text}
            </SelectableText>
          </View>
        ))}
        {truncated ? (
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
  const listHeader =
    header || caption ? (
      <View className="gap-1 pb-1">
        {header ? <View className="pb-5">{header}</View> : null}
        {caption ? (
          <SelectableText className="px-2 pt-1 text-xs text-muted-foreground">
            {caption}
          </SelectableText>
        ) : null}
      </View>
    ) : undefined;
  const listFooter = truncated ? (
    <Text
      accessibilityLabel={t('common.contentTruncated')}
      className="mt-1 text-xs text-muted-foreground"
    >
      {t('common.truncated')}
    </Text>
  ) : undefined;

  return (
    <FlashList<ResultRow | undefined>
      style={RESULT_LIST_STYLE}
      contentContainerStyle={RESULT_LIST_CONTENT_STYLE}
      data={rows}
      keyExtractor={keyResultRow}
      renderItem={renderResultRow}
      ListHeaderComponent={listHeader}
      ListFooterComponent={listFooter}
    />
  );
}
