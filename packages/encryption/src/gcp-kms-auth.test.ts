import { describe, expect, test } from 'vitest';
import {
  GCP_BEARER_TOKEN_PATTERN,
  GCP_CLOUD_PLATFORM_SCOPE,
  GCP_TOKEN_EXPIRY_MARGIN_MS,
  createVercelWifAccessTokenSource,
  gcpBearerTokenSchema,
} from './gcp-kms-auth';
import { GcpKmsAuthError, GcpKmsConfigurationError, GcpKmsTransientError } from './gcp-kms-errors';

const CLIENT_EMAIL = 'kms-reader@example.invalid';
const ACCESS_TOKEN = 'ya29.service-account-token';

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to fail');
}

describe('shared Google OAuth constants', () => {
  test('pins the shared Google OAuth constants and bearer-token validation', () => {
    expect(GCP_CLOUD_PLATFORM_SCOPE).toBe('https://www.googleapis.com/auth/cloud-platform');
    expect(GCP_TOKEN_EXPIRY_MARGIN_MS).toBe(5 * 60 * 1000);
    expect(GCP_BEARER_TOKEN_PATTERN.test(ACCESS_TOKEN)).toBe(true);
    expect(gcpBearerTokenSchema.safeParse(ACCESS_TOKEN).success).toBe(true);
    expect(gcpBearerTokenSchema.safeParse('invalid token').success).toBe(false);
    expect(gcpBearerTokenSchema.safeParse('invalid\ntoken').success).toBe(false);
  });
});

describe('Vercel WIF token source adapter', () => {
  test('mints with the Cloud KMS scope for the configured service account', async () => {
    const calls: { serviceAccountEmail: string; scopes: string[] }[] = [];
    const source = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async options => {
        calls.push(options);
        return { accessToken: ACCESS_TOKEN, expiresAt: Date.now() + 3_600_000 };
      },
    });

    await expect(source()).resolves.toMatchObject({ accessToken: ACCESS_TOKEN });
    expect(calls).toEqual([
      { serviceAccountEmail: CLIENT_EMAIL, scopes: [GCP_CLOUD_PLATFORM_SCOPE] },
    ]);
  });

  test.each([
    { name: 'a rate limit', status: 429 },
    { name: 'a server failure', status: 503 },
  ])('preserves $name as retryable', async ({ status }) => {
    const source = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async () => {
        throw Object.assign(new Error('upstream'), { status });
      },
    });

    const error = await captureRejection(source());
    expect(error).toBeInstanceOf(GcpKmsTransientError);
    expect(error).toMatchObject({ status, retryable: true });
  });

  test('treats a minter failure without a status as retryable', async () => {
    const source = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async () => {
        throw new Error('no answer');
      },
    });

    const error = await captureRejection(source());
    expect(error).toBeInstanceOf(GcpKmsTransientError);
    expect(error).toMatchObject({ retryable: true });
  });

  test('keeps a credential refusal non-retryable', async () => {
    const source = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async () => {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      },
    });

    const error = await captureRejection(source());
    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({ status: 403, retryable: false });
  });

  test('rejects an unusable or expired minted token', async () => {
    const invalid = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async () => ({ accessToken: 'bad token\n', expiresAt: Date.now() + 1_000 }),
    });
    await expect(invalid()).rejects.toBeInstanceOf(GcpKmsAuthError);

    const expired = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async () => ({ accessToken: ACCESS_TOKEN, expiresAt: Date.now() - 1 }),
    });
    await expect(expired()).rejects.toBeInstanceOf(GcpKmsAuthError);
  });

  test('rejects an invalid service account email at construction', () => {
    expect(() =>
      createVercelWifAccessTokenSource({
        serviceAccountEmail: 'not-an-email',
        mint: async () => ({ accessToken: ACCESS_TOKEN, expiresAt: Date.now() }),
      })
    ).toThrow(GcpKmsConfigurationError);
  });
});
