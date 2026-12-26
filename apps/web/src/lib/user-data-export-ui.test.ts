import { isCloudDataExportUIEnabled } from './user-data-export-ui';
import { resetFeatureFlagCache } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { captureException } from '@sentry/nextjs';

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => ({ getFeatureFlag: (...args: unknown[]) => mockGetFeatureFlag(...args) }),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  startSpan: async (_context: unknown, callback: () => Promise<unknown>) => callback(),
}));

const mockGetFeatureFlag = jest.fn();
const mockCaptureException = jest.mocked(captureException);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const EMAIL_CANARY = 'canary-pii-marker@example.com';

const ambientRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const ambientKvRedisUrl = process.env.KV_REST_API_URL;

// The shared flag cache has a Redis L2 layer; keep these cases off any ambient Redis so a previous
// case's answer cannot serve a later case without querying the mocked PostHog client.
beforeAll(() => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.KV_REST_API_URL;
});

afterAll(() => {
  if (ambientRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = ambientRedisUrl;
  if (ambientKvRedisUrl === undefined) delete process.env.KV_REST_API_URL;
  else process.env.KV_REST_API_URL = ambientKvRedisUrl;
});

describe('cloud data export UI flag', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The flag helper caches a resolved value per flag and distinct id, so each
    // case starts from an empty cache.
    resetFeatureFlagCache();
  });

  it.each([false, undefined, 'enabled'])('fails closed for %s', async value => {
    mockGetFeatureFlag.mockResolvedValue(value);

    await expect(isCloudDataExportUIEnabled(USER_ID)).resolves.toBe(false);
  });

  it('fails closed on PostHog errors', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetFeatureFlag.mockRejectedValue(new Error('PostHog unavailable'));

    try {
      await expect(isCloudDataExportUIEnabled(USER_ID)).resolves.toBe(false);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not fall back to an anonymous or shared identity', async () => {
    await expect(isCloudDataExportUIEnabled('')).resolves.toBe(false);
    await expect(isCloudDataExportUIEnabled('   ')).resolves.toBe(false);
    expect(mockGetFeatureFlag).not.toHaveBeenCalled();
  });

  it('fails closed without sending an email-shaped identifier to PostHog or Sentry', async () => {
    mockGetFeatureFlag.mockResolvedValue(true);

    await expect(isCloudDataExportUIEnabled(EMAIL_CANARY)).resolves.toBe(false);
    expect(mockGetFeatureFlag).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('does not bypass the flag in development', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'development' });
    mockGetFeatureFlag.mockResolvedValue(undefined);

    try {
      await expect(isCloudDataExportUIEnabled(USER_ID)).resolves.toBe(false);
      expect(mockGetFeatureFlag).toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });
});
