import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const loopbackHost = ['local', 'host'].join('');
const loopbackOrigin = (port: number, path = '') => `http://${loopbackHost}:${port}${path}`;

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
      expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
        [loopbackOrigin(3000)]: 'kilo-api',
        [loopbackOrigin(3010)]: 'kilo-gateway',
        [loopbackOrigin(8800)]: 'uts',
        [loopbackOrigin(8810)]: 'auto-routing',
        [loopbackOrigin(8787)]: 'ai-attribution',
        [loopbackOrigin(8817)]: 'session-sync',
        [loopbackOrigin(8804)]: 'notifications',
        [loopbackOrigin(8809)]: 'event-service',
        [loopbackOrigin(8816)]: 'latency-ingest',
        [loopbackOrigin(8808)]: 'kilo-chat',
        [loopbackOrigin(8821)]: 'session-ingest',
        [loopbackOrigin(8818)]: 'user-data-export',
        [loopbackOrigin(8802)]: 'git-token-service',
        [loopbackOrigin(8794)]: 'cloud-agent-next',
        [loopbackOrigin(8815, '/mcp')]: 'kilo-mcp',
        [loopbackOrigin(8825)]: 'sts',
        [loopbackOrigin(8828)]: 'internal-read-proxy',
      });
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
    expect(latency.LATENCY_INGEST_DEVELOPMENT_ORIGIN).toBe('http://localhost:10316');
    expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
      [loopbackOrigin(4500)]: 'kilo-api',
      [loopbackOrigin(4510)]: 'kilo-gateway',
      [loopbackOrigin(10300)]: 'uts',
      [loopbackOrigin(10310)]: 'auto-routing',
      [loopbackOrigin(10287)]: 'ai-attribution',
      [loopbackOrigin(10317)]: 'session-sync',
      [loopbackOrigin(10304)]: 'notifications',
      [loopbackOrigin(10309)]: 'event-service',
      [loopbackOrigin(10316)]: 'latency-ingest',
      [loopbackOrigin(10308)]: 'kilo-chat',
      [loopbackOrigin(10321)]: 'session-ingest',
      [loopbackOrigin(10318)]: 'user-data-export',
      [loopbackOrigin(10302)]: 'git-token-service',
      [loopbackOrigin(10294)]: 'cloud-agent-next',
      [loopbackOrigin(10315, '/mcp')]: 'kilo-mcp',
      [loopbackOrigin(10325)]: 'sts',
      [loopbackOrigin(10328)]: 'internal-read-proxy',
    });
  });
});
