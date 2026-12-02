import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { agent_configs, platform_integrations as integrations } from '@kilocode/db/schema';
import { UTS_WORK_GRANT_LINK_SCOPE, WorkGrantLinkSchema, WorkGrantRootRevokeSchema } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { activeFinding, activeReview } from '../job-link';

const GRANTS = [{ scope: UTS_WORK_GRANT_LINK_SCOPE, workload: 'uts', caller: 'uts' }];
const NO_STORE = { 'Cache-Control': 'no-store' };

const LinkRequest = WorkGrantLinkSchema.or(WorkGrantRootRevokeSchema);

function reviewIntegrationId(root: string) {
  return root.slice('review-installation:'.length);
}

async function pendingRootRevocation(input: z.infer<typeof WorkGrantRootRevokeSchema>) {
  const pending = sql`${agent_configs.runtime_state} -> 'uts_pending_work_grant_revocations' ->> ${input.grant_id} = ${input.target}`;
  if (input.target.startsWith('security-config:')) {
    const [match] = await db.select({ id: agent_configs.id }).from(agent_configs).where(and(
      eq(agent_configs.id, input.target.slice('security-config:'.length)),
      eq(agent_configs.agent_type, 'security_scan'),
      eq(agent_configs.platform, 'github'),
      pending
    )).limit(1);
    return match !== undefined;
  }
  const [match] = await db.select({ id: agent_configs.id }).from(integrations).innerJoin(agent_configs, and(
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.platform, integrations.platform),
    sql`${agent_configs.owned_by_organization_id} IS NOT DISTINCT FROM ${integrations.owned_by_organization_id}`,
    sql`${agent_configs.owned_by_user_id} IS NOT DISTINCT FROM ${integrations.owned_by_user_id}`
  )).where(and(eq(integrations.id, reviewIntegrationId(input.target)), pending)).limit(1);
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

  const input = LinkRequest.safeParse(await request.json().catch(() => null));
  if (!input.success) {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  }
  const valid = !('scope' in input.data)
    ? await pendingRootRevocation(input.data)
    : input.data.root.startsWith('security-config:')
      ? await activeFinding(input.data)
      : await activeReview(input.data);
  return valid
    ? new Response(null, { status: 204, headers: NO_STORE })
    : Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
}
