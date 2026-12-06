import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type { ServiceTokenError as ServiceTokenErrorClass } from '@kilocode/service-token-client';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import type { CodeReviewPayload } from '../triggers/prepare-review-payload';
import type * as WorkerClientModule from './code-review-worker-client';

// The client end to end in one process: the real switch, the real lazy STS module and the shared
// token module, with the token client, the Vercel identity and the network faked.

jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));

const mockIdentity = jest.fn(async () => 'exchanged-identity-token');
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => mockIdentity),
}));

const mockTokenGet = jest.fn<Promise<string>, [unknown, unknown]>();
const mockCreateHttpServiceTokens = jest.fn((_options: { stsUrl: string }) => ({
  get: mockTokenGet,
}));
jest.mock('@kilocode/service-token-client', () => ({
  ...(jest.requireActual('@kilocode/service-token-client') as Record<string, unknown>),
  createHttpServiceTokens: (options: { stsUrl: string }) => mockCreateHttpServiceTokens(options),
}));

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
const LOCAL = {};
const WORKER_URL = 'https://kilo-code-review-worker.engineering-e11.workers.dev';
const LOCAL_URL = 'http://localhost:8789';
const SECRET = 'legacy-code-review-worker-token';
const TOKEN = 'sts-service-token';
const REVIEW_ID = 'rev-1';

async function credentialFailure(outcome: Promise<unknown>) {
  try {
    await outcome;
  } catch (error) {
    // The class identity differs across jest module registries; the error name
    // and its typed failure payload are the contract under test.
    if (error instanceof Error && error.name === 'ServiceSenderCredentialError') {
      const failure: unknown = 'failure' in error ? error.failure : null;
      if (
        typeof failure === 'object' &&
        failure !== null &&
        'kind' in failure &&
        (failure.kind === 'refused' || failure.kind === 'unavailable') &&
        'reason' in failure &&
        typeof failure.reason === 'string'
      ) {
        return { kind: failure.kind, reason: failure.reason };
      }
    }
    throw error;
  }
  throw new Error('expected a credential failure');
}

type Runtime = Partial<Record<'VERCEL_ENV' | 'VERCEL_TARGET_ENV', string>>;
const runtimeNames = [
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'CODE_REVIEW_WORKER_URL',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
] as const;
const savedRuntime = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));
let mockFetch: jest.SpiedFunction<typeof fetch>;

function setEnv(name: (typeof runtimeNames)[number], value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** A fresh client module: it resolves its switch from configuration when it loads. */
async function loadClient(config: {
  auth?: string;
  secret?: string;
  url?: string;
  runtime?: Runtime;
}): Promise<{
  client: typeof WorkerClientModule;
  ServiceTokenError: typeof ServiceTokenErrorClass;
}> {
  const runtime = config.runtime ?? PRODUCTION;
  setEnv('VERCEL_ENV', runtime.VERCEL_ENV);
  setEnv('VERCEL_TARGET_ENV', runtime.VERCEL_TARGET_ENV);
  setEnv('CODE_REVIEW_WORKER_URL', config.url ?? WORKER_URL);
  setEnv('CODE_REVIEW_WORKER_AUTH_TOKEN', config.secret ?? SECRET);
  jest.resetModules();
  jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
    CODE_REVIEW_WORKER_SENDER_AUTH: config.auth ?? '',
  }));
  const client = await import('./code-review-worker-client');
  const { ServiceTokenError } = await import('@kilocode/service-token-client');
  jest.dontMock('@kilocode/web-shared/lib/config.server');
  return { client, ServiceTokenError };
}

const PAYLOAD: CodeReviewPayload = {
  reviewId: REVIEW_ID,
  authToken: 'user-token',
  sessionInput: { prompt: 'review', mode: 'code', model: 'model', upstreamBranch: 'main' },
  owner: { type: 'user', id: 'user-1', userId: 'user-1' },
  reviewAgents: { reviewType: 'standard', agents: [] },
};

/** One call per Worker action, with the URL and the response the action expects. */
const ACTIONS = {
  dispatch: {
    url: `${WORKER_URL}/review`,
    response: { reviewId: REVIEW_ID, status: 'queued' },
    call: (client: typeof WorkerClientModule) =>
      client.codeReviewWorkerClient.dispatchReview(PAYLOAD),
  },
  statusRead: {
    url: `${WORKER_URL}/reviews/${REVIEW_ID}/status`,
    response: { reviewId: REVIEW_ID, status: 'running' },
    call: (client: typeof WorkerClientModule) =>
      client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID),
  },
  cancel: {
    url: `${WORKER_URL}/reviews/${REVIEW_ID}/cancel`,
    response: { success: true, reviewId: REVIEW_ID },
    call: (client: typeof WorkerClientModule) =>
      client.codeReviewWorkerClient.cancelReview(REVIEW_ID, 'superseded'),
  },
  retryFresh: {
    url: `${WORKER_URL}/reviews/${REVIEW_ID}/retry-fresh`,
    response: { success: true, reviewId: REVIEW_ID },
    call: (client: typeof WorkerClientModule) =>
      client.codeReviewWorkerClient.retryReviewFresh(REVIEW_ID, { reason: 'sandbox_error' }),
  },
} as const;

type Action = keyof typeof ACTIONS;
const ACTION_NAMES: Action[] = ['dispatch', 'statusRead', 'cancel', 'retryFresh'];

let consoleError: jest.SpyInstance;

beforeEach(() => {
  mockTokenGet.mockReset();
  mockCreateHttpServiceTokens.mockClear();
  mockFetch = jest.spyOn(globalThis, 'fetch');
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const name of runtimeNames) setEnv(name, savedRuntime[name]);
  jest.restoreAllMocks();
});

function answer(action: Action): void {
  mockFetch.mockResolvedValue(Response.json(ACTIONS[action].response));
}

describe('code review worker client, legacy', () => {
  test.each(ACTION_NAMES)('%s sends the worker token as before', async action => {
    answer(action);
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    await expect(ACTIONS[action].call(client)).resolves.toBeTruthy();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(ACTIONS[action].url);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${SECRET}`);
    expect(init?.redirect).toBeUndefined();
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
  });

  test('Vercel production pins STS even when the switch is unset', async () => {
    answer('statusRead');
    mockTokenGet.mockResolvedValue(TOKEN);
    const { client } = await loadClient({});
    await client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID);

    expect(mockTokenGet.mock.calls[0]?.[0]).toEqual(client.CODE_REVIEW_WORKER_SCOPES.statusRead);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(ACTIONS.statusRead.url);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(init)).not.toContain(SECRET);
    expect(init?.redirect).toBe('error');
  });

  test('staging keeps the worker token when the switch is unset', async () => {
    answer('statusRead');
    const url = 'https://code-review.example.test';
    const { client } = await loadClient({ runtime: STAGING, url });
    await client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${url}/reviews/${REVIEW_ID}/status`);
    expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${SECRET}`
    );
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
  });

  test('reads a rotated worker token at request time', async () => {
    answer('statusRead');
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    const rotatedToken = 'rotated-worker-token';
    setEnv('CODE_REVIEW_WORKER_AUTH_TOKEN', rotatedToken);

    await expect(ACTIONS.statusRead.call(client)).resolves.toEqual(ACTIONS.statusRead.response);
    expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${rotatedToken}`
    );
  });

  test('legacy without the worker token refuses the request before fetching', async () => {
    const { client } = await loadClient({ auth: 'legacy', secret: '', runtime: STAGING });
    await expect(client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID)).rejects.toThrow(
      'CODE_REVIEW_WORKER_AUTH_TOKEN not configured'
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('rejects a malformed legacy worker token before fetching', async () => {
    const { client } = await loadClient({
      auth: 'legacy',
      secret: 'prefix\nsynthetic-marker',
      runtime: STAGING,
    });
    await expect(client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID)).rejects.toThrow(
      /^Invalid provider credential header$/
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('replaces a worker fetch error without retaining its cause', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    mockFetch.mockRejectedValue(new TypeError(SECRET, { cause: new Error(SECRET) }));
    const error = await client.codeReviewWorkerClient
      .getReviewStatus(REVIEW_ID)
      .catch((e: unknown) => e);
    expect(error).toEqual(new Error('Code review worker request failed'));
    expect(error).not.toHaveProperty('cause');
  });

  test('a missing worker URL names only the URL', async () => {
    await expect(loadClient({ auth: 'sts', url: '' })).rejects.toThrow(
      /^CODE_REVIEW_WORKER_URL not configured$/
    );
  });
});

describe('code review worker client, responses', () => {
  const marker = 'synthetic-worker-provider-detail';

  test('preserves only the allowlisted transport code needed for manual review recovery', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    const cause = Object.assign(new Error(marker), { code: 'ECONNREFUSED' });
    mockFetch.mockRejectedValue(new TypeError(marker, { cause }));

    const error = await ACTIONS.dispatch.call(client).catch((e: unknown) => e);

    expect(error).toMatchObject({
      code: 'ECONNREFUSED',
      message: 'Code review worker request failed',
    });
    expect(error).not.toHaveProperty('cause');
  });

  test.each(ACTION_NAMES)(
    '%s keeps a failed HTTP status and discards the upstream body',
    async action => {
      const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
      mockFetch.mockResolvedValue(new Response(marker, { status: 502, statusText: marker }));

      const error = await ACTIONS[action].call(client).catch((e: unknown) => e);
      expect(error).toHaveProperty(
        'message',
        action === 'statusRead' ? 'Failed to fetch review status: 502' : 'Worker returned 502'
      );
      expect(error).not.toHaveProperty('cause');
    }
  );

  test.each(ACTION_NAMES)('%s discards JSON parse and response schema errors', async action => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    const responses = [
      new Response(marker),
      Response.json({ reviewId: REVIEW_ID, status: marker, success: marker }),
    ];
    for (const response of responses) {
      mockFetch.mockResolvedValueOnce(response);
      const error = await ACTIONS[action].call(client).catch((e: unknown) => e);
      expect(error).toHaveProperty('message', 'Code review worker returned an invalid response');
      expect(error).not.toHaveProperty('cause');
    }
  });

  test('does not include a review ID from a terminal dispatch response in its error', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    mockFetch.mockResolvedValue(Response.json({ reviewId: marker, status: 'failed' }));

    await expect(ACTIONS.dispatch.call(client)).rejects.toThrow(
      /^Dispatch returned a terminal status$/
    );
  });

  test('status read still returns null for HTTP 404', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    mockFetch.mockResolvedValue(new Response(marker, { status: 404 }));

    await expect(ACTIONS.statusRead.call(client)).resolves.toBeNull();
  });
});

describe('code review worker client, sts', () => {
  test.each(ACTION_NAMES)(
    '%s under sts sends only its own scope from production STS, never the worker token',
    async action => {
      answer(action);
      mockTokenGet.mockResolvedValue(TOKEN);
      const { client } = await loadClient({ auth: 'sts', url: `${WORKER_URL}/` });
      await expect(ACTIONS[action].call(client)).resolves.toBeTruthy();

      expect(mockCreateHttpServiceTokens).toHaveBeenCalledTimes(1);
      expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(STS_ISSUERS.production);
      expect(mockTokenGet).toHaveBeenCalledTimes(1);
      expect(mockTokenGet.mock.calls[0]?.[0]).toEqual(client.CODE_REVIEW_WORKER_SCOPES[action]);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0] ?? [];
      expect(url).toBe(ACTIONS[action].url);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(JSON.stringify(init)).not.toContain(SECRET);
      expect(init?.redirect).toBe('error');
    }
  );

  test('the four scopes are those of the E4 scope handoff', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    expect(client.CODE_REVIEW_WORKER_SCOPES).toEqual({
      dispatch: { audience: 'code-review', scope: 'code-review:review.dispatch' },
      statusRead: { audience: 'code-review', scope: 'code-review:review.status-read' },
      cancel: { audience: 'code-review', scope: 'code-review:review.cancel' },
      retryFresh: { audience: 'code-review', scope: 'code-review:review.retry-fresh' },
    });
  });

  test('sts needs no worker token', async () => {
    answer('statusRead');
    mockTokenGet.mockResolvedValue(TOKEN);
    const { client } = await loadClient({ auth: 'sts', secret: '' });
    await expect(client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID)).resolves.toBeTruthy();
  });

  test('local development mints from the loopback issuer for a loopback Worker', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
      VERCEL: undefined,
      STS_URL: LOCAL_STS_ISSUER,
    });
    answer('statusRead');
    mockTokenGet.mockResolvedValue(TOKEN);
    const { client } = await loadClient({ auth: 'sts', url: LOCAL_URL, runtime: LOCAL });
    await client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID);
    expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(LOCAL_STS_ISSUER);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${LOCAL_URL}/reviews/${REVIEW_ID}/status`);
  });

  test('local development refuses a hosted STS issuer without sending anything', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
      VERCEL: undefined,
      STS_URL: STS_ISSUERS.staging,
    });
    const { client } = await loadClient({ auth: 'sts', url: LOCAL_URL, runtime: LOCAL });
    await expect(
      credentialFailure(client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID))
    ).resolves.toEqual({ kind: 'unavailable', reason: 'mint_failed' });
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test.each([
    ['a denied mint', 'denied'],
    ['an unavailable STS', 'unavailable'],
    ['a failed Vercel identity', 'identity'],
  ] as const)('%s fails the call; nothing is sent', async (_name, kind) => {
    const { client, ServiceTokenError } = await loadClient({ auth: 'sts' });
    const scope = client.CODE_REVIEW_WORKER_SCOPES.dispatch;
    mockTokenGet.mockRejectedValue(
      kind === 'denied'
        ? new ServiceTokenError({ reason: 'denied', deniedReason: 'unknown_scope' }, scope)
        : kind === 'unavailable'
          ? new ServiceTokenError({ reason: 'unavailable', retryAfterSeconds: 4 }, scope)
          : new Error('no Vercel token for the STS audience: exchange answered 500')
    );

    await expect(
      credentialFailure(client.codeReviewWorkerClient.dispatchReview(PAYLOAD))
    ).resolves.toEqual(
      kind === 'denied'
        ? { kind: 'refused', reason: 'unknown_scope' }
        : kind === 'unavailable'
          ? { kind: 'unavailable', reason: 'unavailable' }
          : { kind: 'unavailable', reason: 'mint_failed' }
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      'code review worker client: no STS token; request refused',
      kind === 'denied'
        ? {
            variable: 'CODE_REVIEW_WORKER_SENDER_AUTH',
            errorName: 'ServiceTokenError',
            reason: 'denied',
            deniedReason: 'unknown_scope',
          }
        : kind === 'unavailable'
          ? {
              variable: 'CODE_REVIEW_WORKER_SENDER_AUTH',
              errorName: 'ServiceTokenError',
              reason: 'unavailable',
            }
          : { variable: 'CODE_REVIEW_WORKER_SENDER_AUTH', errorName: 'Error' }
    );
  });

  test('a mint slower than the 10 s deadline fails the call then; nothing is sent', async () => {
    const { client } = await loadClient({ auth: 'sts' });
    jest.useFakeTimers();
    try {
      mockTokenGet.mockReturnValue(Promise.withResolvers<string>().promise);
      const outcome = expect(client.codeReviewWorkerClient.dispatchReview(PAYLOAD)).rejects.toThrow(
        'Request timeout after 10000ms'
      );
      await jest.advanceTimersByTimeAsync(9_999);
      expect(mockFetch).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await outcome;
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('the mint and the request share one 10 s deadline', async () => {
    const { client } = await loadClient({ auth: 'sts' });
    jest.useFakeTimers();
    try {
      mockTokenGet.mockImplementation(() => {
        const minted = Promise.withResolvers<string>();
        setTimeout(() => minted.resolve(TOKEN), 6_000);
        return minted.promise;
      });
      mockFetch.mockImplementation(() => Promise.withResolvers<Response>().promise);
      const outcome = expect(
        client.codeReviewWorkerClient.getReviewStatus(REVIEW_ID)
      ).rejects.toThrow('Request timeout after 10000ms');
      await jest.advanceTimersByTimeAsync(6_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const signal = mockFetch.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
      // 4 s after the mint, not 10: the request only gets what the mint left.
      await jest.advanceTimersByTimeAsync(4_000);
      await outcome;
      expect(signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a call that passes its deadline fails with the stable timeout code', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    jest.useFakeTimers();
    try {
      mockFetch.mockImplementation(() => Promise.withResolvers<Response>().promise);
      const outcome = ACTIONS.dispatch.call(client).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(10_000);
      const error = await outcome;
      expect(error).toMatchObject({
        message: 'Request timeout after 10000ms',
        code: 'CODE_REVIEW_WORKER_TIMEOUT',
      });
      expect(client.isCodeReviewWorkerTimeout(error)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('keeps the deadline through the response body, and cancels it on timeout', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    jest.useFakeTimers();
    try {
      const cancel = jest.fn().mockResolvedValue(undefined);
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        body: { cancel },
        // The headers arrived in time; the body never finishes.
        json: () => Promise.withResolvers<unknown>().promise,
      } as unknown as Response);

      const outcome = ACTIONS.statusRead.call(client).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(10_000);
      const error = await outcome;

      expect(error).toMatchObject({
        message: 'Request timeout after 10000ms',
        code: 'CODE_REVIEW_WORKER_TIMEOUT',
      });
      expect(client.isCodeReviewWorkerTimeout(error)).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a connection refusal is not reported as a timeout', async () => {
    const { client } = await loadClient({ auth: 'legacy', runtime: STAGING });
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8789'), {
      code: 'ECONNREFUSED',
    });
    mockFetch.mockRejectedValue(new TypeError('fetch failed', { cause }));

    const error = await ACTIONS.dispatch.call(client).catch((e: unknown) => e);

    expect(error).toMatchObject({
      code: 'ECONNREFUSED',
      message: 'Code review worker request failed',
    });
    expect(client.isCodeReviewWorkerTimeout(error)).toBe(false);
  });
});

describe('code review worker client, refused', () => {
  test.each([
    ['an invalid switch outside production', { auth: 'STS', runtime: STAGING }, 'invalid_auth'],
    ['sts on staging', { auth: 'sts', runtime: STAGING }, 'sts_production_only'],
    [
      'sts to a plaintext worker URL',
      { auth: 'sts', url: 'http://code-review.example.test' },
      'insecure_url',
    ],
    [
      'sts to an unexpected host',
      { auth: 'sts', url: 'https://code-review.example.test' },
      'insecure_url',
    ],
    ['sts to a nondefault port', { auth: 'sts', url: `${WORKER_URL}:8443` }, 'insecure_url'],
    [
      'sts with URL userinfo',
      { auth: 'sts', url: WORKER_URL.replace('://', '://fixture@') },
      'insecure_url',
    ],
  ] as const)('%s fails every call; nothing is sent', async (_name, config, reason) => {
    mockTokenGet.mockResolvedValue(TOKEN);
    const { client } = await loadClient(config);
    for (const action of ACTION_NAMES) {
      await expect(credentialFailure(ACTIONS[action].call(client))).resolves.toEqual({
        kind: 'refused',
        reason,
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
    expect(mockTokenGet).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'code review worker client: invalid sender configuration; request refused',
      { variable: 'CODE_REVIEW_WORKER_SENDER_AUTH', reason }
    );
  });
});
