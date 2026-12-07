import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { SenderAuthSchema } from '@kilocode/worker-utils/sts-sender';
import {
  SERVICE_SENDER_CREDENTIAL_ERROR_NAME,
  type ServiceSenderCredentialFailure,
} from './service-credential-failure';
import type { StsTokenFailure } from './sts-service-tokens';

/**
 * The credential switch of a web sender to a Kilo service whose receiver has no staging STS
 * deployment (D59). Exact lowercase values:
 * - unset, empty or `legacy`: the edge's shared credential, exactly as before the switch existed;
 * - `sts`: only an STS service token in `Authorization: Bearer`, never the shared credential and no
 *   return to it when the mint or the request fails. Vercel production mints from production STS
 *   and a process outside Vercel (local development) from its loopback STS. The staging custom
 *   environment and previews refuse `sts`, since no receiver verifies staging STS tokens.
 * Any other value is refused: nothing is sent. Confirmed Vercel production always resolves `sts`,
 * so no switch value can return it to the shared credential there.
 *
 * This module imports only the shared switch schema and types, so a `legacy` deployment never
 * loads the token client's Vercel OIDC exchange; `sts-service-tokens.ts` holds the reads and is
 * imported only for an STS send.
 */

export type ServiceSenderStsEnvironment = 'production' | 'development';

export type ServiceSenderToken =
  | { kind: 'token'; token: string }
  | { kind: 'failed'; failure: StsTokenFailure };

/** The deployment's runtime variables; `process.env` itself in production. */
export type VercelRuntime = Readonly<Record<string, string | undefined>> & {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

/**
 * Whether this build is the `web` workload STS grants the web-only scopes to. Only an explicit
 * other workload (`ai-gateway`) refuses; an unset variable is the web build, as Next inlines it.
 */
export function isWebStsWorkload(): boolean {
  return (process.env.KILO_STS_WORKLOAD ?? 'web') === 'web';
}

/**
 * The sender's environment selects the issuer: Vercel production pins production STS,
 * and the local development stack uses its loopback issuer.
 * Every other deployment has none.
 */
function stsEnvironmentOf(runtime: VercelRuntime): ServiceSenderStsEnvironment | null {
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production' && target === 'production') return 'production';
  if (environment === undefined && target === undefined) return 'development';
  return null;
}

/**
 * Why a switch sends nothing. `not_web_workload` is for senders whose scopes STS grants only to the
 * `web` workload: an `sts` switch in another build (the ai-gateway, `KILO_STS_WORKLOAD`) is refused.
 */
export type ServiceSenderRefusal =
  | 'invalid_auth'
  | 'sts_production_only'
  | 'insecure_url'
  | 'not_web_workload';

export type ServiceSenderAuth =
  | { kind: 'legacy' }
  | { kind: 'sts'; environment: ServiceSenderStsEnvironment }
  | { kind: 'refused'; reason: ServiceSenderRefusal };

/** The failure a sender reports; see `service-credential-failure.ts` for its meaning. */
export type { ServiceSenderCredentialFailure };

/** The typed error of a credential read, so a caller can tell a permanent refusal from a retry. */
export class ServiceSenderCredentialError extends Error {
  constructor(readonly failure: ServiceSenderCredentialFailure) {
    super(`Service credential ${failure.kind}: ${failure.reason}`);
    this.name = SERVICE_SENDER_CREDENTIAL_ERROR_NAME;
  }
}

/**
 * The typed error a failed token read raises. A denial is STS policy and cannot be retried; every
 * other failure is a mint that may succeed on a later attempt. `code` is carried through so a
 * caller can classify the failure without reading the reason text.
 */
export function serviceSenderCredentialError(
  failure: StsTokenFailure
): ServiceSenderCredentialError {
  return new ServiceSenderCredentialError({
    kind: failure.deniedReason === undefined ? 'unavailable' : 'refused',
    reason: failure.deniedReason ?? failure.reason ?? 'mint_failed',
    ...(failure.code === undefined ? {} : { code: failure.code }),
  });
}

const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Whether an STS token of `environment` may go to `url`: a production token only over HTTPS, a
 * development token only to a loopback address, so neither leaves for a plaintext or remote host
 * by a configuration slip. The token's single audience keeps any other service from accepting it.
 */
function urlCarriesToken(url: string, environment: ServiceSenderStsEnvironment): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return environment === 'production'
    ? protocol === 'https:'
    : (protocol === 'http:' || protocol === 'https:') && LOOPBACK_HOSTS.includes(hostname);
}

/**
 * Whether `url` is the receiver's production origin: the same scheme, host and port (an explicit
 * default port included), with no userinfo, path, query or fragment that could name another target.
 */
function isProductionOriginUrl(url: string, origin: string): boolean {
  if (url.includes('?') || url.includes('#') || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return (
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.origin === origin &&
    parsed.pathname === '/'
  );
}

/**
 * Resolves one sender's switch once, from its configured value, its receiver URL and the runtime.
 * Confirmed Vercel production always resolves `sts`: a stale, missing or misspelled switch cannot
 * return that deployment to the shared credential. `webOnly` refuses `sts` outside the web build
 * for a scope STS grants only to the `web` workload.
 */
export function resolveServiceSenderAuth(config: {
  auth: string | undefined;
  url: string;
  productionOrigin?: string;
  runtime: VercelRuntime;
  webOnly?: boolean;
}): ServiceSenderAuth {
  const environment = stsEnvironmentOf(config.runtime);
  const auth = SenderAuthSchema.safeParse(environment === 'production' ? 'sts' : config.auth);
  if (!auth.success) return { kind: 'refused', reason: 'invalid_auth' };
  if (auth.data === 'legacy') return { kind: 'legacy' };
  if (environment === null) return { kind: 'refused', reason: 'sts_production_only' };
  if (config.webOnly === true && !isWebStsWorkload()) {
    return { kind: 'refused', reason: 'not_web_workload' };
  }
  const origin = environment === 'production' ? config.productionOrigin : undefined;
  const allowed =
    origin === undefined
      ? urlCarriesToken(config.url, environment)
      : isProductionOriginUrl(config.url, origin);
  if (!allowed) return { kind: 'refused', reason: 'insecure_url' };
  return { kind: 'sts', environment };
}

/** The message an operator sees for a refused switch; names the variable, never a credential. */
export function serviceSenderRefusalMessage(
  variable: string,
  reason: ServiceSenderRefusal
): string {
  switch (reason) {
    case 'invalid_auth':
      return `${variable} must be legacy or sts`;
    case 'sts_production_only':
      return `${variable}=sts is for Vercel production and local development only`;
    case 'insecure_url':
      return `${variable}=sts needs an allowed https receiver URL (loopback in local development)`;
    case 'not_web_workload':
      return `${variable}=sts is for the web app only; STS grants its scopes only to web`;
  }
}

/**
 * The credential headers of one request: the edge's legacy headers, or `Authorization: Bearer` with
 * a token for `request`. It throws rather than send a request without its credential: a refused
 * switch, or no token (the token client's closed reasons are logged under `label`, never a token or
 * an error message).
 */
export async function serviceSenderHeaders(config: {
  sender: ServiceSenderAuth;
  variable: string;
  label: string;
  request: ServiceTokenRequest;
  authorizationHeader?: string;
  legacyHeaders: () => Promise<Record<string, string>>;
}): Promise<Record<string, string>> {
  const { sender } = config;
  switch (sender.kind) {
    case 'legacy':
      return config.legacyHeaders();
    case 'refused':
      console.error(`${config.label}: invalid sender configuration; request refused`, {
        variable: config.variable,
        reason: sender.reason,
      });
      throw new ServiceSenderCredentialError({ kind: 'refused', reason: sender.reason });
    case 'sts': {
      // A dynamic import on purpose (as in o11y-client.ts): a `legacy` deployment never evaluates
      // the token client or the Vercel OIDC exchange, which a static import would load.
      const read = await import('./sts-service-tokens')
        .then(({ stsCallerToken, stsTokenFailure }) =>
          stsCallerToken(sender.environment, config.request).then(
            (token): ServiceSenderToken => ({ kind: 'token', token }),
            (error: unknown): ServiceSenderToken => ({
              kind: 'failed',
              failure: stsTokenFailure(error),
            })
          )
        )
        .catch((error: unknown): ServiceSenderToken => ({
          kind: 'failed',
          failure: { errorName: error instanceof Error ? error.name : typeof error },
        }));
      if (read.kind === 'failed') {
        console.error(`${config.label}: no STS token; request refused`, {
          variable: config.variable,
          ...read.failure,
        });
        throw serviceSenderCredentialError(read.failure);
      }
      return { [config.authorizationHeader ?? 'Authorization']: `Bearer ${read.token}` };
    }
  }
}
