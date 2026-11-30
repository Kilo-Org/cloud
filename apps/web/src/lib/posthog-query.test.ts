import { posthogQuery } from './posthog-query';

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, POSTHOG_QUERY_API_KEY: 'fixture-token' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('does not dispatch an invalid credential header', async () => {
  process.env.POSTHOG_QUERY_API_KEY = 'fixture-token\r\ninvalid';
  const fetch = jest.spyOn(globalThis, 'fetch');

  await expect(posthogQuery('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'Invalid provider credential header'
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('reports a fixed transport error and keeps numeric upstream status', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('transport exposed fixture-token'))
    .mockResolvedValueOnce(new Response('fixture-token', { status: 403 }));

  await expect(posthogQuery('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'PostHog query request failed'
  );
  await expect(posthogQuery('fixture', 'SELECT 1')).resolves.toEqual({
    status: 'error',
    statusCode: 403,
    error: { error: 'PostHog query rejected' },
  });
  expect(fetch).toHaveBeenCalledWith(
    'https://us.posthog.com/api/projects/141915/query/',
    expect.objectContaining({
      headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
    })
  );
});
