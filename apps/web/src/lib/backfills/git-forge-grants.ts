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
import { db } from '@kilocode/web-shared/lib/drizzle';
import { reconcileWebOrganizationMemberships } from '@kilocode/web-shared/lib/uts-bff/web-membership-reconciliation';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import {
  gitForgeUtsConnection,
  hasForgeGrantMetadataKey,
  migrateGitForgeGrant,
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
};

export type GitForgeGrantsBackfillBatchSizes = {
  github?: number;
  bitbucketWorkspace?: number;
  bitbucketCodeReview?: number;
  gitlab?: number;
};

const DEFAULT_BATCH_SIZES = {
  github: 100,
  bitbucketWorkspace: 20,
  bitbucketCodeReview: 20,
  gitlab: 10,
} as const;

/** Leaves the rest of the route's `maxDuration` for the batch already in flight and the answer. */
const DEFAULT_WORK_BUDGET_MS = 180_000;

/** The one metadata key each Bitbucket binding writes; a present key means the row enrolled. */
const BITBUCKET_WORKSPACE_GRANT_ID_KEY = 'workflowGrantId';
const BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY = 'workflowGrantSubjectId';

const zeroCounts = (): GitForgeBackfillCounts => ({
  enrolled: 0,
  deferred: 0,
  failed: 0,
  remaining: 0,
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

/**
 * One active, non-bot member of `organizationId` from the candidate identities, in preference
 * order. A candidate who left the organization, is a bot, or is blocked holds no consent to give.
 */
async function resolveOrganizationSubject(input: {
  organizationId: string;
  candidates: readonly (string | null)[];
}): Promise<string | null> {
  const wanted = [...new Set(input.candidates.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return null;
  const members = await db
    .select({ id: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, input.organizationId),
        inArray(organization_memberships.kilo_user_id, wanted),
        eq(kilocode_users.is_bot, false),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    );
  const allowed = new Set(members.map(member => member.id));
  return wanted.find(id => allowed.has(id)) ?? null;
}

/** The member who recorded the integration-level credential's consent, if the credential is still
 * the connection's. The row is read separately because the integration's `created_by_user_id`
 * keeps the first connector's audit identity after a replacement.
 */
async function bitbucketCredentialSubject(integrationId: string): Promise<string | null> {
  const [credential] = await db
    .select({ authorizedByUserId: platform_access_token_credentials.authorized_by_user_id })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    )
    .limit(1);
  return credential?.authorizedByUserId ?? null;
}

/** The member who authorized a GitLab OAuth connection, or null when the row carries none. */
async function gitlabCredentialSubject(integrationId: string): Promise<string | null> {
  const [credential] = await db
    .select({ authorizedByUserId: platform_oauth_credentials.authorized_by_user_id })
    .from(platform_oauth_credentials)
    .where(eq(platform_oauth_credentials.platform_integration_id, integrationId))
    .limit(1);
  return credential?.authorizedByUserId ?? null;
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
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: user_github_app_tokens.id,
      kiloUserId: user_github_app_tokens.kilo_user_id,
      connectionGeneration: user_github_app_tokens.connection_generation,
    })
    .from(user_github_app_tokens)
    .where(githubPendingPredicate())
    .orderBy(user_github_app_tokens.created_at, user_github_app_tokens.id)
    .limit(input.batchSize);

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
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
      });
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }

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
      if (stored) counts.enrolled += 1;
      else counts.deferred += 1;
    } catch (error) {
      counts.failed += 1;
      logItemError('github', row.id, error);
    }
  }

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
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
      createdByUserId: platform_integrations.created_by_user_id,
    })
    .from(platform_integrations)
    .where(bitbucketWorkspacePendingPredicate())
    .orderBy(platform_integrations.created_at, platform_integrations.id)
    .limit(input.batchSize);

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
    try {
      const organizationId = row.organizationId;
      if (organizationId === null) {
        counts.deferred += 1;
        continue;
      }
      const subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [await bitbucketCredentialSubject(row.id), row.createdByUserId],
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      const { pendingOrganizationIds } = await reconcileWebOrganizationMemberships(subjectUserId, [
        organizationId,
      ]);
      if (pendingOrganizationIds.includes(organizationId)) {
        counts.deferred += 1;
        continue;
      }

      const created = await migrateGitForgeGrant({
        userId: subjectUserId,
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: organizationId,
      });
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }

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
          [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: subjectUserId,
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
      if (stored) counts.enrolled += 1;
      else counts.deferred += 1;
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_workspace', row.id, error);
    }
  }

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
function bitbucketCodeReviewConfigs() {
  return db
    .select({
      organizationId: agent_configs.owned_by_organization_id,
      integrationId: platform_integrations.id,
      integrationCreatedByUserId: platform_integrations.created_by_user_id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, bitbucketCodeReviewJoin())
    .where(bitbucketCodeReviewPendingPredicate());
}

/**
 * Gives every enabled Bitbucket Code Reviewer its organization-scoped grant for the live
 * workspace connection, bound to the same integration and workspace the runtime checks.
 */
async function runBitbucketCodeReviewBackfill(input: {
  batchSize: number;
  deadlineAt: number;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await bitbucketCodeReviewConfigs()
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);

  for (const row of rows) {
    if (Date.now() >= input.deadlineAt) {
      counts.deferred += 1;
      continue;
    }
    try {
      const organizationId = row.organizationId;
      if (organizationId === null) {
        counts.deferred += 1;
        continue;
      }
      const subjectUserId = await resolveOrganizationSubject({
        organizationId,
        candidates: [
          await bitbucketCredentialSubject(row.integrationId),
          row.integrationCreatedByUserId,
        ],
      });
      if (subjectUserId === null) {
        counts.deferred += 1;
        continue;
      }
      const { pendingOrganizationIds } = await reconcileWebOrganizationMemberships(subjectUserId, [
        organizationId,
      ]);
      if (pendingOrganizationIds.includes(organizationId)) {
        counts.deferred += 1;
        continue;
      }

      const created = await migrateGitForgeGrant({
        userId: subjectUserId,
        scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        org: organizationId,
      });
      if (created.kind !== 'created') {
        counts.failed += 1;
        continue;
      }

      const stored = await db.transaction(async tx => {
        const [current] = await tx
          .select({
            workspaceUuid: platform_integrations.platform_account_id,
            integrationStatus: platform_integrations.integration_status,
          })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, row.integrationId))
          .for('update');
        if (!current || current.integrationStatus !== 'active' || current.workspaceUuid === null) {
          return false;
        }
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
          workspace_uuid: current.workspaceUuid,
          kilo_user_id: subjectUserId,
        });
        return true;
      });
      if (stored) counts.enrolled += 1;
      else counts.deferred += 1;
    } catch (error) {
      counts.failed += 1;
      logItemError('bitbucket_code_review', row.integrationId, error);
    }
  }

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
function gitlabConfigs() {
  return db
    .select({
      ownerUserId: agent_configs.owned_by_user_id,
      ownerOrganizationId: agent_configs.owned_by_organization_id,
      integrationCreatedByUserId: platform_integrations.created_by_user_id,
      integrationId: platform_integrations.id,
    })
    .from(agent_configs)
    .innerJoin(platform_integrations, gitlabJoin())
    .where(gitlabPendingPredicate());
}

/**
 * Enrols the selected projects of every enabled GitLab Code Reviewer through the shared
 * enrolment: the migration mint replaces the browser consent, and the binding (project
 * credential digests included) lands in the integration's metadata exactly as a save writes it.
 */
async function runGitLabBackfill(input: {
  batchSize: number;
  deadlineAt: number;
}): Promise<GitForgeBackfillCounts> {
  const counts = zeroCounts();
  const rows = await gitlabConfigs()
    .orderBy(agent_configs.created_at, agent_configs.id)
    .limit(input.batchSize);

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
      if (personalUserId !== null) {
        owner = { type: 'user', id: personalUserId };
        // A personal connection's own owner gives the consent; no membership to reconcile.
        subjectUserId = personalUserId;
      } else if (organizationId !== null) {
        owner = { type: 'org', id: organizationId };
        const member = await resolveOrganizationSubject({
          organizationId,
          candidates: [
            await gitlabCredentialSubject(row.integrationId),
            row.integrationCreatedByUserId,
          ],
        });
        if (member === null) {
          counts.deferred += 1;
          continue;
        }
        const { pendingOrganizationIds } = await reconcileWebOrganizationMemberships(member, [
          organizationId,
        ]);
        if (pendingOrganizationIds.includes(organizationId)) {
          counts.deferred += 1;
          continue;
        }
        subjectUserId = member;
      } else {
        counts.deferred += 1;
        continue;
      }

      // Enrolment reports only through its return value when the config has nothing to bind, so
      // the mint callback records whether this run actually enrolled the connection.
      let minted = false;
      await enrollSelectedGitLabProjects(
        owner,
        subjectUserId,
        undefined,
        undefined,
        async request => {
          const created = await migrateGitForgeGrant({
            userId: subjectUserId,
            scopes: request.scopes,
            ...(request.org === undefined ? {} : { org: request.org }),
          });
          minted = created.kind === 'created';
          return created;
        }
      );
      if (minted) counts.enrolled += 1;
      else counts.deferred += 1;
    } catch (error) {
      counts.failed += 1;
      logItemError('gitlab', row.integrationId, error);
    }
  }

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
 * the batch, and no item starts after `deadlineAt`.
 */
export async function runGitForgeGrantsBackfill(
  options: {
    deadlineAt?: number;
    batchSizes?: GitForgeGrantsBackfillBatchSizes;
  } = {}
): Promise<GitForgeGrantsBackfillSummary> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_WORK_BUDGET_MS;
  const github = options.batchSizes?.github ?? DEFAULT_BATCH_SIZES.github;
  const bitbucketWorkspace =
    options.batchSizes?.bitbucketWorkspace ?? DEFAULT_BATCH_SIZES.bitbucketWorkspace;
  const bitbucketCodeReview =
    options.batchSizes?.bitbucketCodeReview ?? DEFAULT_BATCH_SIZES.bitbucketCodeReview;
  const gitlab = options.batchSizes?.gitlab ?? DEFAULT_BATCH_SIZES.gitlab;

  return {
    github: await runGithubBackfill({ batchSize: github, deadlineAt }),
    bitbucketWorkspace: await runBitbucketWorkspaceBackfill({
      batchSize: bitbucketWorkspace,
      deadlineAt,
    }),
    bitbucketCodeReview: await runBitbucketCodeReviewBackfill({
      batchSize: bitbucketCodeReview,
      deadlineAt,
    }),
    gitlab: await runGitLabBackfill({ batchSize: gitlab, deadlineAt }),
  };
}
