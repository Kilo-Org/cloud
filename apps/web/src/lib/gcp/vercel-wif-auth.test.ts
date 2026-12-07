import { getVercelOidcToken } from '@vercel/oidc';
import {
  createVercelWifAuthClient,
  GCP_VERCEL_WIF_AUDIENCE,
  invalidateVercelWifAccessToken,
  mintVercelWifAccessToken,
  resetVercelWifAuthCacheForTests,
} from './vercel-wif-auth';

jest.mock('@vercel/oidc', () => ({ getVercelOidcToken: jest.fn() }));

const SERVICE_ACCOUNT = 'play-integrity-server@kilo-app-integrity.iam.gserviceaccount.com';
const OTHER_SERVICE_ACCOUNT = 'kilo-pass-publisher@kilo-app-expo.iam.gserviceaccount.com';
const PLAY_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const PROVIDER_AUDIENCE =
  '//iam.googleapis.com/projects/1000529458754/locations/global/workloadIdentityPools/vercel-oidc/providers/kilocode';
const STS_URL = 'https://sts.googleapis.com/v1/token';
const impersonationUrl = (serviceAccountEmail: string) =>
  `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccountEmail}:generateAccessToken`;

const mockGetVercelOidcToken = jest.mocked(getVercelOidcToken);
const originalFetch = global.fetch;
const mockFetch = jest.fn<Promise<unknown>, [string, RequestInit]>();

function stsTokenResponse(accessToken = 'federated-fixture') {
  return { ok: true, json: async () => ({ access_token: accessToken }) };
}

function impersonationResponse(accessToken = 'gcp-fixture', lifetimeMs = 60 * 60 * 1000) {
  return {
    ok: true,
    json: async () => ({
      accessToken,
      expireTime: new Date(Date.now() + lifetimeMs).toISOString(),
    }),
  };
}

beforeEach(() => {
  global.fetch = mockFetch as unknown as typeof fetch;
  mockFetch.mockReset();
  mockGetVercelOidcToken.mockReset();
  mockGetVercelOidcToken.mockResolvedValue('oidc-fixture');
  resetVercelWifAuthCacheForTests();
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

it('exchanges the Vercel token through the provider audience and impersonates the account', async () => {
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  const token = await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });

  expect(token.accessToken).toBe('gcp-fixture');
  // The provider accepts only its default audience, so the Vercel token must be
  // minted for the provider resource name, never the plain team audience.
  expect(GCP_VERCEL_WIF_AUDIENCE).toBe(`https:${PROVIDER_AUDIENCE}`);
  expect(mockGetVercelOidcToken).toHaveBeenCalledWith({
    audience: `https:${PROVIDER_AUDIENCE}`,
  });

  const [stsUrl, stsInit] = mockFetch.mock.calls[0];
  expect(stsUrl).toBe(STS_URL);
  expect(Object.fromEntries(new URLSearchParams(String(stsInit.body)))).toEqual({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience: PROVIDER_AUDIENCE,
    scope: CLOUD_PLATFORM_SCOPE,
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    subject_token: 'oidc-fixture',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  });

  const [impersonationRequestUrl, impersonationInit] = mockFetch.mock.calls[1];
  expect(impersonationRequestUrl).toBe(impersonationUrl(SERVICE_ACCOUNT));
  expect(impersonationInit.headers).toEqual({
    Authorization: 'Bearer federated-fixture',
    'Content-Type': 'application/json',
  });
  expect(JSON.parse(String(impersonationInit.body))).toEqual({ scope: [PLAY_INTEGRITY_SCOPE] });
});

it('reuses the cached token until the expiry margin', async () => {
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });

  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(mockGetVercelOidcToken).toHaveBeenCalledTimes(1);
});

it('refreshes a cached token inside the expiry margin', async () => {
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    // Four minutes of lifetime sit inside the five-minute refresh margin, so the
    // next call exchanges again.
    .mockResolvedValueOnce(impersonationResponse('gcp-one', 4 * 60 * 1000));

  const first = await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  expect(first.accessToken).toBe('gcp-one');

  mockFetch
    .mockResolvedValueOnce(stsTokenResponse('federated-two'))
    .mockResolvedValueOnce(impersonationResponse('gcp-two'));

  const second = await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  expect(second.accessToken).toBe('gcp-two');
  expect(mockFetch).toHaveBeenCalledTimes(4);
});

it('shares one exchange between concurrent callers', async () => {
  const stsResponse = Promise.withResolvers<unknown>();
  mockFetch.mockImplementationOnce(() => stsResponse.promise);
  mockFetch.mockResolvedValueOnce(impersonationResponse());

  const first = mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  const second = mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  stsResponse.resolve(stsTokenResponse());

  await expect(first).resolves.toEqual(expect.objectContaining({ accessToken: 'gcp-fixture' }));
  await expect(second).resolves.toEqual(expect.objectContaining({ accessToken: 'gcp-fixture' }));
  expect(mockGetVercelOidcToken).toHaveBeenCalledTimes(1);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('surfaces a provider 5xx and retries the exchange on the next call', async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });

  await expect(
    mintVercelWifAccessToken({
      serviceAccountEmail: SERVICE_ACCOUNT,
      scopes: [PLAY_INTEGRITY_SCOPE],
    })
  ).rejects.toThrow('Google STS token exchange returned 503');

  // Nothing was cached, so the next caller retries the exchange.
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  await expect(
    mintVercelWifAccessToken({
      serviceAccountEmail: SERVICE_ACCOUNT,
      scopes: [PLAY_INTEGRITY_SCOPE],
    })
  ).resolves.toEqual(expect.objectContaining({ accessToken: 'gcp-fixture' }));
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('surfaces a refused impersonation without caching a token', async () => {
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce({ ok: false, status: 403 });

  // A 403 is a refused credential, not a provider fault: it fails the same way
  // and leaves no token behind, so the next caller attempts a fresh exchange.
  await expect(
    mintVercelWifAccessToken({
      serviceAccountEmail: SERVICE_ACCOUNT,
      scopes: [PLAY_INTEGRITY_SCOPE],
    })
  ).rejects.toThrow('Google service account impersonation returned 403');

  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  await expect(
    mintVercelWifAccessToken({
      serviceAccountEmail: SERVICE_ACCOUNT,
      scopes: [PLAY_INTEGRITY_SCOPE],
    })
  ).resolves.toEqual(expect.objectContaining({ accessToken: 'gcp-fixture' }));
  expect(mockFetch).toHaveBeenCalledTimes(4);
});

it('rejects a response without an access token without reporting the subject token', async () => {
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });

  const error: unknown = await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  }).catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(Error);
  const message = error instanceof Error ? error.message : '';
  expect(message).not.toContain('oidc-fixture');
});

it('refuses an empty Vercel token before calling Google', async () => {
  mockGetVercelOidcToken.mockResolvedValue('');

  await expect(
    mintVercelWifAccessToken({
      serviceAccountEmail: SERVICE_ACCOUNT,
      scopes: [PLAY_INTEGRITY_SCOPE],
    })
  ).rejects.toThrow();
  expect(mockFetch).not.toHaveBeenCalled();
});

it('propagates a Vercel OIDC failure without calling Google', async () => {
  mockGetVercelOidcToken.mockRejectedValue(new Error('OIDC unavailable'));

  await expect(
    mintVercelWifAccessToken({
      serviceAccountEmail: SERVICE_ACCOUNT,
      scopes: [PLAY_INTEGRITY_SCOPE],
    })
  ).rejects.toThrow('OIDC unavailable');
  expect(mockFetch).not.toHaveBeenCalled();
});

it('rejects invalid options before any exchange', async () => {
  const create = () =>
    createVercelWifAuthClient({ serviceAccountEmail: 'not-an-email', scopes: [] });

  expect(create).toThrow();
  await expect(
    mintVercelWifAccessToken({ serviceAccountEmail: SERVICE_ACCOUNT, scopes: [] })
  ).rejects.toThrow();
  expect(mockGetVercelOidcToken).not.toHaveBeenCalled();
  expect(mockFetch).not.toHaveBeenCalled();
});

it('never logs the Vercel or GCP token', async () => {
  const spies = (['log', 'info', 'warn', 'error'] as const).map(method =>
    jest.spyOn(console, method).mockImplementation(() => {})
  );
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });

  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it('builds a google-auth-library client that refreshes through the mint', async () => {
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  const authClient = createVercelWifAuthClient({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });

  const headers = await authClient.getRequestHeaders();
  expect(headers.get('authorization')).toBe('Bearer gcp-fixture');
  expect(mockGetVercelOidcToken).toHaveBeenCalledWith({
    audience: `https:${PROVIDER_AUDIENCE}`,
  });

  // The minted token is cached, so the next request makes no exchange.
  await authClient.getRequestHeaders();
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('invalidates only the refused service account', async () => {
  mockFetch.mockImplementation(async url =>
    url === STS_URL ? stsTokenResponse() : impersonationResponse()
  );

  await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  await mintVercelWifAccessToken({
    serviceAccountEmail: OTHER_SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  expect(mockFetch).toHaveBeenCalledTimes(4);

  invalidateVercelWifAccessToken(SERVICE_ACCOUNT);

  await mintVercelWifAccessToken({
    serviceAccountEmail: SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  await mintVercelWifAccessToken({
    serviceAccountEmail: OTHER_SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });

  // Only the invalidated account exchanged again.
  expect(mockFetch).toHaveBeenCalledTimes(6);
});
