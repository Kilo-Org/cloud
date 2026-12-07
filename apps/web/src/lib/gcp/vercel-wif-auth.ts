import 'server-only';
import { getVercelOidcToken } from '@vercel/oidc';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';

/**
 * Keyless GCP access for the Web deployment.
 *
 * The deployment exchanges its Vercel OIDC token through Workload Identity
 * Federation (WIF) and impersonates a target service account, so production
 * carries no Google service-account key. Only HTTP status codes leave this
 * module; the Vercel token and both exchanged tokens never reach a log.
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

/** Abort budget for both exchanges. */
const GOOGLE_FETCH_TIMEOUT_MS = 10_000;

/** Refresh a cached access token this long before its real expiry. */
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const optionsSchema = z.object({
  serviceAccountEmail: z.email(),
  scopes: z.array(z.string().min(1)).min(1),
});

export type VercelWifAuthOptions = z.infer<typeof optionsSchema>;

export type VercelWifAccessToken = { accessToken: string; expiresAt: number };

const stsResponseSchema = z.object({ access_token: z.string().min(1) });

const impersonationResponseSchema = z.object({
  accessToken: z.string().min(1),
  expireTime: z.coerce.date(),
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

async function exchange(options: VercelWifAuthOptions): Promise<VercelWifAccessToken> {
  const subjectToken = z
    .string()
    .min(1)
    .parse(await getVercelOidcToken({ audience: GCP_VERCEL_WIF_AUDIENCE }));

  const stsResponse = await fetch(STS_TOKEN_URL, {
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
  if (!stsResponse.ok) {
    throw new Error(`Google STS token exchange returned ${stsResponse.status}`);
  }
  const { access_token: federatedToken } = stsResponseSchema.parse(await stsResponse.json());

  const impersonationResponse = await fetch(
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
  if (!impersonationResponse.ok) {
    throw new Error(
      `Google service account impersonation returned ${impersonationResponse.status}`
    );
  }
  const { accessToken, expireTime } = impersonationResponseSchema.parse(
    await impersonationResponse.json()
  );
  return { accessToken, expiresAt: expireTime.getTime() };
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
 * static key.
 */
export function createVercelWifAuthClient(options: VercelWifAuthOptions): OAuth2Client {
  const valid = optionsSchema.parse(options);
  const authClient = new OAuth2Client();
  authClient.refreshHandler = async () => {
    const { accessToken, expiresAt } = await mintVercelWifAccessToken(valid);
    return { access_token: accessToken, expiry_date: expiresAt };
  };
  return authClient;
}

/**
 * Drop the cached token for `serviceAccountEmail` after Google refused it, so
 * the next caller mints a new one instead of replaying a rejected credential.
 */
export function invalidateVercelWifAccessToken(serviceAccountEmail: string): void {
  const prefix = `${serviceAccountEmail}\n`;
  for (const key of accessTokenCache.keys()) {
    if (key.startsWith(prefix)) accessTokenCache.delete(key);
  }
}

/** Exported for tests: clear the cache so each test exercises a cold start. */
export function resetVercelWifAuthCacheForTests(): void {
  accessTokenCache.clear();
  inflightExchanges.clear();
}
