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
import { GITLAB_CREDENTIALS_READ_SCOPE } from '@kilocode/worker-utils/gitlab-credential';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import { bitbucketCodeReviewerLifecycleLockKey } from '@/lib/code-reviews/db/code-reviews';
import {
  gitForgeUtsConnection,
  hasForgeGrantMetadataKey,
  migrateGitForgeGrant,
  revokeMigratedGitForgeGrant,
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
  write(platform: GitForgeBackfillPlatform, cursor: GitForgeBackfillCursor | null): Promise<void>;
};

export type GitForgeBackfillRunLock = { release(): Promise<void> };

/**
 * One audit grant a connection never bound and UTS did not confirm ended. `grantId` is null when
 * the mint's outcome was ambiguous (a timeout after UTS may have committed): the deterministic
 * `idempotencyKey` names the same grant server-side, so the retry never mints a second one.
 */
export type GitForgeAbandonedGrantEntry = {
  grantId: string | null;
  idempotencyKey: string;
  userId: string;
  scopes: string[];
  org: string | null;
  platform: GitForgeBackfillPlatform;
};

/**
 * The durable retry queue for orphan grants. The default is a Redis hash, failing open when the
 * cache is unconfigured; a test replaces it.
 */
export type GitForgeAbandonedGrantStore = {
  list(): Promise<GitForgeAbandonedGrantEntry[]>;
  record(entry: GitForgeAbandonedGrantEntry): Promise<void>;
  remove(idempotencyKey: string): Promise<void>;
};

/** The process-wide collaborators a test replaces; production uses the Redis defaults. */
export type GitForgeBackfillDependencies = {
  cursorStore?: GitForgeBackfillCursorStore;
  /** Resolves the tick's lock, or null when another tick still holds it. */
  acquireLock?: () => Promise<GitForgeBackfillRunLock | null>;
  abandonedGrantStore?: GitForgeAbandonedGrantStore;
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
/** The orphan-grant retry queue: one hash field per deterministic migration idempotency key. */
const ABANDONED_GRANTS_KEY = 'git-forge-backfill:abandoned-grants';
/** A pass that spans more than a day restarts from the beginning of the scan. */
const CURSOR_TTL_SECONDS = 86_400;
/** An orphan a week of ticks did not retire is left to the deployment's judgement. */
const ABANDONED_GRANT_TTL_SECONDS = 7 * 86_400;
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

const abandonedGrantEntrySchema = z
  .object({
    grantId: z.uuid().nullable(),
    idempotencyKey: z.string().min(1).max(255),
    userId: z.string().min(1).max(255),
    scopes: z.array(z.string().min(1)).min(1),
    org: z.uuid().nullable(),
    platform: z.enum(['github', 'bitbucket_workspace', 'bitbucket_code_review', 'gitlab']),
  })
  .strict();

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
      return typeof raw === 'string' ? parseCursor(raw) : null;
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
 * The deployment's orphan-grant retry queue: a hash field per deterministic migration key, so a
 * recorded grant is retried until UTS confirms it ended. Every command fails open, because a
 * retirement that cannot be queued must never abort the tick.
 */
const redisAbandonedGrantStore: GitForgeAbandonedGrantStore = {
  async list() {
    try {
      const redis = await getDeferredRedisClient();
      const raw = await redis.hgetall(ABANDONED_GRANTS_KEY);
      if (!raw) return [];
      const entries: GitForgeAbandonedGrantEntry[] = [];
      for (const value of Object.values(raw)) {
        const parsed = abandonedGrantEntrySchema.safeParse(
          typeof value === 'string' ? JSON.parse(value) : value
        );
        if (parsed.success) entries.push(parsed.data);
      }
      return entries;
    } catch {
      // No cache (or an outage): nothing to retry this tick.
      return [];
    }
  },
  async record(entry) {
    try {
      const redis = await getDeferredRedisClient();
      await redis.hset(ABANDONED_GRANTS_KEY, {
        [entry.idempotencyKey]: JSON.stringify(entry),
      });
      await redis.expire(ABANDONED_GRANTS_KEY, ABANDONED_GRANT_TTL_SECONDS);
    } catch {
      // The structured failure line the caller already wrote stays the record.
    }
  },
  async remove(idempotencyKey) {
    try {
      const redis = await getDeferredRedisClient();
      await redis.hdel(ABANDONED_GRANTS_KEY, idempotencyKey);
    } catch {
      // A later tick retries the same key; the retirement is idempotent.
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
 * Checkpoints the platform's pass position at the exact last row this tick attempted. A tick that
 * ran out of its slice keeps the row it never reached for the next tick; one that attempted the
 * whole batch and still got a short page reached the true end of the pass and clears the cursor,
 * so the next tick revisits the rows that deferred.
 */
async function checkpointCursor(input: {
  store: GitForgeBackfillCursorStore;
  platform: GitForgeBackfillPlatform;
  previous: GitForgeBackfillCursor | null;
  attemptedCount: number;
  fetchedCount: number;
  batchSize: number;
  lastAttempted: GitForgeBackfillCursor | null;
}): Promise<void> {
  if (input.attemptedCount === 0) return;
  const next =
    input.attemptedCount === input.fetchedCount && input.fetchedCount < input.batchSize
      ? null
      : input.lastAttempted;
  if (next === null) {
    if (input.previous === null) return;
    await input.store.write(input.platform, null);
    return;
  }
  await input.store.write(input.platform, next);
}

/** The retirement body of an orphan-grant entry: the exact grant, or the key that names it. */
function abandonedGrantRevokeInput(entry: GitForgeAbandonedGrantEntry) {
  return entry.grantId === null
    ? {
        idempotencyKey: entry.idempotencyKey,
        userId: entry.userId,
        scopes: entry.scopes,
        org: entry.org,
      }
    : { grantId: entry.grantId, userId: entry.userId };
}

/** Ends one queued grant, answering whether UTS confirmed it is gone. */
async function revokeAbandonedGrant(entry: GitForgeAbandonedGrantEntry): Promise<boolean> {
  try {
    return (await revokeMigratedGitForgeGrant(abandonedGrantRevokeInput(entry))).kind === 'revoked';
  } catch {
    return false;
  }
}

/**
 * Retires a grant the audited migration minted but the connection never bound (a lost race or a
 * failure before commit). A retirement UTS does not confirm is queued for the next tick, so an
 * orphan never stays live just because this tick's call failed.
 */
async function retireAbandonedMigrationGrant(
  entry: GitForgeAbandonedGrantEntry,
  store: GitForgeAbandonedGrantStore
): Promise<void> {
  if (await revokeAbandonedGrant(entry)) return;
  console.error(
    JSON.stringify({
      event: 'forge_grant_backfill.orphan_revoke_failed',
      platform: entry.platform,
      grantId: entry.grantId,
    })
  );
  await store.record(entry);
}

/**
 * Retries every orphan an earlier tick could not retire. The drain runs before this tick mints
 * anything, so a live orphan is ended even when the connection is no longer selected.
 */
async function drainAbandonedGrants(store: GitForgeAbandonedGrantStore): Promise<void> {
  for (const entry of await store.list()) {
    if (await revokeAbandonedGrant(entry)) await store.remove(entry.idempotencyKey);
  }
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
  /** The provider's own verification time: immutable for a credential, unlike `updated_at`. */
  providerVerifiedAt: string | null;
  createdAt: string | null;
  credentialId: string | null;
  credentialVersion: number | null;
  credentialTable: 'pat' | 'oauth' | null;
};

const NO_ACTIVE_CREDENTIAL: ActiveCredential = {
  authorizedByUserId: null,
  providerVerifiedAt: null,
  createdAt: null,
  credentialId: null,
  credentialVersion: null,
  credentialTable: null,
};

/** The member and time a Bitbucket integration-level credential records, if it still exists. */
async function bitbucketCredential(integrationId: string): Promise<ActiveCredential> {
  const [credential] = await db
    .select({
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
      credentialId: platform_access_token_credentials.id,
      credentialVersion: platform_access_token_credentials.credential_version,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    )
    .limit(1);

  return credential === undefined
    ? NO_ACTIVE_CREDENTIAL
    : { ...credential, credentialTable: 'pat' };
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
        createdAt: platform_oauth_credentials.created_at,
        credentialId: platform_oauth_credentials.id,
        credentialVersion: platform_oauth_credentials.credential_version,
      })
      .from(platform_oauth_credentials)
      .where(
        and(
          eq(platform_oauth_credentials.platform_integration_id, integrationId),
          isNull(platform_oauth_credentials.revoked_at)
        )
      )
      .limit(1);
    if (oauth) return { ...oauth, providerVerifiedAt: null, credentialTable: 'oauth' };
  }
  const [pat] = await db
    .select({
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
      credentialId: platform_access_token_credentials.id,
      credentialVersion: platform_access_token_credentials.credential_version,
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
  return pat === undefined ? NO_ACTIVE_CREDENTIAL : { ...pat, credentialTable: 'pat' };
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
  abandonedGrantStore: GitForgeAbandonedGrantStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: user_github_app_tokens.id,
      createdAt: user_github_app_tokens.created_at,
      credentialVersion: user_github_app_tokens.credential_version,
      kiloUserId: user_github_app_tokens.kilo_user_id,
      connectionGeneration: user_github_app_tokens.connection_generation,
    })
    .from(user_github_app_tokens)
    .where(
      and(
        githubPendingPredicate(),
        afterCursor(user_github_app_tokens.created_at, user_github_app_tokens.id, input.cursor)
      )
    )
    .orderBy(user_github_app_tokens.created_at, user_github_app_tokens.id)
    .limit(input.batchSize);

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.createdAt, id: row.id };
    // Both are immutable: a token refresh or a config patch advances `updated_at`, and the
    // migration's audit must name when the connection's credential was authorized.
    const authorizedAt = new Date(row.createdAt).toISOString();
    const idempotencyKey = `github:${row.id}:v${row.credentialVersion}`;
    let abandonedGrantId: string | null = null;
    try {
      const connection = await gitForgeUtsConnection();
      if (connection === null) {
        counts.failed += 1;
        continue;
      }
      // The exact same key on every tick: a replay reuses the audited grant UTS already wrote,
      // so a deferred row never mints a second one.
      const created = await migrateGitForgeGrant({
        userId: row.kiloUserId,
        scopes: [GITHUB_USER_TOKEN_SCOPE],
        authorizedAt,
        idempotencyKey,
      });
      if (created.kind === 'subject_revoked') {
        counts.deferred += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        // An ambiguous timeout may have committed: the deterministic key retires or reuses it.
        if (created.kind === 'unavailable') {
          await input.abandonedGrantStore.record({
            grantId: null,
            idempotencyKey,
            userId: row.kiloUserId,
            scopes: [GITHUB_USER_TOKEN_SCOPE],
            org: null,
            platform: 'github',
          });
        }
        continue;
      }
      abandonedGrantId = created.grantId;

      const stored = await db.transaction(async tx => {
        let generation = row.connectionGeneration;
        if (generation === null) {
          const [fenced] = await tx
            .update(user_github_app_tokens)
            .set({ connection_generation: randomUUID() })
            .where(
              and(
                eq(user_github_app_tokens.id, row.id),
                isNull(user_github_app_tokens.revoked_at),
                isNull(user_github_app_tokens.connection_generation)
              )
            )
            .returning({ generation: user_github_app_tokens.connection_generation });
          const fencedGeneration = fenced?.generation;
          if (fencedGeneration === undefined || fencedGeneration === null) {
            // Another writer set it first: bind that exact generation, never a stale guess.
            const [current] = await tx
              .select({ generation: user_github_app_tokens.connection_generation })
              .from(user_github_app_tokens)
              .where(
                and(
                  eq(user_github_app_tokens.id, row.id),
                  isNull(user_github_app_tokens.revoked_at),
                  isNotNull(user_github_app_tokens.connection_generation)
                )
              )
              .limit(1);
            const currentGeneration = current?.generation;
            if (currentGeneration === undefined || currentGeneration === null) return false;
            generation = currentGeneration;
          } else {
            generation = fencedGeneration;
          }
        }
        const [current] = await tx
          .select({
            id: user_github_app_tokens.id,
            generation: user_github_app_tokens.connection_generation,
          })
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
        await retireAbandonedMigrationGrant(
          {
            grantId: created.grantId,
            idempotencyKey,
            userId: row.kiloUserId,
            scopes: [GITHUB_USER_TOKEN_SCOPE],
            org: null,
            platform: 'github',
          },
          input.abandonedGrantStore
        );
        abandonedGrantId = null;
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('github', row.id, error);
      if (abandonedGrantId !== null) {
        await retireAbandonedMigrationGrant(
          {
            grantId: abandonedGrantId,
            idempotencyKey,
            userId: row.kiloUserId,
            scopes: [GITHUB_USER_TOKEN_SCOPE],
            org: null,
            platform: 'github',
          },
          input.abandonedGrantStore
        );
        abandonedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'github',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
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
  abandonedGrantStore: GitForgeAbandonedGrantStore;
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
        afterCursor(platform_integrations.created_at, platform_integrations.id, input.cursor)
      )
    )
    .orderBy(platform_integrations.created_at, platform_integrations.id)
    .limit(input.batchSize);

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.createdAt, id: row.id };
    let abandonedGrantId: string | null = null;
    let subjectUserId: string | null = null;
    let idempotencyKey: string | null = null;
    try {
      const organizationId = row.organizationId;
      if (organizationId === null) {
        counts.deferred += 1;
        continue;
      }
      const credential = await bitbucketCredential(row.id);
      // The credential's own verification time and creation time are immutable: the
      // connection's `updated_at` advances on every unrelated write.
      const authorizedAt = new Date(
        credential.providerVerifiedAt ?? credential.createdAt ?? row.createdAt
      ).toISOString();
      const key =
        credential.credentialId === null || credential.credentialVersion === null
          ? `bitbucket-workspace:${row.id}:integration`
          : `bitbucket-workspace:${row.id}:${credential.credentialId}:v${credential.credentialVersion}`;
      idempotencyKey = key;
      subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [credential.authorizedByUserId, row.createdByUserId],
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      const subject = subjectUserId;

      const created = await migrateGitForgeGrant({
        userId: subject,
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: organizationId,
        authorizedAt,
        idempotencyKey: key,
      });
      if (created.kind === 'subject_revoked') {
        counts.deferred += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        if (created.kind === 'unavailable') {
          await input.abandonedGrantStore.record({
            grantId: null,
            idempotencyKey: key,
            userId: subject,
            scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
            org: organizationId,
            platform: 'bitbucket_workspace',
          });
        }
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
        await retireAbandonedMigrationGrant(
          {
            grantId: created.grantId,
            idempotencyKey: key,
            userId: subject,
            scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
            org: organizationId,
            platform: 'bitbucket_workspace',
          },
          input.abandonedGrantStore
        );
        abandonedGrantId = null;
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_workspace', row.id, error);
      if (abandonedGrantId !== null && subjectUserId !== null && idempotencyKey !== null) {
        await retireAbandonedMigrationGrant(
          {
            grantId: abandonedGrantId,
            idempotencyKey,
            userId: subjectUserId,
            scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
            org: row.organizationId,
            platform: 'bitbucket_workspace',
          },
          input.abandonedGrantStore
        );
        abandonedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'bitbucket_workspace',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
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
  abandonedGrantStore: GitForgeAbandonedGrantStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await bitbucketCodeReviewConfigs(input.cursor)
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.configCreatedAt, id: row.configId };
    let abandonedGrantId: string | null = null;
    let subjectUserId: string | null = null;
    const idempotencyKey = `bitbucket-code-review:${row.configId}:${row.integrationId}`;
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
      // The config's creation time is immutable; a settings save or a toggle advances
      // `updated_at`, which must never become the migration's audit time.
      const authorizedAt = new Date(row.configCreatedAt).toISOString();
      const workspaceUuid = row.workspaceUuid;

      const created = await migrateGitForgeGrant({
        userId: subject,
        scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        org: organizationId,
        authorizedAt,
        idempotencyKey,
      });
      if (created.kind === 'subject_revoked') {
        counts.deferred += 1;
        continue;
      }
      if (created.kind !== 'created') {
        counts.failed += 1;
        if (created.kind === 'unavailable') {
          await input.abandonedGrantStore.record({
            grantId: null,
            idempotencyKey,
            userId: subject,
            scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
            org: organizationId,
            platform: 'bitbucket_code_review',
          });
        }
        continue;
      }
      abandonedGrantId = created.grantId;

      // The lifecycle lock is the exact one `disableBitbucketCodeReviewerForIntegration` takes,
      // so a disable serializes with this commit instead of racing it. It is held only here,
      // never across the UTS mint above.
      const stored = await db.transaction(async tx => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${bitbucketCodeReviewerLifecycleLockKey(row.integrationId)}, 0))`
        );
        const [config] = await tx
          .select({ id: agent_configs.id })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.id, row.configId),
              eq(agent_configs.owned_by_organization_id, organizationId),
              eq(agent_configs.agent_type, 'code_review'),
              eq(agent_configs.platform, 'bitbucket'),
              eq(agent_configs.is_enabled, true)
            )
          )
          .for('update');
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
        await retireAbandonedMigrationGrant(
          {
            grantId: created.grantId,
            idempotencyKey,
            userId: subject,
            scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
            org: organizationId,
            platform: 'bitbucket_code_review',
          },
          input.abandonedGrantStore
        );
        abandonedGrantId = null;
      }
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_code_review', row.integrationId, error);
      if (abandonedGrantId !== null && subjectUserId !== null) {
        await retireAbandonedMigrationGrant(
          {
            grantId: abandonedGrantId,
            idempotencyKey,
            userId: subjectUserId,
            scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
            org: row.organizationId,
            platform: 'bitbucket_code_review',
          },
          input.abandonedGrantStore
        );
        abandonedGrantId = null;
      }
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'bitbucket_code_review',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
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
      integrationId: platform_integrations.id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, gitlabJoin())
    .where(
      and(gitlabPendingPredicate(), afterCursor(agent_configs.created_at, agent_configs.id, cursor))
    );
}

/**
 * Enrols the selected projects of every enabled GitLab Code Reviewer through the shared
 * enrolment: the migration mint replaces the browser consent, and the binding (project
 * credential digests included) lands in the integration's metadata exactly as a save writes it.
 * The run's deadline is one abort signal for the whole batch, the enrolment is fenced on the
 * exact connection this tick read, and a concurrent binding always wins: the enrolment refuses
 * over it and the minted grant is retired.
 */
async function runGitLabBackfill(input: {
  batchSize: number;
  deadlineAt: number;
  cursor: GitForgeBackfillCursor | null;
  cursorStore: GitForgeBackfillCursorStore;
  abandonedGrantStore: GitForgeAbandonedGrantStore;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await gitlabConfigs(input.cursor)
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);
  const signal = Number.isFinite(input.deadlineAt)
    ? AbortSignal.timeout(Math.max(1, input.deadlineAt - Date.now()))
    : undefined;

  let lastAttempted: GitForgeBackfillCursor | null = null;
  let attemptedCount = 0;
  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) break;
    attemptedCount += 1;
    lastAttempted = { createdAt: row.configCreatedAt, id: row.configId };
    try {
      const personalUserId = row.ownerUserId;
      const organizationId = row.ownerOrganizationId;
      let owner: { type: 'user'; id: string } | { type: 'org'; id: string };
      let subjectUserId: string;
      const credential = await gitlabActiveCredential(row.integrationId, row.integrationType);
      if (
        credential.credentialTable === null ||
        credential.credentialId === null ||
        credential.credentialVersion === null
      ) {
        // No primary credential to fence on: the enrolment would have nothing to bind under.
        counts.deferred += 1;
        continue;
      }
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
      // The credential's own verification and creation times are immutable; the connection's
      // `updated_at` advances on unrelated writes such as a token refresh.
      const authorizedAt = new Date(
        credential.providerVerifiedAt ?? credential.createdAt ?? row.integrationCreatedAt
      ).toISOString();
      const idempotencyKey = `gitlab:${row.integrationId}:${credential.credentialTable}:${credential.credentialId}:v${credential.credentialVersion}`;
      const expectedConnection = {
        integrationId: row.integrationId,
        credentialTable: credential.credentialTable,
        credentialId: credential.credentialId,
        credentialVersion: credential.credentialVersion,
        allowTombstone: false,
      };
      const entry = (grantId: string | null, scopes: readonly string[], org: string | null) => ({
        grantId,
        idempotencyKey,
        userId: subjectUserId,
        scopes: [...scopes],
        org,
        platform: 'gitlab' as const,
      });

      const outcome = await enrollSelectedGitLabProjects(
        owner,
        subjectUserId,
        undefined,
        undefined,
        async request => {
          const created = await migrateGitForgeGrant({
            userId: subjectUserId,
            scopes: request.scopes,
            authorizedAt,
            idempotencyKey,
            ...(request.org === undefined ? {} : { org: request.org }),
          });
          if (created.kind === 'unavailable') {
            // The ambiguous timeout may have committed: the deterministic key retires or reuses
            // that exact grant on the next tick.
            await input.abandonedGrantStore.record(
              entry(null, request.scopes, request.org ?? null)
            );
          }
          return created;
        },
        {
          expectedConnection,
          signal,
          throwOnEnrollmentFailure: false,
          onAbandonedGrant: async grantId => {
            await retireAbandonedMigrationGrant(
              entry(grantId, [GITLAB_CREDENTIALS_READ_SCOPE], organizationId),
              input.abandonedGrantStore
            );
          },
        }
      );
      // The exact transaction outcome decides the counter: never a guess from the signal.
      if (outcome === 'enrolled') counts.enrolled += 1;
      else if (outcome === 'denied' || outcome === 'unavailable') counts.failed += 1;
      else counts.deferred += 1;
    } catch (error) {
      counts.failed += 1;
      logItemError('gitlab', row.integrationId, error);
    }
  }

  counts.deferred += Math.max(0, rows.length - attemptedCount);
  await checkpointCursor({
    store: input.cursorStore,
    platform: 'gitlab',
    previous: input.cursor,
    attemptedCount,
    fetchedCount: rows.length,
    batchSize: input.batchSize,
    lastAttempted,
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
 * the batch, no item starts after its platform's fair slice of `deadlineAt` ends, and each
 * platform resumes from its own persisted cursor so a permanently un-enrollable row cannot
 * starve the rest.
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
    const abandonedGrantStore = dependencies.abandonedGrantStore ?? redisAbandonedGrantStore;
    const batchSizes = {
      github: options.batchSizes?.github ?? DEFAULT_BATCH_SIZES.github,
      bitbucketWorkspace:
        options.batchSizes?.bitbucketWorkspace ?? DEFAULT_BATCH_SIZES.bitbucketWorkspace,
      bitbucketCodeReview:
        options.batchSizes?.bitbucketCodeReview ?? DEFAULT_BATCH_SIZES.bitbucketCodeReview,
      gitlab: options.batchSizes?.gitlab ?? DEFAULT_BATCH_SIZES.gitlab,
    };

    // Orphans an earlier tick could not retire go first, so this tick never mints behind them.
    await drainAbandonedGrants(abandonedGrantStore);

    // Each platform gets a fair slice of what is left, so GitHub's large batch can never starve
    // Bitbucket or GitLab of the same window.
    let remainingPlatforms = 4;
    const nextPlatformDeadline = (): number => {
      if (!Number.isFinite(deadlineAt)) return Number.POSITIVE_INFINITY;
      const sliceMs = Math.max(
        0,
        Math.floor((deadlineAt - Date.now()) / Math.max(1, remainingPlatforms))
      );
      remainingPlatforms -= 1;
      return Date.now() + sliceMs;
    };

    return {
      github: await runGithubBackfill({
        batchSize: batchSizes.github,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('github'),
        cursorStore,
        abandonedGrantStore,
      }),
      bitbucketWorkspace: await runBitbucketWorkspaceBackfill({
        batchSize: batchSizes.bitbucketWorkspace,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('bitbucket_workspace'),
        cursorStore,
        abandonedGrantStore,
      }),
      bitbucketCodeReview: await runBitbucketCodeReviewBackfill({
        batchSize: batchSizes.bitbucketCodeReview,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('bitbucket_code_review'),
        cursorStore,
        abandonedGrantStore,
      }),
      gitlab: await runGitLabBackfill({
        batchSize: batchSizes.gitlab,
        deadlineAt: nextPlatformDeadline(),
        cursor: await cursorStore.read('gitlab'),
        cursorStore,
        abandonedGrantStore,
      }),
    };
  } finally {
    await lock.release();
  }
}
