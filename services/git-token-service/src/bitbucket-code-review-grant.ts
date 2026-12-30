import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  agent_configs,
  bitbucket_code_review_grants,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { bitbucketCodeReviewerSubject } from '@kilocode/uts-contracts';
import { and, eq, exists, isNull, notExists, sql } from 'drizzle-orm';

/**
 * The binding a Bitbucket Code Reviewer UTS token must match: its `sid` (the workflow grant), its
 * `sub` and `org`, and the integration and workspace the request names.
 */
export type BitbucketCodeReviewGrantBinding = {
  grantId: string;
  organizationId: string;
  kiloUserId: string;
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  repository?: { repositoryUuid: string; repositoryFullName: string };
};

export function buildBitbucketCodeReviewGrantQuery(
  db: WorkerDb,
  binding: BitbucketCodeReviewGrantBinding
) {
  const { repository } = binding;
  const selected =
    repository &&
    db
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, binding.organizationId),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'bitbucket'),
          eq(agent_configs.is_enabled, true),
          sql`${agent_configs.config}->'selected_repository_ids' @> jsonb_build_array(${repository.repositoryUuid}::text)`
        )
      );
  return db
    .select({ id: bitbucket_code_review_grants.id })
    .from(bitbucket_code_review_grants)
    .innerJoin(
      platform_integrations,
      eq(platform_integrations.id, bitbucket_code_review_grants.platform_integration_id)
    )
    .innerJoin(kilocode_users, eq(kilocode_users.id, binding.kiloUserId))
    .innerJoin(organizations, eq(organizations.id, binding.organizationId))
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, binding.organizationId),
        eq(organization_memberships.kilo_user_id, kilocode_users.id)
      )
    )
    .where(
      and(
        eq(bitbucket_code_review_grants.grant_id, binding.grantId),
        eq(bitbucket_code_review_grants.organization_id, binding.organizationId),
        eq(bitbucket_code_review_grants.platform_integration_id, binding.integrationId),
        eq(bitbucket_code_review_grants.workspace_uuid, binding.workspaceUuid),
        isNull(bitbucket_code_review_grants.revoked_at),
        eq(platform_integrations.owned_by_organization_id, binding.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, 'bitbucket'),
        eq(platform_integrations.integration_type, 'workspace_access_token'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        eq(platform_integrations.platform_account_id, binding.workspaceUuid),
        eq(platform_integrations.platform_account_login, binding.workspaceSlug),
        eq(kilocode_users.is_bot, true),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason),
        isNull(organizations.deleted_at),
        repository &&
          sql`${platform_integrations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${repository.repositoryUuid}::text, 'full_name', ${repository.repositoryFullName}::text))`,
        selected && exists(selected)
      )
    )
    .limit(1);
}

/**
 * Whether a legacy STS caller may keep the pre-enrolment fallback for this integration at all: the
 * exact live integration row still exists, no Code Reviewer grant row has ever named the
 * integration (any organization, workspace or revocation), and — for a repository-scoped read —
 * the integration's cached repository set and the enabled reviewer's allowlist still admit it.
 * Any enrollment or deselection between the Web read and dispatch makes this false.
 */
export function buildUnenrolledBitbucketCodeReviewQuery(
  db: WorkerDb,
  input: {
    organizationId: string;
    integrationId: string;
    workspaceUuid: string;
    workspaceSlug: string;
    repository?: { repositoryUuid: string; repositoryFullName: string };
  }
) {
  const repository = input.repository;
  const selected =
    repository &&
    db
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, input.organizationId),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'bitbucket'),
          eq(agent_configs.is_enabled, true),
          sql`${agent_configs.config}->'selected_repository_ids' @> jsonb_build_array(${repository.repositoryUuid}::text)`
        )
      );
  return db
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .innerJoin(organizations, eq(organizations.id, input.organizationId))
    .where(
      and(
        eq(platform_integrations.id, input.integrationId),
        isNull(organizations.deleted_at),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, 'bitbucket'),
        eq(platform_integrations.integration_type, 'workspace_access_token'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        eq(platform_integrations.platform_account_id, input.workspaceUuid),
        eq(platform_integrations.platform_account_login, input.workspaceSlug),
        repository &&
          sql`${platform_integrations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${repository.repositoryUuid}::text, 'full_name', ${repository.repositoryFullName}::text))`,
        selected && exists(selected),
        notExists(
          db
            .select({ id: bitbucket_code_review_grants.id })
            .from(bitbucket_code_review_grants)
            .where(eq(bitbucket_code_review_grants.platform_integration_id, input.integrationId))
        )
      )
    )
    .limit(1);
}

export async function isUnenrolledBitbucketCodeReviewAllowed(
  env: { HYPERDRIVE: { connectionString: string } },
  input: {
    organizationId: string;
    integrationId: string;
    workspaceUuid: string;
    workspaceSlug: string;
    repository?: { repositoryUuid: string; repositoryFullName: string };
  }
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
  const [integration] = await buildUnenrolledBitbucketCodeReviewQuery(db, input);
  return integration !== undefined;
}

/**
 * Whether the binding names the live Code Reviewer grant stored for that integration. A revoked,
 * replaced or deleted grant, or one given for another organization, user, integration or workspace,
 * is not live. Read only for a UTS token, so the legacy path runs no new query.
 */
export async function isLiveBitbucketCodeReviewGrant(
  env: { HYPERDRIVE: { connectionString: string } },
  binding: BitbucketCodeReviewGrantBinding
): Promise<boolean> {
  if (binding.kiloUserId !== bitbucketCodeReviewerSubject(binding.organizationId)) return false;
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
  const [row] = await buildBitbucketCodeReviewGrantQuery(db, binding);
  return row !== undefined;
}
