import { type BriefingDismissal } from '@/lib/agent-briefing-dismissals';

/**
 * One report id per already-announced hidden brief; a small window keeps the
 * mount's memory bounded for a session that dismisses many briefs.
 */
const MAX_ANNOUNCED_DISMISSALS = 64;

/** Start enough dismissals together for the transport to batch them. */
export const DISMISSAL_BATCH_CONCURRENCY = 4;

export function briefingDismissalKey(entry: BriefingDismissal): string {
  return `${entry.reportId}\0${entry.organizationId ?? ''}\0${entry.expiresAt}`;
}

export type DismissalOutcome =
  | { readonly kind: 'settled'; readonly entry: BriefingDismissal }
  | { readonly kind: 'failed'; readonly entry: BriefingDismissal }
  | { readonly kind: 'stale' };

type DismissalDrainOptions = {
  readonly concurrency: number;
  readonly canStart: () => boolean;
  readonly dismissEntry: (entry: BriefingDismissal) => Promise<'settled' | 'failed'>;
};

export async function settleWithConcurrency(
  entries: readonly BriefingDismissal[],
  options: DismissalDrainOptions
): Promise<DismissalOutcome[]> {
  const outcomes: DismissalOutcome[] = [];
  let nextIndex = 0;
  async function run(): Promise<void> {
    if (nextIndex >= entries.length) {
      return;
    }
    const index = nextIndex;
    nextIndex += 1;
    const entry = entries[index] as BriefingDismissal;
    if (!options.canStart()) {
      outcomes[index] = { kind: 'stale' };
    } else {
      const kind = await options.dismissEntry(entry);
      outcomes[index] = kind === 'settled' ? { kind: 'settled', entry } : { kind: 'failed', entry };
    }
    await run();
  }
  const workerCount = Math.min(options.concurrency, entries.length);
  await Promise.all(Array.from({ length: workerCount }, () => run()));
  return outcomes;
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
