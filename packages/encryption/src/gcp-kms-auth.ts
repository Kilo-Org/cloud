import { createSign } from 'node:crypto';
import { z } from 'zod';
import {
  GcpKmsAuthError,
  GcpKmsConfigurationError,
  GcpKmsError,
  GcpKmsTransientError,
} from './gcp-kms-errors';

/**
 * Bearer tokens for Cloud KMS.
 *
 * Two callers share this interface:
 *
 * - `apps/web` mints a keyless token through the existing Vercel OIDC -> GCP
 *   Workload Identity Federation exchange (`mintVercelWifAccessToken`) and wraps
 *   it with `createVercelWifAccessTokenSource`. It holds `cryptoKeyEncrypter`
 *   only.
 * - Cloudflare Workers (`git-token-service`, `cloud-agent-next`) sign a service
 *   account JWT and exchange it at Google's OAuth token endpoint with
 *   `createServiceAccountJwtTokenSource`. They hold `cryptoKeyDecrypter` only.
 *
 * The Cloud KMS client never mints a token itself, so the credential boundary
 * stays at the caller that already owns it.
 */

export type GcpFetch = typeof fetch;

/**
 * `expiresAt` is epoch milliseconds. A source must return a token that is safe
 * to place in an `Authorization` header and an expiry in the future.
 */
export type GcpAccessToken = {
  accessToken: string;
  expiresAt: number;
};

export type GcpAccessTokenSource = () => Promise<GcpAccessToken>;

/** The scope both Cloud KMS callers request. */
export const GCP_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWT_LIFETIME_SECONDS = 3600;
/** Backdate `iat` so an Exchange host whose clock runs ahead still accepts it. */
const JWT_CLOCK_SKEW_SECONDS = 30;
const FETCH_TIMEOUT_MS = 10_000;
/** Re-mint this long before expiry so a request never carries a stale token. */
export const GCP_TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Printable ASCII, so no whitespace, CR, LF, or NUL can reach `Headers.set`.
 * Google access tokens (`ya29...`) match this shape.
 */
export const GCP_BEARER_TOKEN_PATTERN = /^[\x21-\x7e]+$/u;

export const gcpBearerTokenSchema = z.string().regex(GCP_BEARER_TOKEN_PATTERN);

const accessTokenSchema = z.object({
  accessToken: gcpBearerTokenSchema,
  expiresAt: z.number().int().positive(),
});

const serviceAccountOptionsSchema = z.object({
  clientEmail: z.email(),
  privateKeyPem: z.string().min(1),
  scopes: z.array(z.string().min(1)).min(1),
  fetch: z.custom<GcpFetch>(value => typeof value === 'function').optional(),
  now: z.custom<() => number>(value => typeof value === 'function').optional(),
});

export type ServiceAccountJwtTokenSourceOptions = {
  clientEmail: string;
  /** PKCS#8 PEM. The caller keeps it in Infisical and never logs it. */
  privateKeyPem: string | Buffer;
  scopes: readonly string[];
  fetch?: GcpFetch;
  /** Test seam; production uses `Date.now`. */
  now?: () => number;
};

const tokenResponseSchema = z.object({
  access_token: gcpBearerTokenSchema,
  expires_in: z.number().positive(),
});

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.map(String).join('.')}: ${issue.message}`)
    .join('; ');
}

/**
 * Read only an HTTP status from a foreign error object, such as the Web
 * deployment's `VercelWifAuthError`. A missing status means the exchange never
 * received an answer, which is retryable.
 */
function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const status: unknown = Reflect.get(error, 'status');
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function createAssertion(
  clientEmail: string,
  privateKeyPem: string,
  scopes: readonly string[],
  issuedAtSeconds: number
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      iss: clientEmail,
      scope: scopes.join(' '),
      aud: OAUTH_TOKEN_URL,
      iat: issuedAtSeconds,
      exp: issuedAtSeconds + JWT_LIFETIME_SECONDS,
    })
  ).toString('base64url');
  const signingInput = `${header}.${claims}`;

  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  let signature: Buffer;
  try {
    signature = signer.sign(privateKeyPem);
  } catch {
    throw new GcpKmsAuthError('Service account key could not sign the token assertion');
  }
  return `${signingInput}.${signature.toString('base64url')}`;
}

/**
 * A short-lived OAuth2 access token for one service account.
 *
 * The JWT assertion is signed locally with RS256; only the assertion reaches
 * Google. A failed exchange caches nothing, so the next call retries it. A
 * successful token is reused until the expiry margin. Only a credential refusal
 * is non-retryable; a rate limit, a 5xx, or a transport failure is transient.
 */
export function createServiceAccountJwtTokenSource(
  options: ServiceAccountJwtTokenSourceOptions
): GcpAccessTokenSource {
  const parsed = serviceAccountOptionsSchema.safeParse({
    ...options,
    privateKeyPem:
      typeof options.privateKeyPem === 'string'
        ? options.privateKeyPem
        : options.privateKeyPem.toString('utf8'),
  });
  if (!parsed.success) {
    throw new GcpKmsConfigurationError(
      `Invalid service account token source options: ${describeIssues(parsed.error)}`
    );
  }

  const { clientEmail, privateKeyPem, scopes } = parsed.data;
  const fetchImpl = parsed.data.fetch ?? fetch;
  const now = parsed.data.now ?? Date.now;

  let cached: GcpAccessToken | undefined;
  let inflight: Promise<GcpAccessToken> | undefined;

  async function exchange(): Promise<GcpAccessToken> {
    const issuedAtSeconds = Math.floor(now() / 1000) - JWT_CLOCK_SKEW_SECONDS;
    const assertion = createAssertion(clientEmail, privateKeyPem, scopes, issuedAtSeconds);

    let response: Response;
    try {
      response = await fetchImpl(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new GcpKmsTransientError('Service account token exchange did not complete');
    }

    if (response.status >= 300 && response.status < 400) {
      throw new GcpKmsAuthError(
        'Service account token exchange redirected the request',
        response.status
      );
    }
    if (response.status === 429 || response.status >= 500) {
      throw new GcpKmsTransientError(
        'Service account token exchange is unavailable',
        response.status
      );
    }
    if (!response.ok) {
      throw new GcpKmsAuthError('Service account token exchange was refused', response.status);
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new GcpKmsTransientError('Service account token exchange did not complete');
    }

    let payload: z.infer<typeof tokenResponseSchema>;
    try {
      payload = tokenResponseSchema.parse(JSON.parse(text) as unknown);
    } catch {
      throw new GcpKmsAuthError('Service account token exchange returned an unusable response');
    }

    const expiresAt = now() + payload.expires_in * 1000;
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new GcpKmsAuthError('Service account token exchange returned an expired token');
    }
    return { accessToken: payload.access_token, expiresAt };
  }

  return async () => {
    if (cached && cached.expiresAt - GCP_TOKEN_EXPIRY_MARGIN_MS > now()) return cached;
    if (inflight) return inflight;

    const pending = exchange().then(
      token => {
        cached = token;
        inflight = undefined;
        return token;
      },
      error => {
        inflight = undefined;
        throw error;
      }
    );
    inflight = pending;
    return pending;
  };
}

export type VercelWifTokenMinter = (options: {
  serviceAccountEmail: string;
  scopes: string[];
}) => Promise<GcpAccessToken>;

export type VercelWifAccessTokenSourceOptions = {
  serviceAccountEmail: string;
  /**
   * `mintVercelWifAccessToken` from `apps/web/src/lib/gcp/vercel-wif-auth.ts`.
   * Injected so this package does not import `@vercel/oidc` or `server-only`.
   */
  mint: VercelWifTokenMinter;
};

/**
 * Wrap the Web deployment's proven Vercel OIDC -> WIF token minter as a token
 * source. The minter owns the OIDC exchange, STS exchange, impersonation, and
 * its own access-token cache; this adapter pins the Cloud KMS scope, rejects a
 * token that is expired or not safe to send, and preserves the retryable split:
 * only a credential refusal is non-retryable.
 */
export function createVercelWifAccessTokenSource(
  options: VercelWifAccessTokenSourceOptions
): GcpAccessTokenSource {
  if (typeof options.mint !== 'function') {
    throw new GcpKmsConfigurationError('Vercel WIF token minter is required');
  }
  const serviceAccountEmail = z.email().safeParse(options.serviceAccountEmail);
  if (!serviceAccountEmail.success) {
    throw new GcpKmsConfigurationError('Vercel WIF service account email is invalid');
  }

  return async () => {
    let token: GcpAccessToken;
    try {
      token = await options.mint({
        serviceAccountEmail: serviceAccountEmail.data,
        scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      });
    } catch (error) {
      if (error instanceof GcpKmsError) throw error;
      const status = errorStatus(error);
      if (status === undefined || status === 429 || status >= 500) {
        throw new GcpKmsTransientError('Vercel WIF token exchange did not complete', status);
      }
      throw new GcpKmsAuthError('Vercel WIF token exchange was refused', status);
    }

    const parsed = accessTokenSchema.safeParse(token);
    if (!parsed.success) {
      throw new GcpKmsAuthError('Vercel WIF token source returned an unusable access token');
    }
    if (parsed.data.expiresAt <= Date.now()) {
      throw new GcpKmsAuthError('Vercel WIF token source returned an expired access token');
    }
    return parsed.data;
  };
}
