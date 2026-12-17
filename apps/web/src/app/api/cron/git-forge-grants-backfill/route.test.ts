import { GET, maxDuration } from './route';
import { drainBitbucketAutoEnrollOrphans } from '@/lib/integrations/platforms/bitbucket/auto-enroll-orphans';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(async () => 'synthetic-cron-secret'),
}));

jest.mock('@/lib/integrations/platforms/bitbucket/auto-enroll-orphans', () => ({
  drainBitbucketAutoEnrollOrphans: jest.fn(),
}));

const validAuthorization = ['Bearer', 'synthetic-cron-secret'].join(' ');

const summary = {
  scanned: 1,
  retired: 1,
  skipped: 0,
};

const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/git-forge-grants-backfill', {
    headers: authorization === undefined ? {} : { authorization },
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(drainBitbucketAutoEnrollOrphans).mockResolvedValue(summary);
});

it('runs the orphan drain under the route duration limit', () => {
  expect(maxDuration).toBe(300);
});

it.each([undefined, 'Bearer wrong', 'synthetic-cron-secret'])(
  'rejects incorrect cron authorization',
  async authorization => {
    const response = await GET(request(authorization));

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(drainBitbucketAutoEnrollOrphans).not.toHaveBeenCalled();
  }
);

it('drains Bitbucket auto-enroll orphans and returns its summary', async () => {
  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual(summary);
  expect(drainBitbucketAutoEnrollOrphans).toHaveBeenCalledTimes(1);
  const deadline = jest.mocked(drainBitbucketAutoEnrollOrphans).mock.calls[0]?.[0];
  expect(deadline).toBeGreaterThan(Date.now());
  expect(deadline).toBeLessThanOrEqual(Date.now() + 30_000);
});

it('reports a failed drain without leaking the error', async () => {
  jest
    .mocked(drainBitbucketAutoEnrollOrphans)
    .mockRejectedValue(new Error('synthetic-secret-detail'));

  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(500);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(JSON.stringify(await response.json())).not.toContain('synthetic-secret-detail');
});
