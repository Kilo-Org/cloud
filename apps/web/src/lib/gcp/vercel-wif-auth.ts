import 'server-only';
import { getVercelOidcToken } from '@vercel/oidc';
import { OAuth2Client, type gaxios } from 'google-auth-library';
import { z } from 'zod';

/**
 * Keyless GCP access for the Web deployment.
 *
 * The deployment exchanges its Vercel OIDC token through Workload Identity
 * Federation (WIF) and impersonates a target service account, so production
 * carries no Google service-account key. Only an error stage and an HTTP status
 * leave this module; the Vercel token and both exchanged tokens never reach a
 * log or an error message.
 */

/**
 * The WIF provider resource name. The provider accepts only its default
 * audience, so the Vercel token must be exchanged for this exact audience: a
 * token minted for the plain team audience is rejected by GCP.
 */
const WIF_PROVIDER_RESOURCE =
  '//iam.googleapis.com/projects/1000529458754/locations/global/workloadIdentityPools/vercel-oidc/providers/kilocode';

/** The https form of the provider resource name, used as the Vercel token audience. */
export const GCP_VERCEL_WIF_AUDIENCE = `https:${WIF_PROVIDER_RESOURCE}`;

/** Vercel's custom-audience exchange, the endpoint `getVercelOidcToken({ audience })` calls. */
const VERCEL_OIDC_EXCHANGE_URL = 'https://oidc.vercel.com/~token';
const STS_TOKEN_URL = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS_URL = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';
/** The federated token itself needs this scope to impersonate a service account. */
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

/** Abort budget for the Vercel exchange and both Google exchanges. */
const GOOGLE_FETCH_TIMEOUT_MS = 10_000;

/** Refresh a cached access token this long before its real expiry. */
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

export type VercelWifAuthStage = 'oidc' | 'sts' | 'impersonation';

/**
 * A keyless-auth failure that names only the stage and, when a provider
 * answered, the HTTP status. It deliberately keeps no `cause` and no response
 * body: both can echo the Vercel token or an exchanged access token.
 */
export class VercelWifAuthError extends Error {
  readonly stage: VercelWifAuthStage;
  readonly status: number | undefined;

  constructor(stage: VercelWifAuthStage, status?: number) {
    super(
      status === undefined
        ? `Vercel WIF ${stage} failed`
        : `Vercel WIF ${stage} failed (status ${status})`
    );
    this.name = 'VercelWifAuthError';
    this.stage = stage;
    this.status = status;
  }
}

const optionsSchema = z.object({
  serviceAccountEmail: z.email(),
  scopes: z.array(z.string().min(1)).min(1),
});

export type VercelWifAuthOptions = z.infer<typeof optionsSchema>;

export type VercelWifAccessToken = { accessToken: string; expiresAt: number };

const subjectTokenResponseSchema = z.object({ token: z.string().min(1) });

/**
 * A token that is safe to place in an HTTP `Authorization` header: printable
 * ASCII, so no whitespace, CR, LF, NUL, or other control character can reach
 * `Headers.set`. Google access tokens (`ya29...`) match this charset.
 */
const bearerTokenSchema = z.string().regex(/^[\x21-\x7e]+$/);

const stsResponseSchema = z.object({ access_token: bearerTokenSchema });

const impersonationResponseSchema = z.object({
  accessToken: bearerTokenSchema,
  expireTime: z.iso.datetime({ offset: true }),
});

/**
 * Access tokens are cached per service account and scope set. A failed exchange
 * caches nothing, so the next caller retries it.
 */
type VercelWifCaches = {
  accessTokenCache: Map<string, VercelWifAccessToken>;
  inflightExchanges: Map<string, Promise<VercelWifAccessToken>>;
};

declare global {
  var __kiloVercelWifCaches: VercelWifCaches | undefined;
}

const { accessTokenCache, inflightExchanges } = (globalThis.__kiloVercelWifCaches ??= {
  accessTokenCache: new Map(),
  inflightExchanges: new Map(),
});

function cacheKey({ serviceAccountEmail, scopes }: VercelWifAuthOptions): string {
  return `${serviceAccountEmail}\n${scopes.join(' ')}`;
}

/**
 * Resolve `pending` within `timeoutMs`. Every HTTP call carries its own abort
 * signal, but a transport that ignores one must not leave callers waiting on
 * the shared in-flight exchange forever.
 */
async function withDeadline<T>(pending: Promise<T>, timeoutMs: number): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error('deadline')), timeoutMs);
  try {
    return await Promise.race([pending, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exchange the function's own Vercel OIDC token for the provider audience. The
 * request mirrors the repository's Vercel exchange transport: the base token
 * travels in the body, so a redirect is never followed and the fetch aborts at
 * the HTTP boundary.
 */
async function requestSubjectToken(): Promise<string> {
  const baseToken = z
    .string()
    .min(1)
    .parse(await getVercelOidcToken());
  const response = await fetch(VERCEL_OIDC_EXCHANGE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token: baseToken, aud: GCP_VERCEL_WIF_AUDIENCE }),
    redirect: 'manual',
    signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new VercelWifAuthError('oidc', response.status);
  try {
    return subjectTokenResponseSchema.parse(await response.json()).token;
  } catch {
    throw new VercelWifAuthError('oidc');
  }
}

async function getSubjectToken(): Promise<string> {
  try {
    return await withDeadline(requestSubjectToken(), GOOGLE_FETCH_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof VercelWifAuthError) throw error;
    throw new VercelWifAuthError('oidc');
  }
}

async function exchangeForFederatedToken(subjectToken: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(STS_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        audience: WIF_PROVIDER_RESOURCE,
        scope: CLOUD_PLATFORM_SCOPE,
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        subject_token: subjectToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      }),
      signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new VercelWifAuthError('sts');
  }
  if (!response.ok) throw new VercelWifAuthError('sts', response.status);
  try {
    return stsResponseSchema.parse(await response.json()).access_token;
  } catch {
    throw new VercelWifAuthError('sts');
  }
}

async function impersonate(
  options: VercelWifAuthOptions,
  federatedToken: string
): Promise<VercelWifAccessToken> {
  let response: Response;
  try {
    response = await fetch(
      `${IAM_CREDENTIALS_URL}/${options.serviceAccountEmail}:generateAccessToken`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${federatedToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: options.scopes }),
        signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
      }
    );
  } catch {
    throw new VercelWifAuthError('impersonation');
  }
  if (!response.ok) throw new VercelWifAuthError('impersonation', response.status);
  let payload: z.infer<typeof impersonationResponseSchema>;
  try {
    payload = impersonationResponseSchema.parse(await response.json());
  } catch {
    throw new VercelWifAuthError('impersonation');
  }
  const expiresAt = Date.parse(payload.expireTime);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new VercelWifAuthError('impersonation');
  }
  return { accessToken: payload.accessToken, expiresAt };
}

async function exchange(options: VercelWifAuthOptions): Promise<VercelWifAccessToken> {
  const subjectToken = await getSubjectToken();
  const federatedToken = await exchangeForFederatedToken(subjectToken);
  return impersonate(options, federatedToken);
}

/**
 * Exchange the deployment's Vercel OIDC token for a GCP access token of
 * `serviceAccountEmail`. Concurrent callers share one exchange; a cached token
 * is reused until the expiry margin.
 */
export async function mintVercelWifAccessToken(
  options: VercelWifAuthOptions
): Promise<VercelWifAccessToken> {
  const valid = optionsSchema.parse(options);
  const key = cacheKey(valid);

  const cached = accessTokenCache.get(key);
  if (cached && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) return cached;

  const inflight = inflightExchanges.get(key);
  if (inflight) return inflight;

  const pending = exchange(valid).then(
    token => {
      if (inflightExchanges.get(key) === pending) {
        accessTokenCache.set(key, token);
        inflightExchanges.delete(key);
      }
      return token;
    },
    error => {
      if (inflightExchanges.get(key) === pending) inflightExchanges.delete(key);
      throw error;
    }
  );
  inflightExchanges.set(key, pending);
  return pending;
}

/** Whether an upstream failure is a credential refusal worth one fresh token. */
function isAuthRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const response = Reflect.get(error, 'response');
  if (typeof response !== 'object' || response === null) return false;
  const status = Reflect.get(response, 'status');
  return status === 401 || status === 403;
}

/**
 * A google-auth-library client whose every request carries a token minted by
 * this module. `@googleapis/androidpublisher` sends through it, so the caller
 * needs no static key.
 *
 * Each request keeps its own token instead of a shared `credentials` field: a
 * refused token is evicted by identity, so a concurrent request that already
 * minted a fresh one keeps it. A refusal of the retry token evicts that token
 * too, so a known-refused credential never stays cached.
 */
class VercelWifAuthClient extends OAuth2Client {
  readonly #options: VercelWifAuthOptions;

  constructor(options: VercelWifAuthOptions) {
    super();
    this.#options = options;
  }

  override async getRequestHeaders(): Promise<Headers> {
    const { accessToken } = await mintVercelWifAccessToken(this.#options);
    return new Headers({ Authorization: `Bearer ${accessToken}` });
  }

  override request<T>(opts: gaxios.GaxiosOptions): gaxios.GaxiosPromise<T> {
    return this.#send<T>(opts);
  }

  async #send<T>(opts: gaxios.GaxiosOptions): Promise<gaxios.GaxiosResponse<T>> {
    const sent = await mintVercelWifAccessToken(this.#options);
    try {
      return await this.#dispatch<T>(opts, sent.accessToken);
    } catch (error) {
      if (!isAuthRefusal(error)) throw error;
      invalidateVercelWifAccessToken(this.#options, sent.accessToken);
      const retry = await mintVercelWifAccessToken(this.#options);
      try {
        return await this.#dispatch<T>(opts, retry.accessToken);
      } catch (retryError) {
        if (isAuthRefusal(retryError)) {
          invalidateVercelWifAccessToken(this.#options, retry.accessToken);
        }
        throw retryError;
      }
    }
  }

  async #dispatch<T>(
    opts: gaxios.GaxiosOptions,
    accessToken: string
  ): Promise<gaxios.GaxiosResponse<T>> {
    const headers = new Headers(opts.headers);
    headers.set('Authorization', `Bearer ${accessToken}`);
    return this.transporter.request<T>({ ...opts, headers });
  }
}

/** Build a google-auth-library client that mints its bearer token through WIF. */
export function createVercelWifAuthClient(options: VercelWifAuthOptions): OAuth2Client {
  return new VercelWifAuthClient(optionsSchema.parse(options));
}

/**
 * Drop the cached token for this service account and scope set, but only while
 * it still holds `rejectedToken`. A concurrent caller may already have replaced
 * the entry with a fresh token; that entry must survive a late refusal of the
 * old one.
 */
export function invalidateVercelWifAccessToken(
  options: VercelWifAuthOptions,
  rejectedToken: string
): void {
  const key = cacheKey(optionsSchema.parse(options));
  if (accessTokenCache.get(key)?.accessToken === rejectedToken) {
    accessTokenCache.delete(key);
  }
}

/** Exported for tests: clear the cache so each test exercises a cold start. */
export function resetVercelWifAuthCacheForTests(): void {
  accessTokenCache.clear();
  inflightExchanges.clear();
}
