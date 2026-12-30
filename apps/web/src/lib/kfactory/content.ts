import { and, eq, inArray, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { contentVersions } from './schema';
import { invalidateKFactoryTaskContentReads } from './task-content-reads';

export class KFactoryContentUnavailableError extends Error {
  constructor() {
    super('KFactory content version is not available');
  }
}

async function insertPendingKFactoryContentVersion(
  db: KFactoryDatabase,
  ownerId: string
): Promise<{ id: string; objectKey: string }> {
  const id = randomUUID();
  const objectKey = `content/${id}`;
  await db.insert(contentVersions).values({ id, ownerId, objectKey });
  return { id, objectKey };
}

export async function stageKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  text: string
): Promise<string> {
  const { id, objectKey } = await insertPendingKFactoryContentVersion(db, ownerId);
  await store.put(objectKey, text);
  return id;
}

export async function stageKFactoryContentBatch(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  texts: readonly string[]
): Promise<string[]> {
  const staged: Array<{ id: string; objectKey: string }> = [];
  try {
    for (const text of texts) {
      const row = await insertPendingKFactoryContentVersion(db, ownerId);
      staged.push(row);
      await store.put(row.objectKey, text);
    }
    return staged.map(row => row.id);
  } catch (error) {
    await discardPendingKFactoryContent(
      db,
      store,
      ownerId,
      staged.map(row => row.id)
    );
    throw error;
  }
}

export async function discardPendingKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  versionIds: readonly string[]
): Promise<number> {
  if (versionIds.length === 0) return 0;
  let claimedRows: Array<{ id: string; objectKey: string }>;
  try {
    claimedRows = await db
      .update(contentVersions)
      .set({ state: 'abandoned' })
      .where(
        and(
          eq(contentVersions.ownerId, ownerId),
          inArray(contentVersions.id, [...versionIds]),
          eq(contentVersions.state, 'pending')
        )
      )
      .returning({ id: contentVersions.id, objectKey: contentVersions.objectKey });
  } catch {
    console.warn('KFactory staged content cleanup delayed');
    return 0;
  }

  let discarded = 0;
  for (const row of claimedRows) {
    try {
      invalidateKFactoryTaskContentReads({ store, ownerId, objectKey: row.objectKey });
      await store.delete(row.objectKey);
      await db
        .delete(contentVersions)
        .where(
          and(
            eq(contentVersions.id, row.id),
            eq(contentVersions.ownerId, ownerId),
            eq(contentVersions.state, 'abandoned')
          )
        );
      discarded += 1;
    } catch {
      console.warn('KFactory staged content cleanup delayed');
    }
  }
  return discarded;
}

export async function publishKFactoryContent(
  tx: KFactoryTransaction,
  ownerId: string,
  versionId: string
) {
  const [published] = await tx
    .update(contentVersions)
    .set({ state: 'ready' })
    .where(
      and(
        eq(contentVersions.id, versionId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'pending')
      )
    )
    .returning({ id: contentVersions.id });
  if (!published) throw new KFactoryContentUnavailableError();
  return published;
}

export async function assertKFactoryContentReady(
  tx: KFactoryTransaction,
  ownerId: string,
  versionId: string
) {
  const [version] = await tx
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        eq(contentVersions.id, versionId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    )
    .limit(1);
  if (!version) throw new KFactoryContentUnavailableError();
  return version;
}

export async function readKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  versionId: string
) {
  const [stream] = await readKFactoryContents(db, store, ownerId, [versionId]);
  return stream ?? null;
}

export async function readKFactoryContents(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  versionIds: readonly string[]
): Promise<Array<ReadableStream<Uint8Array> | null>> {
  if (versionIds.length === 0) return [];
  const uniqueIds = [...new Set(versionIds)];
  const rows = await db
    .select({ id: contentVersions.id, key: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        eq(contentVersions.ownerId, ownerId),
        inArray(contentVersions.id, uniqueIds),
        eq(contentVersions.state, 'ready')
      )
    );
  const keyById = new Map(rows.map(row => [row.id, row.key]));
  const results = await Promise.allSettled(
    versionIds.map(versionId => {
      const key = keyById.get(versionId);
      return key === undefined ? Promise.resolve(null) : store.get(key);
    })
  );
  const failure = results.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') {
    await Promise.allSettled(
      results.map(result =>
        result.status === 'fulfilled' && result.value ? result.value.cancel() : undefined
      )
    );
    throw failure.reason;
  }
  return results.map(result => (result.status === 'fulfilled' ? result.value : null));
}

export async function cleanAbandonedKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore
) {
  const cutoff = new Date(Date.now() - 60 * 60 * 1_000);
  const candidates = await db
    .select({ id: contentVersions.id })
    .from(contentVersions)
    .where(
      and(
        lt(contentVersions.createdAt, cutoff),
        inArray(contentVersions.state, ['pending', 'abandoned'])
      )
    )
    .orderBy(contentVersions.createdAt, contentVersions.id)
    .limit(25);
  if (candidates.length === 0) return 0;

  const abandoned = await db
    .update(contentVersions)
    .set({ state: 'abandoned' })
    .where(
      and(
        inArray(
          contentVersions.id,
          candidates.map(candidate => candidate.id)
        ),
        inArray(contentVersions.state, ['pending', 'abandoned'])
      )
    )
    .returning({
      id: contentVersions.id,
      ownerId: contentVersions.ownerId,
      key: contentVersions.objectKey,
    });

  let deleted = 0;
  for (const row of abandoned) {
    invalidateKFactoryTaskContentReads({ store, ownerId: row.ownerId, objectKey: row.key });
    await store.delete(row.key);
    await db.delete(contentVersions).where(eq(contentVersions.id, row.id));
    deleted++;
  }
  return deleted;
}
