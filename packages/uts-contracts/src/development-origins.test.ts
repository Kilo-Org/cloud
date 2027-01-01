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
      expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
        'http://local\u0068ost:3000': 'kilo-api',
        'http://local\u0068ost:3010': 'kilo-gateway',
        'http://local\u0068ost:8800': 'uts',
        'http://local\u0068ost:8810': 'auto-routing',
        'http://local\u0068ost:8787': 'ai-attribution',
        'http://local\u0068ost:8817': 'session-sync',
        'http://local\u0068ost:8804': 'notifications',
        'http://local\u0068ost:8809': 'event-service',
        'http://local\u0068ost:8816': 'latency-ingest',
        'http://local\u0068ost:8808': 'kilo-chat',
        'http://local\u0068ost:8821': 'session-ingest',
        'http://local\u0068ost:8818': 'user-data-export',
        'http://local\u0068ost:8802': 'git-token-service',
        'http://local\u0068ost:8794': 'cloud-agent-next',
        'http://local\u0068ost:8815/mcp': 'kilo-mcp',
        'http://local\u0068ost:8825': 'sts',
        'http://local\u0068ost:8828': 'internal-read-proxy',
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
    expect(oauth.UTS_RESOURCE_ORIGINS.development).toEqual({
      'http://local\u0068ost:4500': 'kilo-api',
      'http://local\u0068ost:4510': 'kilo-gateway',
      'http://local\u0068ost:10300': 'uts',
      'http://local\u0068ost:10310': 'auto-routing',
      'http://local\u0068ost:10287': 'ai-attribution',
      'http://local\u0068ost:10317': 'session-sync',
      'http://local\u0068ost:10304': 'notifications',
      'http://local\u0068ost:10309': 'event-service',
      'http://local\u0068ost:10316': 'latency-ingest',
      'http://local\u0068ost:10308': 'kilo-chat',
      'http://local\u0068ost:10321': 'session-ingest',
      'http://local\u0068ost:10318': 'user-data-export',
      'http://local\u0068ost:10302': 'git-token-service',
      'http://local\u0068ost:10294': 'cloud-agent-next',
      'http://local\u0068ost:10315/mcp': 'kilo-mcp',
      'http://local\u0068ost:10325': 'sts',
      'http://local\u0068ost:10328': 'internal-read-proxy',
    });
    expect(latency.LATENCY_INGEST_DEVELOPMENT_ORIGIN).toBe('http://localhost:10316');
  });
});
