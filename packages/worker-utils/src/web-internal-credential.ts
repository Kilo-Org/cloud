import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { isLoopbackHostname } from '@kilocode/app-shared/utils';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { readStsToken } from './sts-sender';

/**
 * The credential a Worker presents to one of the web app's `/api/internal/*` routes (design 6.5:
 * the shared internal API secret moves to STS service tokens, one scope per sender boundary).
 *
 * The deployment selects the credential (`webInternalSender`):
 * - production: an STS service token for the route's scope, minted over the Worker's `STS` binding
 *   and sent as `Authorization: Bearer`. The legacy secret is never read; a Worker without the
 *   binding sends nothing.
 * - the local development stack (an `STS` binding to the loopback `LOCAL_STS_ISSUER`): the same
 *   STS token, minted by `sts-local`.
 * - any other development deployment, such as a standalone `wrangler dev` without STS: the route's
 *   legacy shared-secret header.
 */
export type WebInternalAuthEnv = {
  /** `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`. */
  STS?: MintBinding;
  /**
   * `STS_URL`: the loopback issuer `sts-local` serves names the local development stack, whose
   * web app is on `http://localhost:<port>`; a deployed block never names it.
   */
  STS_ISSUER?: string;
};

/** The credential a deployment sends, and the STS environment that mints it. */
export type WebInternalSender = WebInternalAuthEnv & { auth: 'sts' | 'legacy' };

/**
 * The sender of a deployment: production always sends STS; outside it, only the local development
 * stack, whose `STS` binding reaches the loopback issuer, does. The caller owns the production
 * test, because each Worker names its deployment environment.
 */
export function webInternalSender(env: WebInternalAuthEnv, production: boolean): WebInternalSender {
  // Production sends only to `WEB_PRODUCTION_ORIGINS`: dropping the loopback issuer leaves no
  // path for the local origin allowance below.
  if (production) return { auth: 'sts', STS: env.STS };
  const local = env.STS !== undefined && env.STS_ISSUER === LOCAL_STS_ISSUER;
  return { auth: local ? 'sts' : 'legacy', STS: env.STS, STS_ISSUER: env.STS_ISSUER };
}

// The web-app sender scopes live in `@kilocode/sts-contracts`; re-exported here for the senders
// that import them beside the credential helper.
export {
  STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE,
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  STS_WEB_COMPUTE_BALANCE_ALERT,
  STS_WEB_SCIM_SYNC,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
  STS_WEB_USAGE_RECEIPTS_READ,
  STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  STS_WEB_USER_DATA_EXPORT_READY,
} from '@kilocode/sts-contracts';

export type WebInternalCredentialFailure =
  /** `sts` mode on a Worker deployed without the `STS` binding. */
  | 'sts_binding_missing'
  /** `sts` mode targeting a URL outside the web app's production origins. */
  | 'origin_mismatch'
  /** STS refused the token; a policy, identity or registry change fixes it, waiting does not. */
  | 'token_denied'
  /** STS gave no token in time; a later attempt may succeed. */
  | 'token_unavailable'
  /** `legacy` mode with an empty secret. */
  | 'secret_missing';

/**
 * The web app's production origins: `app.kilo.ai`, and the `api.kilo.ai` alias that
 * `KILOCODE_BACKEND_BASE_URL` names. A `web` STS token goes to these origins and nowhere else.
 */
export const WEB_PRODUCTION_ORIGINS: readonly string[] = [
  'https://app.kilo.ai',
  'https://api.kilo.ai',
];

/**
 * True when `url` is on a web production origin. A URL carrying a username or password never is:
 * the token would reach whatever host remains after the credentials are stripped.
 */
export function isWebProductionOrigin(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.username === '' &&
      parsed.password === '' &&
      WEB_PRODUCTION_ORIGINS.includes(parsed.origin)
    );
  } catch {
    return false;
  }
}

/**
 * A loopback `http://localhost:<port>` or `http://127.0.0.1:<port>` origin. Only a local
 * development stack names the loopback STS, so this never widens a deployed sender's pin.
 */
export function isLocalWebOrigin(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.protocol === 'http:' &&
      parsed.port !== '' &&
      isLoopbackHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** The resolved credential: an STS token, the legacy secret, or why there is neither. */
export type WebInternalServiceCredential =
  | { kind: 'sts'; token: string }
  | { kind: 'legacy'; secret: string }
  | { kind: 'unavailable'; reason: WebInternalCredentialFailure };

/** The same credential as the header a request carries. */
export type WebInternalCredential =
  | { kind: 'ready'; header: string; value: string }
  | { kind: 'unavailable'; reason: WebInternalCredentialFailure };

export type LegacyWebInternalCredential = {
  /** The header the route's legacy check reads: `x-internal-api-key`, `X-Internal-Secret`, … */
  header: string;
  /** Read only in `legacy` mode. A rejection propagates, as the secret read did before. */
  secret: () => Promise<string | null | undefined>;
  /** Formats the header value; the identity by default. */
  format?: (secret: string) => string;
};

function unavailable(
  target: ServiceTokenRequest,
  reason: WebInternalCredentialFailure,
  detail: Record<string, string | number> = {}
): { kind: 'unavailable'; reason: WebInternalCredentialFailure } {
  // One line per failed credential, so a mint-failure monitor can count them by scope. The token,
  // the secret and the error message never appear.
  console.warn(
    JSON.stringify({
      event: 'web_internal_credential_unavailable',
      audience: target.audience,
      scope: target.scope,
      reason,
      ...detail,
    })
  );
  return { kind: 'unavailable', reason };
}

/**
 * The credential for one request to a web `/api/internal/*` route. In `sts` mode a warm token is a
 * memory read; a cold one waits for one mint over the binding (at most the client's attempt
 * timeout). The callers are queue consumers, alarms and crons, not user requests, so the read
 * waits for a renewal it starts rather than handing it to `waitUntil`. `secret` is read only in
 * `legacy` mode; a rejection propagates, as the secret read did before. `url` is the target of the
 * request: when given in `sts` mode, a URL outside `WEB_PRODUCTION_ORIGINS` refuses before any
 * mint, so a token never leaves for another origin; a loopback web app is allowed only when the
 * deployment names the loopback STS (`LOCAL_STS_ISSUER`), which no deployed block does. Absent,
 * the caller owns that pin. `options` aborts the wait and hands a renewal to the invocation.
 */
export async function resolveWebInternalCredential(
  sender: WebInternalSender,
  target: ServiceTokenRequest,
  secret: () => Promise<string | null | undefined>,
  url: string | undefined,
  options: WebCredentialOptions
): Promise<WebInternalServiceCredential> {
  if (sender.auth === 'legacy') {
    const signal = options.signal;
    if (signal?.aborted) return unavailable(target, 'secret_missing');
    let value: string | null | undefined;
    if (signal === undefined) {
      value = await secret();
    } else {
      const aborted = Promise.withResolvers<null>();
      const onAbort = () => aborted.resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
      let read: Promise<string | null | undefined> | undefined;
      try {
        read = secret();
        if (signal.aborted) {
          void read.catch(() => undefined);
          return unavailable(target, 'secret_missing');
        }
        value = await Promise.race([read, aborted.promise]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
      if (signal.aborted) {
        void read.catch(() => undefined);
        return unavailable(target, 'secret_missing');
      }
    }
    return value ? { kind: 'legacy', secret: value } : unavailable(target, 'secret_missing');
  }
  return resolveWebStsCredential(sender, target, url, options);
}

type WebStsEnv = Pick<WebInternalAuthEnv, 'STS' | 'STS_ISSUER'>;
type WebCredentialOptions = {
  ctx?: ServiceTokensExecutionContext;
  signal?: AbortSignal;
  brokerProof: BrokerProofOptions | (() => BrokerProofOptions);
};

async function resolveWebStsCredential(
  env: WebStsEnv,
  target: ServiceTokenRequest,
  url: string | undefined,
  options: WebCredentialOptions
): Promise<Exclude<WebInternalServiceCredential, { kind: 'legacy' }>> {
  // Production is pinned to `WEB_PRODUCTION_ORIGINS`: only a local development stack, which names
  // the loopback STS issuer, may send its token to its own loopback web app.
  if (url !== undefined && !isWebProductionOrigin(url)) {
    const local = env.STS_ISSUER === LOCAL_STS_ISSUER && isLocalWebOrigin(url);
    if (!local) return unavailable(target, 'origin_mismatch');
  }
  if (env.STS === undefined) return unavailable(target, 'sts_binding_missing');
  const proof = options.brokerProof;
  const read = await readStsToken(env.STS, target, options.ctx, {
    signal: options.signal,
    brokerProof: typeof proof === 'function' ? proof() : proof,
  });
  if (read.kind === 'token') return { kind: 'sts', token: read.token };
  switch (read.reason) {
    case 'sts_binding_missing':
      return unavailable(target, 'sts_binding_missing');
    case 'token_denied':
      return unavailable(target, 'token_denied', {
        denied_reason: read.deniedReason ?? 'unknown',
      });
    case 'token_unavailable':
      return unavailable(
        target,
        'token_unavailable',
        read.errorName === undefined
          ? { retry_after_seconds: read.retryAfterSeconds ?? 0 }
          : { error_name: read.errorName }
      );
  }
}

/** A scoped STS bearer for a web internal route, with no legacy credential path. */
export async function webStsCredential(
  env: WebStsEnv,
  target: ServiceTokenRequest,
  url: string,
  options: WebCredentialOptions
): Promise<WebInternalCredential> {
  const credential = await resolveWebStsCredential(env, target, url, options);
  return credential.kind === 'sts'
    ? { kind: 'ready', header: 'authorization', value: `Bearer ${credential.token}` }
    : credential;
}

/** `resolveWebInternalCredential` as the header of the route: a bearer, or the legacy header. */
export async function webInternalCredential(
  sender: WebInternalSender,
  target: ServiceTokenRequest,
  legacy: LegacyWebInternalCredential,
  url: string | undefined,
  options: WebCredentialOptions
): Promise<WebInternalCredential> {
  const credential = await resolveWebInternalCredential(
    sender,
    target,
    legacy.secret,
    url,
    options
  );
  switch (credential.kind) {
    case 'sts':
      return { kind: 'ready', header: 'authorization', value: `Bearer ${credential.token}` };
    case 'legacy':
      return {
        kind: 'ready',
        header: legacy.header,
        value: legacy.format?.(credential.secret) ?? credential.secret,
      };
    case 'unavailable':
      return credential;
  }
}
