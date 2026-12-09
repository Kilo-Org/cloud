import 'server-only';

import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  bitbucket_code_review_grants,
  platform_integrations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeferredRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  endBitbucketCodeReviewWorkflowGrant,
  retireBitbucketWorkspaceAccessTokenGrant,
} from '../git-forge-grants';
import { BITBUCKET_WORKSPACE_GRANT_ID_KEY } from './metadata';

/** One minted grant the bind did not take, kept until UTS confirms its retirement. */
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
const MAX_ORPHANS_PER_TICK = 10;
const HSCAN_COUNT = 10;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3_600_000;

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
export async function bitbucketAutoEnrollGrantIsBound(
  record: BitbucketAutoEnrollOrphanInput
): Promise<boolean> {
  if (record.platform === 'bitbucketWorkspace') {
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, record.integrationId))
      .limit(1);
    if (row === undefined) return false;
    const metadata: unknown = row.metadata;
    return (
      typeof metadata === 'object' &&
      metadata !== null &&
      !Array.isArray(metadata) &&
      Reflect.get(metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) === record.grantId
    );
  }
  const [row] = await db
    .select({ id: bitbucket_code_review_grants.id })
    .from(bitbucket_code_review_grants)
    .where(eq(bitbucket_code_review_grants.grant_id, record.grantId))
    .limit(1);
  return row !== undefined;
}

/** Persists the intent before any retirement: a failed retirement is never lost. */
export async function recordBitbucketAutoEnrollOrphan(
  redis: RedisClient | null,
  record: BitbucketAutoEnrollOrphanInput
): Promise<void> {
  if (redis === null) return;
  const stored: BitbucketAutoEnrollOrphan = {
    ...record,
    attempt: 0,
    nextAttemptAt: Date.now(),
  };
  try {
    await redis.hset(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, {
      [orphanField(record)]: JSON.stringify(stored),
    });
  } catch {
    logOrphanEvent('git_forge_auto_enroll.orphan_unrecorded', {
      platform: record.platform,
      resourceId: record.integrationId,
    });
  }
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
}): Promise<'bound' | 'pending'> {
  let bound: boolean;
  try {
    bound = await bitbucketAutoEnrollGrantIsBound(input.record);
  } catch {
    await recordBitbucketAutoEnrollOrphan(input.redis, input.record);
    return 'pending';
  }
  if (bound) return 'bound';
  await recordBitbucketAutoEnrollOrphan(input.redis, input.record);
  try {
    await retireOrphanGrant(input.record);
  } catch {
    logOrphanEvent('git_forge_auto_enroll.retirement_unconfirmed', {
      platform: input.record.platform,
      resourceId: input.record.integrationId,
    });
    return 'pending';
  }
  await forgetBitbucketAutoEnrollOrphan(input.redis, input.record);
  return 'pending';
}

/**
 * Ends the grants failed passes left behind. Bounded per tick: `HSCAN` at `count: 10`, at most ten
 * entries attempted, and per-entry exponential backoff so one stuck retirement never starves the
 * rest. An entry leaves the hash only when the database binds its grant or UTS confirms retirement.
 */
export async function drainBitbucketAutoEnrollOrphans(
  deadlineAt: number,
  redisInput?: RedisClient | null
): Promise<{ scanned: number; retired: number; skipped: number }> {
  const counts = { scanned: 0, retired: 0, skipped: 0 };
  let redis = redisInput ?? null;
  if (redis === null) {
    try {
      redis = await getDeferredRedisClient();
    } catch {
      return counts;
    }
  }
  let cursor = '0';
  do {
    if (Date.now() >= deadlineAt || counts.scanned >= MAX_ORPHANS_PER_TICK) break;
    let page: [string, (string | number)[]];
    try {
      page = await redis.hscan(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, cursor, {
        count: HSCAN_COUNT,
      });
    } catch {
      return counts;
    }
    const [nextCursor, elements] = page;
    for (let index = 0; index + 1 < elements.length; index += 2) {
      if (Date.now() >= deadlineAt || counts.scanned >= MAX_ORPHANS_PER_TICK) break;
      counts.scanned += 1;
      const field = String(elements[index]);
      const raw = String(elements[index + 1]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field).catch(() => undefined);
        continue;
      }
      const record = bitbucketAutoEnrollOrphanSchema.safeParse(parsed);
      if (!record.success) {
        await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field).catch(() => undefined);
        continue;
      }
      if (record.data.nextAttemptAt > Date.now()) {
        counts.skipped += 1;
        continue;
      }
      let bound: boolean;
      try {
        bound = await bitbucketAutoEnrollGrantIsBound(record.data);
      } catch {
        counts.skipped += 1;
        continue;
      }
      if (bound) {
        counts.skipped += 1;
        await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field).catch(() => undefined);
        continue;
      }
      try {
        await retireOrphanGrant(record.data);
        counts.retired += 1;
        await redis.hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, field).catch(() => undefined);
      } catch {
        const attempt = record.data.attempt + 1;
        const nextAttemptAt = Date.now() + Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
        counts.skipped += 1;
        await redis
          .hset(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, {
            [field]: JSON.stringify({ ...record.data, attempt, nextAttemptAt }),
          })
          .catch(() => undefined);
      }
    }
    cursor = nextCursor;
  } while (cursor !== '0');
  return counts;
}
