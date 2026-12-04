import { eq, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { webInvalidationFloors as floors } from '../db/schema';

export async function readWebInvalidationFloor(db: UtsDb, subject: string) {
  const [row] = await db
    .select({ version: floors.sourceVersion })
    .from(floors)
    .where(eq(floors.subject, subject));
  return BigInt(row?.version ?? 0);
}

export async function advanceWebInvalidationFloor(
  tx: UtsDb,
  subject: string,
  version: number,
  operationId: string
) {
  await tx.execute(sql`
    INSERT INTO ${floors} (subject, source_version, operation_id)
    SELECT ${subject}::text, ${version}::bigint, ${operationId}::uuid
    WHERE uts.is_current_web_invalidation_receipt(${operationId}, ${subject}, ${version})
    ON CONFLICT (subject) DO UPDATE SET source_version = excluded.source_version,
      operation_id = excluded.operation_id
    WHERE ${floors.sourceVersion} < excluded.source_version
  `);
}
