import { stoppedAtRetentionBound } from '@/lib/query/infinite-retention';

import { type CloudTriggerListRow } from './trigger-draft';

/** Rows kept per loaded page; each page asks for one extra row as a lookahead. */
export const TRIGGERS_PAGE_SIZE = 25;

/**
 * Flatten the retained pages into display rows.
 *
 * Only pages that are followed by another page hide their lookahead row. On the
 * final served page the lookahead is a real trigger, including when retained
 * pages stop at the retention bound, so it stays visible. Duplicate boundary ids
 * from any page are collapsed.
 */
export function triggerListRows(
  pages: readonly (readonly CloudTriggerListRow[])[] | undefined,
  hasNextPage: boolean
): CloudTriggerListRow[] {
  const seen = new Set<string>();
  const rows: CloudTriggerListRow[] = [];
  const loadedPages = pages ?? [];
  for (const [pageIndex, page] of loadedPages.entries()) {
    const visibleCount =
      pageIndex === loadedPages.length - 1 && !hasNextPage ? page.length : TRIGGERS_PAGE_SIZE;
    for (const trigger of page.slice(0, visibleCount)) {
      if (!seen.has(trigger.id)) {
        seen.add(trigger.id);
        rows.push(trigger);
      }
    }
  }
  return rows;
}

/** Whether the list stopped at the retention bound while another row may exist. */
export function isTriggerListRetentionLimited(
  pages: readonly (readonly CloudTriggerListRow[])[] | undefined
): boolean {
  return (
    pages !== undefined &&
    stoppedAtRetentionBound(pages.length, (pages.at(-1)?.length ?? 0) > TRIGGERS_PAGE_SIZE)
  );
}
