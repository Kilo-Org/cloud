import { localServiceOrigin } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const developmentResourceOrigins = (offset: number) => ({
  [localServiceOrigin(3000, offset)]: 'kilo-api',
  [localServiceOrigin(3010, offset)]: 'kilo-gateway',
  [localServiceOrigin(8800, offset)]: 'uts',
  [localServiceOrigin(8810, offset)]: 'auto-routing',
  [localServiceOrigin(8787, offset)]: 'ai-attribution',
  [localServiceOrigin(8817, offset)]: 'session-sync',
  [localServiceOrigin(8804, offset)]: 'notifications',
  [localServiceOrigin(8809, offset)]: 'event-service',
  [localServiceOrigin(8816, offset)]: 'latency-ingest',
  [localServiceOrigin(8808, offset)]: 'kilo-chat',
  [localServiceOrigin(8821, offset)]: 'session-ingest',
  [localServiceOrigin(8818, offset)]: 'user-data-export',
  [localServiceOrigin(8802, offset)]: 'git-token-service',
  [localServiceOrigin(8794, offset)]: 'cloud-agent-next',
  [`${localServiceOrigin(8815, offset)}/mcp`]: 'kilo-mcp',
  [localServiceOrigin(8825, offset)]: 'sts',
  [localServiceOrigin(8828, offset)]: 'internal-read-proxy',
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
      expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual(developmentResourceOrigins(0));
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
    expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual(developmentResourceOrigins(1500));
    expect(latency.LATENCY_INGEST_DEVELOPMENT_ORIGIN).toBe('http://localhost:10316');
  });
});
