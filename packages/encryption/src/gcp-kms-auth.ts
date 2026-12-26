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
 * Callers share this interface:
 *
 * - `apps/web` mints a keyless token through the existing Vercel OIDC -> GCP
 *   Workload Identity Federation exchange (`mintVercelWifAccessToken`) and wraps
 *   it with `createVercelWifAccessTokenSource`. It holds `cryptoKeyEncrypter`
 *   only.
 * - Cloudflare Workers (`git-token-service`, `cloud-agent-next`, `kiloclaw`)
 *   authenticate with native `federated_credentials` directly in `gcp-kms.ts`.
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
