import { NextRequest } from 'next/server';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: async () => ({}),
}));

function request() {
  return new NextRequest(
    'http://localhost:3000/admin/api/kiloclaw-analytics?query=instance-events&sandboxId=fixture-id'
  );
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'fixture-account',
    CF_ANALYTICS_ENGINE_TOKEN: 'fixture-token',
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('does not dispatch an invalid credential header', async () => {
  process.env.CF_ANALYTICS_ENGINE_TOKEN = 'fixture-token\r\ninvalid';
  const fetch = jest.spyOn(globalThis, 'fetch');
  const response = await GET(request());

  expect(response.status).toBe(500);
  await expect(response.json()).resolves.toEqual({ error: 'Analytics Engine request failed' });
  expect(fetch).not.toHaveBeenCalled();
});

it('reports a fixed transport error and keeps numeric upstream status', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('transport exposed fixture-token'))
    .mockResolvedValueOnce(new Response('fixture-token', { status: 403 }));
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const failedTransport = await GET(request());
  expect(failedTransport.status).toBe(500);
  await expect(failedTransport.json()).resolves.toEqual({
    error: 'Analytics Engine request failed',
  });

  const failedResponse = await GET(request());
  expect(failedResponse.status).toBe(500);
  await expect(failedResponse.json()).resolves.toEqual({
    error: 'Analytics Engine API error: 403',
  });
  expect(fetch).toHaveBeenCalledWith(
    'https://api.cloudflare.com/client/v4/accounts/fixture-account/analytics_engine/sql',
    expect.objectContaining({ headers: { Authorization: 'Bearer fixture-token' } })
  );
  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('Analytics Engine API error:', 403);
});

it.each([
  ['invalid JSON', () => new Response('synthetic-analytics-provider-detail')],
  [
    'invalid envelope',
    () => Response.json({ data: [], rows: 'synthetic-analytics-provider-detail', meta: [] }),
  ],
] as const)(
  'returns a fixed HTTP 500 for %s from Analytics Engine',
  async (_name, providerResponse) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(providerResponse());

    const response = await GET(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Analytics Engine returned an invalid response',
    });
  }
);

it('preserves the Analytics Engine success response, including envelope metadata', async () => {
  const body = { data: [], meta: [], rows: 0, rows_before_limit_at_least: 0 };
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body));

  const response = await GET(request());

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual(body);
});
