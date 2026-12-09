import { GET, maxDuration } from './route';
import { runGitForgeGrantsBackfill } from '@/lib/backfills/git-forge-grants';
import { drainBitbucketAutoEnrollOrphans } from '@/lib/integrations/platforms/bitbucket/auto-enroll-orphans';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn(async () => 'synthetic-cron-secret'),
}));

jest.mock('@/lib/backfills/git-forge-grants', () => ({
  runGitForgeGrantsBackfill: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/bitbucket/auto-enroll-orphans', () => ({
  drainBitbucketAutoEnrollOrphans: jest.fn(),
}));

const validAuthorization = ['Bearer', 'synthetic-cron-secret'].join(' ');

const summary = {
  github: { enrolled: 2, deferred: 0, failed: 0, remaining: 0 },
  bitbucketWorkspace: { enrolled: 1, deferred: 0, failed: 0, remaining: 0 },
  bitbucketCodeReview: { enrolled: 0, deferred: 0, failed: 0, remaining: 0 },
  gitlab: { enrolled: 0, deferred: 0, failed: 0, remaining: 0 },
};

const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/git-forge-grants-backfill', {
    headers: authorization === undefined ? {} : { authorization },
  });

const originalFlag = process.env.UTS_FORGE_GRANT_BACKFILL;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(drainBitbucketAutoEnrollOrphans).mockResolvedValue({
    scanned: 0,
    retired: 0,
    skipped: 0,
  });
  delete process.env.UTS_FORGE_GRANT_BACKFILL;
});

afterEach(() => {
  if (originalFlag === undefined) delete process.env.UTS_FORGE_GRANT_BACKFILL;
  else process.env.UTS_FORGE_GRANT_BACKFILL = originalFlag;
});

it('runs the backfill under the route duration limit', () => {
  expect(maxDuration).toBe(300);
});

it.each([undefined, 'Bearer wrong', 'synthetic-cron-secret'])(
  'rejects incorrect cron authorization',
  async authorization => {
    process.env.UTS_FORGE_GRANT_BACKFILL = 'on';

    const response = await GET(request(authorization));

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(runGitForgeGrantsBackfill).not.toHaveBeenCalled();
  }
);

it('answers a skipped run while the flag is off', async () => {
  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ skipped: true, reason: 'disabled' });
  expect(runGitForgeGrantsBackfill).not.toHaveBeenCalled();
  // Orphan cleanup is independent of the backfill switch.
  expect(drainBitbucketAutoEnrollOrphans).toHaveBeenCalledTimes(1);
});

it('runs the backfill and returns its per-forge summary while the flag is on', async () => {
  process.env.UTS_FORGE_GRANT_BACKFILL = 'on';
  jest.mocked(runGitForgeGrantsBackfill).mockResolvedValue(summary);

  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ skipped: false, summary });
  expect(runGitForgeGrantsBackfill).toHaveBeenCalledTimes(1);
  expect(drainBitbucketAutoEnrollOrphans).toHaveBeenCalledTimes(1);
});

it('reports a failed pass without leaking the error', async () => {
  process.env.UTS_FORGE_GRANT_BACKFILL = 'on';
  jest.mocked(runGitForgeGrantsBackfill).mockRejectedValue(new Error('synthetic-secret-detail'));

  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(500);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(JSON.stringify(await response.json())).not.toContain('synthetic-secret-detail');
});
