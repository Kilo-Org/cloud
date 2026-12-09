import 'server-only';

import { createHash } from 'node:crypto';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  platform_integrations,
} from '@kilocode/db/schema';
import { BITBUCKET_CODE_REVIEW_SCOPES, type UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE } from '@/lib/provider-review/bitbucket-authorization';
import { createGitForgeGrant } from './git-forge-grants';
import {
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
} from './bitbucket/metadata';
import { enrollUnenrolledBitbucketWorkspaceAccessTokenGrant } from './bitbucket/workspace-access-token-credentials';
import { enrollUnenrolledBitbucketCodeReviewGrant } from './bitbucket/code-review-grant';
import {
  settleBitbucketAutoEnrollMint,
  type BitbucketAutoEnrollOrphanInput,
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
  sessionFingerprint: string | null;
};

/** The whole deferred pass stops starting new items after this budget. */
const AUTO_ENROLL_BUDGET_MS = 60_000;
/** One request per user per window does the work; the rest of the page loads skip it. */
const AUTO_ENROLL_WINDOW_KEY_PREFIX = 'git-forge-auto-enroll:';
const AUTO_ENROLL_WINDOW_SECONDS = 300;
/** A bounded slice per surface keeps one pass cheap on a page load. */
const MAX_CANDIDATES_PER_PASS = 10;
/** A contended lock fails within the pass instead of waiting it out. */
const MAX_LOCK_TIMEOUT_MS = 3_000;
/** A refused consent is not retried for an hour, for this session identity only. */
const DENIED_BACKOFF_KEY_PREFIX = 'git-forge-auto-enroll:denied:';
const DENIED_BACKOFF_SECONDS = 3_600;
/** A transient failure retries sooner, shared across sessions of this user. */
const ERROR_BACKOFF_KEY_PREFIX = 'git-forge-auto-enroll:err:';
const ERROR_BACKOFF_SECONDS = 900;
/** The UTS authority cookie the browser session fingerprint comes from. */
const AUTHORITY_COOKIE_PREFIX = 'kilo-web-authority-';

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

/**
 * An opaque fingerprint of the UTS browser authority cookie: a prefix of its SHA-256, never the
 * value and never logged. A refusal is scoped to this session, so a fresh SSO session can enroll
 * the same connection immediately.
 */
export function utsBrowserSessionFingerprint(headers: Headers): string | null {
  const cookie = headers.get('cookie');
  if (cookie === null) return null;
  for (const pair of cookie.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    const name = pair.slice(0, separator).trim().replace(/^__Host-/, '');
    if (!name.startsWith(AUTHORITY_COOKIE_PREFIX)) continue;
    const value = pair.slice(separator + 1).trim();
    if (value.length === 0) continue;
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }
  return null;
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
  sessionFingerprint: string | null;
  platform: Surface;
  integrationId: string;
}): string {
  // A missing fingerprint (never for a verified UTS session) falls back to a per-surface key.
  return `${DENIED_BACKOFF_KEY_PREFIX}${input.sessionFingerprint ?? 'anonymous'}:${input.platform}:${input.integrationId}`;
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

/** How long a bind may wait for its lock: never past the pass deadline, never over 3 s. */
function bindLockTimeout(deadlineAt: number): number {
  return Math.min(MAX_LOCK_TIMEOUT_MS, Math.max(1, deadlineAt - Date.now()));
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
    sessionFingerprint: utsBrowserSessionFingerprint(input.headers),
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
 * bound: `bound` counts as enrolled and is never revoked; `pending` is recorded for the drain.
 */
async function settleFailedMint(
  context: AutoEnrollContext,
  record: BitbucketAutoEnrollOrphanInput
): Promise<'bound' | 'pending'> {
  const outcome = await settleBitbucketAutoEnrollMint({ redis: context.redis, record });
  if (outcome === 'pending') {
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
    )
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
  const blocked = await readBlockedBackoffs(context.redis, [...deniedKeys, ...errorKeys]);

  for (const [index, row] of candidates.entries()) {
    const organizationId = row.organizationId;
    if (organizationId === null) continue;
    if (Date.now() >= context.deadlineAt) break;
    if (
      blocked.has(deniedKeys[index] ?? '') ||
      blocked.has(errorKeys[index] ?? '')
    ) {
      continue;
    }
    let mintedGrantId: string | null = null;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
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
          userId: context.userId,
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
        lockTimeoutMs: bindLockTimeout(context.deadlineAt),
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
        userId: context.userId,
        grantId: mintedGrantId,
      });
      if (settled === 'bound') counts.enrolled += 1;
      else counts.skipped += 1;
      mintedGrantId = null;
    } catch (error) {
      logItemError('bitbucket_workspace', row.id, error);
      if (mintedGrantId !== null) {
        const settled = await settleFailedMint(context, {
          platform: 'bitbucketWorkspace',
          organizationId,
          integrationId: row.id,
          userId: context.userId,
          grantId: mintedGrantId,
        });
        if (settled === 'bound') counts.enrolled += 1;
        else counts.failed += 1;
      } else {
        counts.failed += 1;
      }
      await setBackoff(
        context.redis,
        errorKeys[index] ?? '',
        ERROR_BACKOFF_SECONDS,
        'error'
      );
    }
  }
  return { counts, candidates: candidates.length };
}

async function enrollBitbucketCodeReview(context: AutoEnrollContext): Promise<PlatformResult> {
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
    )
    .limit(MAX_CANDIDATES_PER_PASS);

  const candidates = rows.filter(
    row => row.organizationId !== null && row.workspaceUuid !== null
  );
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
  const blocked = await readBlockedBackoffs(context.redis, [...deniedKeys, ...errorKeys]);

  for (const [index, row] of candidates.entries()) {
    const organizationId = row.organizationId;
    const workspaceUuid = row.workspaceUuid;
    if (organizationId === null || workspaceUuid === null) continue;
    if (Date.now() >= context.deadlineAt) break;
    if (blocked.has(deniedKeys[index] ?? '') || blocked.has(errorKeys[index] ?? '')) {
      continue;
    }
    let mintedGrantId: string | null = null;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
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
          userId: context.userId,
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
        lockTimeoutMs: bindLockTimeout(context.deadlineAt),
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
        userId: context.userId,
        grantId: mintedGrantId,
      });
      if (settled === 'bound') counts.enrolled += 1;
      else counts.skipped += 1;
      mintedGrantId = null;
    } catch (error) {
      logItemError('bitbucket_code_review', row.integrationId, error);
      if (mintedGrantId !== null) {
        const settled = await settleFailedMint(context, {
          platform: 'bitbucketCodeReview',
          organizationId,
          integrationId: row.integrationId,
          userId: context.userId,
          grantId: mintedGrantId,
        });
        if (settled === 'bound') counts.enrolled += 1;
        else counts.failed += 1;
      } else {
        counts.failed += 1;
      }
      await setBackoff(
        context.redis,
        errorKeys[index] ?? '',
        ERROR_BACKOFF_SECONDS,
        'error'
      );
    }
  }
  return { counts, candidates: candidates.length };
}
