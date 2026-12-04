import { eq, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { webInvalidationFloors as floors } from '../db/schema';

export async function readWebInvalidationFloor(db: UtsDb, subject: string) {
  const [row] = await db.select({ version: floors.sourceVersion }).from(floors)
    .where(eq(floors.subject, subject));
  return BigInt(row?.version ?? 0);
}

export async function advanceWebInvalidationFloor(tx: UtsDb, subject: string, version: number) {
  await tx.insert(floors).values({ subject, sourceVersion: String(version) })
    .onConflictDoUpdate({ target: floors.subject, set: { sourceVersion: String(version) },
      setWhere: sql`${floors.sourceVersion} < ${version}::bigint`,
    });
}
