import { gitLabReviewProjectSelected } from '@/lib/agent-config/db/agent-configs';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { getValidGitLabToken } from '@/lib/integrations/gitlab-service';
import { verifyGitHubInstallationRepository } from '@/lib/integrations/platforms/github/adapter';
import { githubForgeGrantRetirementPending } from '@/lib/integrations/platforms/github/forge-grant';
import {
  fetchGitLabProjectAccessLevel,
  GITLAB_ACCESS_LEVELS,
  GitLabAuthenticationError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import {
  buildGitLabPlatformRepositoryId,
  GitLabInstanceUrlError,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  verifyServiceToken,
  webStsDeployment,
  type WebStsDeployment,
} from '@/lib/internal-api-auth';
import { parseSecurityAgentConfig } from '@/lib/security-agent/core/constants';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  agent_configs,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  github_app_installations as installations,
  platform_integrations as integrations,
  security_analysis_queue as queue,
  security_findings as findings,
  work_grant_root_retirements as retirements,
} from '@kilocode/db/schema';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  UTS_WORK_GRANT_LINK_SCOPE,
  UtsGitHubForgeRetirementTargetSchema,
  UtsGitLabForgeRetirementTargetSchema,
  WorkGrantLinkSchema,
  WebWorkGrantRevokeSchema,
} from '@kilocode/uts-contracts';
import { GITLAB_FORGE_GRANT_METADATA_KEY } from '@kilocode/worker-utils/gitlab-credential';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { TRPCError } from '@trpc/server';
import { alias } from 'drizzle-orm/pg-core';
import {
  and,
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
import { z } from 'zod';

const GRANTS = [{ scope: UTS_WORK_GRANT_LINK_SCOPE, workload: 'uts', caller: 'uts' }];
const NO_STORE = { 'Cache-Control': 'no-store' };
const laterAttempt = alias(attempts, 'later_attempt');
const knownInstallation = alias(installations, 'known_installation');

type WorkGrantLink = z.infer<typeof WorkGrantLinkSchema>;
const LinkRequest = WorkGrantLinkSchema.or(WebWorkGrantRevokeSchema);

function reviewIntegrationId(root: string) {
  return root.slice('review-installation:'.length);
}

function repositoryNotExcluded(root: string, repositoryId: SQLWrapper) {
  return sql`NOT COALESCE((
    ${agent_configs.runtime_state} -> 'uts_work_grant_removed_repository_ids' -> ${root}
  ) ? (${repositoryId}), false)`;
}

async function pendingWebRevocation(
  input: z.infer<typeof WebWorkGrantRevokeSchema>,
  deployment: WebStsDeployment
) {
  if (UtsGitHubForgeRetirementTargetSchema.safeParse(input.target).success) {
    const environment = utsBrowserSessionServingEnvironment();
    if (
      environment === null ||
      (environment === 'development'
        ? deployment.issuer !== LOCAL_STS_ISSUER
        : deployment.environment !== environment)
    )
      return false;
    return githubForgeGrantRetirementPending({
      grantId: input.grant_id,
      generation: input.target.slice('github-user-authorization:'.length),
      environment,
    });
  }
  if (UtsGitLabForgeRetirementTargetSchema.safeParse(input.target).success) {
    const environment = utsBrowserSessionServingEnvironment();
    if (
      environment === null ||
      (environment === 'development'
        ? deployment.issuer !== LOCAL_STS_ISSUER
        : deployment.environment !== environment)
    )
      return false;
    // The web app retires a GitLab forge grant only once its active integration no longer binds it.
    const integrationId = input.target.slice('gitlab-credential:'.length);
    const [integration] = await db
      .select({
        bound: sql<boolean>`COALESCE(${integrations.metadata}->${GITLAB_FORGE_GRANT_METADATA_KEY}::text->>'grant_id' = ${input.grant_id}, false)`,
      })
      .from(integrations)
      .where(
        and(
          eq(integrations.id, integrationId),
          eq(integrations.platform, 'gitlab'),
          eq(integrations.integration_status, 'active')
        )
      )
      .limit(1);
    return integration !== undefined && !integration.bound;
  }
  if (input.target.startsWith('installation:')) {
    const environment = utsBrowserSessionServingEnvironment();
    if (
      !environment ||
      (environment === 'development'
        ? deployment.issuer !== LOCAL_STS_ISSUER
        : deployment.environment !== environment)
    )
      return false;

    const integrationId = input.target.slice('installation:'.length);
    try {
      const result = await db.execute(sql`SELECT 1 FROM public.platform_bot_grants
        WHERE grant_id = ${input.grant_id}::uuid
          AND environment = ${environment}
          AND platform_integration_id = ${integrationId}::uuid
          AND revoked_at IS NOT NULL
          AND platform IN ('slack', 'github', 'discord')`);
      return result.rows.length > 0;
    } catch (error) {
      if (getPostgresErrorCode(error) === '42P01') return false;
      throw error;
    }
  }

  const [match] = await db
    .select({ id: retirements.grant_id })
    .from(retirements)
    .where(and(eq(retirements.grant_id, input.grant_id), eq(retirements.target, input.target)))
    .limit(1);
  return match !== undefined;
}

function activeGitHubInstallation() {
  return and(
    eq(integrations.integration_type, 'app'),
    isNull(integrations.suspended_at),
    isNull(integrations.github_disconnected_at),
    eq(installations.installation_id, integrations.platform_installation_id),
    sql`${installations.github_app_type} = COALESCE(${integrations.github_app_type}, 'standard')`,
    eq(installations.lifecycle_state, 'active'),
    isNull(installations.suspended_at),
    isNull(installations.auth_invalid_at),
    isNull(installations.deleted_at)
  );
}

async function activeFinding(input: WorkGrantLink): Promise<boolean> {
  const [, findingId, attemptId] = input.target.split(':');
  const appType = sql<'standard' | 'lite'>`COALESCE(${integrations.github_app_type}, 'standard')`;
  const repositoryId = sql<unknown>`jsonb_path_query_first(
    CASE WHEN ${integrations.github_installation_id} IS NULL
      THEN ${integrations.repositories} ELSE ${installations.repositories} END,
    '$[*] ? (@.full_name == $name && @.id.type() == "number").id',
    jsonb_build_object('name', ${findings.repo_full_name})
  )`;
  const mode = sql`${agent_configs.config} ->> 'repository_selection_mode'`;
  const [match] = await db
    .select({
      config: agent_configs.config,
      integrationId: integrations.id,
      installationId: integrations.platform_installation_id,
      appType,
      repositoryFullName: findings.repo_full_name,
      repositoryId,
    })
    .from(findings)
    .innerJoin(queue, eq(queue.finding_id, findings.id))
    .innerJoin(
      integrations,
      and(
        eq(integrations.id, findings.platform_integration_id),
        eq(integrations.platform, 'github'),
        eq(integrations.integration_status, 'active'),
        isNull(integrations.auth_invalid_at),
        sql`${integrations.owned_by_organization_id} IS NOT DISTINCT FROM ${findings.owned_by_organization_id}`,
        sql`${integrations.owned_by_user_id} IS NOT DISTINCT FROM ${findings.owned_by_user_id}`
      )
    )
    .leftJoin(installations, eq(installations.id, integrations.github_installation_id))
    .innerJoin(
      agent_configs,
      and(
        sql`${agent_configs.owned_by_organization_id} IS NOT DISTINCT FROM ${findings.owned_by_organization_id}`,
        sql`${agent_configs.owned_by_user_id} IS NOT DISTINCT FROM ${findings.owned_by_user_id}`
      )
    )
    .where(
      and(
        eq(findings.id, findingId),
        input.org === null
          ? isNull(findings.owned_by_organization_id)
          : eq(findings.owned_by_organization_id, input.org),
        eq(findings.status, 'open'),
        sql`${queue.owned_by_organization_id} IS NOT DISTINCT FROM ${findings.owned_by_organization_id}`,
        sql`${queue.owned_by_user_id} IS NOT DISTINCT FROM ${findings.owned_by_user_id}`,
        or(
          activeGitHubInstallation(),
          and(
            eq(integrations.integration_type, 'app'),
            isNull(integrations.github_installation_id),
            isNull(integrations.github_disconnected_at),
            isNull(integrations.suspended_at),
            notExists(
              db
                .select({ id: knownInstallation.id })
                .from(knownInstallation)
                .where(
                  and(
                    eq(knownInstallation.installation_id, integrations.platform_installation_id),
                    eq(knownInstallation.github_app_type, appType)
                  )
                )
            )
          )
        ),
        isNotNull(integrations.platform_installation_id),
        or(
          eq(integrations.github_connection_role, 'workflow'),
          organizationWorkflowGitHubConnectionSql()
        ),
        sql`${repositoryId} IS NOT NULL`,
        sql`(${mode} IS NULL OR ${mode} = 'all' OR (${mode} = 'selected' AND
          (${agent_configs.config} -> 'selected_repository_ids') @> jsonb_build_array(${repositoryId})))`,
        repositoryNotExcluded(input.root, sql`${repositoryId} #>> '{}'`),
        sql`${agent_configs.runtime_state} -> 'uts_work_grant_integrations' ->> ${input.root} = ${integrations.id}::text`,
        inArray(queue.queue_status, ['pending', 'running']),
        sql`encode(sha256(convert_to(${queue.claim_token}, 'UTF8')), 'hex') = ${attemptId}`,
        sql`${queue.claim_token} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
        eq(agent_configs.id, input.root.slice('security-config:'.length)),
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.is_enabled, true),
        sql`${agent_configs.runtime_state} -> 'uts_work_grants' ->> ${input.root} = ${input.grant_id}`
      )
    )
    .limit(1);
  if (!match?.installationId || !parseSecurityAgentConfig(match.config).auto_analysis_enabled)
    return false;
  const id = z.number().int().positive().safeParse(match.repositoryId);
  return (
    id.success &&
    (await verifyGitHubInstallationRepository({
      installationId: match.installationId,
      integrationId: match.integrationId,
      appType: match.appType,
      repositoryId: id.data,
      repositoryFullName: match.repositoryFullName,
    }))
  );
}

function reviewRepositoryAccess() {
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
      activeGitHubInstallation(),
      eq(integrations.github_connection_role, 'workflow'),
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

async function activeReview(input: WorkGrantLink): Promise<boolean> {
  const integrationId = reviewIntegrationId(input.root);
  const attemptId = input.target.slice('review-attempt:'.length);
  const [match] = await db
    .select({
      platform: integrations.platform,
      providerRepositoryId: reviews.provider_repository_id,
      githubInstallationId: installations.installation_id,
      githubAppType: installations.github_app_type,
      repositoryFullName: reviews.repo_full_name,
      gitLabInstance: sql<string | null>`CASE WHEN ${integrations.platform} = 'gitlab'
        THEN ${integrations.metadata} ->> 'gitlab_instance_url' END`,
      gitLabProjectId: sql<number | null>`CASE WHEN ${integrations.platform} = 'gitlab'
        THEN ${reviews.platform_project_id} END`,
      gitLabUserId: sql<string | null>`CASE WHEN ${integrations.platform} = 'gitlab'
        THEN ${integrations.owned_by_user_id} END`,
    })
    .from(attempts)
    .innerJoin(reviews, eq(reviews.id, attempts.code_review_id))
    .innerJoin(
      integrations,
      and(
        eq(integrations.id, reviews.platform_integration_id),
        eq(integrations.platform, reviews.platform),
        sql`${integrations.owned_by_organization_id} IS NOT DISTINCT FROM ${reviews.owned_by_organization_id}`,
        sql`${integrations.owned_by_user_id} IS NOT DISTINCT FROM ${reviews.owned_by_user_id}`
      )
    )
    .leftJoin(installations, eq(installations.id, integrations.github_installation_id))
    .innerJoin(
      agent_configs,
      and(
        eq(agent_configs.platform, reviews.platform),
        sql`${agent_configs.owned_by_organization_id} IS NOT DISTINCT FROM ${reviews.owned_by_organization_id}`,
        sql`${agent_configs.owned_by_user_id} IS NOT DISTINCT FROM ${reviews.owned_by_user_id}`
      )
    )
    .where(
      and(
        eq(attempts.id, attemptId),
        input.org === null
          ? isNull(reviews.owned_by_organization_id)
          : eq(reviews.owned_by_organization_id, input.org),
        eq(reviews.trigger_source, 'webhook'),
        isNotNull(reviews.provider_repository_id),
        eq(integrations.id, integrationId),
        eq(integrations.integration_status, 'active'),
        isNull(integrations.auth_invalid_at),
        reviewRepositoryAccess(),
        repositoryNotExcluded(input.root, reviews.provider_repository_id),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true),
        sql`${agent_configs.runtime_state} -> 'uts_work_grants' ->> ${input.root} = ${input.grant_id}`,
        notExists(
          db
            .select({ id: laterAttempt.id })
            .from(laterAttempt)
            .where(
              and(
                eq(laterAttempt.code_review_id, attempts.code_review_id),
                gt(laterAttempt.attempt_number, attempts.attempt_number)
              )
            )
        ),
        input.scope === 'cloud-agent-next:review-session.resume'
          ? and(
              eq(reviews.status, 'running'),
              eq(attempts.status, 'running'),
              isNotNull(attempts.session_id),
              isNotNull(attempts.cli_session_id),
              eq(attempts.session_id, reviews.session_id),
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
  if (match.platform === 'github') {
    const repositoryId = z.number().int().positive().safeParse(Number(match.providerRepositoryId));
    if (!repositoryId.success || !match.githubInstallationId || !match.githubAppType) return false;
    return verifyGitHubInstallationRepository({
      integrationId,
      installationId: match.githubInstallationId,
      appType: match.githubAppType,
      repositoryId: repositoryId.data,
      repositoryFullName: match.repositoryFullName,
    });
  }
  if (match.gitLabProjectId === null) return true;
  try {
    const instanceUrl = match.gitLabInstance ?? undefined;
    if (
      buildGitLabPlatformRepositoryId({ instanceUrl, projectId: match.gitLabProjectId }) !==
      match.providerRepositoryId
    )
      return false;
    const userId =
      input.org === null ? match.gitLabUserId : await getBotUserId(input.org, 'code-review');
    if (!userId) return false;
    const token = await getValidGitLabToken(
      {
        id: integrationId,
        metadata: instanceUrl === undefined ? {} : { gitlab_instance_url: instanceUrl },
      },
      {
        userId,
        ...(input.org === null ? {} : { organizationId: input.org }),
      }
    );
    const access = await fetchGitLabProjectAccessLevel(
      token,
      String(match.gitLabProjectId),
      instanceUrl
    );
    return access !== null && access >= GITLAB_ACCESS_LEVELS.REPORTER;
  } catch (error) {
    if (
      error instanceof GitLabInstanceUrlError ||
      error instanceof GitLabAuthenticationError ||
      (error instanceof TRPCError && (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED'))
    )
      return false;
    throw error;
  }
}

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (deployment === null) {
    return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE });
  }
  const authorization = await verifyServiceToken(
    request,
    deployment,
    GRANTS,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!authorization.ok) return authorization.response;

  const input = LinkRequest.safeParse(await request.json().catch(() => null));
  if (!input.success) {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  }
  const valid = !('scope' in input.data)
    ? await pendingWebRevocation(input.data, deployment)
    : input.data.root.startsWith('security-config:')
      ? await activeFinding(input.data)
      : await activeReview(input.data);
  return valid
    ? new Response(null, { status: 204, headers: NO_STORE })
    : Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
}
