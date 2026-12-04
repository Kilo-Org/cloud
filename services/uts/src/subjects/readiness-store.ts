import { and, eq, gt, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { webAuthorityReadiness } from '../db/schema';

export function freshReadiness(db: UtsDb, environment: string, generation?: number) {
  return db.select({ environment: webAuthorityReadiness.environment })
    .from(webAuthorityReadiness)
    .where(and(
      eq(webAuthorityReadiness.environment, environment),
      gt(webAuthorityReadiness.freshUntil, sql`clock_timestamp()`),
      generation === undefined ? undefined : eq(webAuthorityReadiness.generation, String(generation)),
    ));
}
