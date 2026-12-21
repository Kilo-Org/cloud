import { and, eq, inArray, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { FactoryBlobStore } from './blob-store';
import type { FactoryDatabase, FactoryTransaction } from './database';
import { contentVersions } from './schema';

export class FactoryContentUnavailableError extends Error {
  constructor() {
    super('Factory content version is not available');
  }
}

export async function stageFactoryContent(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  text: string
): Promise<string> {
  const id = randomUUID();
  const objectKey = `content/${id}`;
  await db.insert(contentVersions).values({ id, ownerId, objectKey });
  await store.put(objectKey, text);
  return id;
}

export async function publishFactoryContent(
  tx: FactoryTransaction,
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
  if (!published) throw new FactoryContentUnavailableError();
  return published;
}

export async function assertFactoryContentReady(
  tx: FactoryTransaction,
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
  if (!version) throw new FactoryContentUnavailableError();
  return version;
}

export async function readFactoryContent(
  db: FactoryDatabase,
  store: FactoryBlobStore,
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

export async function cleanAbandonedFactoryContent(
  db: FactoryDatabase,
  store: FactoryBlobStore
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
