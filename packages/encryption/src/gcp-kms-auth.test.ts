import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  GCP_CLOUD_PLATFORM_SCOPE,
  createServiceAccountJwtTokenSource,
  createVercelWifAccessTokenSource,
} from './gcp-kms-auth';
import { GcpKmsAuthError, GcpKmsConfigurationError } from './gcp-kms-errors';

const CLIENT_EMAIL = 'kms-reader@example.invalid';
const ACCESS_TOKEN = 'ya29.service-account-token';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

type OAuthRequest = {
  url: string;
  contentType: string | null;
  body: URLSearchParams;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createOAuthMock() {
  const requests: OAuthRequest[] = [];
  let reply = () => json({ access_token: ACCESS_TOKEN, expires_in: 3600 });

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawBody = init?.body;
    const body = new URLSearchParams(
      typeof rawBody === 'string' ? rawBody : rawBody instanceof URLSearchParams ? rawBody : ''
    );
    const headers = new Headers(init?.headers);
    requests.push({
      url:
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      contentType: headers.get('content-type'),
      body,
    });
    return reply();
  };

  return {
    fetch: fetchImpl,
    requests,
    setReply(next: () => Response) {
      reply = next;
    },
  };
}

function decodeJwtPart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to fail');
}

describe('service account JWT token source', () => {
  test('signs an RS256 assertion, exchanges it, and caches the access token', async () => {
    const mock = createOAuthMock();
    const source = createServiceAccountJwtTokenSource({
      clientEmail: CLIENT_EMAIL,
      privateKeyPem: privateKey,
      scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      fetch: mock.fetch,
    });

    const first = await source();
    expect(first.accessToken).toBe(ACCESS_TOKEN);
    expect(first.expiresAt).toBeGreaterThan(Date.now());
    expect(mock.requests).toHaveLength(1);

    await source();
    expect(mock.requests).toHaveLength(1);

    const [request] = mock.requests;
    expect(request.url).toBe(OAUTH_TOKEN_URL);
    expect(request.contentType).toBe('application/x-www-form-urlencoded');
    expect(request.body.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:jwt-bearer'
    );

    const assertion = request.body.get('assertion') ?? '';
    const [header, claims, signature] = assertion.split('.');
    expect(decodeJwtPart(header)).toEqual({ alg: 'RS256', typ: 'JWT' });

    const payload = decodeJwtPart(claims);
    expect(payload.iss).toBe(CLIENT_EMAIL);
    expect(payload.scope).toBe(GCP_CLOUD_PLATFORM_SCOPE);
    expect(payload.aud).toBe(OAUTH_TOKEN_URL);
    expect(Number(payload.exp) - Number(payload.iat)).toBe(3600);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, signature, 'base64url')).toBe(true);
  });

  test('re-mints after the expiry margin using the injected clock', async () => {
    let now = 1_700_000_000_000;
    const mock = createOAuthMock();
    const source = createServiceAccountJwtTokenSource({
      clientEmail: CLIENT_EMAIL,
      privateKeyPem: privateKey,
      scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      fetch: mock.fetch,
      now: () => now,
    });

    await source();
    now += 3_000_000;
    await source();
    expect(mock.requests).toHaveLength(1);

    now += 1_000_000;
    await source();
    expect(mock.requests).toHaveLength(2);
  });

  test('reports a refused exchange as an auth error and caches nothing', async () => {
    const mock = createOAuthMock();
    mock.setReply(() => json({ error: 'invalid_grant' }, 400));

    const source = createServiceAccountJwtTokenSource({
      clientEmail: CLIENT_EMAIL,
      privateKeyPem: privateKey,
      scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      fetch: mock.fetch,
    });

    const error = await captureRejection(source());
    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({ status: 400, retryable: false });

    mock.setReply(() => json({ access_token: ACCESS_TOKEN, expires_in: 3600 }));
    await expect(source()).resolves.toMatchObject({ accessToken: ACCESS_TOKEN });
    expect(mock.requests).toHaveLength(2);
  });

  test.each([
    { name: 'invalid JSON', reply: () => new Response('not json', { status: 200 }) },
    { name: 'missing access_token', reply: () => json({ expires_in: 3600 }) },
    {
      name: 'non-ASCII token',
      reply: () => json({ access_token: 'ya29.\nbad', expires_in: 3600 }),
    },
    { name: 'invalid expiry', reply: () => json({ access_token: ACCESS_TOKEN, expires_in: 0 }) },
  ])('rejects an unusable token response: $name', async ({ reply }) => {
    const mock = createOAuthMock();
    mock.setReply(reply);

    const source = createServiceAccountJwtTokenSource({
      clientEmail: CLIENT_EMAIL,
      privateKeyPem: privateKey,
      scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      fetch: mock.fetch,
    });

    await expect(source()).rejects.toBeInstanceOf(GcpKmsAuthError);
  });

  test('reports a transport failure as an auth error', async () => {
    const source = createServiceAccountJwtTokenSource({
      clientEmail: CLIENT_EMAIL,
      privateKeyPem: privateKey,
      scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      fetch: async () => {
        throw new Error('socket closed');
      },
    });

    await expect(source()).rejects.toBeInstanceOf(GcpKmsAuthError);
  });

  test('rejects an unusable signing key without leaking its material', async () => {
    const source = createServiceAccountJwtTokenSource({
      clientEmail: CLIENT_EMAIL,
      privateKeyPem: 'not-a-key',
      scopes: [GCP_CLOUD_PLATFORM_SCOPE],
      fetch: createOAuthMock().fetch,
    });

    const error = await captureRejection(source());
    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({
      message: expect.not.stringContaining('not-a-key'),
    });
  });

  test.each([
    { name: 'invalid email', overrides: { clientEmail: 'not-an-email' } },
    { name: 'empty key', overrides: { privateKeyPem: '' } },
    { name: 'no scopes', overrides: { scopes: [] } },
  ])('rejects invalid construction options: $name', ({ overrides }) => {
    expect(() =>
      createServiceAccountJwtTokenSource({
        clientEmail: CLIENT_EMAIL,
        privateKeyPem: privateKey,
        scopes: [GCP_CLOUD_PLATFORM_SCOPE],
        ...overrides,
      })
    ).toThrow(GcpKmsConfigurationError);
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

  test('rejects an unusable minted token', async () => {
    const source = createVercelWifAccessTokenSource({
      serviceAccountEmail: CLIENT_EMAIL,
      mint: async () => ({ accessToken: 'bad token\n', expiresAt: Date.now() + 1_000 }),
    });

    await expect(source()).rejects.toBeInstanceOf(GcpKmsAuthError);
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
