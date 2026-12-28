import { kilocode_users } from '@kilocode/db';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_BATCHES_PER_REQUEST,
  type BackfillBatchResult,
} from '@/lib/backfills/batch';
import {
  backfillEmailColumnBatch,
  countMissingEmailColumn,
} from '@/lib/backfills/email-column-backfill';
import {
  missingNormalizedEmailCandidates,
  nonCanonicalNormalizedEmailCandidates,
} from './email-candidates';

export const NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY =
  'backfill:normalized-email-domain:v1:cursor';
const CURSOR_TTL_SECONDS = 30 * 24 * 60 * 60;

// Keeps progress inside one process when Redis is unavailable, so repeated calls in a degraded
// environment still advance through unchanged candidate rows instead of restarting from the top.
let fallbackCursor: string | null = null;

async function deferredRedis(): Promise<RedisClient | null> {
  try {
    return await getDeferredRedisClient();
  } catch {
    return null;
  }
}

async function readStoredCursor(redis: RedisClient | null): Promise<string | null> {
  if (redis === null) return fallbackCursor;
  try {
    const raw = await redis.get<string>(NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY);
    const value = typeof raw === 'string' && raw.length > 0 ? raw : null;
    fallbackCursor = value;
    return value;
  } catch {
    return fallbackCursor;
  }
}

async function writeStoredCursor(redis: RedisClient | null, next: string | null): Promise<void> {
  fallbackCursor = next;
  if (redis === null) return;
  try {
    if (next === null) await redis.del(NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY);
    else
      await redis.set(NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY, next, {
        ex: CURSOR_TTL_SECONDS,
      });
  } catch {
    // The in-process cursor still advances this worker until Redis is reachable again.
  }
}

async function resolveCursor(
  redis: RedisClient | null,
  stored: string | null
): Promise<string | null> {
  if (stored === null) return null;
  const [row] = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, stored))
    .limit(1);
  if (row) return stored;
  // A cursor naming a removed row cannot bound the next scan; start a fresh pass.
  await writeStoredCursor(redis, null);
  return null;
}

export async function countNonCanonicalNormalizedEmails(
  fromDb: Pick<typeof db, 'select'> = db
): Promise<number> {
  let count = 0;
  let lastId: string | null = null;
  for (;;) {
    const rows = await fromDb
      .select({ id: kilocode_users.id, normalized_email: kilocode_users.normalized_email })
      .from(kilocode_users)
      .where(
        lastId === null
          ? nonCanonicalNormalizedEmailCandidates
          : and(nonCanonicalNormalizedEmailCandidates, gt(kilocode_users.id, lastId))
      )
      .orderBy(asc(kilocode_users.id))
      .limit(BACKFILL_BATCH_SIZE);
    for (const row of rows) {
      if (row.normalized_email === null) continue;
      if (normalizeEmail(row.normalized_email) !== row.normalized_email) count += 1;
    }
    if (rows.length < BACKFILL_BATCH_SIZE) break;
    lastId = rows[rows.length - 1]?.id ?? null;
  }
  return count;
}

export async function countMissingNormalizedEmails(): Promise<number> {
  const [missing, canonical] = await Promise.all([
    countMissingEmailColumn(missingNormalizedEmailCandidates),
    countNonCanonicalNormalizedEmails(),
  ]);
  return missing + canonical;
}

async function backfillCanonicalNormalizedEmailDomains(): Promise<BackfillBatchResult> {
  const redis = await deferredRedis();
  const storedCursor = await readStoredCursor(redis);
  let lastId = await resolveCursor(redis, storedCursor);
  let totalProcessed = 0;
  let reachedEnd = false;

  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    const rows = await db
      .select({ id: kilocode_users.id, normalized_email: kilocode_users.normalized_email })
      .from(kilocode_users)
      .where(
        lastId === null
          ? nonCanonicalNormalizedEmailCandidates
          : and(nonCanonicalNormalizedEmailCandidates, gt(kilocode_users.id, lastId))
      )
      .orderBy(asc(kilocode_users.id))
      .limit(BACKFILL_BATCH_SIZE);

    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }

    lastId = rows[rows.length - 1]?.id ?? lastId;

    const updates = rows.flatMap(row => {
      if (row.normalized_email === null) return [];
      const value = normalizeEmail(row.normalized_email);
      return value === row.normalized_email
        ? []
        : [{ id: row.id, source: row.normalized_email, value }];
    });

    if (updates.length > 0) {
      // Matching the stored value that was read skips rows a soft delete anonymized after the select.
      await db.execute(sql`
        UPDATE ${kilocode_users}
        SET ${sql.identifier(kilocode_users.normalized_email.name)} = email_updates.value
        FROM (VALUES ${sql.join(
          updates.map(u => sql`(${u.id}, ${u.source}, ${u.value})`),
          sql`, `
        )}) AS email_updates(id, source, value)
        WHERE ${kilocode_users.id} = email_updates.id
          AND ${kilocode_users.normalized_email} = email_updates.source
          AND ${nonCanonicalNormalizedEmailCandidates}
      `);

      totalProcessed += updates.length;
    }

    if (rows.length < BACKFILL_BATCH_SIZE) {
      reachedEnd = true;
      break;
    }
  }

  await writeStoredCursor(redis, reachedEnd ? null : lastId);
  return { processed: totalProcessed, remaining: !reachedEnd };
}

export async function backfillNormalizedEmailBatch(): Promise<BackfillBatchResult> {
  const canonical = await backfillCanonicalNormalizedEmailDomains();
  const missing = await backfillEmailColumnBatch({
    candidates: missingNormalizedEmailCandidates,
    targetColumn: kilocode_users.normalized_email,
    deriveValue: normalizeEmail,
  });
  return {
    processed: canonical.processed + missing.processed,
    remaining: canonical.remaining || missing.remaining,
  };
}
