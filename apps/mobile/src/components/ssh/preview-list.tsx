import { FlashList } from '@shopify/flash-list';
import { Fragment, type ReactElement } from 'react';
import { type ViewStyle } from 'react-native';

/** Lists up to this length stay in natural flow; longer lists scroll in place. */
export const INLINE_PREVIEW_ROW_LIMIT = 8;

// FlashList needs a concrete viewport and must not flex inside the import
// screen's ScrollView. A fixed window keeps a long preview bounded while every
// row stays reachable by scrolling inside the list.
const PREVIEW_ROW_HEIGHT = 64;
const PREVIEW_VISIBLE_ROWS = 6;
const previewListStyle = {
  flex: 0,
  height: PREVIEW_ROW_HEIGHT * PREVIEW_VISIBLE_ROWS,
} satisfies ViewStyle;

type PreviewListProps<T> = Readonly<{
  rows: readonly T[];
  rowKey: (row: T) => string;
  renderRow: (row: T) => ReactElement | null;
}>;

type PreviewListRenderInfo<T> = Readonly<{ item: T | undefined; index: number }>;

/**
 * A bounded backup preview list. Small rows render inline exactly as before;
 * once a group grows past the inline limit, only the viewport's rows mount.
 */
export function PreviewList<T>({ rows, rowKey, renderRow }: PreviewListProps<T>) {
  // FlashList can call these with a stale index past the end of a shorter rows
  // array from a render React discarded, so missing items get a unique fallback
  // key and render nothing instead of throwing.
  const keyExtractor = (item: T | undefined, index = -1) =>
    item === undefined ? `missing-preview-row:${String(index)}` : rowKey(item);
  const renderItem = ({ item }: PreviewListRenderInfo<T>) =>
    item === undefined ? null : renderRow(item);

  if (rows.length <= INLINE_PREVIEW_ROW_LIMIT) {
    return (
      <>
        {rows.map(row => (
          <Fragment key={rowKey(row)}>{renderRow(row)}</Fragment>
        ))}
      </>
    );
  }

  return (
    <FlashList<T>
      nestedScrollEnabled
      style={previewListStyle}
      data={rows}
      keyExtractor={keyExtractor}
      maintainVisibleContentPosition={{ disabled: true }}
      renderItem={renderItem}
    />
  );
}
