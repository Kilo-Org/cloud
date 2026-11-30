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
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('transport exposed fixture-token'));

  const error: unknown = await fetchWithBackoff('https://provider.example.test', undefined, {
    maxDelayMs: 0,
    requestErrorMessage: 'Provider request failed',
  }).catch((error: unknown) => error);

  expect(error).toEqual(new Error('Provider request failed'));
  expect(error).not.toHaveProperty('cause');
  expect(captureException).toHaveBeenCalledTimes(1);
  expect(captureException).toHaveBeenCalledWith(
    error,
    expect.objectContaining({ tags: { source: 'fetch_with_backoff' } })
  );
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
