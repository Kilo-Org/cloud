/**
 * One report id per already-announced hidden brief; a small window keeps the
 * mount's memory bounded for a session that dismisses many briefs. A single
 * larger failed batch keeps all of its own ids so its retry stays silent.
 */
const MAX_ANNOUNCED_DISMISSALS = 64;

/**
 * Remembers a failed batch's report ids and reports whether any of them was
 * new. When a batch exceeds the window, its ids stay in the set instead of
 * evicting ids added earlier in the same batch, so the next retry does not
 * re-announce reports the user already heard about.
 */
export function rememberAnnouncedDismissals(
  announced: Set<string>,
  reportIds: readonly string[]
): boolean {
  const batch = new Set(reportIds);
  let announcedNew = false;
  for (const reportId of batch) {
    if (!announced.has(reportId)) {
      announcedNew = true;
    }
    announced.add(reportId);
  }
  if (announced.size > MAX_ANNOUNCED_DISMISSALS) {
    for (const reportId of announced) {
      if (announced.size <= MAX_ANNOUNCED_DISMISSALS) {
        break;
      }
      if (!batch.has(reportId)) {
        announced.delete(reportId);
      }
    }
  }
  return announcedNew;
}
