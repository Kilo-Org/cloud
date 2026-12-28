import { captureException } from '@sentry/nextjs';
import { fetchWithBackoff } from './fetchWithBackoff';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('captures and throws only the fixed error when the request fails', async () => {
  const marker = 'synthetic-provider-marker';
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error(marker, { cause: new Error(marker) }));

  const error: unknown = await fetchWithBackoff(
    `https://provider.example.test/?id=${marker}`,
    undefined,
    { maxDelayMs: 0, requestErrorMessage: 'Provider request failed' }
  ).catch((error: unknown) => error);

  expect(error).toEqual(new Error('Provider request failed'));
  expect(error).not.toHaveProperty('cause');
  expect(captureException).toHaveBeenCalledTimes(1);
  expect(captureException).toHaveBeenCalledWith(error, { tags: { source: 'fetch_with_backoff' } });
  expect(warn).not.toHaveBeenCalled();
});

it('does not log provider or URL details when an HTTP retry exhausts its budget', async () => {
  jest.useFakeTimers();
  try {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const marker = 'synthetic-provider-marker';
    const response = new Response(marker, { status: 503, statusText: marker });
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const result = fetchWithBackoff(`https://provider.example.test/?id=${marker}`, undefined, {
      baseDelayMs: 10,
      maxDelayMs: 20,
      requestErrorMessage: 'Provider request failed',
    });

    await jest.advanceTimersByTimeAsync(10);
    await expect(result).resolves.toBe(response);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Provider request failed: HTTP 503');
    expect(captureException).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('uses the supplied transport instead of the global fetch', async () => {
  const transport = jest.fn(async () => new Response(null, { status: 200 }));
  const directFetch = jest.spyOn(globalThis, 'fetch');

  await expect(
    fetchWithBackoff('https://provider.example.test', undefined, {
      fetch: transport,
      maxDelayMs: 0,
      requestErrorMessage: 'Provider request failed',
    })
  ).resolves.toHaveProperty('status', 200);
  expect(directFetch).not.toHaveBeenCalled();
  expect(transport).toHaveBeenCalledTimes(1);
});

function streamedResponse(status: number, onCancel: () => void): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('discarded'));
      },
      cancel() {
        onCancel();
      },
    }),
    { status }
  );
}

it('cancels the discarded retryable response body and keeps the returned body', async () => {
  const discarded = Promise.withResolvers<void>();
  const discardedCancel = jest.fn(() => discarded.resolve());
  const keptCancel = jest.fn();
  const transport = jest
    .fn()
    .mockResolvedValueOnce(streamedResponse(429, discardedCancel))
    .mockResolvedValueOnce(streamedResponse(200, keptCancel));

  const result = await fetchWithBackoff('https://provider.example.test', undefined, {
    fetch: transport,
    baseDelayMs: 1,
    retryResponse: response => response.status === 429,
    requestErrorMessage: 'Provider request failed',
  });

  expect(result.status).toBe(200);
  await discarded.promise;
  expect(discardedCancel).toHaveBeenCalledTimes(1);
  expect(keptCancel).not.toHaveBeenCalled();
});

it('still retries eligible HTTP responses and returns the final upstream status', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));

  await expect(
    fetchWithBackoff('https://provider.example.test', undefined, {
      baseDelayMs: 1,
      retryResponse: response => response.status === 429,
      requestErrorMessage: 'Provider request failed',
    })
  ).resolves.toHaveProperty('status', 401);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(captureException).not.toHaveBeenCalled();
});
