import { and, eq, inArray, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { contentVersions } from './schema';

export const KFACTORY_CONTENT_STAGING_CHUNK_SIZE = 16;

export class KFactoryContentUnavailableError extends Error {
  constructor() {
    super('KFactory content version is not available');
  }
}

function createPendingKFactoryContentVersion(ownerId: string) {
  const id = randomUUID();
  return { id, ownerId, objectKey: `content/${id}` };
}

async function insertPendingKFactoryContentVersions(
  db: KFactoryDatabase,
  ownerId: string,
  count: number
): Promise<Array<{ id: string; objectKey: string }>> {
  const rows = Array.from({ length: count }, () => createPendingKFactoryContentVersion(ownerId));
  await db.insert(contentVersions).values(rows);
  return rows;
}

export async function stageKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  text: string
): Promise<string> {
  const [row] = await insertPendingKFactoryContentVersions(db, ownerId, 1);
  if (!row) throw new Error('KFactory content version was not staged');
  await store.put(row.objectKey, text);
  return row.id;
}

export async function stageKFactoryContentBatch(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  texts: readonly string[]
): Promise<string[]> {
  if (texts.length === 0) return [];
  const staged: Array<{ id: string; objectKey: string }> = [];
  try {
    for (let offset = 0; offset < texts.length; offset += KFACTORY_CONTENT_STAGING_CHUNK_SIZE) {
      const chunk = texts.slice(offset, offset + KFACTORY_CONTENT_STAGING_CHUNK_SIZE);
      const rows = await insertPendingKFactoryContentVersions(db, ownerId, chunk.length);
      staged.push(...rows);
      const results = await Promise.allSettled(
        chunk.map(async (text, index) => {
          const row = rows[index];
          if (!row) throw new Error('KFactory content version was not staged');
          await store.put(row.objectKey, text);
        })
      );
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (rejected) throw rejected.reason;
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

export async function publishKFactoryContentBatch(
  tx: KFactoryTransaction,
  ownerId: string,
  versionIds: readonly string[]
) {
  const uniqueIds = [...new Set(versionIds)];
  if (uniqueIds.length === 0) return [];
  const published = await tx
    .update(contentVersions)
    .set({ state: 'ready' })
    .where(
      and(
        eq(contentVersions.ownerId, ownerId),
        inArray(contentVersions.id, uniqueIds),
        eq(contentVersions.state, 'pending')
      )
    )
    .returning({ id: contentVersions.id });
  if (published.length !== uniqueIds.length) throw new KFactoryContentUnavailableError();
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
  const [version] = await db
    .select({ key: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        eq(contentVersions.id, versionId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    )
    .limit(1);
  return version ? store.get(version.key) : null;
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
    .returning({ id: contentVersions.id, key: contentVersions.objectKey });

  let deleted = 0;
  for (const row of abandoned) {
    await store.delete(row.key);
    await db.delete(contentVersions).where(eq(contentVersions.id, row.id));
    deleted++;
  }
  return deleted;
}
