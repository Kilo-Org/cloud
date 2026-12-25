import { getVercelOidcToken } from '@vercel/oidc';
import {
  VERCEL_EXCHANGE_MAX_BYTES,
  VERCEL_EXCHANGE_URL,
} from '@kilocode/service-token-client/vercel';
import {
  createVercelWifAuthClient,
  GCP_VERCEL_WIF_AUDIENCE,
  invalidateVercelWifAccessToken,
  mintVercelWifAccessToken,
  resetVercelWifAuthCacheForTests,
  VercelWifAuthError,
  type VercelWifAuthOptions,
  type VercelWifAuthStage,
} from './vercel-wif-auth';

jest.mock('@vercel/oidc', () => ({ getVercelOidcToken: jest.fn() }));

const SERVICE_ACCOUNT = 'play-integrity-server@kilo-app-integrity.iam.gserviceaccount.com';
const OTHER_SERVICE_ACCOUNT = 'kilo-pass-publisher@kilo-app-expo.iam.gserviceaccount.com';
const PLAY_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const PROVIDER_AUDIENCE =
  '//iam.googleapis.com/projects/1000529458754/locations/global/workloadIdentityPools/vercel-oidc/providers/kilocode';
const STS_URL = 'https://sts.googleapis.com/v1/token';
const OPTIONS: VercelWifAuthOptions = {
  serviceAccountEmail: SERVICE_ACCOUNT,
  scopes: [PLAY_INTEGRITY_SCOPE],
};
const impersonationUrl = (serviceAccountEmail: string) =>
  `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccountEmail}:generateAccessToken`;

const mockGetVercelOidcToken = jest.mocked(getVercelOidcToken);
const originalFetch = global.fetch;
const mockFetch = jest.fn<Promise<unknown>, [string, RequestInit]>();

function subjectTokenResponse(token = 'subject-fixture') {
  return Response.json({ token });
}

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

/** Queue one full, successful Vercel OIDC -> STS -> impersonation exchange. */
function queueExchange(gcpToken = 'gcp-fixture', lifetimeMs = 60 * 60 * 1000) {
  mockFetch
    .mockResolvedValueOnce(subjectTokenResponse())
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse(gcpToken, lifetimeMs));
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error
  );
}

function expectWifError(
  error: unknown,
  stage: VercelWifAuthStage,
  status?: number
): VercelWifAuthError {
  expect(error).toBeInstanceOf(VercelWifAuthError);
  if (!(error instanceof VercelWifAuthError)) throw new Error('expected VercelWifAuthError');
  expect(error.stage).toBe(stage);
  expect(error.status).toBe(status);
  expect(error.cause).toBeUndefined();
  return error;
}

/** The `Authorization` header of one transporter call, or null when it has none. */
function authorizationHeader(options: unknown): string | null {
  if (typeof options !== 'object' || options === null) return null;
  const headers = Reflect.get(options, 'headers');
  return headers instanceof Headers ? headers.get('authorization') : null;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 32; i += 1) await Promise.resolve();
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
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('exchanges the Vercel token through the provider audience and impersonates the account', async () => {
  queueExchange();

  const token = await mintVercelWifAccessToken(OPTIONS);

  expect(token.accessToken).toBe('gcp-fixture');
  expect(GCP_VERCEL_WIF_AUDIENCE).toBe(`https:${PROVIDER_AUDIENCE}`);
  expect(mockGetVercelOidcToken).toHaveBeenCalledWith();

  const [exchangeUrl, exchangeInit] = mockFetch.mock.calls[0];
  expect(exchangeUrl).toBe(VERCEL_EXCHANGE_URL);
  // The base token travels in the body, so a redirect is never followed and
  // the fetch carries an abort signal of its own.
  expect(exchangeInit.redirect).toBe('manual');
  expect(exchangeInit.signal).toBeInstanceOf(AbortSignal);
  expect(JSON.parse(String(exchangeInit.body))).toEqual({
    token: 'oidc-fixture',
    aud: GCP_VERCEL_WIF_AUDIENCE,
  });

  const [stsUrl, stsInit] = mockFetch.mock.calls[1];
  expect(stsUrl).toBe(STS_URL);
  expect(Object.fromEntries(new URLSearchParams(String(stsInit.body)))).toEqual({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience: PROVIDER_AUDIENCE,
    scope: CLOUD_PLATFORM_SCOPE,
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    subject_token: 'subject-fixture',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  });

  const [impersonationRequestUrl, impersonationInit] = mockFetch.mock.calls[2];
  expect(impersonationRequestUrl).toBe(impersonationUrl(SERVICE_ACCOUNT));
  expect(impersonationInit.headers).toEqual({
    Authorization: 'Bearer federated-fixture',
    'Content-Type': 'application/json',
  });
  expect(JSON.parse(String(impersonationInit.body))).toEqual({ scope: [PLAY_INTEGRITY_SCOPE] });
});

it('reuses the cached token until the expiry margin', async () => {
  queueExchange();

  await mintVercelWifAccessToken(OPTIONS);
  await mintVercelWifAccessToken(OPTIONS);

  expect(mockFetch).toHaveBeenCalledTimes(3);
  expect(mockGetVercelOidcToken).toHaveBeenCalledTimes(1);
});

it('shares the running exchange and token across separately loaded route modules', async () => {
  const exchange = Promise.withResolvers<unknown>();
  mockFetch
    .mockImplementationOnce(() => exchange.promise)
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse('shared-gcp-token'));

  const first = mintVercelWifAccessToken(OPTIONS);
  // Model separate Next route chunks instead of importing the same module twice.
  await jest.isolateModulesAsync(async () => {
    const other = await import('./vercel-wif-auth');
    const second = other.mintVercelWifAccessToken(OPTIONS);
    exchange.resolve(subjectTokenResponse());
    await expect(first).resolves.toMatchObject({ accessToken: 'shared-gcp-token' });
    await expect(second).resolves.toMatchObject({ accessToken: 'shared-gcp-token' });
    await expect(other.mintVercelWifAccessToken(OPTIONS)).resolves.toMatchObject({
      accessToken: 'shared-gcp-token',
    });
  });
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('refreshes a cached token inside the expiry margin', async () => {
  // Four minutes of lifetime sit inside the five-minute refresh margin, so the
  // next call exchanges again.
  queueExchange('gcp-one', 4 * 60 * 1000);
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'gcp-one' })
  );

  queueExchange('gcp-two');
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'gcp-two' })
  );
  expect(mockFetch).toHaveBeenCalledTimes(6);
});

it('shares one exchange between concurrent callers', async () => {
  const exchange = Promise.withResolvers<unknown>();
  mockFetch.mockImplementationOnce(() => exchange.promise);
  mockFetch
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce(impersonationResponse());

  const first = mintVercelWifAccessToken(OPTIONS);
  const second = mintVercelWifAccessToken(OPTIONS);
  exchange.resolve(subjectTokenResponse());

  await expect(first).resolves.toEqual(expect.objectContaining({ accessToken: 'gcp-fixture' }));
  await expect(second).resolves.toEqual(expect.objectContaining({ accessToken: 'gcp-fixture' }));
  expect(mockGetVercelOidcToken).toHaveBeenCalledTimes(1);
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('fails a stalled Vercel OIDC exchange at the deadline and clears the exchange', async () => {
  jest.useFakeTimers();
  const never = Promise.withResolvers<unknown>();
  mockFetch.mockImplementationOnce(() => never.promise);

  const stalled = rejectionOf(mintVercelWifAccessToken(OPTIONS));
  await jest.advanceTimersByTimeAsync(10_000);
  const error = await stalled;

  expectWifError(error, 'oidc');

  // The exchange is gone, so the next caller retries instead of joining a
  // permanently pending promise.
  jest.useRealTimers();
  queueExchange();
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'gcp-fixture' })
  );
});

it('reports a Vercel OIDC read failure without its message', async () => {
  mockGetVercelOidcToken.mockRejectedValue(new Error('refused: super-secret-oidc'));

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'oidc');
  expect(error.message).not.toContain('super-secret-oidc');
  expect(mockFetch).not.toHaveBeenCalled();
});

it('reports a refused Vercel exchange without a response body', async () => {
  mockFetch.mockResolvedValueOnce(new Response('slow down', { status: 429 }));

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'oidc', 429);
  expect(error.message).not.toContain('oidc-fixture');
});

it('reports a non-429 Vercel exchange redirect status without following it', async () => {
  mockFetch.mockResolvedValueOnce(
    new Response('super-secret-exchange', {
      status: 307,
      headers: { location: 'https://elsewhere.test/' },
    })
  );

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'oidc', 307);
  expect(error.message).not.toContain('super-secret-exchange');
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(mockFetch.mock.calls[0]?.[1].redirect).toBe('manual');
});

it('reports a malformed Vercel exchange body without its contents', async () => {
  mockFetch.mockResolvedValueOnce(Response.json({ error: 'super-secret-exchange' }));

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'oidc');
  expect(error.message).not.toContain('super-secret-exchange');
});

it('reports an oversized Vercel exchange body without its contents', async () => {
  mockFetch.mockResolvedValueOnce(
    Response.json({ token: 'x'.repeat(VERCEL_EXCHANGE_MAX_BYTES + 1) })
  );

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'oidc');
  expect(error.message).not.toContain('xxxx');
});

it('reports the STS status without a response body', async () => {
  mockFetch
    .mockResolvedValueOnce(subjectTokenResponse())
    .mockResolvedValueOnce({ ok: false, status: 503 });

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'sts', 503);
  expect(error.message).toBe('Vercel WIF sts failed (status 503)');
  expect(error.message).not.toContain('subject-fixture');
});

it('reports a malformed STS body without its contents', async () => {
  mockFetch.mockResolvedValueOnce(subjectTokenResponse()).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ error_description: 'super-secret-sts' }),
  });

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'sts');
  expect(error.message).not.toContain('super-secret-sts');
});

it('reports the impersonation status without a response body', async () => {
  mockFetch
    .mockResolvedValueOnce(subjectTokenResponse())
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce({ ok: false, status: 403 });

  const error = expectWifError(
    await rejectionOf(mintVercelWifAccessToken(OPTIONS)),
    'impersonation',
    403
  );
  expect(error.message).not.toContain('federated-fixture');
});

it('reports a malformed impersonation body without its contents', async () => {
  mockFetch
    .mockResolvedValueOnce(subjectTokenResponse())
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accessToken: 'super-secret-iam' }),
    });

  const error = expectWifError(
    await rejectionOf(mintVercelWifAccessToken(OPTIONS)),
    'impersonation'
  );
  expect(error.message).not.toContain('super-secret-iam');
});

it('reports a failed STS request without its message', async () => {
  mockFetch
    .mockResolvedValueOnce(subjectTokenResponse())
    .mockRejectedValueOnce(new Error('network: super-secret-network'));

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'sts');
  expect(error.message).not.toContain('super-secret-network');
});

it.each([
  ['a null', null],
  ['an unparseable', 'not-a-timestamp'],
  ['a past', new Date(Date.now() - 1000).toISOString()],
])('rejects %s expireTime without caching a token', async (_label, expireTime) => {
  mockFetch
    .mockResolvedValueOnce(subjectTokenResponse())
    .mockResolvedValueOnce(stsTokenResponse())
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accessToken: 'gcp-fixture', expireTime }),
    });

  expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'impersonation');

  // Nothing was cached, so the next caller exchanges again.
  queueExchange();
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'gcp-fixture' })
  );
  expect(mockFetch).toHaveBeenCalledTimes(6);
});

it.each(['\r\n', '\0', ' '])(
  'rejects an IAM token containing %j without caching it',
  async control => {
    mockFetch
      .mockResolvedValueOnce(subjectTokenResponse())
      .mockResolvedValueOnce(stsTokenResponse())
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          accessToken: `super-secret-iam${control}token`,
          expireTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        }),
      });

    const error = expectWifError(
      await rejectionOf(mintVercelWifAccessToken(OPTIONS)),
      'impersonation'
    );
    expect(error.message).not.toContain('super-secret-iam');

    // Nothing was cached, so the next caller exchanges again.
    queueExchange();
    await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
      expect.objectContaining({ accessToken: 'gcp-fixture' })
    );
    expect(mockFetch).toHaveBeenCalledTimes(6);
  }
);

it('rejects an STS token containing control characters without a body leak', async () => {
  mockFetch.mockResolvedValueOnce(subjectTokenResponse()).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ access_token: 'super-secret-federated\r\n' }),
  });

  const error = expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'sts');
  expect(error.message).not.toContain('super-secret-federated');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('refuses an empty Vercel token before calling Vercel', async () => {
  mockGetVercelOidcToken.mockResolvedValue('');

  expectWifError(await rejectionOf(mintVercelWifAccessToken(OPTIONS)), 'oidc');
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
  queueExchange();

  await mintVercelWifAccessToken(OPTIONS);

  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it('builds a google-auth-library client that requests with a minted token', async () => {
  queueExchange();
  const authClient = createVercelWifAuthClient(OPTIONS);

  const headers = await authClient.getRequestHeaders();
  expect(headers.get('authorization')).toBe('Bearer gcp-fixture');

  // The minted token is cached, so the next header read makes no exchange.
  await authClient.getRequestHeaders();
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it.each([401, 403])('mints a fresh token when the publisher API answers %s', async status => {
  queueExchange('token-one');
  queueExchange('token-two');

  const authClient = createVercelWifAuthClient(OPTIONS);
  const request = jest.spyOn(authClient.transporter, 'request') as unknown as jest.Mock<
    Promise<unknown>,
    [unknown]
  >;
  const sent: (string | null)[] = [];
  request.mockImplementationOnce(async options => {
    sent.push(authorizationHeader(options));
    throw { response: { status, config: {} } };
  });
  request.mockImplementationOnce(async options => {
    sent.push(authorizationHeader(options));
    return { data: {} };
  });

  await authClient.request({
    url: 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications',
  });

  // The refused request repeated with a freshly minted token, not the one
  // Google just rejected.
  expect(sent).toEqual(['Bearer token-one', 'Bearer token-two']);

  // The fresh token is the cached one; no further exchange runs.
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'token-two' })
  );
  expect(mockFetch).toHaveBeenCalledTimes(6);
});

it('keeps a fresher token when a concurrent request refuses an older one', async () => {
  queueExchange('token-one');
  queueExchange('token-two');

  const authClient = createVercelWifAuthClient(OPTIONS);
  const request = jest.spyOn(authClient.transporter, 'request') as unknown as jest.Mock<
    Promise<unknown>,
    [unknown]
  >;
  const dispatches: { token: string | null; settle: (result: 'ok' | 'refused') => void }[] = [];
  request.mockImplementation(options => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    dispatches.push({
      token: authorizationHeader(options),
      settle: result => {
        if (result === 'ok') resolve({ data: {} });
        else reject({ response: { status: 401, config: {} } });
      },
    });
    return promise;
  });

  const first = authClient.request({ url: 'https://androidpublisher.googleapis.com/first' });
  const second = authClient.request({ url: 'https://androidpublisher.googleapis.com/second' });
  await flushMicrotasks();
  expect(dispatches.map(dispatch => dispatch.token)).toEqual([
    'Bearer token-one',
    'Bearer token-one',
  ]);

  // The first request mints token two and retries with it.
  dispatches[0].settle('refused');
  await flushMicrotasks();
  expect(dispatches[2]?.token).toBe('Bearer token-two');
  dispatches[2].settle('ok');
  await expect(first).resolves.toEqual(expect.objectContaining({ data: {} }));

  // The second request's late refusal of token one must not evict token two:
  // it retries with token two and makes no further exchange.
  dispatches[1].settle('refused');
  await flushMicrotasks();
  expect(dispatches[3]?.token).toBe('Bearer token-two');
  dispatches[3].settle('ok');
  await expect(second).resolves.toEqual(expect.objectContaining({ data: {} }));

  expect(mockFetch).toHaveBeenCalledTimes(6);
});

it('evicts a retry token Google also refuses', async () => {
  queueExchange('token-one');
  queueExchange('token-two');
  queueExchange('token-three');

  const authClient = createVercelWifAuthClient(OPTIONS);
  const request = jest.spyOn(authClient.transporter, 'request') as unknown as jest.Mock<
    Promise<unknown>,
    [unknown]
  >;
  const sent: (string | null)[] = [];
  const refuse = async (options: unknown) => {
    sent.push(authorizationHeader(options));
    throw { response: { status: 401, config: {} } };
  };
  request.mockImplementationOnce(refuse);
  request.mockImplementationOnce(refuse);
  request.mockImplementationOnce(async options => {
    sent.push(authorizationHeader(options));
    return { data: {} };
  });

  await expect(
    authClient.request({ url: 'https://androidpublisher.googleapis.com/androidpublisher/v3' })
  ).rejects.toEqual(
    expect.objectContaining({ response: expect.objectContaining({ status: 401 }) })
  );

  // The refused retry token was evicted as well, so the next request mints a
  // third token instead of replaying token two.
  await authClient.request({ url: 'https://androidpublisher.googleapis.com/androidpublisher/v3' });

  expect(sent).toEqual(['Bearer token-one', 'Bearer token-two', 'Bearer token-three']);
  expect(mockFetch).toHaveBeenCalledTimes(9);
});

it('evicts only the exact refused token', async () => {
  // Inside the margin, so the next call replaces token A.
  queueExchange('token-a', 4 * 60 * 1000);
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'token-a' })
  );

  queueExchange('token-b');
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'token-b' })
  );

  // A late refusal of token A must not evict the newer token B.
  invalidateVercelWifAccessToken(OPTIONS, 'token-a');
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'token-b' })
  );
  expect(mockFetch).toHaveBeenCalledTimes(6);

  // Refusing token B does evict it.
  queueExchange('token-c');
  invalidateVercelWifAccessToken(OPTIONS, 'token-b');
  await expect(mintVercelWifAccessToken(OPTIONS)).resolves.toEqual(
    expect.objectContaining({ accessToken: 'token-c' })
  );
  expect(mockFetch).toHaveBeenCalledTimes(9);
});

it('invalidates only the refused service account', async () => {
  mockFetch.mockImplementation(async url => {
    if (url === VERCEL_EXCHANGE_URL) return subjectTokenResponse();
    if (url === STS_URL) return stsTokenResponse();
    return impersonationResponse();
  });

  await mintVercelWifAccessToken(OPTIONS);
  await mintVercelWifAccessToken({
    serviceAccountEmail: OTHER_SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });
  expect(mockFetch).toHaveBeenCalledTimes(6);

  const first = await mintVercelWifAccessToken(OPTIONS);
  invalidateVercelWifAccessToken(OPTIONS, first.accessToken);

  await mintVercelWifAccessToken(OPTIONS);
  await mintVercelWifAccessToken({
    serviceAccountEmail: OTHER_SERVICE_ACCOUNT,
    scopes: [PLAY_INTEGRITY_SCOPE],
  });

  // Only the invalidated account exchanged again.
  expect(mockFetch).toHaveBeenCalledTimes(9);
});
