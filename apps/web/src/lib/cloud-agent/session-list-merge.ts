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
  const sorted = [...rows].sort((left, right) => orderValue(right).localeCompare(orderValue(left)));
  const end = options.offset + options.limit;
  return {
    page: sorted.slice(options.offset, end),
    hasMore: sorted.length > end,
  };
}
