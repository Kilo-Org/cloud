import 'server-only';

import { randomUUID } from 'node:crypto';
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  agent_configs,
  bitbucket_code_review_grants,
  kilocode_users,
  organization_memberships,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import {
  gitForgeUtsConnection,
  hasForgeGrantMetadataKey,
  migrateGitForgeGrant,
  revokeMigratedGitForgeGrant,
  type GitForgeGrantCreation,
} from '@/lib/integrations/platforms/git-forge-grants';
import { GITHUB_USER_TOKEN_SCOPE } from '@/lib/integrations/platforms/github/forge-grant';
import { BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE } from '@/lib/provider-review/bitbucket-authorization';

/** The four forge connections the cutover enrols, one counter set each. */
export type GitForgeBackfillPlatform =
  | 'github'
  | 'bitbucket_workspace'
  | 'bitbucket_code_review'
  | 'gitlab';

export type GitForgeBackfillCounts = {
  /** The audited migration minted a grant and the connection bound it. */
  enrolled: number;
  /** Nothing could be started this run: no eligible consent subject, a pending membership, a
   * connection another writer changed, or the run's deadline. The next tick retries. */
  deferred: number;
  /** The mint refused the row finally, or the item threw. One failure never aborts the batch. */
  failed: number;
  /** Connections still needing a grant after this run, as the selection predicate counts them. */
  remaining: number;
};

export type GitForgeGrantsBackfillSummary = {
  github: GitForgeBackfillCounts;
  bitbucketWorkspace: GitForgeBackfillCounts;
  bitbucketCodeReview: GitForgeBackfillCounts;
  gitlab: GitForgeBackfillCounts;
  /** Another tick holds the run lock, so this one did no work. */
  locked?: true;
};

export type GitForgeGrantsBackfillBatchSizes = {
  github?: number;
  bitbucketWorkspace?: number;
  bitbucketCodeReview?: number;
  gitlab?: number;
};

/** One platform's position in its deterministic `(created_at, id)` scan. */
export type GitForgeBackfillCursor = { createdAt: string; id: string };

/**
 * Where a platform's pass position lives between ticks. The default is Redis; a deployment with
 * no cache falls back to reading from the start of each pass, which is still correct — only the
 * permanent-row starvation the cursor prevents would return.
 */
export type GitForgeBackfillCursorStore = {
  read(platform: GitForgeBackfillPlatform): Promise<GitForgeBackfillCursor | null>;
  write(
    platform: GitForgeBackfillPlatform,
    cursor: GitForgeBackfillCursor | null
  ): Promise<void>;
};

export type GitForgeBackfillRunLock = { release(): Promise<void> };

/** The process-wide collaborators a test replaces; production uses the Redis defaults. */
export type GitForgeBackfillDependencies = {
  cursorStore?: GitForgeBackfillCursorStore;
  /** Resolves the tick's lock, or null when another tick still holds it. */
  acquireLock?: () => Promise<GitForgeBackfillRunLock | null>;
};

const DEFAULT_BATCH_SIZES = {
  github: 100,
  bitbucketWorkspace: 20,
  bitbucketCodeReview: 20,
  gitlab: 10,
} as const;

/** Leaves the rest of the route's `maxDuration` for the batch already in flight and the answer. */
const DEFAULT_WORK_BUDGET_MS = 180_000;

const CURSOR_KEY_PREFIX = 'git-forge-backfill:cursor:';
const RUN_LOCK_KEY = 'git-forge-backfill:lock';
/** A pass that spans more than a day restarts from the beginning of the scan. */
const CURSOR_TTL_SECONDS = 86_400;
/** Matches the cron route's `maxDuration`: an overlapping tick is refused for its whole window. */
const RUN_LOCK_TTL_SECONDS = 300;

// Deletes the lock only while this tick still owns it.
const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** The one metadata key each Bitbucket binding writes; a present key means the row enrolled. */
const BITBUCKET_WORKSPACE_GRANT_ID_KEY = 'workflowGrantId';
const BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY = 'workflowGrantSubjectId';

/** The roles whose member may consent to an organization's Code Reviewer scopes. */
const CODE_REVIEWER_SUBJECT_ROLES: readonly OrganizationRole[] = [
  'owner',
  'admin',
  'billing_manager',
];

const zeroCounts = (): GitForgeBackfillCounts => ({
  enrolled: 0,
  deferred: 0,
  failed: 0,
  remaining: 0,
});

const zeroSummary = (): GitForgeGrantsBackfillSummary => ({
  github: zeroCounts(),
  bitbucketWorkspace: zeroCounts(),
  bitbucketCodeReview: zeroCounts(),
  gitlab: zeroCounts(),
});

/**
 * One customer's failure is one row: the structured line names the platform and the row's own
 * internal id, never an account, login, token or email.
 */
function logItemError(
  platform: GitForgeBackfillPlatform,
  resourceId: string,
  error: unknown
): void {
  console.error(
    JSON.stringify({
      event: 'git_forge_backfill.error',
      platform,
      resourceId,
      errorName: error instanceof Error ? error.name : 'unknown',
    })
  );
}

const storedCursorSchema = z.object({ createdAt: z.string(), id: z.uuid() });

function parseCursor(raw: string): GitForgeBackfillCursor | null {
  try {
    const parsed = storedCursorSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || !Number.isFinite(Date.parse(parsed.data.createdAt))) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/** Reads and writes each platform's pass position in the deferred cache, failing open. */
const redisCursorStore: GitForgeBackfillCursorStore = {
  async read(platform) {
    try {
      const redis = await getDeferredRedisClient();
      const raw = await redis.get(`${CURSOR_KEY_PREFIX}${platform}`);
      return raw === null ? null : parseCursor(raw);
    } catch {
      // No cache (or an outage): each pass starts at the beginning.
      return null;
    }
  },
  async write(platform, cursor) {
    try {
      const redis = await getDeferredRedisClient();
      const key = `${CURSOR_KEY_PREFIX}${platform}`;
      if (cursor === null) await redis.del(key);
      else await redis.set(key, JSON.stringify(cursor), { ex: CURSOR_TTL_SECONDS });
    } catch {
      // A cursor is an optimization, never the only record of progress.
    }
  },
};

/**
 * The deployment's run lock: one tick at a time, so two overlapping invocations never both mint
 * for the same connection. Redis being unavailable runs the tick unlocked (tests and a
 * single-instance deployment rely on that); the ledger writes stay safe under overlap.
 */
async function acquireRedisRunLock(): Promise<GitForgeBackfillRunLock | null> {
  let redis: RedisClient;
  try {
    redis = await getDeferredRedisClient();
  } catch {
    return { release: async () => {} };
  }
  const token = randomUUID();
  try {
    const acquired = await redis.set(RUN_LOCK_KEY, token, {
      nx: true,
      ex: RUN_LOCK_TTL_SECONDS,
    });
    if (acquired === null) return null;
  } catch {
    return { release: async () => {} };
  }
  return {
    async release() {
      try {
        await redis.eval(RELEASE_LOCK_SCRIPT, [RUN_LOCK_KEY], [token]);
      } catch {
        // The TTL releases it.
      }
    },
  };
}

/** The plan names each row by `(created_at, id)`, so a cursor never skips or repeats one. */
function afterCursor(
  createdAt: AnyPgColumn,
  id: AnyPgColumn,
  cursor: GitForgeBackfillCursor | null
): SQL | undefined {
  if (cursor === null) return undefined;
  return sql`(${createdAt}, ${id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`;
}

/**
 * Moves the platform's cursor past every fetched row, including rows that deferred or failed, so a
 * permanently un-enrollable row never starves the rows behind it. A batch shorter than the limit
 * is the end of the pass: the cursor clears, and the next tick revisits the deferred rows.
 */
async function advanceCursor(input: {
  store: GitForgeBackfillCursorStore;
  platform: GitForgeBackfillPlatform;
  rows: readonly { createdAt: string; id: string }[];
  batchSize: number;
  previous: GitForgeBackfillCursor | null;
}): Promise<void> {
  const last = input.rows.at(-1);
  const next =
    input.rows.length < input.batchSize || last === undefined
      ? null
      : { createdAt: last.createdAt, id: last.id };
  if (next === null && input.previous === null) return;
  await input.store.write(input.platform, next);
}

/**
 * Retires a grant the audited migration minted but the connection never bound (a lost race or a
 * failure before commit). A retirement that UTS does not confirm is one structured line; it never
 * aborts the batch.
 */
async function retireAbandonedMigrationGrant(input: {
  platform: GitForgeBackfillPlatform;
  grantId: string;
  userId: string;
}): Promise<void> {
  let revoked = false;
  try {
    revoked =
      (await revokeMigratedGitForgeGrant({ grantId: input.grantId, userId: input.userId })).kind ===
      'revoked';
  } catch {
    revoked = false;
  }
  if (revoked) return;
  console.error(
    JSON.stringify({
      event: 'forge_grant_backfill.orphan_revoke_failed',
      platform: input.platform,
      grantId: input.grantId,
    })
  );
}

/**
 * One active, non-bot member of `organizationId` from the candidate identities, in preference
 * order. A candidate who left the organization, is a bot, or is blocked holds no consent to give.
 * A caller that names `allowedRoles` admits only a member whose role can consent to that scope.
 */
async function resolveOrganizationSubject(input: {
  organizationId: string;
  candidates: readonly (string | null)[];
  allowedRoles?: readonly OrganizationRole[];
}): Promise<string | null> {
  const wanted = [...new Set(input.candidates.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return null;
  const members = await db
    .select({ id: organization_memberships.kilo_user_id, role: organization_memberships.role })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, input.organizationId),
        inArray(organization_memberships.kilo_user_id, wanted),
        input.allowedRoles === undefined
          ? undefined
          : inArray(organization_memberships.role, [...input.allowedRoles]),
        eq(kilocode_users.is_bot, false),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    );
  const allowed = new Set(members.map(member => member.id));
  return wanted.find(id => allowed.has(id)) ?? null;
}

type ActiveCredential = {
  authorizedByUserId: string | null;
  updatedAt: string | null;
  createdAt: string | null;
};

const NO_ACTIVE_CREDENTIAL: ActiveCredential = {
  authorizedByUserId: null,
  updatedAt: null,
  createdAt: null,
};

/** The member and time a Bitbucket integration-level credential records, if it still exists. */
async function bitbucketCredential(integrationId: string): Promise<ActiveCredential> {
  const [credential] = await db
    .select({
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      updatedAt: platform_access_token_credentials.updated_at,
      createdAt: platform_access_token_credentials.created_at,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    )
    .limit(1);
  return credential ?? NO_ACTIVE_CREDENTIAL;
}

/**
 * The member and time of the GitLab credential the connection actually uses. A PAT connection
 * authenticates with its primary `personal_access_token` row; an OAuth connection with its
 * `platform_oauth_credentials` row, with the PAT row as the fallback for a replaced credential.
 * The integration's `created_by_user_id` keeps the first connector's audit identity, so it is
 * only a last resort for the consent subject.
 */
async function gitlabActiveCredential(
  integrationId: string,
  integrationType: string
): Promise<ActiveCredential> {
  if (integrationType !== 'pat') {
    const [oauth] = await db
      .select({
        authorizedByUserId: platform_oauth_credentials.authorized_by_user_id,
        updatedAt: platform_oauth_credentials.updated_at,
        createdAt: platform_oauth_credentials.created_at,
      })
      .from(platform_oauth_credentials)
      .where(
        and(
          eq(platform_oauth_credentials.platform_integration_id, integrationId),
          isNull(platform_oauth_credentials.revoked_at)
        )
      )
      .limit(1);
    if (oauth) return oauth;
  }
  const [pat] = await db
    .select({
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      updatedAt: platform_access_token_credentials.updated_at,
      createdAt: platform_access_token_credentials.created_at,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token')
      )
    )
    .limit(1);
  return pat ?? NO_ACTIVE_CREDENTIAL;
}

/** A row needs a GitHub grant when it is the live standard identity and no grant is bound. */
function githubPendingPredicate(): SQL | undefined {
  return and(
    eq(user_github_app_tokens.github_app_type, 'standard'),
    isNull(user_github_app_tokens.revoked_at),
    or(
      isNull(user_github_app_tokens.connection_generation),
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
}

/**
 * Gives every live personal GitHub connection the grant a fresh connect gets. A row that never
 * carried a connection generation gets one under a fence, so the grant binds an identity the
 * connection cannot silently replace without retiring it.
 */
async function runGithubBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: user_github_app_tokens.id,
      createdAt: user_github_app_tokens.created_at,
      updatedAt: user_github_app_tokens.updated_at,
      kiloUserId: user_github_app_tokens.kilo_user_id,
      connectionGeneration: user_github_app_tokens.connection_generation,
    })
    .from(user_github_app_tokens)
    .where(
      and(
        githubPendingPredicate(),
        afterCursor(
          user_github_app_tokens.created_at,
          user_github_app_tokens.id,
          input.cursor
        )
      )
    )
    .orderBy(user_github_app_tokens.created_at, user_github_app_tokens.id)
    .limit(input.batchSize);

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
    let abandonedGrantId: string | null = null;
    try {
      const connection = await gitForgeUtsConnection();
      if (connection === null) {
        counts.failed += 1;
        continue;
      }
      let generation: string;
      const existingGeneration = row.connectionGeneration;
      if (existingGeneration === null) {
        generation = randomUUID();
        const [fenced] = await db
          .update(user_github_app_tokens)
          .set({ connection_generation: generation })
          .where(
            and(
              eq(user_github_app_tokens.id, row.id),
              isNull(user_github_app_tokens.revoked_at),
              isNull(user_github_app_tokens.connection_generation)
            )
          )
          .returning({ id: user_github_app_tokens.id });
        if (!fenced) {
          counts.deferred += 1;
          continue;
        }
      } else {
        generation = existingGeneration;
      }

      const created = await migrateGitForgeGrant({
        userId: row.kiloUserId,
        scopes: [GITHUB_USER_TOKEN_SCOPE],
        authorizedAt: new Date(row.updatedAt ?? row.createdAt).toISOString(),
      });
      if (created.kind === 'subject_revoked') {
        counts.deferred += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }
      abandonedGrantId = created.grantId;

      const stored = await db.transaction(async tx => {
        const [current] = await tx
          .select({ id: user_github_app_tokens.id })
          .from(user_github_app_tokens)
          .where(
            and(
              eq(user_github_app_tokens.id, row.id),
              eq(user_github_app_tokens.github_app_type, 'standard'),
              eq(user_github_app_tokens.connection_generation, generation),
              isNull(user_github_app_tokens.revoked_at)
            )
          )
          .for('update');
        if (!current) return false;
        const [bound] = await tx
          .select({ grantId: user_github_forge_grants.grant_id })
          .from(user_github_forge_grants)
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, row.id),
              eq(user_github_forge_grants.connection_generation, generation)
            )
          )
          .limit(1);
        if (bound) return false;
        await tx
          .insert(user_github_forge_grants)
          .values({
            grant_id: created.grantId,
            authorization_id: row.id,
            connection_generation: generation,
            environment: connection.environment,
          })
          .onConflictDoNothing();
        return true;
      });
      if (stored) {
        counts.enrolled += 1;
        abandonedGrantId = null;
      } else {
        counts.deferred += 1;
        await retireAbandonedMigrationGrant({
          platform: 'github',
          grantId: created.grantId,
          userId: row.kiloUserId,
        });
        abandonedGrantId = null;
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('github', row.id, error);
      if (abandonedGrantId !== null) {
        await retireAbandonedMigrationGrant({
          platform: 'github',
          grantId: abandonedGrantId,
          userId: row.kiloUserId,
        });
        abandonedGrantId = null;
      }
    }
  }

  await advanceCursor({
    store: input.cursorStore,
    platform: 'github',
    rows,
    batchSize: input.batchSize,
    previous: input.cursor,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(user_github_app_tokens)
    .where(githubPendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

function bitbucketWorkspacePendingPredicate(): SQL | undefined {
  return and(
    eq(platform_integrations.platform, 'bitbucket'),
    eq(platform_integrations.integration_type, 'workspace_access_token'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at),
    isNotNull(platform_integrations.owned_by_organization_id),
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_ID_KEY})`,
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY})`
  );
}

/**
 * Gives every organization's pre-existing Bitbucket workspace connection the workspace grant. The
 * consent subject is an active member of the owning organization, and the binding is written only
 * while the row is still the unenrolled live connection the mint was made for.
 */
async function runBitbucketWorkspaceBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: platform_integrations.id,
      createdAt: platform_integrations.created_at,
      organizationId: platform_integrations.owned_by_organization_id,
      createdByUserId: platform_integrations.created_by_user_id,
    })
    .from(platform_integrations)
    .where(
      and(
        bitbucketWorkspacePendingPredicate(),
        afterCursor(
          platform_integrations.created_at,
          platform_integrations.id,
          input.cursor
        )
      )
    )
    .orderBy(platform_integrations.created_at, platform_integrations.id)
    .limit(input.batchSize);

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
    let abandonedGrantId: string | null = null;
    let subjectUserId: string | null = null;
    try {
      const organizationId = row.organizationId;
      if (organizationId === null) {
        counts.deferred += 1;
        continue;
      }
      const credential = await bitbucketCredential(row.id);
      subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [credential.authorizedByUserId, row.createdByUserId],
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      const subject = subjectUserId;
      const authorizedAt = new Date(
        credential.updatedAt ?? credential.createdAt ?? row.createdAt
      ).toISOString();

      const created = await migrateGitForgeGrant({
        userId: subject,
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: organizationId,
        authorizedAt,
      });
      if (created.kind === 'subject_revoked') {
        counts.deferred += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }
      abandonedGrantId = created.grantId;

      const stored = await db.transaction(async tx => {
        const [current] = await tx
          .select({
            metadata: platform_integrations.metadata,
            integrationStatus: platform_integrations.integration_status,
          })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, row.id))
          .for('update');
        if (!current || current.integrationStatus !== 'active') return false;
        if (
          hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_GRANT_ID_KEY) ||
          hasForgeGrantMetadataKey(current.metadata, BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY)
        ) {
          return false;
        }
        const binding = JSON.stringify({
          [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: created.grantId,
          [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: subject,
        });
        await tx
          .update(platform_integrations)
          .set({
            metadata: sql`COALESCE(${platform_integrations.metadata}, '{}'::jsonb) || ${binding}::jsonb`,
            updated_at: sql`now()`,
          })
          .where(eq(platform_integrations.id, row.id));
        return true;
      });
      if (stored) {
        counts.enrolled += 1;
        abandonedGrantId = null;
      } else {
        counts.deferred += 1;
        await retireAbandonedMigrationGrant({
          platform: 'bitbucket_workspace',
          grantId: created.grantId,
          userId: subject,
        });
        abandonedGrantId = null;
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_workspace', row.id, error);
      if (abandonedGrantId !== null && subjectUserId !== null) {
        await retireAbandonedMigrationGrant({
          platform: 'bitbucket_workspace',
          grantId: abandonedGrantId,
          userId: subjectUserId,
        });
        abandonedGrantId = null;
      }
    }
  }

  await advanceCursor({
    store: input.cursorStore,
    platform: 'bitbucket_workspace',
    rows,
    batchSize: input.batchSize,
    previous: input.cursor,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(platform_integrations)
    .where(bitbucketWorkspacePendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

/** The join that pairs a Bitbucket Code Reviewer config with its organization's live workspace. */
function bitbucketCodeReviewJoin(): SQL | undefined {
  return and(
    eq(platform_integrations.owned_by_organization_id, agent_configs.owned_by_organization_id),
    eq(platform_integrations.platform, 'bitbucket'),
    eq(platform_integrations.integration_type, 'workspace_access_token'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at)
  );
}

/** A Bitbucket Code Reviewer config whose workspace integration holds no grant row. */
function bitbucketCodeReviewPendingPredicate(): SQL | undefined {
  return and(
    eq(agent_configs.platform, 'bitbucket'),
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.is_enabled, true),
    notExists(
      db
        .select({ id: bitbucket_code_review_grants.id })
        .from(bitbucket_code_review_grants)
        .where(eq(bitbucket_code_review_grants.platform_integration_id, platform_integrations.id))
    )
  );
}

/** Enabled Bitbucket Code Reviewer configs whose workspace integration holds no grant row. */
function bitbucketCodeReviewConfigs(cursor: GitForgeBackfillCursor | null = null) {
  return db
    .select({
      configId: agent_configs.id,
      configCreatedAt: agent_configs.created_at,
      configUpdatedAt: agent_configs.updated_at,
      configCreatedBy: agent_configs.created_by,
      organizationId: agent_configs.owned_by_organization_id,
      integrationId: platform_integrations.id,
      integrationCreatedByUserId: platform_integrations.created_by_user_id,
      workspaceUuid: platform_integrations.platform_account_id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, bitbucketCodeReviewJoin())
    .where(
      and(
        bitbucketCodeReviewPendingPredicate(),
        afterCursor(agent_configs.created_at, agent_configs.id, cursor)
      )
    );
}

/**
 * Gives every enabled Bitbucket Code Reviewer its organization-scoped grant for the live
 * workspace connection, bound to the same integration and workspace the runtime checks. The
 * commit rechecks the exact lifecycle state under the config's advisory lock, so a config
 * disabled or a workspace replaced while the mint was in flight never receives a row. A manager
 * role is required: the Code Reviewer scopes act for the organization, not for a plain member.
 */
async function runBitbucketCodeReviewBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await bitbucketCodeReviewConfigs(input.cursor)
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
    let abandonedGrantId: string | null = null;
    let subjectUserId: string | null = null;
    try {
      const organizationId = row.organizationId;
      if (organizationId === null || row.workspaceUuid === null) {
        counts.deferred += 1;
        continue;
      }
      const credential = await bitbucketCredential(row.integrationId);
      subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [
          row.configCreatedBy,
          credential.authorizedByUserId,
          row.integrationCreatedByUserId,
        ],
        allowedRoles: CODE_REVIEWER_SUBJECT_ROLES,
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      const subject = subjectUserId;
      const authorizedAt = new Date(
        row.configUpdatedAt ?? row.configCreatedAt
      ).toISOString();
      const workspaceUuid = row.workspaceUuid;

      const created = await migrateGitForgeGrant({
        userId: subject,
        scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        org: organizationId,
        authorizedAt,
      });
      if (created.kind === 'subject_revoked') {
        counts.deferred += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }
      abandonedGrantId = created.grantId;

      // The advisory lock serializes this commit with config saves and workspace reconnects; it
      // is held only here, never across the UTS mint above.
      const stored = await db.transaction(async tx => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-config:org:${organizationId}:bitbucket:code_review`}, 0))`
        );
        const [config] = await tx
          .select({ id: agent_configs.id })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.id, row.configId),
              eq(agent_configs.is_enabled, true),
              eq(agent_configs.platform, 'bitbucket'),
              eq(agent_configs.owned_by_organization_id, organizationId)
            )
          )
          .limit(1);
        if (!config) return false;
        const [integration] = await tx
          .select({ workspaceUuid: platform_integrations.platform_account_id })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, row.integrationId),
              eq(platform_integrations.integration_status, 'active'),
              isNull(platform_integrations.auth_invalid_at)
            )
          )
          .for('update');
        if (integration?.workspaceUuid !== workspaceUuid) return false;
        // Neither a live nor a revoked row may exist: the revoked tombstone still names a grant
        // the runtime has retired, so this connection must not be bound again.
        const [existing] = await tx
          .select({ id: bitbucket_code_review_grants.id })
          .from(bitbucket_code_review_grants)
          .where(eq(bitbucket_code_review_grants.platform_integration_id, row.integrationId))
          .limit(1);
        if (existing) return false;
        await tx.insert(bitbucket_code_review_grants).values({
          grant_id: created.grantId,
          organization_id: organizationId,
          platform_integration_id: row.integrationId,
          workspace_uuid: workspaceUuid,
          kilo_user_id: subject,
        });
        return true;
      });
      if (stored) {
        counts.enrolled += 1;
        abandonedGrantId = null;
      } else {
        counts.deferred += 1;
        await retireAbandonedMigrationGrant({
          platform: 'bitbucket_code_review',
          grantId: created.grantId,
          userId: subject,
        });
        abandonedGrantId = null;
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_code_review', row.integrationId, error);
      if (abandonedGrantId !== null && subjectUserId !== null) {
        await retireAbandonedMigrationGrant({
          platform: 'bitbucket_code_review',
          grantId: abandonedGrantId,
          userId: subjectUserId,
        });
        abandonedGrantId = null;
      }
    }
  }

  await advanceCursor({
    store: input.cursorStore,
    platform: 'bitbucket_code_review',
    rows: rows.map(row => ({ createdAt: row.configCreatedAt, id: row.configId })),
    batchSize: input.batchSize,
    previous: input.cursor,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(agent_configs)
    .innerJoin(platform_integrations, bitbucketCodeReviewJoin())
    .where(bitbucketCodeReviewPendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

/** The join that pairs a GitLab Code Reviewer config with its owner's live integration. */
function gitlabJoin(): SQL | undefined {
  return and(
    or(
      and(
        isNotNull(agent_configs.owned_by_user_id),
        eq(platform_integrations.owned_by_user_id, agent_configs.owned_by_user_id)
      ),
      and(
        isNotNull(agent_configs.owned_by_organization_id),
        eq(platform_integrations.owned_by_organization_id, agent_configs.owned_by_organization_id)
      )
    ),
    eq(platform_integrations.platform, 'gitlab'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at),
    isNotNull(platform_integrations.platform_account_id)
  );
}

/** A GitLab Code Reviewer config whose live integration carries no readable binding. */
function gitlabPendingPredicate(): SQL | undefined {
  return and(
    eq(agent_configs.platform, 'gitlab'),
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.is_enabled, true),
    sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? 'uts_forge_grant')`
  );
}

/** Enabled GitLab Code Reviewer configs whose live integration carries no readable binding. */
function gitlabConfigs(cursor: GitForgeBackfillCursor | null = null) {
  return db
    .select({
      configId: agent_configs.id,
      configCreatedAt: agent_configs.created_at,
      ownerUserId: agent_configs.owned_by_user_id,
      ownerOrganizationId: agent_configs.owned_by_organization_id,
      integrationType: platform_integrations.integration_type,
      integrationCreatedByUserId: platform_integrations.created_by_user_id,
      integrationCreatedAt: platform_integrations.created_at,
      integrationUpdatedAt: platform_integrations.updated_at,
      integrationId: platform_integrations.id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, gitlabJoin())
    .where(
      and(
        gitlabPendingPredicate(),
        afterCursor(agent_configs.created_at, agent_configs.id, cursor)
      )
    );
}

/**
 * Enrols the selected projects of every enabled GitLab Code Reviewer through the shared
 * enrolment: the migration mint replaces the browser consent, and the binding (project
 * credential digests included) lands in the integration's metadata exactly as a save writes it.
 * The run's deadline is one abort signal for the whole batch, and a concurrent binding always
 * wins: the enrolment refuses over it and the minted grant is retired.
 */
async function runGitLabBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await gitlabConfigs(input.cursor)
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);
  const signal = Number.isFinite(input.deadlineAt)
    ? AbortSignal.timeout(Math.max(1, input.deadlineAt - Date.now()))
    : undefined;

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
    try {
      const personalUserId = row.ownerUserId;
      const organizationId = row.ownerOrganizationId;
      let owner: { type: 'user'; id: string } | { type: 'org'; id: string };
      let subjectUserId: string;
      const credential = await gitlabActiveCredential(row.integrationId, row.integrationType);
      if (personalUserId !== null) {
        owner = { type: 'user', id: personalUserId };
        subjectUserId = personalUserId;
      } else if (organizationId !== null) {
        owner = { type: 'org', id: organizationId };
        const member = await resolveOrganizationSubject({
          organizationId,
          candidates: [credential.authorizedByUserId, row.integrationCreatedByUserId],
        });
        if (member === null) {
          counts.deferred += 1;
          continue;
        }
        subjectUserId = member;
      } else {
        counts.deferred += 1;
        continue;
      }
      const authorizedAt = new Date(
        credential.updatedAt ??
          credential.createdAt ??
          row.integrationUpdatedAt ??
          row.integrationCreatedAt
      ).toISOString();

      // Enrolment reports only through its return value when the config has nothing to bind, so
      // the mint callback records whether this run actually enrolled the connection.
      let minted = false;
      let mintOutcome: GitForgeGrantCreation | null = null;
      await enrollSelectedGitLabProjects(
        owner,
        subjectUserId,
        undefined,
        undefined,
        async request => {
          const created = await migrateGitForgeGrant({
            userId: subjectUserId,
            scopes: request.scopes,
            authorizedAt,
            ...(request.org === undefined ? {} : { org: request.org }),
          });
          mintOutcome = created;
          minted = created.kind === 'created';
          return created;
        },
        {
          requireUnenrolled: true,
          signal,
          onAbandonedGrant: grantId =>
            retireAbandonedMigrationGrant({
              platform: 'gitlab',
              grantId,
              userId: subjectUserId,
            }),
        }
      );
      if (signal?.aborted || mintOutcome?.kind === 'subject_revoked') counts.deferred += 1;
      else if (minted) counts.enrolled += 1;
      else counts.deferred += 1;
    } catch (error) {
      counts.failed += 1;
      logItemError('gitlab', row.integrationId, error);
    }
  }

  await advanceCursor({
    store: input.cursorStore,
    platform: 'gitlab',
    rows: rows.map(row => ({ createdAt: row.configCreatedAt, id: row.configId })),
    batchSize: input.batchSize,
    previous: input.cursor,
  });

  const [pending] = await db
    .select({ value: count() })
    .from(agent_configs)
    .innerJoin(platform_integrations, gitlabJoin())
    .where(gitlabPendingPredicate());
  counts.remaining = pending?.value ?? 0;
  return counts;
}

/**
 * One checkpointed pass of the `git-forge` cutover: every forge connection that predates the
 * grant gains the same grant a fresh connect gets, through the audited server-side migration
 * mint. Each item is isolated, so one customer's refusal or a transient UTS failure never stops
 * the batch, no item starts after `deadlineAt`, and each platform resumes from its own persisted
 * cursor so a permanently un-enrollable row cannot starve the rest.
 */
export async function runGitForgeGrantsBackfill(
  options: {
    deadlineAt?: number;
    batchSizes?: GitForgeGrantsBackfillBatchSizes;
    dependencies?: GitForgeBackfillDependencies;
  } = {}
): Promise<GitForgeGrantsBackfillSummary> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_WORK_BUDGET_MS;
  const dependencies = options.dependencies ?? {};
  const lock = await (dependencies.acquireLock ?? acquireRedisRunLock)();
  if (lock === null) return { ...zeroSummary(), locked: true };

  try {
    const cursorStore = dependencies.cursorStore ?? redisCursorStore;
    const batchSizes = {
      github: options.batchSizes?.github ?? DEFAULT_BATCH_SIZES.github,
      bitbucketWorkspace:
        options.batchSizes?.bitbucketWorkspace ?? DEFAULT_BATCH_SIZES.bitbucketWorkspace,
      bitbucketCodeReview:
        options.batchSizes?.bitbucketCodeReview ?? DEFAULT_BATCH_SIZES.bitbucketCodeReview,
      gitlab: options.batchSizes?.gitlab ?? DEFAULT_BATCH_SIZES.gitlab,
    };

    return {
      github: await runGithubBackfill({
        batchSize: batchSizes.github,
        deadlineAt,
        cursor: await cursorStore.read('github'),
        cursorStore,
      }),
      bitbucketWorkspace: await runBitbucketWorkspaceBackfill({
        batchSize: batchSizes.bitbucketWorkspace,
        deadlineAt,
        cursor: await cursorStore.read('bitbucket_workspace'),
        cursorStore,
      }),
      bitbucketCodeReview: await runBitbucketCodeReviewBackfill({
        batchSize: batchSizes.bitbucketCodeReview,
        deadlineAt,
        cursor: await cursorStore.read('bitbucket_code_review'),
        cursorStore,
      }),
      gitlab: await runGitLabBackfill({
        batchSize: batchSizes.gitlab,
        deadlineAt,
        cursor: await cursorStore.read('gitlab'),
        cursorStore,
      }),
    };
  } finally {
    await lock.release();
  }
}
