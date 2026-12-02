import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { parseSecurityAgentConfig } from '@/lib/security-agent/core/constants';
import {
  agent_configs,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  github_app_installations as installations,
  platform_integrations as integrations,
  security_analysis_queue as queue,
  security_findings as findings,
} from '@kilocode/db/schema';
import { UTS_WORK_GRANT_LINK_SCOPE, WorkGrantLinkSchema } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { alias } from 'drizzle-orm/pg-core';
import { and, eq, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import type { z } from 'zod';

const GRANTS = [{ scope: UTS_WORK_GRANT_LINK_SCOPE, workload: 'uts', caller: 'uts' }];
const NO_STORE = { 'Cache-Control': 'no-store' };
const laterAttempt = alias(attempts, 'later_attempt');

type WorkGrantLink = z.infer<typeof WorkGrantLinkSchema>;

async function activeFinding(input: WorkGrantLink): Promise<boolean> {
  const [config] = await db
    .select({ config: agent_configs.config })
    .from(findings)
    .innerJoin(queue, eq(queue.finding_id, findings.id))
    .innerJoin(
      agent_configs,
      and(
        sql`${agent_configs.owned_by_organization_id} IS NOT DISTINCT FROM ${findings.owned_by_organization_id}`,
        sql`${agent_configs.owned_by_user_id} IS NOT DISTINCT FROM ${findings.owned_by_user_id}`
      )
    )
    .where(
      and(
        eq(findings.id, input.target.slice('finding:'.length)),
        input.org === null
          ? isNull(findings.owned_by_organization_id)
          : eq(findings.owned_by_organization_id, input.org),
        eq(findings.status, 'open'),
        sql`${queue.owned_by_organization_id} IS NOT DISTINCT FROM ${findings.owned_by_organization_id}`,
        sql`${queue.owned_by_user_id} IS NOT DISTINCT FROM ${findings.owned_by_user_id}`,
        inArray(queue.queue_status, ['pending', 'running']),
        eq(agent_configs.id, input.root.slice('security-config:'.length)),
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.is_enabled, true),
        sql`${agent_configs.runtime_state} -> 'uts_work_grants' ->> ${input.root} = ${input.grant_id}`
      )
    )
    .limit(1);
  return config !== undefined && parseSecurityAgentConfig(config.config).auto_analysis_enabled;
}

async function activeReview(input: WorkGrantLink): Promise<boolean> {
  const [, integrationId, repositoryId] = input.root.split(':');
  if (!integrationId || !repositoryId) return false;
  const attemptId = input.target.slice('review-attempt:'.length);
  const [match] = await db
    .select({ id: attempts.id })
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
        sql`"cloud_agent_code_reviews"."provider_repository_id" = ${repositoryId}`,
        eq(integrations.id, integrationId),
        eq(integrations.integration_status, 'active'),
        isNull(integrations.auth_invalid_at),
        or(
          ne(integrations.platform, 'github'),
          and(
            isNull(integrations.github_disconnected_at),
            eq(installations.installation_id, integrations.platform_installation_id),
            eq(installations.lifecycle_state, 'active'),
            isNull(installations.auth_invalid_at),
            isNull(installations.deleted_at)
          )
        ),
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
  return match !== undefined;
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

  const input = WorkGrantLinkSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  }
  const valid = input.data.root.startsWith('security-config:')
    ? await activeFinding(input.data)
    : await activeReview(input.data);
  return valid
    ? new Response(null, { status: 204, headers: NO_STORE })
    : Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
}
