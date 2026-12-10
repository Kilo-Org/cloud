import {
  worktreeSessionManifestEntrySchema,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import { asc, and, eq, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';

import type { WorkerDb } from './client';
import { cli_sessions_v2, cloud_agent_worktrees } from './schema';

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

/**
 * Totals the backfill reports. `failed` counts rows that need an operator before rollout.
 * `skipped_deleted` is a root that disappeared between the scan and the Session Sync call: its
 * deletion won, so it is not an adoption failure.
 */
export type HostedReconciliationOutcome =
  | 'created'
  | 'adopted'
  | 'already_hosted'
  | 'skipped_deleted'
  | 'failed';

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

/**
 * Session Sync's codes for a row no credential can admit: the owner no longer has organization
 * access, or the hosted row belongs to a different creator.
 */
const ROW_LEVEL_DENIALS: ReadonlySet<string> = new Set([
  'organization_access_denied',
  'creator_mismatch',
]);

/**
 * The failure code a refused precreate contributes to the report, and whether the run must stop
 * before that row.
 *
 * Only a credential refusal stops the scan: a rerun with a fresh token retries exactly that row.
 * A row Session Sync denies for its own identity (lost organization access or a different creator)
 * is a failed row instead: no credential can admit it, so stopping would block every later row of
 * every resumed run. A scope refusal remains a credential refusal even though it answers 403,
 * because a corrected token can retry it.
 */
export function classifyHostedPrecreateFailure(answer: { status: number | null; code: string }): {
  code: string;
  authRefused: boolean;
} {
  return {
    code: answer.status === null ? answer.code : `${answer.status}:${answer.code}`,
    authRefused:
      answer.status === 401 || (answer.status === 403 && !ROW_LEVEL_DENIALS.has(answer.code)),
  };
}

export type HostedReconciliationSummary = {
  scanned: number;
  created: number;
  adopted: number;
  alreadyHosted: number;
  skippedDeleted: number;
  failed: number;
  failures: Record<string, number>;
};

export function emptyReconciliationSummary(): HostedReconciliationSummary {
  return {
    scanned: 0,
    created: 0,
    adopted: 0,
    alreadyHosted: 0,
    skippedDeleted: 0,
    failed: 0,
    failures: {},
  };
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
  else if (outcome === 'skipped_deleted') summary.skippedDeleted += 1;
  else {
    summary.failed += 1;
    const code = failureCode ?? 'unknown';
    summary.failures[code] = (summary.failures[code] ?? 0) + 1;
  }
}

/** Whether a PostgreSQL root still exists and its workspace is not being deleted. */
export type HostedRootLiveness = 'live' | 'deleted';

export type HostedPrecreateAnswer =
  | { ok: true; created: boolean; adopted: boolean }
  | { ok: false; code: string; authRefused?: boolean };

/**
 * Reconciles one PostgreSQL-verified hosted root, coordinated with the root's lifetime.
 *
 * A deletion can commit between the scan and the Session Sync call. The pre-check skips a root
 * that is already gone. The server-side tombstone fence handles the other order: an authorized
 * deletion binds and tombstones the exact cloud id in Session Sync, so a delayed adoption fails
 * with `session_deleted` and no client-side compensation delete is needed.
 *
 * `session_deleted` counts as skipped only when PostgreSQL confirms the binding is gone or its
 * workspace is deleting; a tombstone on a live root is a failure. Every other refusal is a
 * failure, including an uncertain reply.
 */
export async function reconcileHostedRoot(input: {
  sessionId: string;
  cloudAgentSessionId: string;
  readLiveness: () => Promise<HostedRootLiveness>;
  precreate: () => Promise<HostedPrecreateAnswer>;
}): Promise<{ outcome: HostedReconciliationOutcome; failureCode?: string }> {
  if ((await input.readLiveness()) === 'deleted') return { outcome: 'skipped_deleted' };
  const answer = await input.precreate();
  if (!answer.ok) {
    if (answer.code.endsWith('session_deleted')) {
      return (await input.readLiveness()) === 'deleted'
        ? { outcome: 'skipped_deleted' }
        : { outcome: 'failed', failureCode: answer.code };
    }
    return { outcome: 'failed', failureCode: answer.code };
  }
  const classified = classifyHostedPrecreate({
    ok: true,
    value: { created: answer.created, adopted: answer.adopted },
  });
  // A deletion that landed after the precreate owns the tombstone; report it as skipped, not as a
  // created row, so the rollout gate never counts a deleted chat as hosted.
  if ((await input.readLiveness()) === 'deleted') return { outcome: 'skipped_deleted' };
  return classified;
}

/**
 * One row of the Session Sync reconciliation scan. The complete binding travels with the row:
 * PostgreSQL keys a session by session id and owner, so two owners can hold the same session id
 * and every liveness, precreate and compensation call must name its own row.
 */
export type HostedRootCandidate = {
  sessionId: string;
  kiloUserId: string;
  organizationId: string | null;
  cloudAgentSessionId: string;
  title: string | null;
  createdOnPlatform: string;
  lastActivityAt: string | null;
};

export type HostedRootCursor = { sessionId: string; kiloUserId: string };

export type HostedReconciliationStop = 'complete' | 'max_rows' | 'auth_refused';

export type HostedReconciliationRun = {
  summary: HostedReconciliationSummary;
  /** The last processed row; pass it back as `startAfter` to resume. */
  nextCursor: HostedRootCursor | null;
  stop: HostedReconciliationStop;
};

/**
 * Runs the reconciliation scan with an optional row bound and a resumable cursor. A credential
 * refusal stops the run before the refused row, so a rerun with a fresh token retries exactly that
 * row. A row-level refusal the caller does not mark as a credential refusal is counted as a failed
 * row and the scan continues past it, because no credential can admit it. The caller owns the
 * PostgreSQL page read and the Session Sync call.
 */
export async function runHostedReconciliation(input: {
  batchSize: number;
  maxRows?: number;
  startAfter?: HostedRootCursor | null;
  readPage: (after: HostedRootCursor | null, limit: number) => Promise<HostedRootCandidate[]>;
  reconcile: (root: HostedRootCandidate) => Promise<{
    outcome: HostedReconciliationOutcome;
    failureCode?: string;
    authRefused?: boolean;
  }>;
}): Promise<HostedReconciliationRun> {
  const summary = emptyReconciliationSummary();
  let cursor = input.startAfter ?? null;
  let processed = 0;
  for (;;) {
    const page = await input.readPage(cursor, input.batchSize);
    if (page.length === 0) return { summary, nextCursor: cursor, stop: 'complete' };
    for (const root of page) {
      if (input.maxRows !== undefined && processed >= input.maxRows) {
        return { summary, nextCursor: cursor, stop: 'max_rows' };
      }
      const result = await input.reconcile(root);
      if (result.authRefused) return { summary, nextCursor: cursor, stop: 'auth_refused' };
      summarizeHostedReconciliation(summary, result.outcome, result.failureCode);
      processed += 1;
      cursor = { sessionId: root.sessionId, kiloUserId: root.kiloUserId };
    }
    if (input.maxRows !== undefined && processed >= input.maxRows) {
      return { summary, nextCursor: cursor, stop: 'max_rows' };
    }
  }
}

const worktreeManifestSchema = z.array(worktreeSessionManifestEntrySchema);

export type WorktreeManifestBackfillResult =
  | { status: 'updated'; entriesAdded: number }
  | { status: 'unchanged' }
  | { status: 'skipped'; reason: 'deleting' | 'missing' }
  | { status: 'invalid' };

type WorktreeRow = {
  kilo_user_id: string;
  session_manifest: unknown;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
};

function planManifest(
  stored: unknown,
  members: readonly WorktreeManifestCandidate[] | null
):
  | { kind: 'plan'; stored: WorktreeSessionManifestEntry[]; merged: WorktreeSessionManifestEntry[] }
  | { kind: 'invalid' } {
  const parsed = worktreeManifestSchema.safeParse(stored);
  if (!parsed.success || members === null) return { kind: 'invalid' };
  return {
    kind: 'plan',
    stored: parsed.data,
    merged: mergeWorktreeSessionManifest(parsed.data, members),
  };
}

/**
 * Backfills one workspace's membership manifest with the committed state at write time.
 *
 * Write mode locks the worktree row in a short transaction (the same lock the registration and
 * deletion paths take), skips a workspace whose deletion started or completed, and re-reads the
 * live root chats inside that transaction. A chat deleted after the batch read therefore cannot be
 * resurrected, and a workspace entering deletion cannot violate `cloud_agent_worktrees_deletion_check`.
 * Dry-run performs the same reads and skips without locking or writing.
 */
export async function backfillWorktreeSessionManifest(
  db: WorkerDb,
  input: { worktreeId: string; dryRun: boolean }
): Promise<WorktreeManifestBackfillResult> {
  type ReadDb = Pick<WorkerDb, 'select'>;
  const readMembers = (tx: ReadDb) =>
    tx
      .select({
        sessionId: cli_sessions_v2.session_id,
        cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
        createdAt: cli_sessions_v2.created_at,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeId),
          isNull(cli_sessions_v2.parent_session_id),
          isNotNull(cli_sessions_v2.cloud_agent_session_id)
        )
      )
      .orderBy(asc(cli_sessions_v2.created_at), asc(cli_sessions_v2.session_id));

  function candidates(
    rows: { sessionId: string; cloudAgentSessionId: string | null; createdAt: string }[]
  ) {
    const entries: WorktreeSessionManifestEntry[] = [];
    for (const row of rows) {
      const createdAt = new Date(row.createdAt);
      const entry = worktreeSessionManifestEntrySchema.safeParse({
        sessionId: row.sessionId,
        cloudAgentSessionId: row.cloudAgentSessionId,
        createdAt: Number.isNaN(createdAt.getTime())
          ? new Date(0).toISOString()
          : createdAt.toISOString(),
      });
      if (!entry.success) return null;
      entries.push(entry.data);
    }
    return entries;
  }

  if (input.dryRun) {
    const [row] = await db
      .select({
        kilo_user_id: cloud_agent_worktrees.kilo_user_id,
        session_manifest: cloud_agent_worktrees.session_manifest,
        deletion_started_at: cloud_agent_worktrees.deletion_started_at,
        deletion_completed_at: cloud_agent_worktrees.deletion_completed_at,
      })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, input.worktreeId))
      .limit(1);
    if (!row) return { status: 'skipped', reason: 'missing' };
    if (row.deletion_started_at !== null || row.deletion_completed_at !== null)
      return { status: 'skipped', reason: 'deleting' };
    const planned = planManifest(row.session_manifest, candidates(await readMembers(db)));
    if (planned.kind === 'invalid') return { status: 'invalid' };
    // Compare content, not length: a corrected Cloud Agent id keeps the length and is still a write.
    if (sameSessionManifest(planned.stored, planned.merged)) return { status: 'unchanged' };
    return { status: 'updated', entriesAdded: planned.merged.length - planned.stored.length };
  }

  return db.transaction(async tx => {
    const [row] = (await tx
      .select({
        kilo_user_id: cloud_agent_worktrees.kilo_user_id,
        session_manifest: cloud_agent_worktrees.session_manifest,
        deletion_started_at: cloud_agent_worktrees.deletion_started_at,
        deletion_completed_at: cloud_agent_worktrees.deletion_completed_at,
      })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, input.worktreeId))
      .limit(1)
      .for('update')) as unknown as WorktreeRow[];
    if (!row) return { status: 'skipped', reason: 'missing' };
    if (row.deletion_started_at !== null || row.deletion_completed_at !== null)
      return { status: 'skipped', reason: 'deleting' };
    const planned = planManifest(row.session_manifest, candidates(await readMembers(tx)));
    if (planned.kind === 'invalid') return { status: 'invalid' };
    if (sameSessionManifest(planned.stored, planned.merged)) return { status: 'unchanged' };
    await tx
      .update(cloud_agent_worktrees)
      .set({ session_manifest: planned.merged })
      .where(eq(cloud_agent_worktrees.worktree_id, input.worktreeId));
    return { status: 'updated', entriesAdded: planned.merged.length - planned.stored.length };
  });
}
