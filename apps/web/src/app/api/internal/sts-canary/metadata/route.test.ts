import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { STS_ISSUERS, WEB_CANARY_TOKEN } from '@kilocode/sts-contracts';

// The route and its dependencies read these at call time, so each test moves them.
const mockConfig = {
  appUrl: 'https://app.kilo.ai',
  stsUrl: STS_ISSUERS.production,
  usageIngestUrl: 'https://usage-ingest.engineering-e11.workers.dev/usage',
};

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  get STS_URL() {
    return mockConfig.stsUrl;
  },
  get USAGE_INGEST_URL() {
    return mockConfig.usageIngestUrl;
  },
}));

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/constants'),
  get APP_URL() {
    return mockConfig.appUrl;
  },
}));

const PRODUCTION_USAGE_URL = 'https://usage-ingest.engineering-e11.workers.dev/usage';
const STAGING_USAGE_URL = 'https://usage-ingest-staging.engineering-e11.workers.dev/usage';
const originalEnv = { ...process.env };

let GET!: () => Response;

beforeAll(async () => {
  // Loaded after the mock config exists: the route's mocked getters close over it.
  ({ GET } = await import('./route'));
});

beforeEach(() => {
  mockConfig.appUrl = 'https://app.kilo.ai';
  mockConfig.stsUrl = STS_ISSUERS.production;
  mockConfig.usageIngestUrl = PRODUCTION_USAGE_URL;
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('GET /.well-known/oauth-protected-resource/api/internal/sts-canary', () => {
  it('serves the document of its own production environment', async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    await expect(response.json()).resolves.toEqual({
      resource: 'https://app.kilo.ai/api/internal/sts-canary',
      authorization_servers: [STS_ISSUERS.production],
      scopes_supported: [WEB_CANARY_TOKEN.scope],
      bearer_methods_supported: ['header'],
    });
  });

  it('serves the staging document of the staging custom environment', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'staging';
    mockConfig.appUrl = 'https://staging-app.kilo.ai';
    mockConfig.stsUrl = STS_ISSUERS.staging;
    mockConfig.usageIngestUrl = STAGING_USAGE_URL;

    const response = GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      resource: 'https://staging-app.kilo.ai/api/internal/sts-canary',
      authorization_servers: [STS_ISSUERS.staging],
      scopes_supported: [WEB_CANARY_TOKEN.scope],
      bearer_methods_supported: ['header'],
    });
  });

  it('answers 503 in production configured with the staging STS_URL', async () => {
    // The canary route 503s for the same mismatch; metadata must not advertise it as a resource.
    mockConfig.stsUrl = STS_ISSUERS.staging;

    const response = GET();

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('sts canary metadata is not configured'),
    });
  });
});
