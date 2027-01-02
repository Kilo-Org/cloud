import { afterEach, describe, expect, it, vi } from 'vitest';

function originBuilder(issuer: string) {
  const { protocol, hostname } = new URL(issuer);
  return (port: number, path = '') => `${protocol}//${hostname}:${port}${path}`;
}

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
      const origin = originBuilder(environment.UTS_ENDPOINTS.development.issuer);
      expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
        [origin(3000)]: 'kilo-api',
        [origin(3010)]: 'kilo-gateway',
        [origin(8800)]: 'uts',
        [origin(8810)]: 'auto-routing',
        [origin(8787)]: 'ai-attribution',
        [origin(8817)]: 'session-sync',
        [origin(8804)]: 'notifications',
        [origin(8809)]: 'event-service',
        [origin(8816)]: 'latency-ingest',
        [origin(8808)]: 'kilo-chat',
        [origin(8821)]: 'session-ingest',
        [origin(8818)]: 'user-data-export',
        [origin(8802)]: 'git-token-service',
        [origin(8794)]: 'cloud-agent-next',
        [origin(8815, '/mcp')]: 'kilo-mcp',
        [origin(8825)]: 'sts',
        [origin(8828)]: 'internal-read-proxy',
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
    const origin = originBuilder(environment.UTS_ENDPOINTS.development.issuer);
    expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
      [origin(4500)]: 'kilo-api',
      [origin(4510)]: 'kilo-gateway',
      [origin(10300)]: 'uts',
      [origin(10310)]: 'auto-routing',
      [origin(10287)]: 'ai-attribution',
      [origin(10317)]: 'session-sync',
      [origin(10304)]: 'notifications',
      [origin(10309)]: 'event-service',
      [origin(10316)]: 'latency-ingest',
      [origin(10308)]: 'kilo-chat',
      [origin(10321)]: 'session-ingest',
      [origin(10318)]: 'user-data-export',
      [origin(10302)]: 'git-token-service',
      [origin(10294)]: 'cloud-agent-next',
      [origin(10315, '/mcp')]: 'kilo-mcp',
      [origin(10325)]: 'sts',
      [origin(10328)]: 'internal-read-proxy',
    });
  });
});
