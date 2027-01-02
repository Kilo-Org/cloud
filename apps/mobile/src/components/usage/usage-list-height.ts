import { type ViewStyle } from 'react-native';

// Shared RowFrame/ChoiceRow geometry: min-h-[48px], py-3 (21pt), a text-sm
// title line (17.5pt), and the 0.5pt hairline between group cells.
export const USAGE_ROW_MIN_HEIGHT = 48;
export const USAGE_ROW_VERTICAL_PADDING = 21;
export const USAGE_ROW_TITLE_LINE_HEIGHT = 17.5;
export const USAGE_ROW_SEPARATOR_HEIGHT = 0.5;
export const normalizeFontScale = (fontScale: number): number =>
  Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
export const estimateStackedListHeight = (count: number, rowHeight: number): number =>
  count <= 0 ? 0 : count * rowHeight + (count - 1) * USAGE_ROW_SEPARATOR_HEIGHT;
export function resolveStackedListStyle<Row>({
  rows,
  rowHeight,
  maxHeight,
  getRowKey,
  measuredRowHeights,
}: Readonly<{
  rows: readonly Row[];
  rowHeight: number;
  maxHeight: number;
  getRowKey: (row: Row, index: number) => string;
  measuredRowHeights: ReadonlyMap<string, number>;
}>): ViewStyle {
  if (estimateStackedListHeight(rows.length, rowHeight) >= maxHeight) {
    return { flex: 0, height: maxHeight };
  }
  let height = 0;
  for (const [index, row] of rows.entries()) {
    const measured = measuredRowHeights.get(getRowKey(row, index));
    height += measured ?? rowHeight + (index === rows.length - 1 ? 0 : USAGE_ROW_SEPARATOR_HEIGHT);
  }
  return { flex: 0, height: Math.min(maxHeight, height) };
}
