import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { captureException } from '@sentry/nextjs';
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
  fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(''));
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

test('keeps the missing database refs 500 after a successful secret read', async () => {
  jest.mocked(readServerSecret).mockResolvedValue('fixture-service-role-key');

  const response = await GET(request());

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'SUPABASE_DATABASE_REFS not configured' });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(captureException).not.toHaveBeenCalled();
});
