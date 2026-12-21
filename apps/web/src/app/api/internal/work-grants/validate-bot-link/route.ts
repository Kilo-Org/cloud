import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { STS_WEB_BOT_LINK_VALIDATE } from '@kilocode/sts-contracts';
import {
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BotRuntimePurposeSchema,
  UtsInstallationTargetSchema,
} from '@kilocode/uts-contracts';
import { validateBotGrant } from '@/lib/bot-grants';
import { z } from 'zod';

const scope = STS_WEB_BOT_LINK_VALIDATE.scope;
const grants = ['ai-gateway', 'cloud-agent-next', 'uts'].map(workload => ({
  scope,
  workload,
  caller: workload,
}));
const headers = { 'Cache-Control': 'no-store' };
const inputSchema = z.strictObject({
  subject: z.string().min(1).max(255),
  purpose: BotRuntimePurposeSchema,
  target: UtsInstallationTargetSchema,
  organizationId: z.uuid().nullable(),
  grantId: z.uuid(),
});

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (!deployment)
    return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers });
  const auth = await verifyServiceToken(
    request,
    deployment,
    grants,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!auth.ok) return auth.response;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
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
