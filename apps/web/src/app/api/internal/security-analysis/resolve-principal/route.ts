import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { parseSecurityAgentConfig } from '@/lib/security-agent/core/constants';
import {
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
  security_findings,
} from '@kilocode/db/schema';
import {
  INTERNAL_BOT_ORGANIZATION_ROLES,
  SecurityPrincipalRequestSchema,
  UTS_SECURITY_PRINCIPAL_SCOPE,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

const GRANTS = [{ scope: UTS_SECURITY_PRINCIPAL_SCOPE, workload: 'uts', caller: 'uts' }];
const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (deployment === null)
    return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE });
  const authorization = await verifyServiceToken(
    request,
    deployment,
    GRANTS,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!authorization.ok) return authorization.response;

  const input = SecurityPrincipalRequestSchema.safeParse(await request.json().catch(() => null));
  if (!input.success)
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  const { org, target } = input.data;
  const [principal] = await db
    .select({ subject: kilocode_users.id, config: agent_configs.config })
    .from(security_findings)
    .innerJoin(
      organizations,
      and(
        eq(organizations.id, security_findings.owned_by_organization_id),
        isNull(organizations.deleted_at)
      )
    )
    .innerJoin(
      agent_configs,
      and(
        eq(agent_configs.owned_by_organization_id, security_findings.owned_by_organization_id),
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.is_enabled, true)
      )
    )
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, security_findings.owned_by_organization_id)
    )
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(security_findings.id, target.slice('finding:'.length)),
        eq(security_findings.owned_by_organization_id, org),
        eq(security_findings.status, 'open'),
        inArray(organization_memberships.role, INTERNAL_BOT_ORGANIZATION_ROLES),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    )
    .orderBy(
      sql`CASE WHEN ${organization_memberships.role} = 'owner' THEN 0 ELSE 1 END`,
      asc(kilocode_users.created_at),
      asc(kilocode_users.id)
    )
    .limit(1);

  if (!principal || !parseSecurityAgentConfig(principal.config).auto_analysis_enabled) {
    return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  }
  return Response.json({ subject: principal.subject }, { headers: NO_STORE });
}
