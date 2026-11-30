import { queryDiskUsage } from './disk-usage';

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

  await expect(queryDiskUsage('fixture-id')).rejects.toHaveProperty(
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
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  await expect(queryDiskUsage('fixture-id')).rejects.toHaveProperty(
    'message',
    'Analytics Engine request failed'
  );
  await expect(queryDiskUsage('fixture-id')).rejects.toHaveProperty(
    'message',
    'Analytics Engine API error: 403'
  );
  expect(fetch).toHaveBeenCalledWith(
    'https://api.cloudflare.com/client/v4/accounts/fixture-account/analytics_engine/sql',
    expect.objectContaining({ headers: { Authorization: 'Bearer fixture-token' } })
  );
  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('Analytics Engine API error:', 403);
});
