import { and, eq, inArray, lt, type SQL } from 'drizzle-orm';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import type { contentVersions, instructionVersions } from './schema';

const ABANDONED_CLEANUP_AGE_MS = 60 * 60 * 1_000;
const ABANDONED_CLEANUP_BATCH_SIZE = 25;

type CleanupTable = typeof contentVersions | typeof instructionVersions;
type CleanupRow = { id: string; ownerId: string | null; key: string };

export async function cleanAbandonedKFactoryRows(params: {
  db: KFactoryDatabase;
  store: KFactoryBlobStore;
  table: CleanupTable;
  extraCandidateFilter?: SQL;
  beforeDelete?: (row: CleanupRow) => void;
}): Promise<number> {
  const { db, store, table } = params;
  const { id, ownerId, objectKey, state, createdAt } = table;
  const cutoff = new Date(Date.now() - ABANDONED_CLEANUP_AGE_MS);
  const candidates = await db
    .select({ id })
    .from(table)
    .where(
      and(
        lt(createdAt, cutoff),
        inArray(state, ['pending', 'abandoned']),
        params.extraCandidateFilter
      )
    )
    .orderBy(createdAt, id)
    .limit(ABANDONED_CLEANUP_BATCH_SIZE);
  if (candidates.length === 0) return 0;

  const abandoned = (await db
    .update(table)
    .set({ state: 'abandoned' })
    .where(
      and(
        inArray(
          id,
          candidates.map(candidate => candidate.id)
        ),
        inArray(state, ['pending', 'abandoned'])
      )
    )
    .returning({ id, ownerId, key: objectKey })) as CleanupRow[];

  let deleted = 0;
  for (const row of abandoned) {
    params.beforeDelete?.(row);
    await store.delete(row.key);
    await db.delete(table).where(eq(id, row.id));
    deleted++;
  }
  return deleted;
}
