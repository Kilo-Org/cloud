import type { StsEnvironment } from '@kilocode/sts-contracts';
import { z } from 'zod';

/**
 * `O11Y_API_METRICS_SENDER_AUTH`, the credential switch of the API-metrics sender to o11y
 * `POST /ingest/api-metrics`, set per Vercel project (`kilocode-app`, `kilocode-ai-gateway`):
 * - unset, empty or `legacy`: `O11Y_KILO_GATEWAY_CLIENT_SECRET` in `X-O11Y-ADMIN-TOKEN`, exactly as
 *   before this switch existed;
 * - `sts`, Vercel production only: only an `o11y:api-metrics.write` STS service token in
 *   `Authorization: Bearer`, only to o11y's production origin; never the secret, and no return to
 *   it when the token or the send fails. o11y has no staging or preview deployment, so a staging or
 *   preview deployment set to `sts` sends nothing. A process outside Vercel (local development)
 *   sends only to o11y's local origin, minting from the issuer its own `STS_URL` names: staging
 *   STS, or the loopback issuer `sts-local` serves.
 * Any other value sends nothing. o11y accepts only STS service tokens now (`STS_ENVIRONMENT`
 * names the issuer), so a `legacy` sender is refused; move the sender to `sts`. Vercel production
 * pins the switch to `sts` (`config.server.ts`), whatever the value says.
 *
 * This module imports no STS code, so a `legacy` deployment never loads the token client or the
 * Vercel OIDC exchange; `api-metrics-sts.ts` holds them and is imported only for an STS send.
 */
export const ApiMetricsSenderAuthSchema = z.preprocess(
  value => (value === '' ? undefined : value),
  z.enum(['legacy', 'sts']).default('legacy')
);

export type O11yStsEnvironment = StsEnvironment;

/** Match the local launcher's offset without loosening the production destination. */
export function o11yStsOriginOf(
  environment: O11yStsEnvironment,
  runtime: VercelRuntime
): string | null {
  if (environment === 'production') return 'https://o11y.kiloapps.io';
  const offset = Number(runtime.KILO_PORT_OFFSET ?? 0);
  return Number.isInteger(offset) && offset >= 0 && offset <= 5000
    ? `http://localhost:${8829 + offset}`
    : null;
}

/** The deployment's runtime variables; `process.env` itself in production. */
export type VercelRuntime = Readonly<Record<string, string | undefined>> & {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

/**
 * The STS environment an `sts` sender to o11y mints from: Vercel production is production, and a
 * process outside Vercel (local development) is staging. Every other deployment, the `staging`
 * custom environment and previews included, has none: o11y has no deployment there. The API-metrics
 * and admin-alerting senders both use it.
 */
export function o11yStsEnvironmentOf(runtime: VercelRuntime): O11yStsEnvironment | null {
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production' && target === 'production') return 'production';
  if (environment === undefined && target === undefined) return 'staging';
  return null;
}

export type ApiMetricsSenderMisconfiguration = 'invalid_auth' | 'origin_mismatch';

/**
 * What this process sends with each metric, resolved once from its configuration:
 * - `off`: no endpoint, or `sts` on a deployment o11y does not serve (staging, preview);
 * - `legacy`: the request reads and sends the configured secret in `X-O11Y-ADMIN-TOKEN`;
 * - `sts`: a token from `environment`'s STS in `Authorization`;
 * - `misconfigured`: the switch or the STS destination is invalid; nothing is sent.
 */
export type ApiMetricsSender =
  | { kind: 'off'; reason: 'unconfigured' | 'sts_production_only' }
  | { kind: 'legacy'; url: URL }
  | { kind: 'sts'; url: URL; environment: O11yStsEnvironment }
  | { kind: 'misconfigured'; reason: ApiMetricsSenderMisconfiguration };

/**
 * Under `sts` the endpoint's origin must be exactly o11y's origin of the deployment's own STS
 * environment: a URL of another environment or host sends nothing, so a token never reaches a
 * service that is not its audience.
 */
export function resolveApiMetricsSender(config: {
  auth: string | undefined;
  url: URL | null;
  runtime: VercelRuntime;
}): ApiMetricsSender {
  const auth = ApiMetricsSenderAuthSchema.safeParse(config.auth);
  if (!auth.success) return { kind: 'misconfigured', reason: 'invalid_auth' };
  const { url } = config;
  if (url === null) return { kind: 'off', reason: 'unconfigured' };
  if (auth.data === 'legacy') return { kind: 'legacy', url };
  const environment = o11yStsEnvironmentOf(config.runtime);
  if (environment === null) return { kind: 'off', reason: 'sts_production_only' };
  if (url.origin !== o11yStsOriginOf(environment, config.runtime)) {
    return { kind: 'misconfigured', reason: 'origin_mismatch' };
  }
  return { kind: 'sts', url, environment };
}
