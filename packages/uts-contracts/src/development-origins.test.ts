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
      const localOrigin = (port: number, path = '') =>
        `http://${new URL(environment.UTS_ENDPOINTS.development.issuer).hostname}:${port}${path}`;
      expect(environment.UTS_ENDPOINTS.development).toEqual({
        issuer: 'http://localhost:8800',
        feedOrigin: 'http://localhost:8801',
        jwksUri: 'http://localhost:8801/.well-known/jwks.json',
      });
      expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
        [localOrigin(3000)]: 'kilo-api',
        [localOrigin(3010)]: 'kilo-gateway',
        [localOrigin(8800)]: 'uts',
        [localOrigin(8810)]: 'auto-routing',
        [localOrigin(8787)]: 'ai-attribution',
        [localOrigin(8817)]: 'session-sync',
        [localOrigin(8804)]: 'notifications',
        [localOrigin(8809)]: 'event-service',
        [localOrigin(8816)]: 'latency-ingest',
        [localOrigin(8808)]: 'kilo-chat',
        [localOrigin(8821)]: 'session-ingest',
        [localOrigin(8818)]: 'user-data-export',
        [localOrigin(8802)]: 'git-token-service',
        [localOrigin(8794)]: 'cloud-agent-next',
        [localOrigin(8815, '/mcp')]: 'kilo-mcp',
        [localOrigin(8825)]: 'sts',
        [localOrigin(8828)]: 'internal-read-proxy',
      });
    }
  );

  it('shifts UTS endpoints and resource origins with the local stack', async () => {
    vi.stubEnv('KILO_PORT_OFFSET', '1500');
    const environment = await import('./environment');
    const oauth = await import('./oauth');
    const latency = await import('./latency-ingest');
    const localOrigin = (port: number, path = '') =>
      `http://${new URL(environment.UTS_ENDPOINTS.development.issuer).hostname}:${port}${path}`;
    expect(environment.UTS_ENDPOINTS.development).toEqual({
      issuer: 'http://localhost:10300',
      feedOrigin: 'http://localhost:10301',
      jwksUri: 'http://localhost:10301/.well-known/jwks.json',
    });
    expect(environment.UTS_ENDPOINTS.production.issuer).toBe('https://uts.kiloapps.io');
    expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
      [localOrigin(4500)]: 'kilo-api',
      [localOrigin(4510)]: 'kilo-gateway',
      [localOrigin(10300)]: 'uts',
      [localOrigin(10310)]: 'auto-routing',
      [localOrigin(10287)]: 'ai-attribution',
      [localOrigin(10317)]: 'session-sync',
      [localOrigin(10304)]: 'notifications',
      [localOrigin(10309)]: 'event-service',
      [localOrigin(10316)]: 'latency-ingest',
      [localOrigin(10308)]: 'kilo-chat',
      [localOrigin(10321)]: 'session-ingest',
      [localOrigin(10318)]: 'user-data-export',
      [localOrigin(10302)]: 'git-token-service',
      [localOrigin(10294)]: 'cloud-agent-next',
      [localOrigin(10315, '/mcp')]: 'kilo-mcp',
      [localOrigin(10325)]: 'sts',
      [localOrigin(10328)]: 'internal-read-proxy',
    });
    expect(latency.LATENCY_INGEST_DEVELOPMENT_ORIGIN).toBe('http://localhost:10316');
  });
});
