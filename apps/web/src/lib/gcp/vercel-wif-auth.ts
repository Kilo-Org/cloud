import 'server-only';
import { getVercelOidcToken } from '@vercel/oidc';
import { OAuth2Client } from 'google-auth-library';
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
 * audience, so `getVercelOidcToken` must mint with this exact audience: a token
 * minted for the plain team audience is rejected by GCP.
 */
const WIF_PROVIDER_RESOURCE =
  '//iam.googleapis.com/projects/1000529458754/locations/global/workloadIdentityPools/vercel-oidc/providers/kilocode';

/** The https form of the provider resource name, used as the Vercel token audience. */
export const GCP_VERCEL_WIF_AUDIENCE = `https:${WIF_PROVIDER_RESOURCE}`;

const STS_TOKEN_URL = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS_URL = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';
/** The federated token itself needs this scope to impersonate a service account. */
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

/** Abort budget for the Vercel token and both Google exchanges. */
const GOOGLE_FETCH_TIMEOUT_MS = 10_000;

/** Refresh a cached access token this long before its real expiry. */
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

export type VercelWifAuthStage = 'oidc' | 'sts' | 'impersonation';

/**
 * A keyless-auth failure that names only the stage and, when Google answered,
 * the HTTP status. It deliberately keeps no `cause` and no response body: both
 * can echo the Vercel token or an exchanged access token.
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

const stsResponseSchema = z.object({ access_token: z.string().min(1) });

const impersonationResponseSchema = z.object({
  accessToken: z.string().min(1),
  expireTime: z.iso.datetime({ offset: true }),
});

/**
 * Access tokens are cached per service account and scope set. A failed exchange
 * caches nothing, so the next caller retries it.
 */
const accessTokenCache = new Map<string, VercelWifAccessToken>();
const inflightExchanges = new Map<string, Promise<VercelWifAccessToken>>();

function cacheKey({ serviceAccountEmail, scopes }: VercelWifAuthOptions): string {
  return `${serviceAccountEmail}\n${scopes.join(' ')}`;
}

/**
 * Resolve `pending` within `timeoutMs`. `getVercelOidcToken` fetches without an
 * abort signal, so a stalled Vercel request would otherwise leave every WIF
 * caller waiting forever on the shared in-flight exchange.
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

async function getSubjectToken(): Promise<string> {
  try {
    const token = await withDeadline(
      getVercelOidcToken({ audience: GCP_VERCEL_WIF_AUDIENCE }),
      GOOGLE_FETCH_TIMEOUT_MS
    );
    return z.string().min(1).parse(token);
  } catch {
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
      accessTokenCache.set(key, token);
      inflightExchanges.delete(key);
      return token;
    },
    error => {
      inflightExchanges.delete(key);
      throw error;
    }
  );
  inflightExchanges.set(key, pending);
  return pending;
}

/**
 * Build a google-auth-library client that mints its bearer token through WIF.
 * `@googleapis/androidpublisher` refreshes through it, so the caller needs no
 * static key. `forceRefreshOnFailure` makes the client mint again after a
 * 401/403 instead of replaying a token whose `expiry_date` is still ahead.
 */
export function createVercelWifAuthClient(options: VercelWifAuthOptions): OAuth2Client {
  const valid = optionsSchema.parse(options);
  const authClient = new OAuth2Client({ forceRefreshOnFailure: true });
  authClient.refreshHandler = async () => {
    const refusedToken = authClient.credentials.access_token;
    // Evict the token the client just presented, never a newer one another
    // caller may already have minted.
    if (refusedToken) invalidateVercelWifAccessToken(valid, refusedToken);
    const { accessToken, expiresAt } = await mintVercelWifAccessToken(valid);
    return { access_token: accessToken, expiry_date: expiresAt };
  };
  return authClient;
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
