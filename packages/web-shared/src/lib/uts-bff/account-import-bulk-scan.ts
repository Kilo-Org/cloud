import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_account_import_bulk_checkpoint as checkpoints,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { AccountImportContinuityRead } from '@kilocode/uts-contracts';
import { keyUtsImportSubjects } from './account-import-key';
import { admitUtsImportPage } from './account-import-outbox';
import { classifyUtsImport, isDeferredUtsImportSource } from './account-import-source';
import { createUtsImportContinuityReader } from './account-import-provider-registration';
import { readUtsAccountSnapshotPage, UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE } from './account-snapshot';
import {
  lockUtsBulkOwner,
  lockUtsBulkRun,
  type UtsBulkOwner,
  type UtsBulkRunFence,
} from './account-import-bulk-state';

const repeatableRead = { isolationLevel: 'repeatable read' } as const;

export async function scanUtsBulkPartitionPage(
  owner: UtsBulkOwner,
  run: UtsBulkRunFence,
  deadline: AbortSignal,
  readContinuity = createUtsImportContinuityReader(deadline)
) {
  const key = and(
    eq(checkpoints.range_id, owner.partition),
    eq(checkpoints.mode, run.mode),
    eq(checkpoints.scan, run.scan)
  );
  const scanPage = (registration?: AccountImportContinuityRead) =>
    db
      .transaction(async tx => {
        await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
        await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);
        if (deadline.aborted || !(await lockUtsBulkOwner(tx, owner)))
          return { state: 'stopped' } as const;
        const [saved] = await tx.select().from(checkpoints).where(key);
        if (saved?.finished) return { state: 'finished' } as const;
        // Store only the pre-existing numeric sequence, not the OAuth/linkable text ID. The Web
        // soft scrub retains that immutable primary key. A physically removed anchor rewinds the
        // partition and resets classification totals; admission is idempotent and retains its count.
        const cursor =
          saved?.cursor == null
            ? null
            : ((
                await tx
                  .select({ id: kilocode_users.id })
                  .from(kilocode_users)
                  .where(eq(kilocode_users.user_numeric_id, saved.cursor))
              )[0]?.id ?? null);
        const rewound = saved?.cursor != null && cursor === null;
        const snapshot = await readUtsAccountSnapshotPage(
          tx,
          {
            lowerInclusive: owner.lowerId,
            upperExclusive: owner.upperId,
            cursor,
            limit: UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE,
          },
          registration
        );
        if (snapshot.phase === 'needs_registration')
          return { state: 'needs_registration' } as const;
        if (deadline.aborted) return { state: 'stopped' } as const;
        const page = snapshot.entries;
        const refusals: Record<string, number> = {};
        const eligibleIds: string[] = [];
        let eligible = 0;
        for (const { id, source: snapshotSource } of page) {
          const source = classifyUtsImport(snapshotSource, id);
          if (source.outcome === 'temporarily_unavailable') {
            return {
              state: 'registration_unavailable',
              retryAfterMs: source.retryAfterMs,
            } as const;
          }
          if (source.outcome === 'snapshot') {
            eligible++;
            eligibleIds.push(id);
          } else {
            const { reason } = source;
            refusals[reason] = (refusals[reason] ?? 0) + 1;
            if (isDeferredUtsImportSource(reason)) eligibleIds.push(id);
          }
        }
        const subjects = run.mode === 'all' ? await keyUtsImportSubjects(eligibleIds) : [];
        const finished = page.length < UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE;
        const last = page.at(-1);
        const next =
          finished || last === undefined
            ? null
            : (
                await tx
                  .select({ cursor: kilocode_users.user_numeric_id })
                  .from(kilocode_users)
                  .where(eq(kilocode_users.id, last.id))
              )[0]?.cursor;
        if (next === undefined || (!finished && next === null))
          throw new Error('Missing bulk scan anchor');
        if (deadline.aborted || !(await lockUtsBulkRun(tx, run)) || deadline.aborted)
          return { state: 'stopped' } as const;
        const queued = await admitUtsImportPage(tx, subjects);
        const refusalCounts = rewound ? {} : (saved?.refusal_counts ?? {});
        for (const [reason, count] of Object.entries(refusals))
          refusalCounts[reason] = (refusalCounts[reason] ?? 0) + count;
        const values = {
          cursor: next,
          finished,
          candidate_count: (rewound ? 0 : (saved?.candidate_count ?? 0)) + page.length,
          eligible_count: (rewound ? 0 : (saved?.eligible_count ?? 0)) + eligible,
          queued_count: (saved?.queued_count ?? 0) + queued,
          refusal_counts: refusalCounts,
        };
        if (saved) await tx.update(checkpoints).set(values).where(key);
        else
          await tx
            .insert(checkpoints)
            .values({ range_id: owner.partition, mode: run.mode, scan: run.scan, ...values });
        return {
          state: finished ? 'finished' : 'advanced',
          candidates: page.length,
          eligible,
          queued,
          refusals,
        } as const;
      }, repeatableRead)
      .catch((error: unknown) => {
        const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
        if (
          typeof cause === 'object' &&
          cause !== null &&
          'code' in cause &&
          (cause.code === '40001' || cause.code === '55P03')
        )
          return { state: 'contended' } as const;
        throw error;
      });

  const first = await scanPage();
  if (first.state !== 'needs_registration') return first;
  if (deadline.aborted) return { state: 'stopped' } as const;
  const registration = await readContinuity();
  if (deadline.aborted) return { state: 'stopped' } as const;
  if (registration.status === 'unavailable') {
    return { state: 'registration_unavailable', retryAfterMs: registration.retryAfterMs } as const;
  }
  const qualified = await scanPage(registration);
  if (qualified.state === 'needs_registration')
    throw new Error('Missing continuity qualification for partition');
  return qualified;
}

export async function readUtsBulkProgress(run: UtsBulkRunFence) {
  const rows = await db
    .select({
      finished: checkpoints.finished,
      candidates: checkpoints.candidate_count,
      eligible: checkpoints.eligible_count,
      queued: checkpoints.queued_count,
      refusals: checkpoints.refusal_counts,
    })
    .from(checkpoints)
    .where(and(eq(checkpoints.mode, run.mode), eq(checkpoints.scan, run.scan)));
  const totals = {
    finished_partitions: 0,
    candidate_count: 0,
    eligible_count: 0,
    queued_count: 0,
    refusals: {} as Record<string, number>,
  };
  for (const row of rows) {
    totals.finished_partitions += Number(row.finished);
    totals.candidate_count += row.candidates;
    totals.eligible_count += row.eligible;
    totals.queued_count += row.queued;
    for (const [reason, count] of Object.entries(row.refusals))
      totals.refusals[reason] = (totals.refusals[reason] ?? 0) + count;
  }
  return totals;
}
