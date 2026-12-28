import { GET, maxDuration } from './route';
import { drainBitbucketAutoEnrollOrphans } from '@/lib/integrations/platforms/bitbucket/auto-enroll-orphans';
import { backfillGitLabForgeGrants } from '@/lib/integrations/platforms/gitlab/forge-grant-backfill';
import { captureException } from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(async () => 'synthetic-cron-secret'),
}));

jest.mock('@/lib/integrations/platforms/bitbucket/auto-enroll-orphans', () => ({
  drainBitbucketAutoEnrollOrphans: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/gitlab/forge-grant-backfill', () => ({
  backfillGitLabForgeGrants: jest.fn(),
}));

const validAuthorization = ['Bearer', 'synthetic-cron-secret'].join(' ');

const summary = {
  scanned: 1,
  retired: 1,
  skipped: 0,
};

const gitlabDisabledSummary = {
  enabled: false,
  scanned: 0,
  enrolled: 0,
  skipped: 0,
  unavailable: 0,
};

const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/git-forge-grants-backfill', {
    headers: authorization === undefined ? {} : { authorization },
  });

const emittedEvent = (spy: jest.SpyInstance) => {
  const call = spy.mock.calls.at(-1)?.[0];
  return typeof call === 'string' ? JSON.parse(call) : undefined;
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(drainBitbucketAutoEnrollOrphans).mockResolvedValue(summary);
  jest.mocked(backfillGitLabForgeGrants).mockResolvedValue(gitlabDisabledSummary);
});

it('runs the orphan drain under the route duration limit', () => {
  expect(maxDuration).toBe(300);
});

it.each([undefined, 'Bearer wrong', 'synthetic-cron-secret'])(
  'rejects incorrect cron authorization',
  async authorization => {
    const infoSpy = jest.spyOn(console, 'info');
    const errorSpy = jest.spyOn(console, 'error');

    const response = await GET(request(authorization));

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(drainBitbucketAutoEnrollOrphans).not.toHaveBeenCalled();
    expect(backfillGitLabForgeGrants).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  }
);

it('drains Bitbucket auto-enroll orphans and runs GitLab forge grant backfill', async () => {
  const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});

  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ ...summary, gitlab: gitlabDisabledSummary });
  expect(drainBitbucketAutoEnrollOrphans).toHaveBeenCalledTimes(1);
  expect(backfillGitLabForgeGrants).toHaveBeenCalledTimes(1);
  const deadline = jest.mocked(drainBitbucketAutoEnrollOrphans).mock.calls[0]?.[0];
  expect(deadline).toBeGreaterThan(Date.now());
  expect(deadline).toBeLessThanOrEqual(Date.now() + 30_000);
  const gitlabDeadline = jest.mocked(backfillGitLabForgeGrants).mock.calls[0]?.[0];
  expect(gitlabDeadline).toBeGreaterThan(Date.now());
  expect(gitlabDeadline).toBeLessThanOrEqual(Date.now() + 60_000);
  expect(emittedEvent(infoSpy)).toMatchObject({
    event_name: 'scheduled_job.completed',
    job_name: 'web.git_forge_grants_backfill',
    outcome: 'succeeded',
    ...summary,
    gitlab_enabled: false,
    gitlab_scanned: 0,
    gitlab_enrolled: 0,
    gitlab_skipped: 0,
    gitlab_unavailable: 0,
  });
});

it('reports a failed drain without leaking the error', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest
    .mocked(drainBitbucketAutoEnrollOrphans)
    .mockRejectedValue(new Error('synthetic-secret-detail'));

  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(500);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(JSON.stringify(await response.json())).not.toContain('synthetic-secret-detail');
  expect(emittedEvent(errorSpy)).toMatchObject({
    event_name: 'scheduled_job.completed',
    job_name: 'web.git_forge_grants_backfill',
    outcome: 'failed',
    exception_name: 'Error',
  });
  expect(errorSpy.mock.calls.at(-1)?.[0]).not.toContain('synthetic-secret-detail');
  expect(captureException).toHaveBeenCalledTimes(1);
  const [capturedError, captureOptions] = jest.mocked(captureException).mock.calls[0] ?? [];
  expect(capturedError).toBeInstanceOf(Error);
  if (capturedError instanceof Error) {
    expect(capturedError.name).toBe('Error');
    expect(JSON.stringify({ message: capturedError.message, captureOptions })).not.toContain(
      'synthetic-secret-detail'
    );
  }
  expect(captureOptions).toMatchObject({
    tags: {
      endpoint: 'cron/git-forge-grants-backfill',
      exception_name: 'Error',
    },
  });
});

it('reports a non-Error failure with a sanitized exception name', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(drainBitbucketAutoEnrollOrphans).mockRejectedValue('synthetic-secret-detail');

  const response = await GET(request(validAuthorization));

  expect(response.status).toBe(500);
  expect(emittedEvent(errorSpy)).toMatchObject({
    outcome: 'failed',
    exception_name: 'UnknownError',
  });
  const [capturedError] = jest.mocked(captureException).mock.calls[0] ?? [];
  expect(capturedError).toBeInstanceOf(Error);
  if (capturedError instanceof Error) expect(capturedError.name).toBe('UnknownError');
});
