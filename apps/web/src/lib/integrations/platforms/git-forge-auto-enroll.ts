import 'server-only';

import { createHash } from 'node:crypto';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { resolveGitForgeGrantSession, type GitForgeGrantSession } from './git-forge-grants';
import {
  BITBUCKET_WORKSPACE_DISCONNECTING_KEY,
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
} from './bitbucket/metadata';
import { enrollUnenrolledBitbucketWorkspaceAccessTokenGrant } from './bitbucket/workspace-access-token-credentials';
import { enrollUnenrolledBitbucketCodeReviewGrant } from './bitbucket/code-review-grant';
import {
  hasPendingBitbucketGrantRetirementIntent,
  settleBitbucketAutoEnrollMint,
  type BitbucketGrantRetirementIntent,
} from './bitbucket/auto-enroll-orphans';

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

type AutoEnrollContext = {
  userId: string;
  headers: Headers;
  environment: UtsEnvironment;
  managerOrganizationIds: string[];
  deadlineAt: number;
  redis: RedisClient;
  sessionFingerprint: string;
  grantSession?: Promise<GitForgeGrantSession>;
};

async function resolvePassGrantSession(context: AutoEnrollContext): Promise<GitForgeGrantSession> {
  context.grantSession ??= resolveGitForgeGrantSession(context.headers, context.userId);
  try {
    return await context.grantSession;
  } catch (error) {
    context.grantSession = undefined;
    throw error;
  }
}

/** The whole deferred pass stops starting new items after this budget. */
const AUTO_ENROLL_BUDGET_MS = 60_000;
/** One request per user per window does the work; the rest of the page loads skip it. */
const AUTO_ENROLL_WINDOW_KEY_PREFIX = 'git-forge-auto-enroll:';
const AUTO_ENROLL_WINDOW_SECONDS = 300;
const MAX_CANDIDATES_PER_PASS = 100;
const MAX_ATTEMPTS_PER_PASS = 10;
const DISCOVERY_CURSOR_SECONDS = 3_600;
/** A refused consent is not retried for an hour, for this session identity only. */
const DENIED_BACKOFF_KEY_PREFIX = 'git-forge-auto-enroll:denied:';
const DENIED_BACKOFF_SECONDS = 3_600;
/** A transient failure retries sooner, shared across sessions of this user. */
const ERROR_BACKOFF_KEY_PREFIX = 'git-forge-auto-enroll:err:';
const ERROR_BACKOFF_SECONDS = 900;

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
 * the consent it carries is the caller's own.
 */
export function isGitForgeAutoEnrollCandidate(ctx: {
  browserSessionFamily?: string | null;
  webSessionId?: string;
}): ctx is { browserSessionFamily: 'uts'; webSessionId: string } {
  return ctx.browserSessionFamily === 'uts' && ctx.webSessionId !== undefined;
}

async function deferredRedis(): Promise<RedisClient | null> {
  try {
    return await getDeferredRedisClient();
  } catch {
    return null;
  }
}

type WindowClaim =
  | { kind: 'claimed'; redis: RedisClient }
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
    const claimed = await redis.set(`${AUTO_ENROLL_WINDOW_KEY_PREFIX}${userId}`, '1', {
      nx: true,
      ex: AUTO_ENROLL_WINDOW_SECONDS,
    });
    return claimed === null ? { kind: 'owned' } : { kind: 'claimed', redis };
  } catch {
    return { kind: 'unavailable' };
  }
}

function deniedBackoffKey(input: {
  sessionFingerprint: string;
  platform: Surface;
  integrationId: string;
}): string {
  return `${DENIED_BACKOFF_KEY_PREFIX}${input.sessionFingerprint}:${input.platform}:${input.integrationId}`;
}

function errorBackoffKey(input: {
  userId: string;
  platform: Surface;
  integrationId: string;
}): string {
  return `${ERROR_BACKOFF_KEY_PREFIX}${input.userId}:${input.platform}:${input.integrationId}`;
}

/** One `MGET` for the candidate slice, so a pass never pays a round trip per connection. */
async function readBlockedBackoffs(
  redis: RedisClient,
  keys: string[]
): Promise<ReadonlySet<string>> {
  if (keys.length === 0) return new Set();
  try {
    const values = await redis.mget<(string | null)[]>(...keys);
    const blocked = new Set<string>();
    values.forEach((value, index) => {
      if (value !== null && keys[index] !== undefined) blocked.add(keys[index]);
    });
    return blocked;
  } catch {
    return new Set();
  }
}

async function setBackoff(
  redis: RedisClient,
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

async function readDiscoveryCursor(redis: RedisClient, key: string): Promise<string | undefined> {
  return z.uuid().safeParse(await redis.get<string>(key).catch(() => null)).data;
}

async function checkpointDiscoveryCursor(input: {
  redis: RedisClient;
  key: string;
  previous: string | undefined;
  lastExamined: string | undefined;
  exhausted: boolean;
}): Promise<void> {
  try {
    if (input.exhausted) {
      if (input.previous !== undefined) await input.redis.del(input.key);
    } else if (input.lastExamined !== undefined) {
      await input.redis.set(input.key, input.lastExamined, { ex: DISCOVERY_CURSOR_SECONDS });
    }
  } catch {
    logAutoEnrollEvent('git_forge_auto_enroll.cursor_unavailable');
  }
}

/**
 * Runs the enrollment after the response, from the headers captured at the request boundary.
 * The deadline starts here and stops new enrollment work, not settlement of a mint in flight.
 */
export async function scheduleGitForgeAutoEnroll(ctx: {
  user: { id: string };
  headersList: Headers;
  webSessionId: string;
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
    await enrollUnenrolledGitForgeGrants({
      userId,
      headers,
      webSessionId: ctx.webSessionId,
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
  webSessionId: string;
  deadlineAt?: number;
  redis?: RedisClient | null;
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
    sessionFingerprint: createHash('sha256').update(input.webSessionId).digest('hex'),
  };

  let candidates = 0;
  const run = async (platform: Surface, enroll: () => Promise<PlatformResult>): Promise<void> => {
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

/**
 * Settles a mint whose bind did not report success. The database decides whether it actually
 * bound: only a grant the database already binds counts as enrolled.
 */
async function settleFailedMint(
  context: AutoEnrollContext,
  record: BitbucketGrantRetirementIntent
): Promise<'bound' | 'retired' | 'pending' | 'unrecorded'> {
  const outcome = await settleBitbucketAutoEnrollMint(record, context.redis);
  if (outcome !== 'bound') {
    await setBackoff(
      context.redis,
      errorBackoffKey({
        userId: context.userId,
        platform: record.platform,
        integrationId: record.integrationId,
      }),
      ERROR_BACKOFF_SECONDS,
      'bind_failed'
    );
  }
  return outcome;
}

async function enrollBitbucketWorkspace(context: AutoEnrollContext): Promise<PlatformResult> {
  const counts = zeroCounts();
  if (context.managerOrganizationIds.length === 0) return { counts, candidates: 0 };
  const key = `git-forge-auto-enroll:cursor:${context.userId}:bitbucketWorkspace`;
  const cursor = await readDiscoveryCursor(context.redis, key);
  if (Date.now() >= context.deadlineAt) return { counts, candidates: 0 };
  const rows = await db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
    })
    .from(platform_integrations)
    .where(
      and(
        cursor === undefined ? undefined : gt(platform_integrations.id, cursor),
        inArray(platform_integrations.owned_by_organization_id, context.managerOrganizationIds),
        eq(platform_integrations.platform, 'bitbucket'),
        eq(platform_integrations.integration_type, 'workspace_access_token'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`,
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_ID_KEY})`,
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY})`
      )
    )
    .orderBy(platform_integrations.id)
    .limit(MAX_CANDIDATES_PER_PASS);

  const candidates = rows.filter(row => row.organizationId !== null);
  const deniedKeys = candidates.map(row =>
    deniedBackoffKey({
      sessionFingerprint: context.sessionFingerprint,
      platform: 'bitbucketWorkspace',
      integrationId: row.id,
    })
  );
  const errorKeys = candidates.map(row =>
    errorBackoffKey({
      userId: context.userId,
      platform: 'bitbucketWorkspace',
      integrationId: row.id,
    })
  );
  if (Date.now() >= context.deadlineAt) return { counts, candidates: candidates.length };
  const blocked = await readBlockedBackoffs(context.redis, [...deniedKeys, ...errorKeys]);

  let attempts = 0;
  let examined = 0;
  for (const [index, row] of candidates.entries()) {
    if (Date.now() >= context.deadlineAt || attempts >= MAX_ATTEMPTS_PER_PASS) break;
    examined = index + 1;
    const organizationId = row.organizationId;
    if (organizationId === null) continue;
    if (blocked.has(deniedKeys[index] ?? '') || blocked.has(errorKeys[index] ?? '')) {
      continue;
    }
    attempts += 1;
    let mintedGrantId: string | null = null;
    try {
      if (
        await hasPendingBitbucketGrantRetirementIntent(context.redis, 'bitbucketWorkspace', row.id)
      ) {
        counts.skipped += 1;
        continue;
      }
      if (Date.now() >= context.deadlineAt) break;
      const session = await resolvePassGrantSession(context);
      if (session.kind === 'denied') {
        counts.denied += 1;
        await setBackoff(
          context.redis,
          deniedKeys[index] ?? '',
          DENIED_BACKOFF_SECONDS,
          session.kind
        );
        continue;
      }
      if (session.kind !== 'ok') {
        counts.failed += 1;
        await setBackoff(
          context.redis,
          errorKeys[index] ?? '',
          ERROR_BACKOFF_SECONDS,
          session.kind
        );
        continue;
      }
      const created = await session.createGrant({
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: organizationId,
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        await setBackoff(
          context.redis,
          deniedKeys[index] ?? '',
          DENIED_BACKOFF_SECONDS,
          created.kind
        );
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        await setBackoff(
          context.redis,
          errorKeys[index] ?? '',
          ERROR_BACKOFF_SECONDS,
          created.kind
        );
        continue;
      }
      mintedGrantId = created.grantId;
      if (Date.now() >= context.deadlineAt) {
        // The pass ended between the mint and the bind: settle the mint without binding.
        await settleFailedMint(context, {
          platform: 'bitbucketWorkspace',
          organizationId,
          integrationId: row.id,
          grantId: mintedGrantId,
        });
        counts.failed += 1;
        mintedGrantId = null;
        break;
      }
      const outcome = await enrollUnenrolledBitbucketWorkspaceAccessTokenGrant({
        organizationId,
        integrationId: row.id,
        userId: context.userId,
        grantId: mintedGrantId,
        deadlineAt: context.deadlineAt,
      });
      if (outcome === 'enrolled') {
        counts.enrolled += 1;
        mintedGrantId = null;
        continue;
      }
      const settled = await settleFailedMint(context, {
        platform: 'bitbucketWorkspace',
        organizationId,
        integrationId: row.id,
        grantId: mintedGrantId,
      });
      if (settled === 'bound') counts.enrolled += 1;
      else if (settled === 'unrecorded') counts.failed += 1;
      else counts.skipped += 1;
      mintedGrantId = null;
    } catch (error) {
      logItemError('bitbucket_workspace', row.id, error);
      if (mintedGrantId !== null) {
        const settled = await settleFailedMint(context, {
          platform: 'bitbucketWorkspace',
          organizationId,
          integrationId: row.id,
          grantId: mintedGrantId,
        });
        if (settled === 'bound') counts.enrolled += 1;
        else counts.failed += 1;
      } else {
        counts.failed += 1;
      }
      await setBackoff(context.redis, errorKeys[index] ?? '', ERROR_BACKOFF_SECONDS, 'error');
    }
  }
  await checkpointDiscoveryCursor({
    redis: context.redis,
    key,
    previous: cursor,
    lastExamined: candidates[examined - 1]?.id,
    exhausted: examined === candidates.length && rows.length < MAX_CANDIDATES_PER_PASS,
  });
  return { counts, candidates: candidates.length };
}

async function enrollBitbucketCodeReview(context: AutoEnrollContext): Promise<PlatformResult> {
  const counts = zeroCounts();
  if (context.managerOrganizationIds.length === 0) return { counts, candidates: 0 };
  const key = `git-forge-auto-enroll:cursor:${context.userId}:bitbucketCodeReview`;
  const cursor = await readDiscoveryCursor(context.redis, key);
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
        isNull(platform_integrations.auth_invalid_at),
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
      )
    )
    .where(
      and(
        cursor === undefined ? undefined : gt(platform_integrations.id, cursor),
        isNotNull(platform_integrations.platform_account_id),
        inArray(agent_configs.owned_by_organization_id, context.managerOrganizationIds),
        eq(agent_configs.platform, 'bitbucket'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true),
        notExists(
          db
            .select({ id: bitbucket_code_review_grants.id })
            .from(bitbucket_code_review_grants)
            .where(
              and(
                eq(
                  bitbucket_code_review_grants.organization_id,
                  agent_configs.owned_by_organization_id
                ),
                eq(bitbucket_code_review_grants.platform_integration_id, platform_integrations.id)
              )
            )
        )
      )
    )
    .orderBy(platform_integrations.id, agent_configs.id)
    .limit(MAX_CANDIDATES_PER_PASS);

  const candidates = rows.filter(row => row.organizationId !== null && row.workspaceUuid !== null);
  const deniedKeys = candidates.map(row =>
    deniedBackoffKey({
      sessionFingerprint: context.sessionFingerprint,
      platform: 'bitbucketCodeReview',
      integrationId: row.integrationId,
    })
  );
  const errorKeys = candidates.map(row =>
    errorBackoffKey({
      userId: context.userId,
      platform: 'bitbucketCodeReview',
      integrationId: row.integrationId,
    })
  );
  if (Date.now() >= context.deadlineAt) return { counts, candidates: candidates.length };
  const blocked = await readBlockedBackoffs(context.redis, [...deniedKeys, ...errorKeys]);

  let attempts = 0;
  let examined = 0;
  for (const [index, row] of candidates.entries()) {
    if (Date.now() >= context.deadlineAt || attempts >= MAX_ATTEMPTS_PER_PASS) break;
    examined = index + 1;
    const organizationId = row.organizationId;
    const workspaceUuid = row.workspaceUuid;
    if (organizationId === null || workspaceUuid === null) continue;
    if (blocked.has(deniedKeys[index] ?? '') || blocked.has(errorKeys[index] ?? '')) {
      continue;
    }
    attempts += 1;
    let mintedGrantId: string | null = null;
    try {
      if (
        await hasPendingBitbucketGrantRetirementIntent(
          context.redis,
          'bitbucketCodeReview',
          row.integrationId
        )
      ) {
        counts.skipped += 1;
        continue;
      }
      if (Date.now() >= context.deadlineAt) break;
      const session = await resolvePassGrantSession(context);
      if (session.kind === 'denied') {
        counts.denied += 1;
        await setBackoff(
          context.redis,
          deniedKeys[index] ?? '',
          DENIED_BACKOFF_SECONDS,
          session.kind
        );
        continue;
      }
      if (session.kind !== 'ok') {
        counts.failed += 1;
        await setBackoff(
          context.redis,
          errorKeys[index] ?? '',
          ERROR_BACKOFF_SECONDS,
          session.kind
        );
        continue;
      }
      const created = await session.createGrant({
        scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        org: organizationId,
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        await setBackoff(
          context.redis,
          deniedKeys[index] ?? '',
          DENIED_BACKOFF_SECONDS,
          created.kind
        );
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        await setBackoff(
          context.redis,
          errorKeys[index] ?? '',
          ERROR_BACKOFF_SECONDS,
          created.kind
        );
        continue;
      }
      mintedGrantId = created.grantId;
      if (Date.now() >= context.deadlineAt) {
        await settleFailedMint(context, {
          platform: 'bitbucketCodeReview',
          organizationId,
          integrationId: row.integrationId,
          grantId: mintedGrantId,
        });
        counts.failed += 1;
        mintedGrantId = null;
        break;
      }
      const outcome = await enrollUnenrolledBitbucketCodeReviewGrant({
        organizationId,
        configId: row.configId,
        integrationId: row.integrationId,
        workspaceUuid,
        userId: context.userId,
        grantId: mintedGrantId,
        deadlineAt: context.deadlineAt,
      });
      if (outcome === 'enrolled') {
        counts.enrolled += 1;
        mintedGrantId = null;
        continue;
      }
      const settled = await settleFailedMint(context, {
        platform: 'bitbucketCodeReview',
        organizationId,
        integrationId: row.integrationId,
        grantId: mintedGrantId,
      });
      if (settled === 'bound') counts.enrolled += 1;
      else if (settled === 'unrecorded') counts.failed += 1;
      else counts.skipped += 1;
      mintedGrantId = null;
    } catch (error) {
      logItemError('bitbucket_code_review', row.integrationId, error);
      if (mintedGrantId !== null) {
        const settled = await settleFailedMint(context, {
          platform: 'bitbucketCodeReview',
          organizationId,
          integrationId: row.integrationId,
          grantId: mintedGrantId,
        });
        if (settled === 'bound') counts.enrolled += 1;
        else counts.failed += 1;
      } else {
        counts.failed += 1;
      }
      await setBackoff(context.redis, errorKeys[index] ?? '', ERROR_BACKOFF_SECONDS, 'error');
    }
  }
  await checkpointDiscoveryCursor({
    redis: context.redis,
    key,
    previous: cursor,
    lastExamined: candidates[examined - 1]?.integrationId,
    exhausted: examined === candidates.length && rows.length < MAX_CANDIDATES_PER_PASS,
  });
  return { counts, candidates: candidates.length };
}
