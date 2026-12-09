import 'server-only';

import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  platform_integrations,
} from '@kilocode/db/schema';
import { BITBUCKET_CODE_REVIEW_SCOPES, type UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE } from '@/lib/provider-review/bitbucket-authorization';
import {
  createGitForgeGrant,
  endBitbucketCodeReviewWorkflowGrant,
  retireBitbucketWorkspaceAccessTokenGrant,
} from './git-forge-grants';
import {
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
  enrollUnenrolledBitbucketWorkspaceAccessTokenGrant,
} from './bitbucket/workspace-access-token-credentials';
import { enrollUnenrolledBitbucketCodeReviewGrant } from './bitbucket/code-review-grant';

/** One connection's outcome on one surface. */
export type GitForgeAutoEnrollCounts = {
  enrolled: number;
  skipped: number;
  failed: number;
  denied: number;
};

/** The two surfaces the background backfill cannot enroll: it is refused by organization SSO. */
export type GitForgeAutoEnrollSummary = {
  bitbucketWorkspace: GitForgeAutoEnrollCounts;
  bitbucketCodeReview: GitForgeAutoEnrollCounts;
};

type Surface = keyof GitForgeAutoEnrollSummary;

type PlatformResult = { counts: GitForgeAutoEnrollCounts; candidates: number };

type Redis = RedisClient;

type AutoEnrollContext = {
  userId: string;
  headers: Headers;
  environment: UtsEnvironment;
  managerOrganizationIds: string[];
  deadlineAt: number;
  redis: Redis;
};

/** One minted grant the bind did not take, kept until UTS confirms its retirement. */
const orphanRecordSchema = z
  .object({
    platform: z.enum(['bitbucketWorkspace', 'bitbucketCodeReview']),
    organizationId: z.uuid(),
    integrationId: z.uuid(),
    userId: z.string().min(1),
    grantId: z.uuid(),
  })
  .strict();

type OrphanRecord = z.infer<typeof orphanRecordSchema>;

/** The whole deferred pass stops starting new items after this budget. */
const AUTO_ENROLL_BUDGET_MS = 60_000;
/** One request per user per window does the work; the rest of the page loads skip it. */
const AUTO_ENROLL_WINDOW_KEY_PREFIX = 'git-forge-auto-enroll:';
const AUTO_ENROLL_WINDOW_SECONDS = 300;
const BACKOFF_KEY_PREFIX = 'git-forge-auto-enroll:backoff:';
/** A refused consent is not retried for an hour: another visit would be refused the same way. */
const DENIED_BACKOFF_SECONDS = 3_600;
/** A transient failure retries sooner, but never on every page load. */
const ERROR_BACKOFF_SECONDS = 900;
/** Unconfirmed retirements, drained a bounded number per pass. */
const ORPHANS_KEY = 'git-forge-auto-enroll:orphans';
const ORPHAN_TTL_SECONDS = 7 * 86_400;
const MAX_ORPHANS_PER_PASS = 10;

/** Per-process single-flight: a burst of requests before the cache write lands shares one run. */
const inFlight = new Set<string>();

const zeroCounts = (): GitForgeAutoEnrollCounts => ({
  enrolled: 0,
  skipped: 0,
  failed: 0,
  denied: 0,
});

const zeroSummary = (): GitForgeAutoEnrollSummary => ({
  bitbucketWorkspace: zeroCounts(),
  bitbucketCodeReview: zeroCounts(),
});

function logAutoEnrollEvent(event: string, fields: Record<string, unknown> = {}): void {
  logExceptInTest(JSON.stringify({ event, ...fields }));
}

/** One item's failure is its own row: an internal id, never an account, token or header. */
function logItemError(platform: string, resourceId: string, error: unknown): void {
  logAutoEnrollEvent('git_forge_auto_enroll.item_failed', {
    platform,
    resourceId,
    reason: error instanceof Error ? error.name : typeof error,
  });
}

/**
 * Whether this request may schedule the silent enrollment: it must be a UTS browser session, so
 * the consent it carries is the caller's own, and the deployment feature is not switched off.
 */
export function isGitForgeAutoEnrollCandidate(ctx: {
  browserSessionFamily?: string | null;
}): boolean {
  return process.env.UTS_FORGE_GRANT_AUTO_ENROLL !== 'off' && ctx.browserSessionFamily === 'uts';
}

async function deferredRedis(): Promise<Redis | null> {
  try {
    return await getDeferredRedisClient();
  } catch {
    return null;
  }
}

type WindowClaim =
  | { kind: 'claimed'; redis: Redis }
  | { kind: 'owned' }
  | { kind: 'unavailable' };

/**
 * Claims this user's debounce window. Unlike the grants themselves, the pass is opportunistic:
 * an unreachable cache skips it rather than sending page-load traffic to Postgres on every
 * request.
 */
async function claimAutoEnrollWindow(userId: string): Promise<WindowClaim> {
  const redis = await deferredRedis();
  if (redis === null) return { kind: 'unavailable' };
  try {
    const claimed = await redis.set(
      `${AUTO_ENROLL_WINDOW_KEY_PREFIX}${userId}`,
      '1',
      { nx: true, ex: AUTO_ENROLL_WINDOW_SECONDS }
    );
    return claimed === null ? { kind: 'owned' } : { kind: 'claimed', redis };
  } catch {
    return { kind: 'unavailable' };
  }
}

function backoffKey(userId: string, platform: Surface, integrationId: string): string {
  return `${BACKOFF_KEY_PREFIX}${userId}:${platform}:${integrationId}`;
}

async function isBackedOff(redis: Redis, key: string): Promise<boolean> {
  try {
    return (await redis.get(key)) !== null;
  } catch {
    return false;
  }
}

async function setBackoff(
  redis: Redis,
  key: string,
  seconds: number,
  reason: string
): Promise<void> {
  try {
    await redis.set(key, reason, { ex: seconds });
  } catch {
    logAutoEnrollEvent('git_forge_auto_enroll.backoff_unavailable');
  }
}

function orphanField(record: OrphanRecord): string {
  return `${record.platform}:${record.organizationId}:${record.grantId}`;
}

async function recordOrphan(redis: Redis, record: OrphanRecord): Promise<void> {
  try {
    await redis.hset(ORPHANS_KEY, { [orphanField(record)]: JSON.stringify(record) });
    await redis.expire(ORPHANS_KEY, ORPHAN_TTL_SECONDS);
  } catch {
    logAutoEnrollEvent('git_forge_auto_enroll.orphan_unrecorded', {
      platform: record.platform,
      resourceId: record.integrationId,
    });
  }
}

async function retireMintedGrant(record: OrphanRecord): Promise<void> {
  if (record.platform === 'bitbucketWorkspace') {
    await retireBitbucketWorkspaceAccessTokenGrant(record.grantId, record.organizationId);
    return;
  }
  await endBitbucketCodeReviewWorkflowGrant(record.grantId, record.organizationId);
}

/** Retires a mint the bind did not take, or keeps it for the next pass when UTS did not confirm. */
async function retireOrRecord(redis: Redis, record: OrphanRecord): Promise<void> {
  try {
    await retireMintedGrant(record);
  } catch {
    logAutoEnrollEvent('git_forge_auto_enroll.retirement_unconfirmed', {
      platform: record.platform,
      resourceId: record.integrationId,
    });
    await recordOrphan(redis, record);
  }
}

/** Whether the database still binds this exact grant, so retirement must be skipped. */
async function grantIsBound(record: OrphanRecord): Promise<boolean> {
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

/**
 * Ends the grants a failed pass left behind. A grant the database binds (another writer won the
 * race with the same mint) is only forgotten; an unbound one is retired and forgotten once UTS
 * confirms.
 */
async function drainOrphans(redis: Redis, deadlineAt: number): Promise<void> {
  if (Date.now() >= deadlineAt) return;
  let fields: string[];
  try {
    fields = await redis.hkeys(ORPHANS_KEY);
  } catch {
    return;
  }
  for (const field of fields.slice(0, MAX_ORPHANS_PER_PASS)) {
    if (Date.now() >= deadlineAt) return;
    try {
      const raw = await redis.hget<string>(ORPHANS_KEY, field);
      if (raw === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        await redis.hdel(ORPHANS_KEY, field);
        continue;
      }
      const record = orphanRecordSchema.safeParse(parsed);
      if (!record.success) {
        await redis.hdel(ORPHANS_KEY, field);
        continue;
      }
      if (await grantIsBound(record.data)) {
        await redis.hdel(ORPHANS_KEY, field);
        continue;
      }
      await retireMintedGrant(record.data);
      await redis.hdel(ORPHANS_KEY, field);
    } catch {
      // Keep the field: the next pass retries this retirement.
    }
  }
}

/**
 * Runs the enrollment after the response, from the headers captured at the request boundary.
 * The deadline starts here, so no discovery query, mint or lock wait can outlast the pass.
 */
export async function scheduleGitForgeAutoEnroll(ctx: {
  user: { id: string };
  headersList: Headers;
}): Promise<void> {
  const userId = ctx.user.id;
  const deadlineAt = Date.now() + AUTO_ENROLL_BUDGET_MS;
  if (inFlight.has(userId)) return;
  inFlight.add(userId);
  const headers = new Headers(ctx.headersList);
  try {
    const window = await claimAutoEnrollWindow(userId);
    if (window.kind === 'owned') return;
    if (window.kind === 'unavailable') {
      logAutoEnrollEvent('git_forge_auto_enroll.debounce_unavailable');
      return;
    }
    await drainOrphans(window.redis, deadlineAt);
    await enrollUnenrolledGitForgeGrants({
      userId,
      headers,
      deadlineAt,
      redis: window.redis,
    });
  } finally {
    inFlight.delete(userId);
  }
}

/**
 * The organizations where the user holds a manager role **directly**. The token broker requires
 * a direct membership row for the owning organization, so an owner who only inherits the role
 * from a parent organization must not be enrolled here.
 */
async function loadDirectManagerOrganizationIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({
      organizationId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        inArray(organization_memberships.role, [...ORGANIZATION_BILLING_ROLES])
      )
    );
  return [...new Set(rows.map(row => row.organizationId))];
}

/**
 * Enrolls the Bitbucket connections of `userId` that never carried a grant, using the consent of
 * the browser session `headers` name. Each surface and each connection is isolated, so one
 * refusal never stops its sibling.
 */
export async function enrollUnenrolledGitForgeGrants(input: {
  userId: string;
  headers: Headers;
  deadlineAt?: number;
  redis?: Redis | null;
}): Promise<GitForgeAutoEnrollSummary> {
  const summary = zeroSummary();
  // A bearer request cannot give browser consent: `createGitForgeGrant` would deny every mint.
  if (input.headers.has('authorization')) return summary;
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === null) return summary;
  const deadlineAt = input.deadlineAt ?? Date.now() + AUTO_ENROLL_BUDGET_MS;
  const redis = input.redis ?? (await deferredRedis());
  if (redis === null) return summary;
  if (Date.now() >= deadlineAt) return summary;

  let managerOrganizationIds: string[] = [];
  try {
    managerOrganizationIds = await loadDirectManagerOrganizationIds(input.userId);
  } catch (error) {
    logItemError('membership', 'memberships', error);
  }

  const context: AutoEnrollContext = {
    userId: input.userId,
    headers: input.headers,
    environment,
    managerOrganizationIds,
    deadlineAt,
    redis,
  };

  let candidates = 0;
  const run = async (
    platform: Surface,
    enroll: () => Promise<PlatformResult>
  ): Promise<void> => {
    if (Date.now() >= context.deadlineAt) return;
    try {
      const result = await enroll();
      summary[platform] = result.counts;
      candidates += result.candidates;
    } catch (error) {
      summary[platform] = { ...zeroCounts(), failed: 1 };
      logItemError(platform, 'discovery', error);
    }
  };

  await run('bitbucketWorkspace', () => enrollBitbucketWorkspace(context));
  await run('bitbucketCodeReview', () => enrollBitbucketCodeReview(context));

  // Only a request that found unenrolled work logs, so page loads for enrolled users stay quiet.
  if (candidates > 0) {
    logAutoEnrollEvent('git_forge_auto_enroll.completed', { ...summary });
  }
  return summary;
}

async function enrollBitbucketWorkspace(
  context: AutoEnrollContext
): Promise<PlatformResult> {
  const counts = zeroCounts();
  if (context.managerOrganizationIds.length === 0) return { counts, candidates: 0 };
  if (Date.now() >= context.deadlineAt) return { counts, candidates: 0 };
  const rows = await db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
    })
    .from(platform_integrations)
    .where(
      and(
        inArray(platform_integrations.owned_by_organization_id, context.managerOrganizationIds),
        eq(platform_integrations.platform, 'bitbucket'),
        eq(platform_integrations.integration_type, 'workspace_access_token'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_ID_KEY})`,
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY})`
      )
    );

  let candidates = 0;
  for (const row of rows) {
    const organizationId = row.organizationId;
    if (organizationId === null) continue;
    const backoff = backoffKey(context.userId, 'bitbucketWorkspace', row.id);
    if (await isBackedOff(context.redis, backoff)) continue;
    candidates += 1;
    if (Date.now() >= context.deadlineAt) break;
    let mintedGrantId: string | null = null;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: organizationId,
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        await setBackoff(context.redis, backoff, DENIED_BACKOFF_SECONDS, created.kind);
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        await setBackoff(context.redis, backoff, ERROR_BACKOFF_SECONDS, created.kind);
        continue;
      }
      mintedGrantId = created.grantId;
      const outcome = await enrollUnenrolledBitbucketWorkspaceAccessTokenGrant({
        organizationId,
        integrationId: row.id,
        userId: context.userId,
        grantId: mintedGrantId,
      });
      if (outcome === 'enrolled') {
        counts.enrolled += 1;
        mintedGrantId = null;
        continue;
      }
      counts.skipped += 1;
      await retireOrRecord(context.redis, {
        platform: 'bitbucketWorkspace',
        organizationId,
        integrationId: row.id,
        userId: context.userId,
        grantId: mintedGrantId,
      });
      mintedGrantId = null;
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_workspace', row.id, error);
      if (mintedGrantId !== null) {
        await retireOrRecord(context.redis, {
          platform: 'bitbucketWorkspace',
          organizationId,
          integrationId: row.id,
          userId: context.userId,
          grantId: mintedGrantId,
        });
      }
      await setBackoff(context.redis, backoff, ERROR_BACKOFF_SECONDS, 'error');
    }
  }
  return { counts, candidates };
}

async function enrollBitbucketCodeReview(
  context: AutoEnrollContext
): Promise<PlatformResult> {
  const counts = zeroCounts();
  if (context.managerOrganizationIds.length === 0) return { counts, candidates: 0 };
  if (Date.now() >= context.deadlineAt) return { counts, candidates: 0 };
  const rows = await db
    .select({
      configId: agent_configs.id,
      organizationId: agent_configs.owned_by_organization_id,
      integrationId: platform_integrations.id,
      workspaceUuid: platform_integrations.platform_account_id,
    })
    .from(agent_configs)
    .innerJoin(
      platform_integrations,
      and(
        eq(platform_integrations.owned_by_organization_id, agent_configs.owned_by_organization_id),
        eq(platform_integrations.platform, 'bitbucket'),
        eq(platform_integrations.integration_type, 'workspace_access_token'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at)
      )
    )
    .where(
      and(
        inArray(agent_configs.owned_by_organization_id, context.managerOrganizationIds),
        eq(agent_configs.platform, 'bitbucket'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true),
        notExists(
          db
            .select({ id: bitbucket_code_review_grants.id })
            .from(bitbucket_code_review_grants)
            .where(
              eq(bitbucket_code_review_grants.platform_integration_id, platform_integrations.id)
            )
        )
      )
    );

  let candidates = 0;
  for (const row of rows) {
    const organizationId = row.organizationId;
    const workspaceUuid = row.workspaceUuid;
    if (organizationId === null || workspaceUuid === null) continue;
    const backoff = backoffKey(context.userId, 'bitbucketCodeReview', row.integrationId);
    if (await isBackedOff(context.redis, backoff)) continue;
    candidates += 1;
    if (Date.now() >= context.deadlineAt) break;
    let mintedGrantId: string | null = null;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
        scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        org: organizationId,
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        await setBackoff(context.redis, backoff, DENIED_BACKOFF_SECONDS, created.kind);
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        await setBackoff(context.redis, backoff, ERROR_BACKOFF_SECONDS, created.kind);
        continue;
      }
      mintedGrantId = created.grantId;
      const outcome = await enrollUnenrolledBitbucketCodeReviewGrant({
        organizationId,
        configId: row.configId,
        integrationId: row.integrationId,
        workspaceUuid,
        userId: context.userId,
        grantId: mintedGrantId,
      });
      if (outcome === 'enrolled') {
        counts.enrolled += 1;
        mintedGrantId = null;
        continue;
      }
      counts.skipped += 1;
      await retireOrRecord(context.redis, {
        platform: 'bitbucketCodeReview',
        organizationId,
        integrationId: row.integrationId,
        userId: context.userId,
        grantId: mintedGrantId,
      });
      mintedGrantId = null;
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_code_review', row.integrationId, error);
      if (mintedGrantId !== null) {
        await retireOrRecord(context.redis, {
          platform: 'bitbucketCodeReview',
          organizationId,
          integrationId: row.integrationId,
          userId: context.userId,
          grantId: mintedGrantId,
        });
      }
      await setBackoff(context.redis, backoff, ERROR_BACKOFF_SECONDS, 'error');
    }
  }
  return { counts, candidates };
}
