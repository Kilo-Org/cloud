import 'server-only';

import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  bitbucket_code_review_grants,
  bitbucket_grant_retirement_intents,
  platform_integrations,
} from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { bitbucketCodeReviewerLifecycleLockKey } from '@/lib/code-reviews/db/code-reviews';
import {
  endBitbucketCodeReviewWorkflowGrant,
  retireBitbucketWorkspaceAccessTokenGrant,
} from '../git-forge-grants';
import { BITBUCKET_WORKSPACE_GRANT_ID_KEY } from './metadata';
import { lockBitbucketWorkspaceAccessTokenOrganization } from './workspace-access-token-organization-authorization';

const retirementIntentSchema = z.object({
  platform: z.enum(['bitbucketWorkspace', 'bitbucketCodeReview']),
  organizationId: z.uuid(),
  integrationId: z.uuid(),
  grantId: z.uuid(),
});

export type BitbucketGrantRetirementIntent = z.infer<typeof retirementIntentSchema>;
type RetirementPlatform = BitbucketGrantRetirementIntent['platform'];

export const BITBUCKET_AUTO_ENROLL_ORPHANS_KEY = 'git-forge-auto-enroll:orphans';

function redisResourceKey(platform: RetirementPlatform, integrationId: string) {
  // The hash tag keeps the queue and resource lookup in the same Redis slot.
  return `{${BITBUCKET_AUTO_ENROLL_ORPHANS_KEY}}:pending:${platform}:${integrationId.toLowerCase()}`;
}

async function forgetRedisFallback(redis: RedisClient, record: BitbucketGrantRetirementIntent) {
  await redis
    .multi()
    .hdel(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, record.grantId)
    .hdel(redisResourceKey(record.platform, record.integrationId), record.grantId)
    .exec();
}

async function promoteRedisFallbackIntents(redis: RedisClient, deadlineAt: number) {
  let cursor = '0';
  let promoted = 0;
  for (let page = 0; page < MAX_ORPHANS_PER_TICK && Date.now() < deadlineAt; page += 1) {
    const [next, fields] = await redis.hscan(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, cursor, {
      count: MAX_ORPHANS_PER_TICK,
    });
    const records: BitbucketGrantRetirementIntent[] = [];
    for (
      let i = 0;
      i + 1 < fields.length && promoted + records.length < MAX_ORPHANS_PER_TICK;
      i += 2
    ) {
      const raw = fields[i + 1];
      if (typeof raw !== 'string') continue;
      try {
        const result = retirementIntentSchema.safeParse(JSON.parse(raw));
        if (result.success && result.data.grantId === fields[i]) records.push(result.data);
      } catch {
        // Do not act on a malformed queue entry.
      }
    }
    if (records.length > 0) {
      await recordBitbucketGrantRetirementIntentsInTx(db, records);
      for (const record of records) await forgetRedisFallback(redis, record);
      promoted += records.length;
    }
    if (next === '0' || promoted >= MAX_ORPHANS_PER_TICK) break;
    cursor = next;
  }
}

const MAX_ORPHANS_PER_TICK = 10;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3_600_000;

function logOrphanEvent(event: string, record: BitbucketGrantRetirementIntent): void {
  logExceptInTest(
    JSON.stringify({ event, platform: record.platform, resourceId: record.integrationId })
  );
}

export async function recordBitbucketGrantRetirementIntentsInTx(
  tx: DrizzleConnection,
  records: readonly BitbucketGrantRetirementIntent[]
): Promise<void> {
  await tx
    .insert(bitbucket_grant_retirement_intents)
    .values(
      records.map(record => ({
        grant_id: record.grantId,
        platform: record.platform,
        organization_id: record.organizationId,
        platform_integration_id: record.integrationId,
      }))
    )
    .onConflictDoNothing({ target: bitbucket_grant_retirement_intents.grant_id });
}

export async function hasPendingBitbucketGrantRetirementIntent(
  redis: RedisClient,
  platform: RetirementPlatform,
  integrationId: string
): Promise<boolean> {
  // Check Redis first: an intent being promoted cannot slip between the reads, because promotion
  // writes Postgres before deleting Redis. A failed read throws, preventing a new mint.
  if ((await redis.hlen(redisResourceKey(platform, integrationId))) > 0) return true;
  const [pending] = await db
    .select({ id: bitbucket_grant_retirement_intents.grant_id })
    .from(bitbucket_grant_retirement_intents)
    .where(
      and(
        eq(bitbucket_grant_retirement_intents.platform, platform),
        eq(bitbucket_grant_retirement_intents.platform_integration_id, integrationId)
      )
    )
    .limit(1);
  return pending !== undefined;
}

async function grantIsBound(
  record: BitbucketGrantRetirementIntent,
  discardBoundIntent = false
): Promise<'bound' | 'unbound' | 'unknown'> {
  try {
    return await db.transaction(async tx => {
      // Wait for any ambiguous bind to finish before deciding whether to revoke its grant.
      await tx.execute(sql`SET LOCAL lock_timeout = '3000ms'`);
      let bound: boolean;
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
        bound = row !== undefined;
      } else {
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
        bound = row !== undefined;
      }
      if (!bound) return 'unbound';
      if (discardBoundIntent) {
        // A replacement cannot enqueue this live grant between the binding read and the delete.
        await tx
          .delete(bitbucket_grant_retirement_intents)
          .where(eq(bitbucket_grant_retirement_intents.grant_id, record.grantId));
      }
      return 'bound';
    });
  } catch {
    return 'unknown';
  }
}

export async function settleBitbucketAutoEnrollMint(
  record: BitbucketGrantRetirementIntent,
  redisInput?: RedisClient
): Promise<'bound' | 'retired' | 'pending' | 'unrecorded'> {
  const binding = await grantIsBound(record);
  if (binding === 'bound') return 'bound';
  let fallback: RedisClient | undefined;
  let recorded = true;
  try {
    await recordBitbucketGrantRetirementIntentsInTx(db, [record]);
  } catch {
    try {
      const redis = redisInput ?? (await getDeferredRedisClient());
      await redis
        .multi()
        .hset(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY, { [record.grantId]: JSON.stringify(record) })
        .hset(redisResourceKey(record.platform, record.integrationId), { [record.grantId]: 1 })
        .exec();
      fallback = redis;
    } catch {
      recorded = false;
      logOrphanEvent('git_forge_auto_enroll.orphan_unrecorded', record);
    }
  }
  if (binding === 'unbound' && (await retireRecordedBitbucketAutoEnrollOrphan(record))) {
    if (fallback)
      await forgetRedisFallback(fallback, record).catch(() =>
        logOrphanEvent('git_forge_auto_enroll.orphan_forget_failed', record)
      );
    return 'retired';
  }
  return recorded ? 'pending' : 'unrecorded';
}

/** Retire only a grant already known to be unbound; the queue survives an unconfirmed answer. */
export async function retireRecordedBitbucketAutoEnrollOrphan(
  record: BitbucketGrantRetirementIntent
): Promise<boolean> {
  try {
    if (record.platform === 'bitbucketWorkspace') {
      await retireBitbucketWorkspaceAccessTokenGrant(record.grantId, record.organizationId);
    } else {
      await endBitbucketCodeReviewWorkflowGrant(record.grantId, record.organizationId);
    }
  } catch {
    logOrphanEvent('git_forge_auto_enroll.retirement_unconfirmed', record);
    return false;
  }
  try {
    await db
      .delete(bitbucket_grant_retirement_intents)
      .where(eq(bitbucket_grant_retirement_intents.grant_id, record.grantId));
  } catch {
    logOrphanEvent('git_forge_auto_enroll.orphan_forget_failed', record);
  }
  return true;
}

export async function drainBitbucketAutoEnrollOrphans(
  deadlineAt: number
): Promise<{ scanned: number; retired: number; skipped: number }> {
  const counts = { scanned: 0, retired: 0, skipped: 0 };
  if (Date.now() >= deadlineAt) return counts;
  try {
    await promoteRedisFallbackIntents(await getDeferredRedisClient(), deadlineAt);
  } catch {
    // A cache outage does not stop the primary queue; a Postgres outage leaves Redis intact.
    logExceptInTest(
      JSON.stringify({ event: 'git_forge_auto_enroll.orphan_promotion_unavailable' })
    );
  }
  if (Date.now() >= deadlineAt) return counts;
  const due = await db
    .select({
      grantId: bitbucket_grant_retirement_intents.grant_id,
      platform: bitbucket_grant_retirement_intents.platform,
      organizationId: bitbucket_grant_retirement_intents.organization_id,
      integrationId: bitbucket_grant_retirement_intents.platform_integration_id,
      attempt: bitbucket_grant_retirement_intents.attempt,
    })
    .from(bitbucket_grant_retirement_intents)
    .where(lte(bitbucket_grant_retirement_intents.next_attempt_at, sql`now()`))
    .orderBy(
      bitbucket_grant_retirement_intents.next_attempt_at,
      bitbucket_grant_retirement_intents.grant_id
    )
    .limit(MAX_ORPHANS_PER_TICK);
  for (const record of due) {
    if (Date.now() >= deadlineAt) break;
    counts.scanned += 1;
    const binding = await grantIsBound(record, true);
    if (binding === 'unbound' && (await retireRecordedBitbucketAutoEnrollOrphan(record))) {
      counts.retired += 1;
    } else {
      counts.skipped += 1;
      if (binding !== 'bound') {
        const attempt = record.attempt + 1;
        const delay = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
        await db
          .update(bitbucket_grant_retirement_intents)
          .set({ attempt, next_attempt_at: new Date(Date.now() + delay).toISOString() })
          .where(
            and(
              eq(bitbucket_grant_retirement_intents.grant_id, record.grantId),
              eq(bitbucket_grant_retirement_intents.attempt, record.attempt)
            )
          );
      }
    }
  }
  return counts;
}
