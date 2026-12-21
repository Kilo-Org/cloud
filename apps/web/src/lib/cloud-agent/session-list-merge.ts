/**
 * Merges the two session sources into one ordered page.
 *
 * The legacy rows and the hosted rows each arrive in their own order; a page is only correct when
 * both are sorted together first and then sliced. A caller that appended one source after the
 * other, or that only merged on the first page, either hides a hosted row behind a local one or
 * shifts every later offset.
 */
export function mergeOrderedSessionPages<T>(
  rows: readonly T[],
  orderValue: (row: T) => string,
  options: { offset: number; limit: number }
): { page: T[]; hasMore: boolean } {
  const keyed = rows.map(value => ({ row: value, key: orderValue(value) }));
  keyed.sort((left, right) => (right.key > left.key ? 1 : right.key < left.key ? -1 : 0));
  const end = options.offset + options.limit;
  return {
    page: keyed.slice(options.offset, end).map(entry => entry.row),
    hasMore: keyed.length > end,
  };
}
