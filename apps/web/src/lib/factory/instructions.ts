import { and, eq, inArray, lt, notExists } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { FactoryBlobStore } from './blob-store';
import type { FactoryDatabase, FactoryTransaction } from './database';
import { attemptInstructions, instructionVersions } from './schema';

export async function storeFactoryInstructions(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  instructions: string
): Promise<string> {
  const id = randomUUID();
  const objectKey = `instructions/${id}`;
  await db.insert(instructionVersions).values({ id, ownerId, objectKey });
  await store.put(objectKey, instructions);
  const [published] = await db
    .update(instructionVersions)
    .set({ state: 'ready' })
    .where(
      and(
        eq(instructionVersions.id, id),
        eq(instructionVersions.ownerId, ownerId),
        eq(instructionVersions.state, 'pending')
      )
    )
    .returning({ id: instructionVersions.id });
  if (!published) throw new Error('The Factory instruction write expired before publication');
  return published.id;
}

export async function readFactoryInstructions(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  versionId: string
) {
  const [version] = await db
    .select({ key: instructionVersions.objectKey })
    .from(instructionVersions)
    .where(
      and(
        eq(instructionVersions.id, versionId),
        eq(instructionVersions.ownerId, ownerId),
        eq(instructionVersions.state, 'ready')
      )
    )
    .limit(1);
  return version ? store.get(version.key) : null;
}

export async function pinFactoryInstructions(
  tx: FactoryTransaction,
  ownerId: string,
  attemptId: string,
  versionId: string
) {
  const [version] = await tx
    .select({ id: instructionVersions.id })
    .from(instructionVersions)
    .where(
      and(
        eq(instructionVersions.id, versionId),
        eq(instructionVersions.ownerId, ownerId),
        eq(instructionVersions.state, 'ready')
      )
    )
    .limit(1);
  if (!version) throw new Error('Factory instruction version is not ready');

  const [pin] = await tx
    .insert(attemptInstructions)
    .values({ attemptId, versionId })
    .onConflictDoUpdate({
      target: attemptInstructions.attemptId,
      set: { versionId },
      setWhere: eq(attemptInstructions.versionId, versionId),
    })
    .returning({ versionId: attemptInstructions.versionId });
  if (!pin) throw new Error('Factory attempt already pins another version');
}

export async function cleanAbandonedFactoryInstructions(
  db: FactoryDatabase,
  store: FactoryBlobStore
) {
  const cutoff = new Date(Date.now() - 60 * 60 * 1_000);
  const candidates = await db
    .select({ id: instructionVersions.id })
    .from(instructionVersions)
    .where(
      and(
        lt(instructionVersions.createdAt, cutoff),
        inArray(instructionVersions.state, ['pending', 'abandoned']),
        notExists(
          db
            .select({ versionId: attemptInstructions.versionId })
            .from(attemptInstructions)
            .where(eq(attemptInstructions.versionId, instructionVersions.id))
        )
      )
    )
    .orderBy(instructionVersions.createdAt, instructionVersions.id)
    .limit(25);
  if (candidates.length === 0) return 0;

  const abandoned = await db
    .update(instructionVersions)
    .set({ state: 'abandoned' })
    .where(
      and(
        inArray(
          instructionVersions.id,
          candidates.map(candidate => candidate.id)
        ),
        inArray(instructionVersions.state, ['pending', 'abandoned'])
      )
    )
    .returning({ id: instructionVersions.id, key: instructionVersions.objectKey });

  let deleted = 0;
  for (const row of abandoned) {
    await store.delete(row.key);
    await db.delete(instructionVersions).where(eq(instructionVersions.id, row.id));
    deleted++;
  }
  return deleted;
}
