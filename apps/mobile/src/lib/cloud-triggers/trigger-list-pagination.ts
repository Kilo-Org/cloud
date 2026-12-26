/**
 * Pure paging helpers for the Cloud Agent triggers list.
 *
 * The server returns at most `limit` rows from `offset`. The list asks for one
 * extra row past the page size to learn whether another page exists without
 * changing the wire shape, then hides that probe row and deduplicates ids across
 * pages (offset paging can overlap when a trigger is added between requests).
 * Offset paging cannot recover a row that shifts before the cursor because an
 * earlier trigger was deleted between requests: a deletion moves every later
 * row back one offset, past the probe row. The procedure's public input is
 * limit/offset, so the list keeps that contract and accepts the deletion drift;
 * a keyset cursor would require changing the procedure itself.
 * Kept free of React and React Native so the paging contract is testable in
 * isolation.
 */

/** Rows shown per page; the server accepts the matching display bound. */
export const TRIGGERS_LIST_PAGE_SIZE = 50;

/** Rows requested per page: the display page plus one probe row. */
export const TRIGGERS_LIST_REQUEST_SIZE = TRIGGERS_LIST_PAGE_SIZE + 1;

type TriggerListPageRow = {
  id: string;
};

/** The rows of one raw server page that belong on screen. */
export function displayedTriggerListRows<T extends TriggerListPageRow>(page: readonly T[]): T[] {
  return page.slice(0, TRIGGERS_LIST_PAGE_SIZE);
}

/** The next offset when the raw page carried more rows than it displays. */
export function nextTriggerListOffset(
  page: readonly TriggerListPageRow[],
  lastPageParam: number
): number | undefined {
  return page.length > TRIGGERS_LIST_PAGE_SIZE
    ? lastPageParam + TRIGGERS_LIST_PAGE_SIZE
    : undefined;
}

/** Flatten pages in order, hiding probe rows and deduplicating ids. */
export function flattenTriggerListPages<T extends TriggerListPageRow>(
  pages: readonly (readonly T[])[]
): T[] {
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const page of pages) {
    for (const row of displayedTriggerListRows(page)) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        rows.push(row);
      }
    }
  }
  return rows;
}
