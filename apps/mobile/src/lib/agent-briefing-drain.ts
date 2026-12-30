import { type BriefingDismissal } from '@/lib/agent-briefing-dismissals';

/**
 * One report id per already-announced hidden brief; a small window keeps the
 * mount's memory bounded for a session that dismisses many briefs.
 */
const MAX_ANNOUNCED_DISMISSALS = 64;

export function briefingDismissalKey(entry: BriefingDismissal): string {
  return `${entry.reportId}\0${entry.organizationId ?? ''}\0${entry.expiresAt}`;
}

export function rememberAnnouncedDismissal(announced: Set<string>, reportId: string): void {
  announced.add(reportId);
  if (announced.size <= MAX_ANNOUNCED_DISMISSALS) {
    return;
  }
  const oldest = announced.values().next().value;
  if (oldest !== undefined) {
    announced.delete(oldest);
  }
}
