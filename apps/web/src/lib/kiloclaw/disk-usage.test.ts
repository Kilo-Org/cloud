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

it.each([
  ['invalid JSON', () => new Response('synthetic-disk-usage-provider-detail')],
  [
    'invalid telemetry rows',
    () => Response.json({ data: ['synthetic-disk-usage-provider-detail'], rows: 1, meta: [] }),
  ],
] as const)('discards provider details for %s', async (_name, response) => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(response());

  const error = await queryDiskUsage('fixture-id').catch((e: unknown) => e);

  expect(error).toHaveProperty('message', 'Analytics Engine returned an invalid response');
  expect(error).not.toHaveProperty('cause');
});

it('preserves the Analytics Engine success response, including envelope metadata', async () => {
  const body = {
    data: [
      {
        timestamp: '2026-01-01 00:00:00',
        sandbox_id: 'fixture-id',
        machine_id: 'fixture-machine',
        disk_used_bytes: 42,
        disk_total_bytes: 100,
      },
    ],
    meta: [{ name: 'disk_used_bytes', type: 'Float64' }],
    rows: 1,
    rows_before_limit_at_least: 1,
  };
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body));

  await expect(queryDiskUsage('fixture-id')).resolves.toEqual(body);
});
