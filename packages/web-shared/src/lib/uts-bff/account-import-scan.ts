import 'server-only';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { kilocode_users, uts_account_import_checkpoint as checkpoints } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { UtsImportScan } from './account-import-config';
import { admitUtsImportPage } from './account-import-outbox';
import { classifyUtsImport, type SourceRefusal } from './account-import-source';

const PAGE_SIZE = 100;

export async function scanUtsAccounts(scan: UtsImportScan, deadline: AbortSignal) {
  const key = and(eq(checkpoints.mode, scan.mode), eq(checkpoints.scan, scan.scan));
  await db.insert(checkpoints).values({ mode: scan.mode, scan: scan.scan }).onConflictDoNothing();
  const [checkpoint] = await db
    .select({ cursor: checkpoints.cursor, finished: checkpoints.finished })
    .from(checkpoints)
    .where(key);
  if (!checkpoint) throw new Error('Missing UTS import checkpoint');
  const empty = { candidates: 0, eligible: 0, queued: 0, refusals: {} };
  if (checkpoint.finished) return { state: 'finished', ...empty } as const;

  const page = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        checkpoint.cursor === null ? undefined : gt(kilocode_users.id, checkpoint.cursor),
        scan.mode === 'canary' ? eq(kilocode_users.id, scan.userId) : undefined
      )
    )
    .orderBy(kilocode_users.id)
    .limit(PAGE_SIZE);
  const eligible: string[] = [];
  const refusals: Partial<Record<SourceRefusal, number>> = {};
  let cursor = checkpoint.cursor;
  let candidates = 0;
  for (const { id } of page) {
    if (deadline.aborted) break;
    const source = await classifyUtsImport(id);
    if (source.outcome === 'snapshot') eligible.push(id);
    else refusals[source.reason] = (refusals[source.reason] ?? 0) + 1;
    cursor = id;
    candidates++;
  }
  const finished = candidates === page.length && page.length < PAGE_SIZE;
  if (candidates === 0 && !finished) return { state: 'budget', ...empty } as const;

  return db.transaction(async tx => {
    // Concurrent scans can classify the same page, but only its winner can advance or admit it.
    const { rowCount } = await tx
      .update(checkpoints)
      .set({ cursor, finished })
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
    const queued = scan.mode === 'dry-run' ? 0 : await admitUtsImportPage(tx, eligible);
    return {
      state: finished ? 'finished' : 'advanced',
      candidates,
      eligible: eligible.length,
      queued,
      refusals,
    } as const;
  });
}
