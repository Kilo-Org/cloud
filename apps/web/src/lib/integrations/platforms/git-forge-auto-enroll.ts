import 'server-only';

import { ORGANIZATION_BILLING_ROLES, ORGANIZATION_ROLE_PRIORITY } from '@kilocode/app-shared/organizations';
import {
  agent_configs,
  bitbucket_code_review_grants,
  platform_integrations,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { BITBUCKET_CODE_REVIEW_SCOPES, type UtsEnvironment } from '@kilocode/uts-contracts';
import { readGitLabForgeGrantBinding } from '@kilocode/worker-utils/gitlab-credential';
import { and, eq, inArray, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipRowsForUser } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE } from '@/lib/provider-review/bitbucket-authorization';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';
import type { GitLabForgeGrantEnrollment } from './gitlab/forge-grant';
import { repairGitLabForgeGrantEnrollment } from '@/lib/integrations/gitlab-service';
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
import {
  GITHUB_USER_TOKEN_SCOPE,
  revokeGitHubUserAuthorizationGrant,
} from './github/forge-grant';

/** One connection's outcome on one platform. */
export type GitForgeAutoEnrollCounts = {
  enrolled: number;
  skipped: number;
  failed: number;
  denied: number;
};

export type GitForgeAutoEnrollSummary = {
  github: GitForgeAutoEnrollCounts;
  bitbucketWorkspace: GitForgeAutoEnrollCounts;
  bitbucketCodeReview: GitForgeAutoEnrollCounts;
  gitlab: GitForgeAutoEnrollCounts;
};

type PlatformResult = { counts: GitForgeAutoEnrollCounts; candidates: number };

type AutoEnrollContext = {
  userId: string;
  headers: Headers;
  environment: UtsEnvironment;
  managerOrganizationIds: string[];
  deadlineAt: number;
};

/** The whole deferred pass stops starting new items after this budget. */
const AUTO_ENROLL_BUDGET_MS = 60_000;
/** One request per user per window does the work; the rest of the page loads skip it. */
const AUTO_ENROLL_WINDOW_KEY_PREFIX = 'git-forge-auto-enroll:';
const AUTO_ENROLL_WINDOW_SECONDS = 300;

/** Per-process single-flight: a burst of requests before the cache write lands shares one run. */
const inFlight = new Set<string>();

const zeroCounts = (): GitForgeAutoEnrollCounts => ({
  enrolled: 0,
  skipped: 0,
  failed: 0,
  denied: 0,
});

const zeroSummary = (): GitForgeAutoEnrollSummary => ({
  github: zeroCounts(),
  bitbucketWorkspace: zeroCounts(),
  bitbucketCodeReview: zeroCounts(),
  gitlab: zeroCounts(),
});

/** One item's failure is its own row: an internal id, never an account, token or header. */
function logItemError(platform: string, resourceId: string, error: unknown): void {
  logExceptInTest(
    JSON.stringify({
      event: 'git_forge_auto_enroll.item_failed',
      platform,
      resourceId,
      reason: error instanceof Error ? error.name : typeof error,
    })
  );
}

/**
 * Whether this request may schedule the silent enrollment: it must be a UTS browser session, so
 * the consent it carries is the caller's own, and the deployment feature is not switched off.
 */
export function isGitForgeAutoEnrollCandidate(ctx: {
  browserSessionFamily?: string | null;
}): boolean {
  return (
    process.env.UTS_FORGE_GRANT_AUTO_ENROLL !== 'off' && ctx.browserSessionFamily === 'uts'
  );
}

/**
 * Claims this user's debounce window. A cache outage fails open: the per-item fences make a
 * duplicate run harmless, so losing the debounce must not lose the enrollment.
 */
async function claimAutoEnrollWindow(userId: string): Promise<boolean> {
  try {
    const redis = await getDeferredRedisClient();
    const claimed = await redis.set(`${AUTO_ENROLL_WINDOW_KEY_PREFIX}${userId}`, '1', {
      nx: true,
      ex: AUTO_ENROLL_WINDOW_SECONDS,
    });
    return claimed !== null;
  } catch {
    logExceptInTest(JSON.stringify({ event: 'git_forge_auto_enroll.debounce_unavailable' }));
    return true;
  }
}

/**
 * Runs the enrollment after the response, from the headers captured at the request boundary.
 * The headers are cloned here, before any deferral, so the work never reads `next/headers`.
 */
export async function scheduleGitForgeAutoEnroll(ctx: {
  user: { id: string };
  headersList: Headers;
}): Promise<void> {
  const userId = ctx.user.id;
  if (inFlight.has(userId)) return;
  inFlight.add(userId);
  const headers = new Headers(ctx.headersList);
  try {
    if (!(await claimAutoEnrollWindow(userId))) return;
    await enrollUnenrolledGitForgeGrants({ userId, headers });
  } finally {
    inFlight.delete(userId);
  }
}

/**
 * The highest role the user effectively holds in each organization. Inherited roles count, so a
 * parent organization's admin manages a child organization's forge connections too.
 */
async function loadManagerOrganizationIds(userId: string): Promise<string[]> {
  const rows = await loadEffectiveMembershipRowsForUser(userId);
  const highest = new Map<string, (typeof ORGANIZATION_ROLE_PRIORITY)[number]>();
  for (const row of rows) {
    const held = highest.get(row.organizationId);
    if (
      held === undefined ||
      ORGANIZATION_ROLE_PRIORITY.indexOf(row.role) < ORGANIZATION_ROLE_PRIORITY.indexOf(held)
    ) {
      highest.set(row.organizationId, row.role);
    }
  }
  return [...highest]
    .filter(([, role]) => ORGANIZATION_BILLING_ROLES.some(allowed => allowed === role))
    .map(([organizationId]) => organizationId);
}

/**
 * Enrolls every live forge connection of `userId` that never carried a grant, using the consent
 * of the browser session `headers` name. Each platform and each item is isolated, so one refusal
 * never stops its siblings, and no item starts after the pass's deadline.
 */
export async function enrollUnenrolledGitForgeGrants(input: {
  userId: string;
  headers: Headers;
}): Promise<GitForgeAutoEnrollSummary> {
  const summary = zeroSummary();
  // A bearer request cannot give browser consent: `createGitForgeGrant` would deny every mint.
  if (input.headers.has('authorization')) return summary;
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === null) return summary;

  let managerOrganizationIds: string[] = [];
  try {
    managerOrganizationIds = await loadManagerOrganizationIds(input.userId);
  } catch (error) {
    logItemError('membership', 'memberships', error);
  }

  const context: AutoEnrollContext = {
    userId: input.userId,
    headers: input.headers,
    environment,
    managerOrganizationIds,
    deadlineAt: Date.now() + AUTO_ENROLL_BUDGET_MS,
  };

  let candidates = 0;
  const run = async (
    platform: keyof GitForgeAutoEnrollSummary,
    enroll: () => Promise<PlatformResult>
  ): Promise<void> => {
    try {
      const result = await enroll();
      summary[platform] = result.counts;
      candidates += result.candidates;
    } catch (error) {
      summary[platform] = { ...zeroCounts(), failed: 1 };
      logItemError(platform, 'discovery', error);
    }
  };

  await run('github', () => enrollGitHub(context));
  await run('bitbucketWorkspace', () => enrollBitbucketWorkspace(context));
  await run('bitbucketCodeReview', () => enrollBitbucketCodeReview(context));
  await run('gitlab', () => enrollGitLab(context));

  // Only a request that found unenrolled work logs, so page loads for enrolled users stay quiet.
  if (candidates > 0) {
    logExceptInTest(JSON.stringify({ event: 'git_forge_auto_enroll.completed', ...summary }));
  }
  return summary;
}

async function enrollGitHub(context: AutoEnrollContext): Promise<PlatformResult> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: user_github_app_tokens.id,
      generation: user_github_app_tokens.connection_generation,
    })
    .from(user_github_app_tokens)
    .where(
      and(
        eq(user_github_app_tokens.kilo_user_id, context.userId),
        eq(user_github_app_tokens.github_app_type, 'standard'),
        isNull(user_github_app_tokens.revoked_at),
        isNotNull(user_github_app_tokens.connection_generation),
        notExists(
          db
            .select({ grantId: user_github_forge_grants.grant_id })
            .from(user_github_forge_grants)
            .where(
              and(
                eq(user_github_forge_grants.authorization_id, user_github_app_tokens.id),
                eq(
                  user_github_forge_grants.connection_generation,
                  user_github_app_tokens.connection_generation
                )
              )
            )
        )
      )
    );

  for (const row of rows) {
    const generation = row.generation;
    if (generation === null) continue;
    if (Date.now() >= context.deadlineAt) break;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
        scopes: [GITHUB_USER_TOKEN_SCOPE],
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }
      // The bind selects the exact connection the mint was made for: a disconnect or a
      // reconnect that landed meanwhile leaves no row, and the generation conflict means
      // another writer already bound this connection.
      const inserted = await db.execute<{ grant_id: string }>(sql`
        INSERT INTO user_github_forge_grants
          (grant_id, authorization_id, connection_generation, environment)
        SELECT ${created.grantId}::uuid, ${row.id}::uuid, connection_generation, ${context.environment}::text
        FROM user_github_app_tokens
        WHERE id = ${row.id}::uuid
          AND connection_generation = ${generation}::uuid
          AND revoked_at IS NULL
        ON CONFLICT (connection_generation) DO NOTHING
        RETURNING grant_id
      `);
      if (inserted.rows.length > 0) {
        counts.enrolled += 1;
        continue;
      }
      counts.skipped += 1;
      const revoked = await revokeGitHubUserAuthorizationGrant({
        grantId: created.grantId,
        generation,
      });
      if (!revoked) {
        logItemError('github', row.id, new Error('retirement_unconfirmed'));
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('github', row.id, error);
    }
  }
  return { counts, candidates: rows.length };
}

async function enrollBitbucketWorkspace(
  context: AutoEnrollContext
): Promise<PlatformResult> {
  const counts = zeroCounts();
  if (context.managerOrganizationIds.length === 0) return { counts, candidates: 0 };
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

  for (const row of rows) {
    const organizationId = row.organizationId;
    if (organizationId === null) continue;
    if (Date.now() >= context.deadlineAt) break;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: organizationId,
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }
      const outcome = await enrollUnenrolledBitbucketWorkspaceAccessTokenGrant({
        organizationId,
        integrationId: row.id,
        userId: context.userId,
        grantId: created.grantId,
      });
      if (outcome === 'enrolled') {
        counts.enrolled += 1;
        continue;
      }
      counts.skipped += 1;
      try {
        await retireBitbucketWorkspaceAccessTokenGrant(created.grantId, organizationId);
      } catch {
        logItemError('bitbucket_workspace', row.id, new Error('retirement_unconfirmed'));
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_workspace', row.id, error);
    }
  }
  return { counts, candidates: rows.length };
}

async function enrollBitbucketCodeReview(
  context: AutoEnrollContext
): Promise<PlatformResult> {
  const counts = zeroCounts();
  if (context.managerOrganizationIds.length === 0) return { counts, candidates: 0 };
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
              eq(
                bitbucket_code_review_grants.platform_integration_id,
                platform_integrations.id
              )
            )
        )
      )
    );

  for (const row of rows) {
    const organizationId = row.organizationId;
    const workspaceUuid = row.workspaceUuid;
    if (organizationId === null || workspaceUuid === null) continue;
    if (Date.now() >= context.deadlineAt) break;
    try {
      const created = await createGitForgeGrant(context.headers, context.userId, {
        scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        org: organizationId,
      });
      if (created.kind === 'denied' || created.kind === 'subject_revoked') {
        counts.denied += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }
      const outcome = await enrollUnenrolledBitbucketCodeReviewGrant({
        organizationId,
        configId: row.configId,
        integrationId: row.integrationId,
        workspaceUuid,
        userId: context.userId,
        grantId: created.grantId,
      });
      if (outcome === 'enrolled') {
        counts.enrolled += 1;
        continue;
      }
      counts.skipped += 1;
      try {
        await endBitbucketCodeReviewWorkflowGrant(created.grantId, organizationId);
      } catch {
        logItemError('bitbucket_code_review', row.integrationId, new Error('retirement_unconfirmed'));
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_code_review', row.integrationId, error);
    }
  }
  return { counts, candidates: rows.length };
}

function countGitLabOutcome(
  counts: GitForgeAutoEnrollCounts,
  outcome: GitLabForgeGrantEnrollment | null
): void {
  switch (outcome) {
    case 'enrolled':
    case 'already_enrolled':
      counts.enrolled += 1;
      return;
    case 'denied':
    case 'subject_revoked':
      counts.denied += 1;
      return;
    case 'unavailable':
      counts.failed += 1;
      return;
    default:
      // `off`, `aborted`, `not_eligible`, `connection_changed`, or no connection to repair.
      counts.skipped += 1;
  }
}

async function enrollGitLab(context: AutoEnrollContext): Promise<PlatformResult> {
  const counts = zeroCounts();
  const ownership =
    context.managerOrganizationIds.length === 0
      ? eq(agent_configs.owned_by_user_id, context.userId)
      : or(
          eq(agent_configs.owned_by_user_id, context.userId),
          inArray(agent_configs.owned_by_organization_id, context.managerOrganizationIds)
        );
  const rows = await db
    .select({
      ownerUserId: agent_configs.owned_by_user_id,
      ownerOrganizationId: agent_configs.owned_by_organization_id,
      metadata: platform_integrations.metadata,
    })
    .from(agent_configs)
    .innerJoin(
      platform_integrations,
      and(
        or(
          and(
            isNotNull(agent_configs.owned_by_user_id),
            eq(platform_integrations.owned_by_user_id, agent_configs.owned_by_user_id)
          ),
          and(
            isNotNull(agent_configs.owned_by_organization_id),
            eq(
              platform_integrations.owned_by_organization_id,
              agent_configs.owned_by_organization_id
            )
          )
        ),
        eq(platform_integrations.platform, 'gitlab'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        isNotNull(platform_integrations.platform_account_id)
      )
    )
    .where(
      and(
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true),
        ownership
      )
    );

  // A missing key and a `null` tombstone both read as unenrolled: the repair replaces either.
  const candidates = rows.filter(row => readGitLabForgeGrantBinding(row.metadata) === null);
  for (const row of candidates) {
    const owner: AgentConfigOwner | null =
      row.ownerUserId !== null
        ? { type: 'user', id: row.ownerUserId }
        : row.ownerOrganizationId !== null
          ? { type: 'org', id: row.ownerOrganizationId }
          : null;
    if (owner === null) continue;
    if (Date.now() >= context.deadlineAt) break;
    try {
      const outcome = await repairGitLabForgeGrantEnrollment(owner, context.userId, {
        headers: context.headers,
        signal: AbortSignal.timeout(Math.max(1, context.deadlineAt - Date.now())),
      });
      countGitLabOutcome(counts, outcome);
    } catch (error) {
      counts.failed += 1;
      logItemError('gitlab', owner.id, error);
    }
  }
  return { counts, candidates: candidates.length };
}
