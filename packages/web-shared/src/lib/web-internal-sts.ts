import 'server-only';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { isConfirmedProductionRuntime } from '@kilocode/web-shared/lib/config.server';
import type { StsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * The credential `apps/ai-gateway` presents to the web app's own `/api/internal/*` routes (design
 * 6.5: the shared internal API secret moves to STS service tokens, one scope per sender boundary).
 * These senders run only in the US region, where only `kilocode-ai-gateway` is deployed; the
 * Frankfurt `kilocode-app` writes and reads its primary directly.
 * Confirmed Vercel production sends STS; other deployments keep the legacy credential.
 */

/**
 * The longest a region handoff waits for a cold mint. The handoffs count it inside their own
 * request budget and write locally without a token, so a slow STS cannot push the `after()` work
 * of an ai-gateway function (`maxDuration` 1800 s) past its limit and lose the billing record.
 */
export const REGION_HANDOFF_TOKEN_WAIT_MS = 5_000;

export type WebInternalSenderFailure =
  /** The target URL is not this deployment's canonical web origin. */
  | 'origin_mismatch'
  /** `sts` outside the `ai-gateway` build: `kilocode-app` is the audience itself. */
  | 'not_ai_gateway'
  /** STS or the Vercel identity gave no token, or none within the caller's `tokenWait`. */
  | 'token_unavailable'
  /** `legacy` mode with an empty internal secret. */
  | 'secret_missing';

export type WebInternalSenderCredential =
  | { kind: 'ready'; header: string; value: string }
  | { kind: 'unavailable'; reason: WebInternalSenderFailure };

export type WebInternalSenderOptions = {
  /** Read only in `legacy` mode; a rejection propagates, as the secret read did before. */
  legacySecret: () => Promise<string>;
  /**
   * How long a request without a held token may wait under `sts` for one mint, in milliseconds;
   * the caller counts it inside its own deadline.
   */
  tokenWait: number;
  /**
   * The web origin the request goes to. Checked before any mint in `sts` mode, so a token never
   * leaves for another origin.
   */
  url: string;
};

/**
 * The header of one request to a web `/api/internal/*` route. A held token is a memory read; a
 * cold one waits for one mint for at most `tokenWait`. Renewals and abandoned mints run on under
 * the invocation's `waitUntil` (`sts-service-tokens.ts`).
 */
export async function webInternalSenderCredential(
  target: ServiceTokenRequest,
  options: WebInternalSenderOptions
): Promise<WebInternalSenderCredential> {
  if (!isConfirmedProductionRuntime()) {
    // Never send a non-production legacy secret to the canonical production web origin.
    const { isWebProductionOrigin } =
      await import('@kilocode/worker-utils/web-internal-credential');
    if (isWebProductionOrigin(options.url)) {
      return unavailable(target, 'origin_mismatch');
    }
    const secret = await options.legacySecret();
    return secret
      ? { kind: 'ready', header: 'x-internal-api-key', value: secret }
      : unavailable(target, 'secret_missing');
  }
  return webInternalStsCredential(target, options);
}

async function webInternalStsCredential(
  target: ServiceTokenRequest,
  options: WebInternalSenderOptions
): Promise<WebInternalSenderCredential> {
  if (process.env.KILO_STS_WORKLOAD !== 'ai-gateway') return unavailable(target, 'not_ai_gateway');
  const { isWebProductionOrigin } = await import('@kilocode/worker-utils/web-internal-credential');
  const parsed = URL.canParse(options.url) ? new URL(options.url) : null;
  const canonical =
    parsed !== null &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    isWebProductionOrigin(options.url);
  if (!canonical) return unavailable(target, 'origin_mismatch');
  const { stsServiceTokenWithin, stsTokenFailure } =
    await import('@kilocode/web-shared/lib/sts-service-tokens');
  try {
    const token = await stsServiceTokenWithin('production', target, {
      timeoutMs: options.tokenWait,
    });
    return { kind: 'ready', header: 'authorization', value: `Bearer ${token}` };
  } catch (error) {
    // A timed-out read leaves the mint running under `waitUntil`, so a later send finds its token.
    return unavailable(target, 'token_unavailable', { failure: stsTokenFailure(error) });
  }
}

function unavailable(
  target: ServiceTokenRequest,
  reason: WebInternalSenderFailure,
  detail: { failure?: StsTokenFailure } = {}
): WebInternalSenderCredential {
  // One line per failed credential, so a mint-failure monitor can count them by scope. Never the
  // token, the secret or an error message.
  console.warn('[web-internal-sts] no credential for a web internal route', {
    audience: target.audience,
    scope: target.scope,
    reason,
    ...detail,
  });
  return { kind: 'unavailable', reason };
}
