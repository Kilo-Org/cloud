// Env must be set BEFORE importing the module under test so its constants
// resolve to the test values. KILO_CHAT_INTERNAL_URL is the preferred
// server-only destination; NEXT_PUBLIC_KILO_CHAT_URL is the migration-safe
// fallback.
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
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        conversationCreated: false,
      })
    );

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: true,
      conversationId: 'conv-1',
      messageId: 'msg-1',
      conversationCreated: false,
    });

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

  it('returns a typed error result on 400 invalid_request', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        jsonResponse({ ok: false, code: 'invalid_request', error: 'message empty' }, 400)
      );

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result).toEqual({
      ok: false,
      code: 'invalid_request',
      error: 'message empty',
    });
  });

  it('returns a typed error result on 404 no_conversation', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        jsonResponse({ ok: false, code: 'no_conversation', error: 'user has no conversation' }, 404)
      );

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('no_conversation');
  });

  it('returns forbidden when the middleware rejects (envelope-less 403)', async () => {
    // `internalApiMiddleware` short-circuits before the route handler when
    // the api-key header is missing/wrong, returning `{ error: 'Forbidden' }`
    // rather than the discriminated-union shape. Client maps that to a
    // typed `forbidden` result so callers don't need to know.
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse({ error: 'Forbidden' }, 403));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('forbidden');
  });

  it('throws on a non-JSON response', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('plain text broken', { status: 502 }));

    await expect(postMessageAsUser(VALID_PARAMS)).rejects.toThrow(/non-JSON response/);
  });

  it('throws on an unexpected JSON shape (non-403)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonResponse({ totally: 'unexpected' }, 500));

    await expect(postMessageAsUser(VALID_PARAMS)).rejects.toThrow(/unexpected payload/);
  });

  it('prefers KILO_CHAT_INTERNAL_URL over NEXT_PUBLIC_KILO_CHAT_URL', async () => {
    const savedInternal = process.env.KILO_CHAT_INTERNAL_URL;
    const savedPublic = process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    // Point the public var somewhere off-allowlist: if it were used, the call
    // would be refused. The internal var must win and the fetch must go to it.
    process.env.KILO_CHAT_INTERNAL_URL = 'https://chat.kiloapps.io';
    process.env.NEXT_PUBLIC_KILO_CHAT_URL = 'https://evil.example.com';
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        conversationCreated: false,
      })
    );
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
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        conversationCreated: false,
      })
    );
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

  it('throws when neither destination var is configured', async () => {
    const savedInternal = process.env.KILO_CHAT_INTERNAL_URL;
    const savedPublic = process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    delete process.env.KILO_CHAT_INTERNAL_URL;
    delete process.env.NEXT_PUBLIC_KILO_CHAT_URL;
    try {
      await expect(postMessageAsUser(VALID_PARAMS)).rejects.toThrow(
        /Neither KILO_CHAT_INTERNAL_URL nor NEXT_PUBLIC_KILO_CHAT_URL is configured/
      );
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = savedInternal;
      process.env.NEXT_PUBLIC_KILO_CHAT_URL = savedPublic;
    }
  });

  it('refuses to send the key to an off-allowlist origin (never fetches)', async () => {
    const saved = process.env.KILO_CHAT_INTERNAL_URL;
    process.env.KILO_CHAT_INTERNAL_URL = 'https://evil.example.com';
    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      await expect(postMessageAsUser(VALID_PARAMS)).rejects.toThrow(
        /not an allowed kilo-chat origin/
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env.KILO_CHAT_INTERNAL_URL = saved;
    }
  });

  it('returns a typed internal error when the request times out', async () => {
    // Simulate AbortSignal.timeout firing by having fetch reject with a
    // TimeoutError-named exception (which is what the browser/node fetch
    // surface when AbortSignal.timeout aborts a request).
    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';
    jest.spyOn(global, 'fetch').mockRejectedValue(timeoutErr);

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('internal');
      expect(result.error).toMatch(/timed out/);
    }
  });

  it('returns a typed internal error on a generic network failure', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network down'));

    const result = await postMessageAsUser(VALID_PARAMS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('internal');
      expect(result.error).toMatch(/network down|fetch failed/);
    }
  });
});

describe('postMessageAsUser under KILO_CHAT_SENDER_AUTH=sts', () => {
  const originalEnv = { ...process.env };
  const mint = jest.fn();

  // Import the client only after setting the switch read at module load.
  beforeEach(() => {
    jest.resetModules();
    mint.mockReset().mockResolvedValue({ kind: 'token', token: 'chat-token' });
    jest.doMock('@kilocode/web-shared/lib/service-sender-sts', () => ({
      serviceSenderToken: mint,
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
    jest.dontMock('@kilocode/web-shared/lib/service-sender-sts');
    jest.restoreAllMocks();
  });

  it('presents only the post-as-user STS token', async () => {
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        conversationCreated: false,
      })
    );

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

    await expect(send(VALID_PARAMS)).rejects.toThrow(
      /not an allowed kilo-chat origin|requires the receiver URL/
    );
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['KILO_STS_WORKLOAD', 'ai-gateway', 'for the web app only'],
    ['VERCEL_TARGET_ENV', 'staging', 'requires Vercel production'],
  ])('refuses %s=%s before mint or fetch', async (name, value, message) => {
    process.env[name] = value;
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).rejects.toThrow(message);
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses STS in local development even against loopback', async () => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    process.env.KILO_CHAT_INTERNAL_URL = 'http://localhost:8801';
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).rejects.toThrow('requires Vercel production');
    expect(mint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('times out while waiting for STS and does not fetch when the mint later resolves', async () => {
    jest.useFakeTimers();
    const held = Promise.withResolvers<{ kind: 'token'; token: string }>();
    mint.mockReturnValueOnce(held.promise);
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    const result = send(VALID_PARAMS);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(mint).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toMatchObject({
      code: 'internal',
      error: expect.stringContaining('timed out after 5000ms'),
    });
    held.resolve({ kind: 'token', token: 'chat-token' });
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives fetch only the remaining deadline after a delayed mint', async () => {
    jest.useFakeTimers();
    const held = Promise.withResolvers<{ kind: 'token'; token: string }>();
    mint.mockReturnValueOnce(held.promise);
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        conversationCreated: false,
      })
    );

    const result = send(VALID_PARAMS);
    await jest.advanceTimersByTimeAsync(3_999);
    expect(fetchSpy).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    held.resolve({ kind: 'token', token: 'chat-token' });
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(1_000);
  });

  it.each([
    [401, { error: 'invalid_token' }, 'forbidden', 'kilo-chat rejected the STS service token'],
    [
      403,
      { error: 'insufficient_scope', scope: 'kilo-chat:messages.post-as-user' },
      'forbidden',
      'kilo-chat rejected the STS service token',
    ],
    [
      503,
      { error: 'temporarily_unavailable' },
      'internal',
      'kilo-chat STS verification is temporarily unavailable',
    ],
  ])(
    'maps the STS middleware HTTP %i refusal without retrying',
    async (status, response, code, error) => {
      const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(jsonResponse(response, status));

      await expect(send(VALID_PARAMS)).resolves.toEqual({ ok: false, code, error });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe('Bearer chat-token');
      expect(headers.has('x-internal-api-key')).toBe(false);
    }
  );

  it('does not fall back to the configured secret when minting fails', async () => {
    mint.mockResolvedValueOnce({ kind: 'failed', failure: { reason: 'unavailable' } });
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

    await expect(send(VALID_PARAMS)).rejects.toThrow('No STS service token');
    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not mint a token while the switch is legacy', async () => {
    delete process.env.KILO_CHAT_SENDER_AUTH;
    const { postMessageAsUser: send } = await import('./kilo-chat-internal-client');

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        conversationCreated: false,
      })
    );

    await expect(send(VALID_PARAMS)).resolves.toMatchObject({ ok: true });

    expect(mint).not.toHaveBeenCalled();
    const [, init] = fetchSpy.mock.calls[0]!;
    const headers = init?.headers as Record<string, string>;
    expect(headers['x-internal-api-key']).toBe('test-internal-secret');
    expect(init?.redirect).toBe('error');
    expect(headers.Authorization).toBeUndefined();
  });
});
