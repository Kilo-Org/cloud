import { and, eq, exists, isNull, sql, type SQL } from 'drizzle-orm';

import { agent_configs, platform_integrations } from './schema';

/**
 * The workspace and optional repository a Bitbucket code-review admission names.
 */
export type BitbucketCodeReviewAdmissionInput = {
  organizationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  repository?: { repositoryUuid: string; repositoryFullName: string };
};

/**
 * The single admission predicate for a Bitbucket code-review workspace access
 * token integration: org-owned, active without suspension, invalidation or
 * disconnect, bound to the workspace, and — for repository-scoped operations —
 * admitting the cached repository and an enabled reviewer selection.
 */
export function bitbucketCodeReviewIntegrationAdmissionSql(
  input: BitbucketCodeReviewAdmissionInput
): SQL {
  const predicates: SQL[] = [
    eq(platform_integrations.owned_by_organization_id, input.organizationId),
    isNull(platform_integrations.owned_by_user_id),
    eq(platform_integrations.platform, 'bitbucket'),
    eq(platform_integrations.integration_type, 'workspace_access_token'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.suspended_at),
    isNull(platform_integrations.auth_invalid_at),
    isNull(platform_integrations.github_disconnected_at),
    eq(platform_integrations.platform_account_id, input.workspaceUuid),
    eq(platform_integrations.platform_account_login, input.workspaceSlug),
  ];
  if (input.repository) {
    const { repository } = input;
    predicates.push(
      sql`${platform_integrations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${repository.repositoryUuid}::text, 'full_name', ${repository.repositoryFullName}::text))`,
      exists(
        sql`(select 1 from ${agent_configs} where ${agent_configs.owned_by_organization_id} = ${input.organizationId} and ${agent_configs.agent_type} = 'code_review' and ${agent_configs.platform} = 'bitbucket' and ${agent_configs.is_enabled} = true and ${agent_configs.config}->'selected_repository_ids' @> jsonb_build_array(${repository.repositoryUuid}::text))`
      )
    );
  }
  return and(...predicates) ?? sql`true`;
}
