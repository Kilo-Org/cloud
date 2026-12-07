// Env must be set BEFORE importing the module under test so its constants
// resolve to the test values. KILO_CHAT_INTERNAL_URL is the preferred
// server-only destination; NEXT_PUBLIC_KILO_CHAT_URL is the legacy-only
// fallback (an `sts` sender refuses without the internal var).
process.env.KILO_CHAT_INTERNAL_URL = 'https://chat.kiloapps.io';
process.env.NEXT_PUBLIC_KILO_CHAT_URL = 'https://chat.kiloapps.io';

import { postMessageAsUser } from './kilo-chat-internal-client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const VALID_PARAMS = {
  userId: 'user-123',
  sandboxId: 'sandbox-456',
  message: 'Hello from the install flow',
  source: 'install',
};

const SUCCESS_BODY = {
  ok: true,
  conversationId: 'conv-1',
  messageId: 'msg-1',
  conversationCreated: false,
};

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-internal-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('postMessageAsUser (cloud → kilo-chat internal HTTP)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('POSTs to the internal route with the api key header and body', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual(SUCCESS_BODY);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://chat.kiloapps.io/internal/v1/post-message-as-user');
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers['x-internal-api-key']).toBe('test-internal-secret');
    expect(headers['content-type']).toBe('application/json');
    expect(init?.body).toBe(JSON.stringify(VALID_PARAMS));
    expect(init?.cache).toBe('no-store');
  });

  it('returns a fixed typed refusal on 400 invalid_request, not the receiver text', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        jsonResponse({ ok: false, code: 'invalid_request', error: 'message empty' }, 400)
      );

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toMatchObject({
      ok: false,
      delivery: 'refused',
      code: 'invalid_request',
      status: 400,
    });
    expect(result.ok === false && result.error).toBe('kilo-chat rejected the message as invalid');
  });

  it('returns a typed error result on 404 no_conversation', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        jsonResponse({ ok: false, code: 'no_conversation', error: 'user has no conversation' }, 404)
      );

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toMatchObject({ ok: false, delivery: 'refused', code: 'no_conversation' });
  });

  it('returns forbidden when the middleware rejects (envelope-less 403)', async () => {
    // The route's legacy shared-secret check short-circuits before the route handler when
    // the api-key header is missing/wrong, returning `{ error: 'Forbidden' }`
    // rather than the discriminated-union shape. Client maps that to a
    // typed `forbidden` result so callers don't need to know.
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse({ error: 'Forbidden' }, 403));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toMatchObject({ ok: false, delivery: 'refused', code: 'forbidden' });
  });

  it('maps a non-JSON 502 to a fixed unconfirmed failure without parser diagnostics', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('plain text broken', { status: 502 }));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: false,
      delivery: 'unconfirmed',
      code: 'unreadable_response',
      error: 'kilo-chat returned an unreadable response',
      status: 502,
    });
    expect(JSON.stringify(result)).not.toContain('plain text broken');
    expect(JSON.stringify(result)).not.toMatch(/JSON|Unexpected token/);
  });

  it('maps the receiver 500 error body to a fixed unconfirmed failure', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(jsonResponse({ error: 'Server configuration error' }, 500));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: false,
      delivery: 'unconfirmed',
      code: 'unreadable_response',
      error: 'kilo-chat returned an unexpected payload',
      status: 500,
    });
    expect(JSON.stringify(result)).not.toContain('Server configuration error');
  });

  it('does not treat a non-2xx status with a valid success body as success', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY, 503));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: false,
      delivery: 'unconfirmed',
      code: 'inconsistent_response',
      error: 'kilo-chat returned a success envelope with a non-2xx status',
      status: 503,
    });
  });

  it('prefers KILO_CHAT_INTERNAL_URL over NEXT_PUBLIC_KILO_CHAT_URL', async () => {
    const savedInternal = process.env.KILO_CHAT_INTERNAL_URL;
    const savedPublic = process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    // Point the public var somewhere off-allowlist: if it were used, the call
    // would be refused. The internal var must win and the fetch must go to it.
    process.env.KILO_CHAT_INTERNAL_URL = 'https://chat.kiloapps.io';
    process.env.NEXT_PUBLIC_KILO_CHAT_URL = 'https://evil.example.com';
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));
    try {
      await postMessageAsUser(VALID_PARAMS);
      const [url] = fetchSpy.mock.calls[0]!;
      expect(url).toBe('https://chat.kiloapps.io/internal/v1/post-message-as-user');
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = savedInternal;
      process.env.NEXT_PUBLIC_KILO_CHAT_URL = savedPublic;
    }
  });

  it('falls back to NEXT_PUBLIC_KILO_CHAT_URL with a warning when the internal var is unset', async () => {
    const savedInternal = process.env.KILO_CHAT_INTERNAL_URL;
    delete process.env.KILO_CHAT_INTERNAL_URL;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));
    try {
      await postMessageAsUser(VALID_PARAMS);
      const [url] = fetchSpy.mock.calls[0]!;
      expect(url).toBe('https://chat.kiloapps.io/internal/v1/post-message-as-user');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/KILO_CHAT_INTERNAL_URL is not set/)
      );
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = savedInternal;
    }
  });

  it('refuses without fetching when neither destination var is configured', async () => {
    const savedInternal = process.env.KILO_CHAT_INTERNAL_URL;
    const savedPublic = process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    delete process.env.KILO_CHAT_INTERNAL_URL;
    delete process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      await expect(postMessageAsUser(VALID_PARAMS)).resolves.toMatchObject({
        ok: false,
        delivery: 'refused',
        code: 'configuration',
        error: 'Neither KILO_CHAT_INTERNAL_URL nor NEXT_PUBLIC_KILO_CHAT_URL is configured',
        status: null,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = savedInternal;
      process.env.NEXT_PUBLIC_KILO_CHAT_URL = savedPublic;
    }
  });

  it('refuses without fetching when the configured URL is invalid', async () => {
    const saved = process.env.KILO_CHAT_INTERNAL_URL;
    process.env.KILO_CHAT_INTERNAL_URL = 'not a url';
    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      await expect(postMessageAsUser(VALID_PARAMS)).resolves.toMatchObject({
        ok: false,
        delivery: 'refused',
        code: 'configuration',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = saved;
    }
  });

  it('refuses to send the key to an off-allowlist origin (never fetches)', async () => {
    const saved = process.env.KILO_CHAT_INTERNAL_URL;
    process.env.KILO_CHAT_INTERNAL_URL = 'https://evil.example.com';
    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      await expect(postMessageAsUser(VALID_PARAMS)).resolves.toMatchObject({
        ok: false,
        delivery: 'refused',
        code: 'configuration',
        error: 'kilo-chat internal URL is not an allowed origin',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = saved;
    }
  });

  it('returns an unconfirmed timeout when the request times out', async () => {
    // Simulate AbortSignal.timeout firing by having fetch reject with a
    // TimeoutError-named exception (which is what the browser/node fetch
    // surface when AbortSignal.timeout aborts a request).
    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';
    jest.spyOn(global, 'fetch').mockRejectedValue(timeoutErr);

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: false,
      delivery: 'unconfirmed',
      code: 'timeout',
      error: 'kilo-chat did not answer before the deadline',
      status: null,
    });
  });

  it('returns an unconfirmed transport failure without echoing the exception', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network down: api-key-abc'));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: false,
      delivery: 'unconfirmed',
      code: 'transport',
      error: 'kilo-chat could not be reached',
      status: null,
    });
    expect(JSON.stringify(result)).not.toContain('api-key-abc');
  });
});

describe('postMessageAsUser under KILO_CHAT_SENDER_AUTH=sts', () => {
  const originalEnv = { ...process.env };
  const mint = jest.fn();

  // Import the client only after setting the switch read at module load.
  beforeEach(() => {
    jest.resetModules();
    mint.mockReset().mockResolvedValue('chat-token');
    jest.doMock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
      ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
      stsCallerToken: mint,
    }));
    process.env.KILO_CHAT_SENDER_AUTH = 'sts';
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    delete process.env.KILO_STS_WORKLOAD;
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = { ...originalEnv };
    jest.dontMock('@kilocode/web-shared/lib/sts-service-tokens');
    jest.restoreAllMocks();
  });

  it('presents only the post-as-user STS token', async () => {
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({ ok: true });

    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'kilo-chat',
      scope: 'kilo-chat:messages.post-as-user',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://chat.kiloapps.io/internal/v1/post-message-as-user');
    expect(init?.body).toBe(JSON.stringify(VALID_PARAMS));
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer chat-token');
    expect(headers['x-internal-api-key']).toBeUndefined();
    expect(init?.redirect).toBe('error');
  });

  it.each([
    'https://not-chat.example.test',
    'https://chat.kiloapps.io:8443',
    'https://localhost:8801',
    'https://chat.kiloapps.io?not-a-base=1',
  ])('refuses production STS to %s before mint or fetch', async url => {
    process.env.KILO_CHAT_INTERNAL_URL = url;
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({
      ok: false,
      delivery: 'refused',
    });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['KILO_STS_WORKLOAD', 'ai-gateway'],
    ['VERCEL_TARGET_ENV', 'staging'],
  ])('refuses %s=%s before mint or fetch', async (name, value) => {
    process.env[name] = value;
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({
      ok: false,
      delivery: 'refused',
      code: 'policy',
    });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('accepts an explicit KILO_STS_WORKLOAD=web as the web build', async () => {
    process.env.KILO_STS_WORKLOAD = 'web';
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({ ok: true });
    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('mints from the loopback STS in local development', async () => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    process.env.KILO_CHAT_INTERNAL_URL = 'http://localhost:8801';
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({ ok: true });
    expect(mint).toHaveBeenCalledWith('development', {
      audience: 'kilo-chat',
      scope: 'kilo-chat:messages.post-as-user',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer chat-token');
  });

  it('refuses STS with only the public URL, without minting or fetching', async () => {
    delete process.env.KILO_CHAT_INTERNAL_URL;
    process.env.NEXT_PUBLIC_KILO_CHAT_URL = 'https://chat.kiloapps.io';
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({
      ok: false,
      delivery: 'refused',
      code: 'configuration',
      error: 'KILO_CHAT_INTERNAL_URL is not configured',
    });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('classifies a credential deadline as a retryable pre-send failure', async () => {
    jest.useFakeTimers();
    const held = Promise.withResolvers<string>();
    mint.mockReturnValueOnce(held.promise);
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    const result = send(VALID_PARAMS);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(mint).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toEqual({
      ok: false,
      delivery: 'retryable',
      code: 'credential_unavailable',
      error: 'kilo-chat credential was not available before the deadline',
      status: null,
    });
    held.resolve('chat-token');
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives fetch only the remaining deadline after a delayed mint', async () => {
    jest.useFakeTimers();
    const held = Promise.withResolvers<string>();
    mint.mockReturnValueOnce(held.promise);
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

    const result = send(VALID_PARAMS);
    await jest.advanceTimersByTimeAsync(3_999);
    expect(fetchSpy).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    held.resolve('chat-token');
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(1_000);
  });

  it.each([
    [
      401,
      { error: 'invalid_token' },
      { delivery: 'refused', code: 'forbidden' },
      'kilo-chat rejected the STS service token',
    ],
    [
      403,
      { error: 'insufficient_scope', scope: 'kilo-chat:messages.post-as-user' },
      { delivery: 'refused', code: 'forbidden' },
      'kilo-chat rejected the STS service token',
    ],
    [
      503,
      { error: 'temporarily_unavailable' },
      { delivery: 'retryable', code: 'internal' },
      'kilo-chat STS verification is temporarily unavailable',
    ],
  ])(
    'maps the STS middleware HTTP %i refusal without retrying',
    async (status, response, expected, error) => {
      const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(jsonResponse(response, status));

      await expect(send(VALID_PARAMS)).resolves.toEqual({
        ok: false,
        ...expected,
        error,
        status,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe('Bearer chat-token');
      expect(headers.has('x-internal-api-key')).toBe(false);
    }
  );

  it('classifies a transient mint outage as retryable and sends nothing', async () => {
    mint.mockRejectedValueOnce(
      new (await import('@kilocode/service-token-client')).ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 5 },
        { audience: 'kilo-chat', scope: 'kilo-chat:messages.post-as-user' }
      )
    );
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toEqual({
      ok: false,
      delivery: 'retryable',
      code: 'credential_unavailable',
      error: 'kilo-chat credential is unavailable',
      status: null,
    });
    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('classifies an STS denial as non-retryable and sends nothing', async () => {
    mint.mockRejectedValueOnce(
      new (await import('@kilocode/service-token-client')).ServiceTokenError(
        { reason: 'denied', deniedReason: 'identity_rejected' },
        { audience: 'kilo-chat', scope: 'kilo-chat:messages.post-as-user' }
      )
    );
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toEqual({
      ok: false,
      delivery: 'refused',
      code: 'policy',
      error: 'kilo-chat sender configuration was refused',
      status: null,
    });
    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  for (const auth of [undefined, 'legacy'] as const) {
    it(`production pins STS even when the switch is ${auth ?? 'unset'}`, async () => {
      if (auth === undefined) delete process.env.KILO_CHAT_SENDER_AUTH;
      else process.env.KILO_CHAT_SENDER_AUTH = auth;
      const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');

      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

      await expect(send(VALID_PARAMS)).resolves.toMatchObject({ ok: true });

      expect(mint).toHaveBeenCalledTimes(1);
      expect(mint).toHaveBeenCalledWith('production', {
        audience: 'kilo-chat',
        scope: 'kilo-chat:messages.post-as-user',
      });
      const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer chat-token');
      expect(headers['x-internal-api-key']).toBeUndefined();
    });
  }

  it('outside production an unset switch keeps the internal secret', async () => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.KILO_CHAT_SENDER_AUTH;
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(SUCCESS_BODY));

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({ ok: true });

    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error');
    const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers['x-internal-api-key']).toBe('test-internal-secret');
    expect(headers.Authorization).toBeUndefined();
  });
});

describe('postMessageAsUser legacy secret reads', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.dontMock('@kilocode/web-shared/lib/internal-api-secret');
    jest.restoreAllMocks();
  });

  function secretFailure(retryable: boolean): Error {
    return Object.assign(new Error('secret read fixture'), {
      name: 'SecretUnavailableError',
      retryable,
    });
  }

  async function loadWithSecretRead(rejection: unknown) {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/internal-api-secret', () => ({
      readInternalApiSecret: jest.fn().mockRejectedValue(rejection),
    }));
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.KILO_CHAT_SENDER_AUTH;
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    return send;
  }

  it('keeps a non-retryable secret read as a permanent refusal', async () => {
    const send = await loadWithSecretRead(secretFailure(false));
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toEqual({
      ok: false,
      delivery: 'refused',
      code: 'policy',
      error: 'kilo-chat sender configuration was refused',
      status: null,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps a retryable secret read as a retryable pre-send failure', async () => {
    const send = await loadWithSecretRead(secretFailure(true));
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).resolves.toEqual({
      ok: false,
      delivery: 'retryable',
      code: 'credential_unavailable',
      error: 'kilo-chat credential is unavailable',
      status: null,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
