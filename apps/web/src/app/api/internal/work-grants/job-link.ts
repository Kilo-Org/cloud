import { gitLabReviewProjectSelected } from '@/lib/agent-config/db/agent-configs';
import {
  buildGitLabUrl,
  GitLabInstanceUrlError,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import { parseSecurityAgentConfig } from '@/lib/security-agent/core/constants';
import {
  activeCanonicalGitHubInstallation,
  reviewWorkflowGitHubConnection,
} from '@/lib/integrations/db/predicates';
import {
  agent_configs,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  github_app_installations as installations,
  platform_integrations as integrations,
  kilocode_users,
  organization_memberships,
  organizations,
  security_analysis_queue as queue,
  security_findings as findings,
} from '@kilocode/db/schema';
import { organizationWorkflowGitHubConnectionSql, unblockedAccountSql } from '@kilocode/db';
import { workGrantRuntimeKeys } from '@kilocode/db/unattended-work-grants';
import {
  type AutomationRuntimeAdmissionSchema,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { alias } from 'drizzle-orm/pg-core';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';
import type { z } from 'zod';
import { hasLiveGitHubRepository, hasLiveGitLabProject } from './live-repository-access';

const laterAttempt = alias(attempts, 'later_attempt');
type WorkGrantJobLink = {
  root?: string;
  grant_id: string;
  org: string | null;
  target: string;
  scope: string;
};
type RuntimeAdmission = z.infer<typeof AutomationRuntimeAdmissionSchema>;

export function repositoryNotExcluded(root: string | SQLWrapper, repositoryId: SQLWrapper) {
  return sql`NOT COALESCE((
    ${agent_configs.runtime_state} -> ${workGrantRuntimeKeys.removed} -> (${root})
  ) ? (${repositoryId}), false)`;
}

export function matchingOwner(
  inputOrg: string | null,
  owner: { owned_by_organization_id: SQLWrapper; owned_by_user_id: SQLWrapper },
  parent: { owned_by_organization_id: SQLWrapper; owned_by_user_id: SQLWrapper }
) {
  return inputOrg === null
    ? and(
        isNull(owner.owned_by_organization_id),
        eq(owner.owned_by_user_id, parent.owned_by_user_id)
      )
    : and(eq(owner.owned_by_organization_id, inputOrg), isNull(owner.owned_by_user_id));
}

export function matchingTenant(
  owner: { owned_by_organization_id: SQLWrapper; owned_by_user_id: SQLWrapper },
  parent: { owned_by_organization_id: SQLWrapper; owned_by_user_id: SQLWrapper }
) {
  return and(
    sql`${owner.owned_by_organization_id} IS NOT DISTINCT FROM ${parent.owned_by_organization_id}`,
    sql`${owner.owned_by_user_id} IS NOT DISTINCT FROM ${parent.owned_by_user_id}`
  );
}

export function workflowGitHubConnectionRole() {
  return or(
    eq(integrations.github_connection_role, 'workflow'),
    organizationWorkflowGitHubConnectionSql()
  );
}

function unblockedOrganizationPrincipalQuery(organizationId: string, role: 'owner' | 'member') {
  return db
    .select({ id: kilocode_users.id })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.role, role),
        unblockedAccountSql()
      )
    )
    .orderBy(asc(kilocode_users.created_at), asc(kilocode_users.id))
    .limit(1);
}

export function defaultOrganizationPrincipalQuery(organizationId: string) {
  return sql<
    string | null
  >`COALESCE((${unblockedOrganizationPrincipalQuery(organizationId, 'owner')}), (${unblockedOrganizationPrincipalQuery(organizationId, 'member')}))`;
}

function activeFindingGitHubConnection() {
  return and(activeCanonicalGitHubInstallation(), workflowGitHubConnectionRole());
}

export async function activeFinding(
  input: WorkGrantJobLink,
  runtime?: RuntimeAdmission
): Promise<boolean> {
  const [, findingId, attemptId] = input.target.split(':');
  const repositoryId = sql`${findings.raw_data} -> 'github_repository_id'`;
  const mode = sql`${agent_configs.config} ->> 'repository_selection_mode'`;
  const root =
    input.root === undefined
      ? sql`'security-config:' || ${agent_configs.id}::text`
      : sql`${input.root}`;
  const phase = runtime?.phase;
  const [match] = await db
    .select({
      config: agent_configs.config,
      integrationId: integrations.id,
      installationId: installations.installation_id,
      appType: installations.github_app_type,
      repositoryId: sql<unknown>`${repositoryId}`,
      repositoryFullName: findings.repo_full_name,
    })
    .from(findings)
    .leftJoin(organizations, eq(organizations.id, findings.owned_by_organization_id))
    .innerJoin(queue, eq(queue.finding_id, findings.id))
    .innerJoin(
      integrations,
      and(
        eq(integrations.id, findings.platform_integration_id),
        eq(integrations.platform, 'github'),
        eq(integrations.integration_status, 'active'),
        isNull(integrations.auth_invalid_at),
        matchingOwner(input.org, integrations, findings)
      )
    )
    .innerJoin(installations, eq(installations.id, integrations.github_installation_id))
    .innerJoin(agent_configs, matchingOwner(input.org, agent_configs, findings))
    .where(
      and(
        eq(findings.id, findingId),
        input.org === null
          ? isNull(findings.owned_by_organization_id)
          : and(
              eq(findings.owned_by_organization_id, input.org),
              isNotNull(organizations.id),
              isNull(organizations.deleted_at)
            ),
        runtime === undefined
          ? undefined
          : input.org === null
            ? and(
                eq(findings.owned_by_user_id, runtime.source.subject),
                sql`EXISTS (
                  SELECT 1 FROM ${kilocode_users}
                  WHERE ${kilocode_users.id} = ${runtime.source.subject}
                    AND ${unblockedAccountSql()}
                )`
              )
            : sql`${runtime.source.subject} = (${defaultOrganizationPrincipalQuery(input.org)})`,
        eq(findings.status, 'open'),
        matchingOwner(input.org, queue, findings),
        activeFindingGitHubConnection(),
        sql`jsonb_typeof(${repositoryId}) = 'number' AND ${installations.repositories} @>
          jsonb_build_array(jsonb_build_object('id', ${repositoryId}, 'full_name', ${findings.repo_full_name}))`,
        sql`(${mode} IS NULL OR ${mode} = 'all' OR (${mode} = 'selected' AND
          (${agent_configs.config} -> 'selected_repository_ids') @> jsonb_build_array(${repositoryId})))`,
        repositoryNotExcluded(root, sql`${findings.raw_data} ->> 'github_repository_id'`),
        sql`${agent_configs.runtime_state} -> ${workGrantRuntimeKeys.integrations} ->> (${root}) = ${integrations.id}::text`,
        phase === 'prepare' || phase === 'lease' || phase === 'credit'
          ? eq(queue.queue_status, 'pending')
          : runtime === undefined
            ? inArray(queue.queue_status, ['pending', 'running'])
            : and(
                eq(queue.queue_status, 'running'),
                eq(findings.analysis_status, 'running'),
                eq(findings.session_id, runtime.cloudAgentSessionId),
                isNotNull(findings.cli_session_id)
              ),
        runtime?.repository
          ? and(
              sql`${runtime.repository.platform} = 'github'`,
              eq(findings.repo_full_name, runtime.repository.identity)
            )
          : undefined,
        sql`encode(sha256(convert_to(${queue.claim_token}, 'UTF8')), 'hex') = ${attemptId}`,
        sql`${queue.claim_token} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
        input.root === undefined
          ? undefined
          : eq(agent_configs.id, input.root.slice('security-config:'.length)),
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.is_enabled, true),
        sql`${agent_configs.runtime_state} -> ${workGrantRuntimeKeys.active} ->> (${root}) = ${input.grant_id}`
      )
    )
    .limit(1);
  if (!match || !parseSecurityAgentConfig(match.config).auto_analysis_enabled) return false;
  return hasLiveGitHubRepository(match);
}

export function reviewRepositoryAccess() {
  const mode = sql`${agent_configs.config} ->> 'repository_selection_mode'`;
  const selectedIds = sql`${agent_configs.config} -> 'selected_repository_ids'`;
  const id = reviews.provider_repository_id;
  const numericId = sql`CASE WHEN ${id} ~ '^[1-9][0-9]{0,19}$' THEN ${id}::numeric END`;
  return or(
    and(
      eq(integrations.platform, 'gitlab'),
      isNotNull(reviews.platform_project_id),
      gitLabReviewProjectSelected(reviews.platform_project_id),
      sql`(${integrations.metadata} -> 'gitlab_instance_url' IS NULL
        OR jsonb_typeof(${integrations.metadata} -> 'gitlab_instance_url') = 'string')`
    ),
    and(
      eq(integrations.platform, 'github'),
      reviewWorkflowGitHubConnection(),
      sql`${numericId} IS NOT NULL`,
      sql`(${installations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${numericId}))
        OR ${installations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${id})))`,
      sql`(${mode} IS NULL OR ${mode} = 'all' OR (${mode} = 'selected' AND (
        ${selectedIds} @> jsonb_build_array(${numericId}) OR ${selectedIds} @> jsonb_build_array(${id})
      )))`
    ),
    and(
      eq(integrations.platform, 'bitbucket'),
      sql`${integrations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${id}))`,
      sql`${mode} = 'selected' AND ${selectedIds} @> jsonb_build_array(${id})`
    )
  );
}

export function noLaterReviewAttempt() {
  return notExists(
    db
      .select({ id: laterAttempt.id })
      .from(laterAttempt)
      .where(
        and(
          eq(laterAttempt.code_review_id, attempts.code_review_id),
          gt(laterAttempt.attempt_number, attempts.attempt_number)
        )
      )
  );
}

export async function activeReview(
  input: WorkGrantJobLink,
  runtime?: RuntimeAdmission,
  signal?: AbortSignal
): Promise<boolean> {
  const integrationId = input.root?.slice('review-installation:'.length);
  const root =
    input.root === undefined
      ? sql`'review-installation:' || ${integrations.id}::text`
      : sql`${input.root}`;
  const attemptId = input.target.slice('review-attempt:'.length);
  const bound =
    runtime === undefined
      ? input.scope === UTS_REVIEW_SESSION_RESUME_SCOPE
      : runtime.phase !== 'prepare' && runtime.phase !== 'lease';
  const [match] = await db
    .select({
      platform: reviews.platform,
      integrationId: integrations.id,
      repositoryName: reviews.repo_full_name,
      repositoryId: reviews.provider_repository_id,
      gitHubInstallationId: installations.installation_id,
      gitHubAppType: installations.github_app_type,
      gitLabInstance: sql<string | null>`CASE WHEN ${integrations.platform} = 'gitlab'
        THEN ${integrations.metadata} ->> 'gitlab_instance_url' END`,
      gitLabProjectId: sql<number | null>`CASE WHEN ${integrations.platform} = 'gitlab'
        THEN ${reviews.platform_project_id} END`,
      gitLabUserId: sql<string | null>`CASE WHEN ${integrations.platform} = 'gitlab'
        THEN ${integrations.owned_by_user_id} END`,
    })
    .from(attempts)
    .innerJoin(reviews, eq(reviews.id, attempts.code_review_id))
    .leftJoin(organizations, eq(organizations.id, reviews.owned_by_organization_id))
    .innerJoin(
      integrations,
      and(
        eq(integrations.id, reviews.platform_integration_id),
        eq(integrations.platform, reviews.platform),
        matchingOwner(input.org, integrations, reviews)
      )
    )
    .leftJoin(installations, eq(installations.id, integrations.github_installation_id))
    .innerJoin(
      agent_configs,
      and(
        eq(agent_configs.platform, reviews.platform),
        matchingOwner(input.org, agent_configs, reviews)
      )
    )
    .where(
      and(
        eq(attempts.id, attemptId),
        isNull(attempts.retry_of_attempt_id),
        input.org === null
          ? isNull(reviews.owned_by_organization_id)
          : and(
              eq(reviews.owned_by_organization_id, input.org),
              isNotNull(organizations.id),
              isNull(organizations.deleted_at)
            ),
        runtime === undefined
          ? undefined
          : input.org === null
            ? and(
                eq(reviews.owned_by_user_id, runtime.source.subject),
                sql`EXISTS (
                  SELECT 1 FROM ${kilocode_users}
                  WHERE ${kilocode_users.id} = ${runtime.source.subject}
                    AND ${unblockedAccountSql()}
                )`
              )
            : and(
                sql`EXISTS (
                  SELECT 1 FROM ${organization_memberships}
                  INNER JOIN ${kilocode_users}
                    ON ${kilocode_users.id} = ${organization_memberships.kilo_user_id}
                  WHERE ${organization_memberships.organization_id} = ${input.org}
                    AND ${organization_memberships.kilo_user_id} = ${runtime.source.subject}
                    AND ${unblockedAccountSql()}
                )`,
                sql`(${agent_configs.runtime_state} -> ${workGrantRuntimeKeys.authorizers} ->> (${root}) IS NULL
                  OR ${agent_configs.runtime_state} -> ${workGrantRuntimeKeys.authorizers} ->> (${root}) = ${runtime.source.subject})`
              ),
        eq(reviews.trigger_source, 'webhook'),
        isNotNull(reviews.provider_repository_id),
        integrationId === undefined ? undefined : eq(integrations.id, integrationId),
        eq(integrations.integration_status, 'active'),
        isNull(integrations.auth_invalid_at),
        reviewRepositoryAccess(),
        repositoryNotExcluded(root, reviews.provider_repository_id),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true),
        sql`${agent_configs.runtime_state} -> ${workGrantRuntimeKeys.active} ->> (${root}) = ${input.grant_id}`,
        runtime?.repository && runtime.repository.platform === 'github'
          ? sql`EXISTS (
              SELECT FROM jsonb_array_elements(${installations.repositories}) AS repo
              WHERE repo->>'id' = ${reviews.provider_repository_id} AND repo->>'full_name' = ${reviews.repo_full_name}
            )`
          : undefined,
        runtime?.repository && runtime.repository.platform === 'bitbucket'
          ? sql`${integrations.repositories} @> jsonb_build_array(jsonb_build_object(
              'id', ${reviews.provider_repository_id}, 'full_name', ${reviews.repo_full_name}
            ))`
          : undefined,
        noLaterReviewAttempt(),
        bound
          ? and(
              eq(reviews.status, 'running'),
              eq(attempts.status, 'running'),
              isNotNull(attempts.session_id),
              isNotNull(attempts.cli_session_id),
              eq(attempts.session_id, reviews.session_id),
              runtime === undefined
                ? undefined
                : eq(attempts.session_id, runtime.cloudAgentSessionId),
              eq(attempts.cli_session_id, reviews.cli_session_id)
            )
          : and(
              eq(reviews.status, 'queued'),
              isNotNull(reviews.dispatch_reservation_id),
              inArray(attempts.status, ['pending', 'queued']),
              isNull(attempts.session_id)
            )
      )
    )
    .limit(1);
  if (!match) return false;
  const submitted = runtime?.repository;
  if (submitted && submitted.platform !== match.platform) return false;
  if (match.platform === 'github') {
    if (submitted && submitted.identity !== match.repositoryName) return false;
    return hasLiveGitHubRepository({
      integrationId: match.integrationId,
      installationId: match.gitHubInstallationId,
      appType: match.gitHubAppType,
      repositoryId: Number(match.repositoryId),
      repositoryFullName: match.repositoryName,
    });
  }
  if (match.gitLabProjectId === null) {
    if (!submitted) return true;
    return (
      submitted.platform === 'bitbucket' &&
      submitted.identity === match.repositoryId &&
      submitted.cloneUrl === `https://bitbucket.org/${match.repositoryName}.git`
    );
  }
  if (submitted) {
    try {
      const cloneUrl = buildGitLabUrl(
        match.gitLabInstance ?? undefined,
        `/${match.repositoryName.split('/').map(encodeURIComponent).join('/')}.git`
      );
      if (submitted.identity !== cloneUrl) return false;
    } catch (error) {
      if (error instanceof GitLabInstanceUrlError) return false;
      throw error;
    }
  }
  return hasLiveGitLabProject(
    {
      integrationId: match.integrationId,
      organizationId: input.org,
      ownerUserId: match.gitLabUserId,
      instanceUrl: match.gitLabInstance,
      projectId: match.gitLabProjectId,
      providerRepositoryId: match.repositoryId,
    },
    signal
  );
}
