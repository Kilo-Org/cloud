import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('development UTS origins with KILO_PORT_OFFSET', () => {
  it.each([undefined, 'auto'])(
    'keeps the loopback origins with KILO_PORT_OFFSET=%s',
    async offset => {
      vi.stubEnv('KILO_PORT_OFFSET', offset);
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
    }
  );

  it('shifts UTS endpoints and resource origins with the local stack', async () => {
    vi.stubEnv('KILO_PORT_OFFSET', '1500');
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
