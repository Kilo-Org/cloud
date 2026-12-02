import 'server-only';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { kilocode_users, uts_account_import_checkpoint as checkpoints } from '@kilocode/db/schema';
import type { AccountImportContinuityRead } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { UtsImportScan } from './account-import-config';
import { keyUtsImportSubjects } from './account-import-key';
import { admitUtsImportPage } from './account-import-outbox';
import { createUtsImportContinuityReader } from './account-import-provider-registration';
import {
  classifyUtsImport,
  isDeferredUtsImportSource,
  type SourceRefusal,
} from './account-import-source';
import { readUtsAccountSnapshotsByIds } from './account-snapshot';

const PAGE_SIZE = 100;
const MAX_PAGES_PER_TICK = 10;
type ScanState = 'finished' | 'advanced' | 'contended' | 'budget' | 'registration_unavailable';

export async function scanUtsAccounts(
  scan: UtsImportScan,
  deadline: AbortSignal,
  readContinuity = createUtsImportContinuityReader(deadline)
) {
  const key = and(eq(checkpoints.mode, scan.mode), eq(checkpoints.scan, scan.scan));
  await db.insert(checkpoints).values({ mode: scan.mode, scan: scan.scan }).onConflictDoNothing();
  const [checkpoint] = await db
    .select({
      cursor: checkpoints.cursor,
      finished: checkpoints.finished,
      refusalCounts: checkpoints.refusal_counts,
    })
    .from(checkpoints)
    .where(key);
  if (!checkpoint) throw new Error('Missing UTS import checkpoint');
  const empty = { candidates: 0, eligible: 0, queued: 0, refusals: {} };
  if (checkpoint.finished) return { state: 'finished', ...empty } as const;

  if (deadline.aborted) return { state: 'budget', ...empty } as const;

  // Keep the existing numeric checkpoint format; D182 partition scans use text app IDs.
  const readPage = (registration?: AccountImportContinuityRead) =>
    db.transaction(
      async tx => {
        const page = await tx
          .select({ id: kilocode_users.id, cursor: kilocode_users.user_numeric_id })
          .from(kilocode_users)
          .where(
            and(
              checkpoint.cursor === null
                ? undefined
                : gt(kilocode_users.user_numeric_id, checkpoint.cursor),
              scan.mode === 'canary' ? eq(kilocode_users.id, scan.userId) : undefined
            )
          )
          .orderBy(kilocode_users.user_numeric_id)
          .limit(PAGE_SIZE);
        const snapshots = await readUtsAccountSnapshotsByIds(
          tx,
          page.map(row => row.id),
          registration
        );
        return { page, snapshots };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  let { page, snapshots } = await readPage();
  if (snapshots.phase === 'needs_registration') {
    if (deadline.aborted) return { state: 'budget', ...empty } as const;
    const registration = await readContinuity();
    if (deadline.aborted) return { state: 'budget', ...empty } as const;
    if (registration.status === 'unavailable') {
      return {
        ...empty,
        state: 'registration_unavailable',
        retryAfterMs: registration.retryAfterMs,
        refusals: { uts_registration_unavailable: 1 },
      } as const;
    }
    ({ page, snapshots } = await readPage(registration));
    if (snapshots.phase === 'needs_registration')
      throw new Error('Missing continuity qualification for scan');
  }
  if (deadline.aborted) return { state: 'budget', ...empty } as const;
  const admissionIds: string[] = [];
  const refusals: Partial<Record<SourceRefusal, number>> = {};
  const cursor = page.at(-1)?.cursor ?? checkpoint.cursor;
  const candidates = page.length;
  let eligible = 0;
  for (const { id, source: snapshot } of snapshots.entries) {
    const source = classifyUtsImport(snapshot, id);
    if (source.outcome === 'temporarily_unavailable') {
      return {
        ...empty,
        state: 'registration_unavailable',
        retryAfterMs: source.retryAfterMs,
        refusals: { uts_registration_unavailable: 1 },
      } as const;
    }
    if (source.outcome === 'snapshot') {
      eligible++;
      admissionIds.push(id);
    } else {
      refusals[source.reason] = (refusals[source.reason] ?? 0) + 1;
      if (isDeferredUtsImportSource(source.reason)) admissionIds.push(id);
    }
  }
  const finished = candidates < PAGE_SIZE;
  const subjects = scan.mode === 'dry-run' ? [] : await keyUtsImportSubjects(admissionIds);
  if (deadline.aborted) return { state: 'budget', ...empty } as const;

  // The checkpoint is also the reconciliation source if a committed page never reaches the log.
  const refusalCounts = checkpoint.refusalCounts;
  for (const [reason, count] of Object.entries(refusals)) {
    refusalCounts[reason] = (refusalCounts[reason] ?? 0) + count;
  }

  return db.transaction(async tx => {
    if (deadline.aborted) return { state: 'budget', ...empty } as const;
    // Concurrent scans can classify the same page, but only its winner can advance or admit it.
    const { rowCount } = await tx
      .update(checkpoints)
      .set({
        cursor,
        finished,
        candidate_count: sql`${checkpoints.candidate_count} + ${candidates}`,
        eligible_count: sql`${checkpoints.eligible_count} + ${eligible}`,
        refusal_counts: refusalCounts,
      })
      .where(
        and(
          key,
          eq(checkpoints.finished, false),
          checkpoint.cursor === null
            ? isNull(checkpoints.cursor)
            : eq(checkpoints.cursor, checkpoint.cursor)
        )
      );
    if (rowCount !== 1) return { state: 'contended', ...empty } as const;
    const queued = await admitUtsImportPage(tx, subjects);
    if (queued > 0) {
      await tx
        .update(checkpoints)
        .set({ queued_count: sql`${checkpoints.queued_count} + ${queued}` })
        .where(key);
    }
    return {
      state: finished ? 'finished' : 'advanced',
      candidates,
      eligible,
      queued,
      refusals,
    } as const;
  });
}

export async function scanUtsAccountPages(scan: UtsImportScan, deadline: AbortSignal) {
  const readContinuity = createUtsImportContinuityReader(deadline);
  const refusals: Record<string, number> = {};
  let state: ScanState = 'budget';
  let pages = 0;
  let candidates = 0;
  let eligible = 0;
  let queued = 0;
  while (!deadline.aborted && pages < MAX_PAGES_PER_TICK) {
    const page = await scanUtsAccounts(scan, deadline, readContinuity);
    state = page.state;
    if (page.candidates > 0) pages++;
    candidates += page.candidates;
    eligible += page.eligible;
    queued += page.queued;
    for (const [reason, count] of Object.entries(page.refusals)) {
      refusals[reason] = (refusals[reason] ?? 0) + count;
    }
    if (state !== 'advanced') break;
  }
  return { state, pages, candidates, eligible, queued, refusals };
}
