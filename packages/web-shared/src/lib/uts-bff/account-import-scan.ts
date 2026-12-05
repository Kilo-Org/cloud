import 'server-only';
import { and, eq, gt, isNull, lte, max, sql } from 'drizzle-orm';
import { kilocode_users, uts_account_import_checkpoint as checkpoints } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { webAccountCopyEnabled, type UtsImportScan } from './account-import-config';
import { keyUtsImportSubjects } from './account-import-key';
import { webCopySubject } from './account-import-marker';
import { admitUtsImportPage } from './account-import-outbox';
import { createUtsImportContinuityReader } from './account-import-provider-registration';
import { classifyUtsImport, type SourceRefusal } from './account-import-source';

const PAGE_SIZE = 100;
const MAX_PAGES_PER_TICK = 30;
type ScanState = 'finished' | 'advanced' | 'contended' | 'budget' | 'registration_unavailable';

export async function scanUtsAccounts(
  scan: UtsImportScan,
  deadline: AbortSignal,
  readContinuity = createUtsImportContinuityReader(deadline)
) {
  const mirror = webAccountCopyEnabled();
  const name = mirror ? `mirror:${scan.scan}` : scan.scan;
  const key = and(eq(checkpoints.mode, scan.mode), eq(checkpoints.scan, name));
  const highWater = db.select({ id: max(kilocode_users.user_numeric_id) }).from(kilocode_users);
  await db
    .insert(checkpoints)
    .values({
      mode: scan.mode,
      scan: name,
      high_water: mirror ? sql<number>`coalesce((${highWater}), 0)` : undefined,
    })
    .onConflictDoNothing();
  const [checkpoint] = await db
    .select({
      cursor: checkpoints.cursor,
      finished: checkpoints.finished,
      highWater: checkpoints.high_water,
      refusalCounts: checkpoints.refusal_counts,
    })
    .from(checkpoints)
    .where(key);
  if (!checkpoint) throw new Error('Missing UTS import checkpoint');
  const empty = { candidates: 0, eligible: 0, queued: 0, refusals: {} };
  if (checkpoint.finished) return { state: 'finished', ...empty } as const;
  if (mirror && checkpoint.highWater === null)
    throw new Error('Missing Web copy scan high-water mark');

  const page = await db
    .select({ id: kilocode_users.id, cursor: kilocode_users.user_numeric_id })
    .from(kilocode_users)
    .where(
      and(
        checkpoint.cursor === null
          ? undefined
          : gt(kilocode_users.user_numeric_id, checkpoint.cursor),
        checkpoint.highWater === null
          ? undefined
          : lte(kilocode_users.user_numeric_id, checkpoint.highWater),
        mirror ? webCopySubject(kilocode_users.id, kilocode_users.is_bot) : undefined,
        scan.mode === 'canary' ? eq(kilocode_users.id, scan.userId) : undefined
      )
    )
    .orderBy(kilocode_users.user_numeric_id)
    .limit(PAGE_SIZE);
  const admissionIds: string[] = [];
  const refusals: Partial<Record<SourceRefusal, number>> = {};
  let cursor = checkpoint.cursor;
  let candidates = 0;
  let eligible = 0;
  for (const row of page) {
    if (deadline.aborted) break;
    if (mirror && scan.mode !== 'dry-run') {
      cursor = row.cursor;
      candidates++;
      eligible++;
      admissionIds.push(row.id);
      continue;
    }
    const source = await classifyUtsImport(row.id, readContinuity, mirror);
    if (source.outcome === 'temporarily_unavailable') {
      return {
        ...empty,
        state: 'registration_unavailable',
        refusals: { [source.reason]: 1 },
      } as const;
    }
    if (source.outcome === 'budget_exhausted') return { ...empty, state: 'budget' } as const;
    if (source.outcome === 'snapshot') {
      eligible++;
      admissionIds.push(row.id);
    } else {
      refusals[source.reason] = (refusals[source.reason] ?? 0) + 1;
      // Admit refusals a later pass clears on its own: a deletion hold that expires, a mailbox
      // proof a Web sign-in records, and a primary proof a newer observation replaces. A correction
      // obligation is durable instead of time-based: it clears only when the correction commits or
      // its originating method is removed, and the drain (account-import-drain.ts) reloads the
      // snapshot after this scan advances its cursor and rechecks the obligation then.
      if (
        source.reason === 'account_deletion_requested' ||
        source.reason === 'mailbox_proof_pending' ||
        source.reason === 'mailbox_proof_correction_pending' ||
        source.reason === 'mailbox_proof_refresh_required'
      )
        admissionIds.push(row.id);
    }
    cursor = row.cursor;
    candidates++;
  }
  const finished = candidates === page.length && page.length < PAGE_SIZE;
  if (candidates === 0 && !finished) return { state: 'budget', ...empty } as const;
  const subjects = scan.mode === 'dry-run' ? [] : await keyUtsImportSubjects(admissionIds);

  // The checkpoint is also the reconciliation source if a committed page never reaches the log.
  const refusalCounts = checkpoint.refusalCounts;
  for (const [reason, count] of Object.entries(refusals)) {
    refusalCounts[reason] = (refusalCounts[reason] ?? 0) + count;
  }

  return db.transaction(async tx => {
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
