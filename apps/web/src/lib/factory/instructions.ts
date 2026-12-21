import { and, eq } from 'drizzle-orm';
import type { FactoryDatabase } from './database';
import { instructionVersions } from './schema';

export type FactoryBlobStore = {
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
};

export async function readFactoryInstructions(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  versionId: string
) {
  const [version] = await db
    .select({ key: instructionVersions.objectKey })
    .from(instructionVersions)
    .where(and(eq(instructionVersions.id, versionId), eq(instructionVersions.state, 'ready')))
    .limit(1);
  return version ? store.get(version.key) : null;
}
