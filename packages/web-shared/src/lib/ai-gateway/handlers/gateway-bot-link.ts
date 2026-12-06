import 'server-only';
import { z } from 'zod';
import { STS_WEB_BOT_LINK_VALIDATE } from '@kilocode/sts-contracts';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  parseInternalServiceEndpoint,
  parseInternalServiceUrl,
} from '@kilocode/web-shared/lib/internal-service-url';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-secret-transport';
import { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';

const scope = STS_WEB_BOT_LINK_VALIDATE;
const answer = z.strictObject({ valid: z.boolean() });

export type GatewayBotLink = {
  subject: string;
  purpose: 'slack-bot' | 'github-bot';
  target: string;
  organizationId: string | null;
  grantId: string;
};

/**
 * The Web origin whose bot-link decision Gateway trusts, pinned per deployment so
 * `APP_URL_OVERRIDE` cannot redirect validation to an arbitrary HTTPS origin that
 * answers `{valid:true}`. Only a confirmed production deployment validates against
 * production Web: a preview mints a staging token, so sending it to `app.kilo.ai` would be
 * a staging credential at the production origin. A loopback `APP_URL` serves only outside a
 * deployed environment (local development and tests).
 */
function validatorBase(): string | null {
  if (process.env.VERCEL_TARGET_ENV === 'staging') return 'https://staging-app.kilo.ai';
  if (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production') {
    return 'https://app.kilo.ai';
  }
  // Any other Vercel deployment (a preview, or a development deployment) has no pinned Web
  // origin, so it validates nothing rather than send its token to production.
  if (process.env.VERCEL !== undefined || process.env.VERCEL_ENV !== undefined) return null;
  const local = parseInternalServiceUrl(APP_URL);
  return local !== null &&
    (local.hostname === 'localhost' || local.hostname === '127.0.0.1' || local.hostname === '[::1]')
    ? APP_URL
    : null;
}

export async function validateGatewayBotLink({
  subject,
  purpose,
  target,
  organizationId,
  grantId,
}: GatewayBotLink): Promise<boolean | null> {
  const url = parseInternalServiceEndpoint(
    validatorBase(),
    '/api/internal/work-grants/validate-bot-link'
  );
  if (!url) return null;
  try {
    const issuer = stsIssuerOfDeployment(process.env, STS_URL);
    if (!issuer) return null;
    // A cold mint must not outlast the caller's own 5 s request budget: past this the read ends
    // and the validation answers unavailable rather than holding the request for a token.
    const token = await stsServiceTokenWithin(issuer, scope, { timeoutMs: 2_000 });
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
