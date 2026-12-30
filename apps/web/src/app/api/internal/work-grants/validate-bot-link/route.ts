import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { STS_WEB_BOT_LINK_VALIDATE } from '@kilocode/sts-contracts';
import { BOT_RUNTIME_PROVIDER_BY_PURPOSE, BotRuntimeLinkSchema } from '@kilocode/uts-contracts';
import { validateBotGrant } from '@/lib/bot-grants';

const scope = STS_WEB_BOT_LINK_VALIDATE.scope;
const grants = ['ai-gateway', 'cloud-agent-next', 'uts'].map(workload => ({
  scope,
  workload,
  caller: workload,
}));
const headers = { 'Cache-Control': 'no-store' };

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, {
    error: 'temporarily_unavailable',
  });
  if (!admission.ok) return admission.response;
  const input = BotRuntimeLinkSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  const { subject, purpose, target, organizationId, grantId } = input.data;
  const valid = await validateBotGrant({
    subject,
    platform: BOT_RUNTIME_PROVIDER_BY_PURPOSE[purpose],
    integrationId: target.slice('installation:'.length),
    organizationId,
    grantId,
  });
  return Response.json({ valid }, { headers });
}
