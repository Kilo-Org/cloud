import 'server-only';
import { z } from 'zod';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-secret-transport';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';

const scope = { audience: 'web', scope: 'web:bot-link.validate' };
const answer = z.strictObject({ valid: z.boolean() });

export type GatewayBotLink = {
  subject: string;
  purpose: 'slack-bot' | 'github-bot';
  target: string;
  organizationId: string | null;
  grantId: string;
};

export async function validateGatewayBotLink({
  subject,
  purpose,
  target,
  organizationId,
  grantId,
}: GatewayBotLink): Promise<boolean | null> {
  const url = parseInternalServiceEndpoint(APP_URL, '/api/internal/work-grants/validate-bot-link');
  if (!url) return null;
  try {
    const issuer = stsIssuerOfDeployment(process.env, STS_URL);
    if (!issuer) return null;
    const token = await stsServiceTokenFrom(issuer, scope);
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subject, purpose, target, organizationId, grantId }),
      signal: AbortSignal.timeout(5_000),
      redirect: 'error',
      cache: 'no-store',
    });
    if (response.status !== 200) return null;
    return answer.safeParse(await response.json()).data?.valid ?? null;
  } catch {
    return null;
  }
}
