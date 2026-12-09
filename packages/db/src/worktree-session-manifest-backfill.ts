import type { WorktreeSessionManifestEntry } from '@kilocode/session-ingest-contracts';

/**
 * The pure planning half of `scripts/backfill-worktree-session-manifest.ts`. The script owns the
 * database reads and the Session Sync calls; these functions decide what the manifest should
 * contain and whether a page is complete, so that decision has one owner and one test.
 */

export type WorktreeManifestCandidate = {
  sessionId: string;
  cloudAgentSessionId: WorktreeSessionManifestEntry['cloudAgentSessionId'];
  createdAt: string;
};

/** Stable serialization for a value comparison of two manifests. */
export function sameSessionManifest(
  left: readonly WorktreeSessionManifestEntry[],
  right: readonly WorktreeSessionManifestEntry[]
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.sessionId === other.sessionId &&
      entry.cloudAgentSessionId === other.cloudAgentSessionId &&
      entry.createdAt === other.createdAt
    );
  });
}

/**
 * Merges the PostgreSQL-derived members into the stored manifest.
 *
 * - Every member PostgreSQL reports is present, ordered by `(createdAt, sessionId)`.
 * - An entry already stored keeps its immutable `createdAt`; a mismatched Cloud Agent id is
 *   corrected to PostgreSQL's value.
 * - An entry PostgreSQL does not report is kept, because a chat created after the page was read
 *   must never be dropped by a backfill.
 */
export function mergeWorktreeSessionManifest(
  stored: readonly WorktreeSessionManifestEntry[],
  members: readonly WorktreeManifestCandidate[]
): WorktreeSessionManifestEntry[] {
  const bySession = new Map(stored.map(entry => [entry.sessionId, entry]));
  const merged = new Map<string, WorktreeSessionManifestEntry>();
  for (const member of members) {
    const existing = bySession.get(member.sessionId);
    merged.set(member.sessionId, {
      sessionId: member.sessionId,
      cloudAgentSessionId: member.cloudAgentSessionId,
      createdAt: existing?.createdAt ?? member.createdAt,
    });
  }
  for (const entry of stored) {
    if (!merged.has(entry.sessionId)) merged.set(entry.sessionId, entry);
  }
  return [...merged.values()].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
    return left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0;
  });
}

/** Totals the backfill reports. `failed` counts rows that need an operator before rollout. */
export type HostedReconciliationOutcome = 'created' | 'adopted' | 'already_hosted' | 'failed';

/**
 * Classifies one precreate answer. An identity replay reports neither `created` nor `adopted`; a
 * refusal is always a failure, so a generic `source_conflict` can never be counted as already
 * hosted and silently pass the rollout gate.
 */
export function classifyHostedPrecreate(
  answer: { ok: true; value: { created: boolean; adopted: boolean } } | { ok: false; code: string }
): { outcome: HostedReconciliationOutcome; failureCode?: string } {
  if (!answer.ok) return { outcome: 'failed', failureCode: answer.code };
  if (answer.value.created) return { outcome: 'created' };
  if (answer.value.adopted) return { outcome: 'adopted' };
  return { outcome: 'already_hosted' };
}

export type HostedReconciliationSummary = {
  scanned: number;
  created: number;
  adopted: number;
  alreadyHosted: number;
  failed: number;
  failures: Record<string, number>;
};

export function emptyReconciliationSummary(): HostedReconciliationSummary {
  return { scanned: 0, created: 0, adopted: 0, alreadyHosted: 0, failed: 0, failures: {} };
}

export function summarizeHostedReconciliation(
  summary: HostedReconciliationSummary,
  outcome: HostedReconciliationOutcome,
  failureCode?: string
): void {
  summary.scanned += 1;
  if (outcome === 'created') summary.created += 1;
  else if (outcome === 'adopted') summary.adopted += 1;
  else if (outcome === 'already_hosted') summary.alreadyHosted += 1;
  else {
    summary.failed += 1;
    const code = failureCode ?? 'unknown';
    summary.failures[code] = (summary.failures[code] ?? 0) + 1;
  }
}
