import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { captureException } from '@sentry/nextjs';
import { KNOWN_DATABASE_TARGETS } from '@kilocode/web-shared/lib/read-replicas';
import { GET } from './route';

jest.mock('@/lib/cron-auth', () => ({ cronAuthorizationRefusal: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const request = () => new Request('https://example.test/api/cron/db-pool-metrics');

let consoleErrorSpy: jest.SpyInstance;
let fetchSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(''));
  delete process.env.SUPABASE_DATABASE_REFS;
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  fetchSpy.mockRestore();
  delete process.env.SUPABASE_DATABASE_REFS;
});

test('attributes a secret-read failure as a bounded retryable 503 without scraping', async () => {
  const error = Object.assign(new Error('secret detail must not become a label'), {
    reason: 'unavailable',
  });
  jest.mocked(readServerSecret).mockRejectedValue(error);

  const response = await GET(request());

  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('30');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
  const event = JSON.parse(consoleErrorSpy.mock.calls[0][0] as string);
  expect(event).toEqual({ type: 'db_pool_metrics_secret_read_failed', reason: 'unavailable' });
  expect(consoleErrorSpy.mock.calls[0][0]).not.toContain('secret detail');
  expect(captureException).toHaveBeenCalledWith(error, {
    tags: {
      route: '/api/cron/db-pool-metrics',
      operation: 'read_supabase_service_role_key',
      reason: 'unavailable',
    },
  });
});

test('keeps the missing-configuration 500 for a resolved empty secret without capture or scraping', async () => {
  jest.mocked(readServerSecret).mockResolvedValue('');

  const response = await GET(request());

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'SUPABASE_SERVICE_ROLE_KEY not configured' });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(consoleErrorSpy).not.toHaveBeenCalled();
  expect(captureException).not.toHaveBeenCalled();
});

test('scrapes canonical database targets with canonical labels when SUPABASE_DATABASE_REFS is unset', async () => {
  jest.mocked(readServerSecret).mockResolvedValue('fixture-service-role-key');
  const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      expect.objectContaining({ success: true, scraped: KNOWN_DATABASE_TARGETS.length })
    );
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_DATABASE_TARGETS.length);
    const logged = consoleLogSpy.mock.calls.map(call => JSON.parse(call[0] as string));
    expect(logged).toEqual(
      KNOWN_DATABASE_TARGETS.map(target =>
        expect.objectContaining({ database: target.database, ref: target.ref })
      )
    );
    expect(captureException).not.toHaveBeenCalled();
  } finally {
    consoleLogSpy.mockRestore();
  }
});

test('falls back to canonical database targets when SUPABASE_DATABASE_REFS parses empty', async () => {
  process.env.SUPABASE_DATABASE_REFS = ' , ,  ';
  jest.mocked(readServerSecret).mockResolvedValue('fixture-service-role-key');
  const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      expect.objectContaining({ success: true, scraped: KNOWN_DATABASE_TARGETS.length })
    );
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_DATABASE_TARGETS.length);
    expect(captureException).not.toHaveBeenCalled();
  } finally {
    consoleLogSpy.mockRestore();
  }
});

test('labels an explicit SUPABASE_DATABASE_REFS override through the canonical mapping', async () => {
  process.env.SUPABASE_DATABASE_REFS = [
    'nfgbhsncmleckmvzblyn',
    'nfgbhsncmleckmvzblyn-rr-eu-central-1-cdhuu',
    'unknown-rr-eu-central-9-abcde',
  ].join(',');
  jest.mocked(readServerSecret).mockResolvedValue('fixture-service-role-key');
  const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({ success: true, scraped: 3 }));
    const logged = consoleLogSpy.mock.calls.map(call => JSON.parse(call[0] as string));
    expect(
      logged.map(({ database, ref }: { database: string; ref: string }) => ({ database, ref }))
    ).toEqual([
      { database: 'primary', ref: 'nfgbhsncmleckmvzblyn' },
      { database: 'eu-central-1', ref: 'nfgbhsncmleckmvzblyn-rr-eu-central-1-cdhuu' },
      { database: 'replica-eu-central-9-abcde', ref: 'unknown-rr-eu-central-9-abcde' },
    ]);
    expect(captureException).not.toHaveBeenCalled();
  } finally {
    consoleLogSpy.mockRestore();
  }
});
