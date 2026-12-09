import 'server-only';

import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { bitbucket_code_review_grants, platform_integrations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { bitbucketCodeReviewerLifecycleLockKey } from '@/lib/code-reviews/db/code-reviews';
import {
  endBitbucketCodeReviewWorkflowGrant,
  retireBitbucketWorkspaceAccessTokenGrant,
} from '../git-forge-grants';
import { BITBUCKET_WORKSPACE_GRANT_ID_KEY } from './metadata';
import { lockBitbucketWorkspaceAccessTokenOrganization } from './workspace-access-token-organization-authorization';

/** A grant no longer needed by its writer, kept until retirement is confirmed. */
export const bitbucketAutoEnrollOrphanSchema = z
  .object({
    platform: z.enum(['bitbucketWorkspace', 'bitbucketCodeReview']),
    organizationId: z.uuid(),
    integrationId: z.uuid(),
    userId: z.string().min(1),
    grantId: z.uuid(),
    attempt: z.number().int().nonnegative().default(0),
    nextAttemptAt: z.number().int().nonnegative().default(0),
  })
  .strict();

export type BitbucketAutoEnrollOrphan = z.infer<typeof bitbucketAutoEnrollOrphanSchema>;

export type BitbucketAutoEnrollOrphanInput = Omit<
  BitbucketAutoEnrollOrphan,
  'attempt' | 'nextAttemptAt'
>;

export const BITBUCKET_AUTO_ENROLL_ORPHANS_KEY = 'git-forge-auto-enroll:orphans';
const CURSOR_KEY = 'git-forge-auto-enroll:orphans:cursor';
const MAX_ORPHANS_PER_TICK = 10;
const MAX_SCANNED_PER_TICK = 50;
const HSCAN_COUNT = 10;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3_600_000;
const cursorSchema = z.object({
  nextCursor: z.string().regex(/^\d+$/),
  remainingKeys: z.array(z.string()),
});

function logOrphanEvent(event: string, fields: Record<string, unknown> = {}): void {
  logExceptInTest(JSON.stringify({ event, ...fields }));
}

function orphanField(record: BitbucketAutoEnrollOrphanInput): string {
  return `${record.platform}:${record.organizationId}:${record.grantId}`;
}

async function retireOrphanGrant(record: BitbucketAutoEnrollOrphanInput): Promise<void> {
  if (record.platform === 'bitbucketWorkspace') {
    await retireBitbucketWorkspaceAccessTokenGrant(record.grantId, record.organizationId);
    return;
  }
  await endBitbucketCodeReviewWorkflowGrant(record.grantId, record.organizationId);
}

/** Whether the database still binds this exact grant, so retirement must be skipped. */
async function grantIsBound(
  record: BitbucketAutoEnrollOrphanInput,
  discardBoundIntent?: () => Promise<unknown>
): Promise<'bound' | 'unbound' | 'unknown'> {
  try {
    return await db.transaction(async tx => {
      // A bind whose outcome was ambiguous can still be committing. Read only after its lock.
      await tx.execute(sql`SET LOCAL lock_timeout = '3000ms'`);
      if (record.platform === 'bitbucketWorkspace') {
        await lockBitbucketWorkspaceAccessTokenOrganization(tx, record.organizationId);
        const [row] = await tx
          .select({ id: platform_integrations.id })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, record.integrationId),
              sql`${platform_integrations.metadata}->>${BITBUCKET_WORKSPACE_GRANT_ID_KEY}::text = ${record.grantId}`
            )
          );
        if (!row) return 'unbound';
        await discardBoundIntent?.();
        return 'bound';
      }
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${bitbucketCodeReviewerLifecycleLockKey(record.integrationId)}, 0))`
      );
      const [row] = await tx
        .select({ id: bitbucket_code_review_grants.id })
        .from(bitbucket_code_review_grants)
        .where(
          and(
            eq(bitbucket_code_review_grants.grant_id, record.grantId),
            isNull(bitbucket_code_review_grants.revoked_at)
          )
        );
      if (!row) return 'unbound';
      // Discard before releasing the lock, so a replacement cannot enqueue a new retirement
      // for this live grant between the read and the delete.
      await discardBoundIntent?.();
      return 'bound';
    });
  } catch {
    return 'unknown';
  }
}

/** Persists the intent before any retirement: a failed retirement is never lost. */
export async function recordBitbucketAutoEnrollOrphan(
  redis: RedisClient | null,
  record: BitbucketAutoEnrollOrphanInput
): Promise<boolean> {
  try {
    if (redis !== null) {
      const stored: BitbucketAutoEnrollOrphan = {
        ...record,
        attempt: 0,
        nextAttemptAt: Date.now(),
      };
      await redis.hset(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, {
        [orphanField(record)]: JSON.stringify(stored),
      });
      return true;
    }
  } catch {
    // Report an unavailable client and a failed write identically.
  }
  logOrphanEvent('git_forge_auto_enroll.orphan_unrecorded', {
    platform: record.platform,
    resourceId: record.integrationId,
  });
  return false;
}

async function forgetBitbucketAutoEnrollOrphan(
  redis: RedisClient | null,
  record: BitbucketAutoEnrollOrphanInput
): Promise<void> {
  if (redis === null) return;
  try {
    await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, orphanField(record));
  } catch {
    logOrphanEvent('git_forge_auto_enroll.orphan_forget_failed', {
      platform: record.platform,
      resourceId: record.integrationId,
    });
  }
}

/**
 * Settles a mint the bind transaction did not take. The database decides first: a grant it
 * already binds is a successful enrollment and must never be revoked. When the DB read itself is
 * ambiguous, the record is persisted without revoking, and the drain verifies later. Otherwise
 * the record is persisted before the retirement attempt and forgotten only once UTS confirms.
 */
export async function settleBitbucketAutoEnrollMint(input: {
  redis: RedisClient | null;
  record: BitbucketAutoEnrollOrphanInput;
}): Promise<'bound' | 'retired' | 'pending' | 'unrecorded'> {
  const binding = await grantIsBound(input.record);
  if (binding === 'bound') return 'bound';
  const recorded = await recordBitbucketAutoEnrollOrphan(input.redis, input.record);
  if (
    binding === 'unbound' &&
    (await retireRecordedBitbucketAutoEnrollOrphan(input.redis, input.record))
  ) {
    return 'retired';
  }
  return recorded ? 'pending' : 'unrecorded';
}

/** Retires an unbound grant after its writer has persisted a retirement intent. */
export async function retireRecordedBitbucketAutoEnrollOrphan(
  redis: RedisClient | null,
  record: BitbucketAutoEnrollOrphanInput
): Promise<boolean> {
  try {
    await retireOrphanGrant(record);
  } catch {
    logOrphanEvent('git_forge_auto_enroll.retirement_unconfirmed', {
      platform: record.platform,
      resourceId: record.integrationId,
    });
    return false;
  }
  await forgetBitbucketAutoEnrollOrphan(redis, record);
  return true;
}

function parseRedisJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Resumes a bounded hash scan from the last tick. Backed-off grants do not use an attempt, and
 * unexamined keys stay with the next page cursor when the deadline or attempt limit cuts a page.
 */
export async function drainBitbucketAutoEnrollOrphans(
  deadlineAt: number,
  redisInput?: RedisClient | null
): Promise<{ scanned: number; retired: number; skipped: number }> {
  const counts = { scanned: 0, retired: 0, skipped: 0 };
  const redis = redisInput ?? (await getDeferredRedisClient().catch(() => null));
  if (redis === null) return counts;
  try {
    const stored = cursorSchema.safeParse(parseRedisJson(await redis.get<string>(CURSOR_KEY)));
    let cursor = stored.data?.nextCursor ?? '0';
    let keys = stored.data?.remainingKeys ?? [];
    let index = 0;
    let pages = 0;
    let attempts = 0;
    while (
      Date.now() < deadlineAt &&
      counts.scanned < MAX_SCANNED_PER_TICK &&
      attempts < MAX_ORPHANS_PER_TICK
    ) {
      if (index === keys.length) {
        if ((cursor === '0' && (pages > 0 || keys.length > 0)) || pages >= MAX_SCANNED_PER_TICK)
          break;
        const [next, elements] = await redis.hscan(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, cursor, {
          count: HSCAN_COUNT,
        });
        cursor = next;
        keys = elements.filter((_, i) => i % 2 === 0).map(String);
        index = 0;
        pages += 1;
        continue;
      }
      const field = keys[index];
      const raw = await redis.hget<string>(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field);
      index += 1;
      counts.scanned += 1;
      if (raw === null) continue;
      const record = bitbucketAutoEnrollOrphanSchema.safeParse(parseRedisJson(raw));
      if (!record.success) {
        await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field);
        continue;
      }
      if (record.data.nextAttemptAt > Date.now()) {
        counts.skipped += 1;
        continue;
      }
      attempts += 1;
      const binding = await grantIsBound(record.data, () =>
        redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field)
      );
      if (binding !== 'unbound') {
        counts.skipped += 1;
        continue;
      }
      try {
        await retireOrphanGrant(record.data);
      } catch {
        const attempt = record.data.attempt + 1;
        const nextAttemptAt = Date.now() + Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
        counts.skipped += 1;
        await redis.hset(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, {
          [field]: JSON.stringify({ ...record.data, attempt, nextAttemptAt }),
        });
        continue;
      }
      counts.retired += 1;
      await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field);
    }
    const remainingKeys = keys.slice(index);
    if (cursor !== '0' || remainingKeys.length > 0) {
      await redis.set(CURSOR_KEY, JSON.stringify({ nextCursor: cursor, remainingKeys }));
    } else {
      await redis.del(CURSOR_KEY);
    }
  } catch {
    logOrphanEvent('git_forge_auto_enroll.drain_unavailable');
  }
  return counts;
}
