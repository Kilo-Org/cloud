import { describe, it, expect } from '@jest/globals';
import type { GatewayRequest } from './providers/openrouter/types';
import { accountFreeModelLimitResponse } from './access-limit-responses';
import { makeErrorReadable } from './upstream-error-rewrite';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

const mockedLogExceptInTest = jest.fn();
const mockedWarnExceptInTest = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  logExceptInTest: (...args: unknown[]) => mockedLogExceptInTest(...args),
  warnExceptInTest: (...args: unknown[]) => mockedWarnExceptInTest(...args),
}));

describe('makeErrorReadable', () => {
  const request = {
    kind: 'chat_completions',
    body: { model: 'test', messages: [], stream: false },
  } satisfies GatewayRequest;

  it('returns undefined for non-error responses', async () => {
    const response = new Response('{}', { status: 200 });
    const result = await makeErrorReadable({
      provider: 'openrouter',
      requestedModel: 'anything',
      request,
      response,
      userByokProviderIds: null,
    });
    expect(result).toBeUndefined();
  });

  it('reports a rejected Vercel AI Gateway key without Vercel setup instructions', async () => {
    const response = Response.json(
      {
        error: {
          message:
            'Authentication failed. Create an API key and set in AI_GATEWAY_API_KEY environment variable: https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys%3FshowCreateKeyModal',
          type: 'authentication_error',
        },
      },
      { status: 401 }
    );

    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'anthropic/claude-sonnet-4.5',
      request,
      response,
      userByokProviderIds: ['vercel-ai-gateway'],
    });

    const message =
      '[BYOK] Vercel AI Gateway rejected your API key. Check that the key is correct and has not been revoked.';
    expect(result?.status).toBe(422);
    await expect(result?.json()).resolves.toEqual({
      error: message,
      error_type: 'byok_error',
      message,
    });
  });

  it('keeps the provider message for other Vercel AI Gateway key errors', async () => {
    const response = Response.json(
      { error: { message: 'Insufficient credits.', type: 'insufficient_funds' } },
      { status: 402 }
    );

    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'anthropic/claude-sonnet-4.5',
      request,
      response,
      userByokProviderIds: ['vercel-ai-gateway'],
    });

    await expect(result?.json()).resolves.toMatchObject({
      message:
        '[BYOK] Your API account has insufficient funds. Please check your billing details with your API provider. Provider message: Insufficient credits.',
    });
  });

  it('explains a missing model for a Vertex user BYOK request', async () => {
    const response = Response.json({ error: { message: 'AI_APICallError' } }, { status: 404 });

    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'anthropic/claude-sonnet-5',
      request,
      response,
      userByokProviderIds: ['vertex'],
    });

    expect(result?.status).toBe(404);
    await expect(result?.json()).resolves.toEqual({
      error:
        '[BYOK] Google Vertex AI could not find the requested model. The model might not be enabled for your Google Cloud project or selected Vertex location.',
      error_type: 'byok_error',
      message:
        '[BYOK] Google Vertex AI could not find the requested model. The model might not be enabled for your Google Cloud project or selected Vertex location.',
    });
  });

  it('does not label other user BYOK 404 responses as Vertex errors', async () => {
    const response = Response.json({ error: { message: 'Model not found' } }, { status: 404 });

    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'anthropic/claude-sonnet-5',
      request,
      response,
      userByokProviderIds: ['anthropic'],
    });

    expect(result?.status).toBe(404);
    await expect(result?.json()).resolves.toEqual({
      error: '[BYOK] Model not found',
      error_type: 'byok_error',
      message: '[BYOK] Model not found',
    });
  });

  it.each([
    {
      provider: 'direct-byok',
      userByokProviderIds: ['opencode-go'],
      body: {
        error: { type: 'server_error', message: 'A synthetic region setting blocks this model.' },
      },
      expectedMessage: 'A synthetic region setting blocks this model.',
    },
    {
      provider: 'vercel',
      userByokProviderIds: ['anthropic'],
      body: {
        error: {
          message: 'Synthetic provider account configuration needs attention.',
          metadata: { routing: { credentialType: 'byok' } },
        },
        isRetryable: false,
      },
      expectedMessage: 'Synthetic provider account configuration needs attention.',
    },
    {
      provider: 'vercel',
      userByokProviderIds: [],
      body: { message: 'Synthetic request option is unsupported.' },
      expectedMessage: 'Synthetic request option is unsupported.',
    },
  ] as const)('marks a $provider BYOK 400 without forwarding upstream metadata', async fixture => {
    const result = await makeErrorReadable({
      provider: fixture.provider,
      requestedModel: 'synthetic-model',
      request,
      response: Response.json(fixture.body, { status: 400 }),
      userByokProviderIds: [...fixture.userByokProviderIds],
    });

    expect(result?.status).toBe(400);
    await expect(result?.json()).resolves.toEqual({
      error: `[BYOK] ${fixture.expectedMessage}`,
      error_type: 'byok_error',
      message: `[BYOK] ${fixture.expectedMessage}`,
    });
  });

  it.each([400, 404, 405, 408, 409, 422, 499])(
    'preserves the upstream status for a generic BYOK %i',
    async status => {
      const result = await makeErrorReadable({
        provider: 'vercel',
        requestedModel: 'synthetic-model',
        request,
        response: Response.json({}, { status }),
        userByokProviderIds: [],
      });

      expect(result?.status).toBe(status);
      await expect(result?.json()).resolves.toEqual({
        error:
          '[BYOK] Your provider rejected the request. Check your provider account and settings.',
        error_type: 'byok_error',
        message:
          '[BYOK] Your provider rejected the request. Check your provider account and settings.',
      });
    }
  );

  it('keeps context overflow ahead of generic BYOK rejection', async () => {
    const body = {
      error: { message: 'The maximum context length is 1024 tokens. Requested 2048 tokens.' },
    };
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'synthetic-model',
      request,
      response: Response.json(body, { status: 400 }),
      userByokProviderIds: ['opencode-go'],
    });

    expect(result?.status).toBe(400);
    await expect(result?.json()).resolves.toEqual({
      ...body,
      error_type: 'context_length_exceeded',
    });
  });

  it.each([
    [401, []],
    [402, ['anthropic']],
    [403, ['anthropic']],
    [403, ['opencode-go']],
    [429, []],
    [404, ['vertex']],
  ] as const)(
    'keeps the specific BYOK %i mapping ahead of an upstream overflow body for %j',
    async (status, providerIds) => {
      const options = {
        provider: 'vercel',
        requestedModel: 'synthetic-model',
        request,
        userByokProviderIds: [...providerIds],
      } satisfies Omit<Parameters<typeof makeErrorReadable>[0], 'response'>;
      const baseline = await makeErrorReadable({
        ...options,
        response: Response.json({}, { status }),
      });
      const result = await makeErrorReadable({
        ...options,
        response: Response.json(
          {
            error: { message: 'The maximum context length is 1024 tokens. Requested 2048 tokens.' },
          },
          { status }
        ),
      });

      expect(result?.status).toBe(status === 401 || status === 403 ? 422 : status);
      const body = await result?.json();
      const baselineBody = await baseline?.json();
      expect(body).toMatchObject({ error_type: 'byok_error' });
      expect(body.message.startsWith(baselineBody.message)).toBe(true);
    }
  );

  it('appends the provider explanation to a specific BYOK 401 message', async () => {
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'opencode-go/glm-5.3-flash',
      request,
      response: Response.json(
        {
          error: {
            type: 'authentication_error',
            code: 'api_key_expired',
            message:
              'This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store.',
          },
        },
        { status: 401 }
      ),
      userByokProviderIds: ['opencode-go'],
    });

    const expected =
      '[BYOK] Your API key is invalid or has been revoked. Please check your API key configuration. Provider message: This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store.';
    expect(result?.status).toBe(422);
    await expect(result?.json()).resolves.toEqual({
      error: expected,
      error_type: 'byok_error',
      message: expected,
    });
  });

  it('appends the provider explanation to the OpenCode Go BYOK permission message', async () => {
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'opencode-go/mimo-v2.5',
      request,
      response: Response.json(
        { message: 'Synthetic data collection opt-in required.' },
        { status: 403 }
      ),
      userByokProviderIds: ['opencode-go'],
    });

    const expected =
      '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go. Provider message: Synthetic data collection opt-in required.';
    await expect(result?.json()).resolves.toEqual({
      error: expected,
      error_type: 'byok_error',
      message: expected,
    });
  });

  it('removes control characters and bounds provider text appended to a specific BYOK message', async () => {
    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'synthetic-model',
      request,
      response: Response.json(
        { error: { message: `  Synthetic\u0000\n${'x'.repeat(400)}  ` } },
        { status: 429 }
      ),
      userByokProviderIds: ['anthropic'],
    });

    const expected = `[BYOK] Your API key has hit its rate limit. Please try again later or check your rate limit settings with your API provider. Provider message: ${`Synthetic  ${'x'.repeat(400)}`.slice(0, 300)}`;
    await expect(result?.json()).resolves.toEqual({
      error: expected,
      error_type: 'byok_error',
      message: expected,
    });
  });

  it('answers a direct Z.ai coding-plan concurrency refusal with the plan limit and its retry hint', async () => {
    mockedLogExceptInTest.mockClear();
    mockedWarnExceptInTest.mockClear();
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'zai-coding/glm-5.4',
      request,
      response: Response.json(
        { error: { code: '1302', message: 'Rate limit reached for requests' } },
        { status: 429, headers: { 'Retry-After': '17' } }
      ),
      userByokProviderIds: ['zai-coding'],
    });

    const expected =
      '[BYOK] The Z.ai Coding Plan concurrency limit has been reached, so Z.ai is rate limiting this account. Wait for another request on the plan to finish before you retry.';
    expect(result?.status).toBe(429);
    expect(result?.headers.get('Retry-After')).toBe('17');
    expect(result?.headers.get('x-should-retry')).toBeNull();
    expect(mockedLogExceptInTest).toHaveBeenCalledWith(
      '[zaiCodingConcurrencyResponse] answering a coding-plan concurrency refusal',
      { status: 429, retryAfter: '17', retryAfterMs: null }
    );
    expect(mockedWarnExceptInTest).not.toHaveBeenCalled();
    // The pinned runtime retries a 429 only when the body contains a rate-limit phrase.
    expect(expected).toMatch(/rate limit/i);
    await expect(result?.json()).resolves.toEqual({
      error: expected,
      error_type: 'byok_error',
      message: expected,
    });
  });

  it.each([
    ['absent', {}],
    ['malformed', { 'Retry-After': 'soon' }],
    ['a malformed Retry-After-Ms', { 'Retry-After-Ms': 'soon' }],
  ] as const)(
    'falls back to an 8-12 second wait and logs it when the Z.ai retry hint is %s',
    async (_name, headers) => {
      mockedWarnExceptInTest.mockClear();
      const result = await makeErrorReadable({
        provider: 'direct-byok',
        requestedModel: 'zai-coding/glm-5.4',
        request,
        response: Response.json(
          { error: { code: '1302', message: 'Rate limit reached for requests' } },
          { status: 429, headers }
        ),
        userByokProviderIds: ['zai-coding'],
      });

      const retryAfter = Number(result?.headers.get('Retry-After'));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(8);
      expect(retryAfter).toBeLessThanOrEqual(12);
      expect(result?.headers.get('Retry-After-Ms')).toBeNull();
      expect(mockedWarnExceptInTest).toHaveBeenCalledWith(
        '[zaiCodingConcurrencyResponse] no usable upstream retry hint, answering a fallback Retry-After',
        {
          status: 429,
          retryAfterSeconds: retryAfter,
          upstreamRetryAfter: 'Retry-After' in headers ? headers['Retry-After'] : null,
          upstreamRetryAfterMs: 'Retry-After-Ms' in headers ? headers['Retry-After-Ms'] : null,
        }
      );
    }
  );

  it.each([
    ['an oversized Retry-After', { 'Retry-After': '9999' }],
    ['a zero Retry-After', { 'Retry-After': '0' }],
    ['an HTTP-date Retry-After', { 'Retry-After': 'Wed, 09 Dec 2026 12:00:00 GMT' }],
    ['only Retry-After-Ms', { 'Retry-After-Ms': '2500' }],
    ['both headers', { 'Retry-After': '3', 'Retry-After-Ms': '2500' }],
  ] as const)('forwards the Z.ai retry hint unchanged for %s', async (_name, headers) => {
    mockedWarnExceptInTest.mockClear();
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'zai-coding/glm-5.4',
      request,
      response: Response.json(
        { error: { code: '1302', message: 'Rate limit reached for requests' } },
        { status: 429, headers }
      ),
      userByokProviderIds: ['zai-coding'],
    });

    expect(result?.headers.get('Retry-After')).toBe(
      'Retry-After' in headers ? headers['Retry-After'] : null
    );
    expect(result?.headers.get('Retry-After-Ms')).toBe(
      'Retry-After-Ms' in headers ? headers['Retry-After-Ms'] : null
    );
    expect(mockedWarnExceptInTest).not.toHaveBeenCalled();
  });

  it('forwards the upstream retry headers on a rewritten BYOK error', async () => {
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'synthetic-model',
      request,
      response: Response.json(
        { message: 'Rate limited' },
        { status: 429, headers: { 'Retry-After': '42', 'Retry-After-Ms': '41500' } }
      ),
      userByokProviderIds: ['anthropic'],
    });

    expect(result?.status).toBe(429);
    await expect(result?.json()).resolves.toMatchObject({ error_type: 'byok_error' });
    expect(result?.headers.get('Retry-After')).toBe('42');
    expect(result?.headers.get('Retry-After-Ms')).toBe('41500');
  });

  it.each([
    ['a generic direct BYOK 429', 'direct-byok', ['zai-coding'], { message: 'Rate limited' }],
    [
      'a Z.ai quota error with reset time',
      'direct-byok',
      ['zai-coding'],
      { error: { code: '1308', message: 'Usage limit reached' } },
    ],
    [
      'another direct BYOK provider with code 1302',
      'direct-byok',
      ['opencode-go'],
      { error: { code: '1302', message: 'Rate limit reached for requests' } },
    ],
    [
      'a Z.ai key on a non-direct route',
      'vercel',
      ['zai-coding'],
      { error: { code: '1302', message: 'Rate limit reached for requests' } },
    ],
  ] as const)(
    'keeps the generic retryable BYOK 429 for %s',
    async (_name, provider, providerIds, body) => {
      const result = await makeErrorReadable({
        provider,
        requestedModel: 'synthetic-model',
        request,
        response: Response.json(body, { status: 429 }),
        userByokProviderIds: [...providerIds],
      });

      expect(result?.status).toBe(429);
      expect(result?.headers.get('Retry-After')).toBeNull();
      expect(result?.headers.get('x-should-retry')).toBeNull();
      const json = await result?.json();
      expect(json.error_type).toBe('byok_error');
      expect(json.message).not.toContain('concurrency limit');
    }
  );

  it('leaves the free-model limit response marked not retryable, without a wait', async () => {
    const response = accountFreeModelLimitResponse();

    expect(response.status).toBe(429);
    expect(response.headers.get('x-should-retry')).toBe('false');
    expect(response.headers.get('Retry-After')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      error_type: ProxyErrorType.rate_limit_exceeded,
      // The machine-readable marker the agent runtime uses to tell a confirmed
      // account quota from a transient rate limit.
      account_quota: true,
    });
  });

  it.each([400, 500, 502, 503])(
    'leaves non-BYOK errors and BYOK outages unchanged for status %i',
    async status => {
      for (const userByokProviderIds of status === 400 ? [null] : [null, ['anthropic'] as const]) {
        await expect(
          makeErrorReadable({
            provider: 'vercel',
            requestedModel: 'synthetic-model',
            request,
            response: Response.json(
              { error: { message: 'Synthetic provider failure.' } },
              { status }
            ),
            userByokProviderIds: userByokProviderIds === null ? null : [...userByokProviderIds],
          })
        ).resolves.toBeUndefined();
      }
    }
  );

  it('removes control characters and bounds generic BYOK provider text', async () => {
    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'synthetic-model',
      request,
      response: Response.json(
        { error: { message: `  Synthetic\u0000\n\u007f\u0085${'x'.repeat(400)}  ` } },
        { status: 400 }
      ),
      userByokProviderIds: ['anthropic'],
    });

    const expected = `[BYOK] ${`Synthetic    ${'x'.repeat(400)}`.slice(0, 300)}`;
    await expect(result?.json()).resolves.toEqual({
      error: expected,
      error_type: 'byok_error',
      message: expected,
    });
  });

  it.each(['not json', '{}', '{"error":{"message":42}}', '{"message":"\\u0000\\n"}'])(
    'falls back to fixed BYOK text for an unusable provider body: %s',
    async body => {
      const result = await makeErrorReadable({
        provider: 'vercel',
        requestedModel: 'synthetic-model',
        request,
        response: new Response(body, { status: 400 }),
        userByokProviderIds: ['anthropic'],
      });

      await expect(result?.json()).resolves.toEqual({
        error:
          '[BYOK] Your provider rejected the request. Check your provider account and settings.',
        error_type: 'byok_error',
        message:
          '[BYOK] Your provider rejected the request. Check your provider account and settings.',
      });
    }
  );

  it.each([
    [401, []],
    [402, ['anthropic']],
    [403, []],
    [429, ['anthropic']],
  ] as const)('treats a non-null provider set as user BYOK for status %i', async (status, ids) => {
    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'anthropic/claude-sonnet-5',
      request,
      response: Response.json({}, { status }),
      userByokProviderIds: [...ids],
    });

    expect(result).toBeDefined();
    if (!result) throw new Error('Expected a readable BYOK error response');
    expect((await result.json()).error_type).toBe('byok_error');
  });

  it('names the model in a generic BYOK permission error', async () => {
    const result = await makeErrorReadable({
      provider: 'vercel',
      requestedModel: 'anthropic/claude-sonnet-5',
      request,
      response: Response.json({}, { status: 403 }),
      userByokProviderIds: ['anthropic'],
    });

    await expect(result?.json()).resolves.toEqual({
      error:
        '[BYOK] Your API key does not have permission to access this model. Please check your API key permissions.',
      error_type: 'byok_error',
      message:
        '[BYOK] Your API key does not have permission to access this model. Please check your API key permissions.',
    });
  });

  it('mentions OpenCode Go opt-in requirements on a BYOK permission error', async () => {
    const result = await makeErrorReadable({
      provider: 'direct-byok',
      requestedModel: 'opencode-go/mimo-v2.5',
      request,
      response: Response.json({ model: 'mimo-v2.5' }, { status: 403 }),
      userByokProviderIds: ['opencode-go'],
    });

    await expect(result?.json()).resolves.toEqual({
      error:
        '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.',
      error_type: 'byok_error',
      message:
        '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.',
    });
  });

  it.each([
    [
      401,
      502,
      "The model provider rejected Kilo's credentials. Please try again later or choose a different model.",
    ],
    [403, 422, 'The model provider refused this request.'],
  ] as const)(
    'answers an upstream %i on a Kilo route with %i and drops upstream codes and message text',
    async (status, expectedStatus, error) => {
      const response = Response.json(
        {
          type: 'error',
          error: { type: 'permission_error', message: 'Provider refused the request.' },
        },
        { status }
      );
      const cloneSpy = jest.spyOn(response, 'clone');
      const result = await makeErrorReadable({
        provider: 'vercel',
        requestedModel: 'anthropic/claude-sonnet-5',
        request,
        response,
        userByokProviderIds: null,
      });

      expect(cloneSpy).not.toHaveBeenCalled();
      expect(result?.status).toBe(expectedStatus);
      await expect(result?.json()).resolves.toEqual({
        error,
        error_type: 'upstream_error',
        message: error,
      });
    }
  );

  it.each(['openrouter', 'vercel', 'custom-public', 'custom', 'partner', 'dev-tools'] as const)(
    'never forwards upstream 401 or 403 provider messages on provider-managed %s routes',
    async provider => {
      const leakedBody = {
        error: {
          message:
            'Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/synthetic-key-hash $250.02 of $250.00 used; resets 2026-12-31T00:00:00.000Z. Limit: Per-API key limit.',
          code: 403,
        },
      };
      const overflowSpoofBody = {
        error: {
          message:
            'The maximum context length is 1024 tokens. Manage it using https://openrouter.ai/workspaces/default/keys/synthetic-key-hash',
        },
      };
      for (const status of [401, 403] as const) {
        const spoofResponse = Response.json(overflowSpoofBody, { status });
        const spoofResult = await makeErrorReadable({
          provider,
          requestedModel: 'synthetic-model',
          request,
          response: spoofResponse,
          userByokProviderIds: null,
        });
        expect(spoofResult?.status).toBe(status === 401 ? 502 : 422);
        expect(JSON.stringify(await spoofResult?.json())).not.toContain('synthetic-key-hash');
      }
      for (const status of [401, 403] as const) {
        const response = Response.json(leakedBody, { status });
        const cloneSpy = jest.spyOn(response, 'clone');
        const result = await makeErrorReadable({
          provider,
          requestedModel: 'synthetic-model',
          request,
          response,
          userByokProviderIds: null,
        });

        expect(cloneSpy).not.toHaveBeenCalled();
        expect(result?.status).toBe(status === 401 ? 502 : 422);
        const body = await result?.json();
        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain('Provider message:');
        expect(serialized).not.toContain('openrouter.ai');
        expect(serialized).not.toContain('synthetic-key-hash');
        expect(serialized).not.toContain('250.00');
      }
    }
  );

  it('answers a non-JSON upstream 401 on a Kilo route without a provider message', async () => {
    const result = await makeErrorReadable({
      provider: 'openrouter',
      requestedModel: 'anything',
      request,
      response: new Response('Unauthorized', {
        status: 401,
        headers: { 'content-type': 'text/plain' },
      }),
      userByokProviderIds: null,
    });

    const message =
      "The model provider rejected Kilo's credentials. Please try again later or choose a different model.";
    expect(result?.status).toBe(502);
    await expect(result?.json()).resolves.toEqual({
      error: message,
      error_type: 'upstream_error',
      message,
    });
  });

  it.each([
    [
      'openai-chatgpt',
      'OpenAI rejected your ChatGPT connection. Reconnect it, or choose a different model.',
    ],
    [
      'claude-billing',
      'Anthropic rejected your Claude connection. Reconnect it, or choose a different model.',
    ],
  ] as const)(
    'answers an upstream 401 on a %s route with 422 and names the caller credential',
    async (provider, error) => {
      const result = await makeErrorReadable({
        provider,
        requestedModel: 'synthetic-model',
        request,
        response: Response.json({ error: { message: 'bad key' } }, { status: 401 }),
        userByokProviderIds: null,
      });

      const message = `${error} Provider message: bad key`;
      expect(result?.status).toBe(422);
      await expect(result?.json()).resolves.toEqual({
        error: message,
        error_type: 'upstream_error',
        message,
      });
    }
  );

  it.each(['partner', 'custom', 'custom-public'] as const)(
    'answers an upstream 401 on a %s route with 502 without blaming Kilo',
    async provider => {
      const result = await makeErrorReadable({
        provider,
        requestedModel: 'synthetic-model',
        request,
        response: Response.json({}, { status: 401 }),
        userByokProviderIds: null,
      });

      const message =
        "This model's provider rejected its credentials. Please try again later or choose a different model.";
      expect(result?.status).toBe(502);
      await expect(result?.json()).resolves.toEqual({
        error: message,
        error_type: 'upstream_error',
        message,
      });
    }
  );

  it('drops an oversized upstream 403 body instead of buffering it on a caller-managed route', async () => {
    const result = await makeErrorReadable({
      provider: 'openai-chatgpt',
      requestedModel: 'synthetic-model',
      request,
      response: Response.json({ error: { message: 'x'.repeat(64 * 1024) } }, { status: 403 }),
      userByokProviderIds: null,
    });

    const message = 'The model provider refused this request.';
    expect(result?.status).toBe(422);
    await expect(result?.json()).resolves.toEqual({
      error: message,
      error_type: 'upstream_error',
      message,
    });
  });

  it.each([401, 403] as const)(
    'answers a BYOK upstream %i with 422 and a byok_error body',
    async status => {
      const result = await makeErrorReadable({
        provider: 'vercel',
        requestedModel: 'anthropic/claude-sonnet-5',
        request,
        response: Response.json({}, { status }),
        userByokProviderIds: ['anthropic'],
      });

      expect(result?.status).toBe(422);
      await expect(result?.json()).resolves.toMatchObject({ error_type: 'byok_error' });
    }
  );

  it.each([null, ['anthropic']] as const)(
    'keeps provider routing errors ahead of generic BYOK rejection with provider set %j',
    async providerIds => {
      const response = Response.json(
        {
          message: 'No allowed providers are available for the selected model.',
          code: 404,
          metadata: {
            available_providers: ['alibaba'],
            requested_providers: ['anthropic', 'openai'],
          },
        },
        { status: 404 }
      );

      const result = await makeErrorReadable({
        provider: 'openrouter',
        requestedModel: 'qwen/qwen3.7-plus',
        request,
        response,
        userByokProviderIds: providerIds === null ? null : [...providerIds],
      });

      expect(result?.status).toBe(404);
      await expect(result?.json()).resolves.toEqual({
        error: 'No eligible provider can serve the selected model.',
        error_type: 'provider_not_allowed',
        message:
          'No eligible provider can serve the selected model. Select another model or update the provider routing settings.',
      });
    }
  );

  it.each([
    { provider: 'openrouter', status: 404, userByokProviderIds: null },
    { provider: 'direct-byok', status: 429, userByokProviderIds: ['zai-coding'] },
  ] as const)(
    'reads only a bounded prefix of a large $provider $status body',
    async ({ provider, status, userByokProviderIds }) => {
      const chunk = new TextEncoder().encode('a'.repeat(64 * 1024));
      let sentChunks = 0;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            sentChunks += 1;
            if (sentChunks > 1024) controller.close();
            else controller.enqueue(chunk);
          },
        }),
        { status }
      );

      await makeErrorReadable({
        provider,
        requestedModel: 'zai-coding/glm-5.4',
        request,
        response,
        userByokProviderIds: userByokProviderIds && [...userByokProviderIds],
      });
      await response.body?.cancel().catch(() => undefined);

      expect(sentChunks).toBeLessThan(16);
    }
  );

  it('recognizes the wrapped OpenRouter error response', async () => {
    const response = Response.json(
      {
        error: {
          message: 'No allowed providers are available for the selected model.',
          code: 404,
          metadata: {
            available_providers: ['alibaba'],
            requested_providers: ['openai'],
          },
        },
      },
      { status: 404 }
    );

    const result = await makeErrorReadable({
      provider: 'openrouter',
      requestedModel: 'qwen/qwen3.7-plus',
      request,
      response,
      userByokProviderIds: null,
    });

    expect(result).toBeDefined();
    if (!result) throw new Error('Expected a readable provider error response');
    expect(result.status).toBe(404);
    expect((await result.json()).error_type).toBe('provider_not_allowed');
  });

  it('recognizes the current OpenRouter error with explanatory text appended to the message', async () => {
    const response = Response.json(
      {
        error: {
          message:
            "No allowed providers are available for the selected model. Providers serving openai/gpt-4o-mini: azure, openai, but your request's provider.only preference permits only: nonexistent-provider-slug.",
          code: 404,
          metadata: {
            available_providers: ['azure', 'openai'],
            requested_providers: ['nonexistent-provider-slug'],
            routing_funnel: [
              { step: 'Initial Endpoints', endpoint_count: 3 },
              { step: 'Filter by Regional Surcharge', endpoint_count: 2 },
            ],
            failed_routing_step: 'Filter by Allowed Providers',
          },
        },
      },
      { status: 404 }
    );

    const result = await makeErrorReadable({
      provider: 'openrouter',
      requestedModel: 'openai/gpt-4o-mini',
      request,
      response,
      userByokProviderIds: null,
    });

    expect(result?.status).toBe(404);
    await expect(result?.json()).resolves.toEqual({
      error: 'No eligible provider can serve the selected model.',
      error_type: 'provider_not_allowed',
      message:
        'No eligible provider can serve the selected model. Select another model or update the provider routing settings.',
    });
  });

  it('recognizes an unwrapped error with appended message text', async () => {
    const response = Response.json(
      {
        message: 'No allowed providers are available for the selected model. Extra detail.',
        code: 404,
        metadata: { available_providers: ['alibaba'], requested_providers: ['openai'] },
      },
      { status: 404 }
    );

    const result = await makeErrorReadable({
      provider: 'openrouter',
      requestedModel: 'qwen/qwen3.7-plus',
      request,
      response,
      userByokProviderIds: null,
    });

    expect((await result?.json())?.error_type).toBe('provider_not_allowed');
  });

  it('does not rewrite matching errors from other providers', async () => {
    const response = Response.json(
      {
        message: 'No allowed providers are available for the selected model.',
        code: 404,
        metadata: {
          available_providers: ['alibaba'],
          requested_providers: ['openai'],
        },
      },
      { status: 404 }
    );

    await expect(
      makeErrorReadable({
        provider: 'vercel',
        requestedModel: 'anything',
        request,
        response,
        userByokProviderIds: null,
      })
    ).resolves.toBeUndefined();
  });

  it('leaves unrelated and malformed upstream errors unchanged', async () => {
    const responses = [
      Response.json(
        {
          message: 'No allowed providers are available for the selected model.',
          code: 404,
          metadata: { available_providers: ['alibaba'] },
        },
        { status: 404 }
      ),
      Response.json({ message: 'Model not found', code: 404 }, { status: 404 }),
      Response.json(
        {
          error: {
            message: 'No endpoints found for this model.',
            code: 404,
            metadata: { available_providers: ['alibaba'], requested_providers: ['openai'] },
          },
        },
        { status: 404 }
      ),
      new Response('not json', { status: 404 }),
    ];

    for (const response of responses) {
      await expect(
        makeErrorReadable({
          provider: 'openrouter',
          requestedModel: 'anything',
          request,
          response,
          userByokProviderIds: null,
        })
      ).resolves.toBeUndefined();
    }
  });

  it('does not redact errors for custom model provider', async () => {
    const response = Response.json(
      { error: { message: 'Custom endpoint failure details' } },
      { status: 500 }
    );

    const result = await makeErrorReadable({
      provider: 'custom',
      requestedModel: 'kilo-internal/custom-endpoint',
      request,
      response,
      userByokProviderIds: null,
    });

    expect(result).toBeUndefined();
  });
});
