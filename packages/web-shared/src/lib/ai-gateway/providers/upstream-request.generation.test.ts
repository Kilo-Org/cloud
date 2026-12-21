import { fetchWithBackoff } from '../../fetchWithBackoff';
import { captureException, captureMessage } from '@sentry/nextjs';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { createUserOpenRouterProvider, OPENROUTER } from './definitions/openrouter';
import { fetchGeneration } from './upstream-request';
import type { Provider } from './types';
import { VERCEL_AI_GATEWAY } from './definitions/vercel';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  errorExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

jest.mock('../../fetchWithBackoff', () => ({
  fetchWithBackoff: jest.fn(),
}));

const provider: Provider = {
  type: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1',
  apiUrlOverrides: {},
  disableUrlSuffix: false,
  apiKey: 'test-api-key',
  apiKeyHeader: null,
  supportedChatApis: [],
  responseTransforms: null,
  transformRequest: async () => {},
};

const mockFetchWithBackoff = jest.mocked(fetchWithBackoff);

describe('fetchGeneration', () => {
  let previousReader: typeof globalThis.__kilocodeServerSecretRead;

  beforeEach(() => {
    previousReader = globalThis.__kilocodeServerSecretRead;
    jest.useFakeTimers();
    mockFetchWithBackoff.mockReset();
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
    jest.mocked(warnExceptInTest).mockClear();
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = previousReader;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('limits generation polling to about one minute', async () => {
    mockFetchWithBackoff.mockResolvedValue(
      new Response(JSON.stringify({ id: 'generation-id' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const result = fetchGeneration('message-id', provider);
    await jest.advanceTimersByTimeAsync(200);

    await expect(result).resolves.toEqual({ id: 'generation-id' });
    expect(mockFetchWithBackoff).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/generation?id=message-id',
      {
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer test-api-key' }),
      },
      expect.objectContaining({
        baseDelayMs: 5_000,
        maxDelayMs: 75 * 1_000,
        requestErrorMessage: 'Generation lookup request failed',
      })
    );

    const retryResponse = mockFetchWithBackoff.mock.calls[0]?.[2]?.retryResponse;
    for (const status of [404, 408, 429, 500, 502, 503]) {
      expect(retryResponse?.(new Response(null, { status }))).toBe(true);
    }
    for (const status of [200, 400, 401, 403, 405, 422]) {
      expect(retryResponse?.(new Response(null, { status }))).toBe(false);
    }
  });

  it('encodes the message id in the query string', async () => {
    mockFetchWithBackoff.mockResolvedValue(
      new Response(JSON.stringify({ id: 'generation-id' }), { status: 200 })
    );

    const result = fetchGeneration('gen-1&api_key=x#frag ?', provider);
    await jest.advanceTimersByTimeAsync(200);
    await result;

    expect(mockFetchWithBackoff.mock.calls[0]?.[0]).toBe(
      'https://openrouter.ai/api/v1/generation?id=gen-1%26api_key%3Dx%23frag%20%3F'
    );
  });

  it('reads the Vercel AI gateway credential at lookup time', async () => {
    const read = jest.fn(async () => 'MiXeD-Vercel-Key_+');
    installServerSecretRead(read);
    mockFetchWithBackoff.mockResolvedValue(
      new Response(JSON.stringify({ id: 'generation-id' }), { status: 200 })
    );

    const result = fetchGeneration('message-id', VERCEL_AI_GATEWAY);
    expect(read).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(200);

    await expect(result).resolves.toEqual({ id: 'generation-id' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('AI_GATEWAY_PROVIDER_API_KEY', expect.any(String));
    expect(mockFetchWithBackoff.mock.calls[0]?.[0]).toBe(
      `${VERCEL_AI_GATEWAY.apiUrl}/generation?id=message-id`
    );
    expect(mockFetchWithBackoff.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer MiXeD-Vercel-Key_+',
    });
  });

  it('uses the BYOK credential for the lookup without reading the gateway secret', async () => {
    const read = jest.fn(async () => 'gateway-api-key');
    installServerSecretRead(read);
    mockFetchWithBackoff.mockResolvedValue(new Response(JSON.stringify({ id: 'generation-id' })));

    const result = fetchGeneration('message-id', createUserOpenRouterProvider('byok-api-key'));
    await jest.advanceTimersByTimeAsync(200);

    await expect(result).resolves.toEqual({ id: 'generation-id' });
    expect(read).not.toHaveBeenCalled();
    expect(mockFetchWithBackoff.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer byok-api-key',
    });
  });

  it('reports only the fixed error for a malformed generation credential without fetching', async () => {
    installServerSecretRead(async () => 'generation-fixture-first\r\ngeneration-fixture-second');

    const result = fetchGeneration('message-id', OPENROUTER);
    await jest.advanceTimersByTimeAsync(200);

    await expect(result).resolves.toBeUndefined();
    expect(mockFetchWithBackoff).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(new Error('Generation lookup request failed'), {
      level: 'info',
      tags: { source: 'openrouter_generation_fetch' },
    });
    const reportedError = jest.mocked(captureException).mock.calls[0]?.[0];
    expect(reportedError).not.toHaveProperty('cause');
    expect(reportedError).not.toHaveProperty('data');
    expect(reportedError).not.toHaveProperty(
      'stack',
      expect.stringContaining('generation-fixture-')
    );
  });

  it('rejects malformed successful JSON without retaining the response body', async () => {
    const marker = 'synthetic-credential-marker';
    mockFetchWithBackoff.mockResolvedValue(new Response(`not JSON: ${marker}`));

    const result = fetchGeneration('message-id', provider).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(200);

    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'Generation lookup returned invalid JSON');
    expect(error).not.toHaveProperty('cause');
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('logs only the HTTP status for an unsuccessful lookup without sending a Sentry event', async () => {
    const cancel = jest.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      status: 429,
      statusText: 'synthetic-credential-marker',
    });
    mockFetchWithBackoff.mockResolvedValue(response);

    const result = fetchGeneration('message-id', provider);
    await jest.advanceTimersByTimeAsync(200);

    await expect(result).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
    expect(warnExceptInTest).toHaveBeenCalledTimes(1);
    expect(warnExceptInTest).toHaveBeenCalledWith('Timed out fetching openrouter generation', {
      source: 'openrouter_generation_fetch',
      status: 429,
    });
  });

  it.each([
    'https://evil.example/v1',
    'https://openrouter.ai.evil.example/api/v1',
    'http://openrouter.ai/api/v1',
    'https://openrouter.ai:8443/api/v1',
    'not a url',
  ])('skips the lookup, and the provider key, for the apiUrl %s', async apiUrl => {
    const read = jest.fn(async () => 'gateway-api-key');
    installServerSecretRead(read);

    const result = fetchGeneration('message-id', { ...OPENROUTER, apiUrl });
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(mockFetchWithBackoff).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('Skipped generation lookup'),
      expect.objectContaining({ level: 'warning' })
    );
  });
});
