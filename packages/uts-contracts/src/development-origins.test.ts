import { afterEach, describe, expect, it, vi } from 'vitest';

const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env;

afterEach(() => {
  delete env['KILO_PORT_OFFSET'];
  vi.resetModules();
});

describe('development UTS origins with KILO_PORT_OFFSET', () => {
  it('keeps the canonical loopback origins without an offset', async () => {
    vi.resetModules();
    const environment = await import('./environment');
    const oauth = await import('./oauth');
    expect(environment.UTS_ENDPOINTS.development).toEqual({
      issuer: 'http://localhost:8800',
      feedOrigin: 'http://localhost:8801',
      jwksUri: 'http://localhost:8801/.well-known/jwks.json',
    });
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:3000']).toBeDefined();
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:3010']).toBeDefined();
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:8825']).toBe('sts');
  });

  it('shifts UTS endpoints and resource origins with the local stack', async () => {
    env['KILO_PORT_OFFSET'] = '1500';
    vi.resetModules();
    const environment = await import('./environment');
    const oauth = await import('./oauth');
    const latency = await import('./latency-ingest');
    expect(environment.UTS_ENDPOINTS.development).toEqual({
      issuer: 'http://localhost:10300',
      feedOrigin: 'http://localhost:10301',
      jwksUri: 'http://localhost:10301/.well-known/jwks.json',
    });
    expect(environment.UTS_ENDPOINTS.production.issuer).toBe('https://uts.kiloapps.io');
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:4500']).toBeDefined();
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:4510']).toBeDefined();
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:10300']).toBeDefined();
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:10325']).toBe('sts');
    expect(latency.LATENCY_INGEST_DEVELOPMENT_ORIGIN).toBe('http://localhost:10316');
    expect(oauth.UTS_RESOURCE_ORIGINS.development['http://localhost:10316']).toBeDefined();
  });
});
