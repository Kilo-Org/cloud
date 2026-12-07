import 'server-only';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { LOCAL_STS_ISSUER, type StsEnvironment } from '@kilocode/sts-contracts';
import { SenderAuthSchema } from '@kilocode/worker-utils/sts-sender';
import {
  isConfirmedProductionRuntime,
  STS_URL,
  WEB_INTERNAL_SENDER_AUTH,
} from '@kilocode/web-shared/lib/config.server';
import type { StsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * The credential `apps/ai-gateway` presents to the web app's own `/api/internal/*` routes (design
 * 6.5: the shared internal API secret moves to STS service tokens, one scope per sender boundary).
 * These senders run only in the US region, where only `kilocode-ai-gateway` is deployed; the
 * Frankfurt `kilocode-app` writes and reads its primary directly.
 *
 * `WEB_INTERNAL_SENDER_AUTH`, the senders' switch and their rollback (decision D59), set per
 * Vercel project:
 * - absent, empty or `legacy`: the route's legacy `x-internal-api-key`, exactly as before this
 *   switch existed. The switch to `sts` is a later config change, once the receiver accepts both.
 * - `sts`: an STS service token minted from this deployment's own STS environment
 *   (`stsEnvironmentOfDeployment`) with its Vercel identity, in `Authorization: Bearer`. The
 *   internal secret is never read. Only the `ai-gateway` workload can hold these scopes, since
 *   STS refuses a token for the caller's own audience: a build without `KILO_STS_WORKLOAD=ai-gateway`
 *   (inlined by `apps/ai-gateway/next.config.mjs`) sends nothing rather than ask for one.
 * Any other value sends nothing.
 */

/**
 * The longest a region handoff waits for a cold mint. The handoffs count it inside their own
 * request budget and write locally without a token, so a slow STS cannot push the `after()` work
 * of an ai-gateway function (`maxDuration` 1800 s) past its limit and lose the billing record.
 */
export const REGION_HANDOFF_TOKEN_WAIT_MS = 5_000;

export type WebInternalSenderMode = 'sts' | 'legacy';

export function webInternalSenderMode(value: string | undefined): WebInternalSenderMode | null {
  const parsed = SenderAuthSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type WebInternalSenderFailure =
  /** `WEB_INTERNAL_SENDER_AUTH` holds a value other than `sts` or `legacy`. */
  | 'auth_misconfigured'
  /** The target URL is not this deployment's canonical web origin. */
  | 'origin_mismatch'
  /** `sts` outside the `ai-gateway` build: `kilocode-app` is the audience itself. */
  | 'not_ai_gateway'
  /** This deployment has no STS environment (`stsEnvironmentOfDeployment` refused it). */
  | 'no_sts_environment'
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
  /** The switch value; `WEB_INTERNAL_SENDER_AUTH` by default. */
  auth?: string;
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
 * The `staging` custom environment's web origin. Production's origins are
 * `WEB_PRODUCTION_ORIGINS` (`@kilocode/worker-utils/web-internal-credential`), the list the
 * Workers' own web senders enforce.
 */
const STAGING_WEB_ORIGINS: readonly string[] = ['https://staging-app.kilo.ai'];

/**
 * The header of one request to a web `/api/internal/*` route. A held token is a memory read; a
 * cold one waits for one mint for at most `tokenWait`. Renewals and abandoned mints run on under
 * the invocation's `waitUntil` (`sts-service-tokens.ts`).
 */
export async function webInternalSenderCredential(
  target: ServiceTokenRequest,
  options: WebInternalSenderOptions
): Promise<WebInternalSenderCredential> {
  // Confirmed Vercel production always mints: a stale or missing switch cannot return it to the
  // shared secret.
  const mode = webInternalSenderMode(
    isConfirmedProductionRuntime()
      ? 'sts'
      : 'auth' in options
        ? options.auth
        : WEB_INTERNAL_SENDER_AUTH
  );
  if (mode === null) return unavailable(target, 'auth_misconfigured');
  if (mode === 'legacy') {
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
  // Loaded only under `sts`, so a `legacy` deployment never evaluates the token client, the
  // secrets transport or the Vercel OIDC exchange.
  const { stsEnvironmentOfDeployment } =
    await import('@kilocode/web-shared/lib/sts-secret-transport');
  let environment: StsEnvironment;
  try {
    environment = stsEnvironmentOfDeployment(process.env);
  } catch {
    return unavailable(target, 'no_sts_environment');
  }
  // The destination is pinned before any mint: the canonical web origin of this deployment's STS
  // environment, or the loopback web app of a process that names the loopback STS issuer. A URL
  // with userinfo, a query or a fragment names another target and is refused.
  const { isWebProductionOrigin, isLocalWebOrigin } =
    await import('@kilocode/worker-utils/web-internal-credential');
  const parsed = URL.canParse(options.url) ? new URL(options.url) : null;
  const canonical =
    parsed !== null &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    (environment === 'production'
      ? isWebProductionOrigin(options.url)
      : STAGING_WEB_ORIGINS.includes(parsed.origin));
  const local =
    process.env.VERCEL_ENV === undefined &&
    process.env.VERCEL_TARGET_ENV === undefined &&
    STS_URL === LOCAL_STS_ISSUER &&
    parsed !== null &&
    parsed.search === '' &&
    parsed.hash === '' &&
    isLocalWebOrigin(options.url);
  if (!canonical && !local) return unavailable(target, 'origin_mismatch');
  const { stsServiceTokenWithin, stsTokenFailure } =
    await import('@kilocode/web-shared/lib/sts-service-tokens');
  try {
    // A loopback destination mints from the loopback issuer `STS_URL` names; a deployed one mints
    // from its own environment. `environment` is production only behind the confirmed production
    // deployment check, and `local` cannot hold there.
    const token = await stsServiceTokenWithin(local ? LOCAL_STS_ISSUER : environment, target, {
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
