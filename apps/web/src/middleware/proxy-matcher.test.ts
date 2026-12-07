import { NextRequest } from 'next/server';
import { config } from '@/proxy';
import { PROXY_MATCHER, proxyMatcherMatches } from './proxy-matcher';

type EnvKey = 'VERCEL' | 'ADMIN_ALLOWED_NETWORKS';
const ENV_KEYS: EnvKey[] = ['VERCEL', 'ADMIN_ALLOWED_NETWORKS'];
const env = process.env as Record<string, string | undefined>;
const originalEnv = new Map(ENV_KEYS.map(key => [key, env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete env[key];
});

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
});

describe('proxy matcher', () => {
  test.each([
    ['/api', true],
    ['/api/trpc/admin.users.list', true],
    ['/api/trpc/foo,admin.users.list.png', true],
    ['/api/users/avatar.webp', true],
    ['/admin/users', true],
    ['/logo.png', false],
    ['/favicon.ico', false],
    ['/_next/static/chunk.js', false],
    ['/_next/image?url=%2Flogo.png', false],
  ] as const)('%s runs the proxy: %s', (pathname, expected) => {
    expect(proxyMatcherMatches(pathname)).toBe(expected);
  });

  test('the exported matcher keeps an API batch whatever its extension', () => {
    const apiBatch = new NextRequest('http://localhost/api/trpc/foo,admin.users.list.png');
    expect(apiBatch.nextUrl.pathname).toBe('/api/trpc/foo,admin.users.list.png');
    expect(proxyMatcherMatches(apiBatch.nextUrl.pathname)).toBe(true);
    expect(PROXY_MATCHER[0]).toBe('/api/:path*');
  });

  test('the proxy config runs the shared matcher', () => {
    expect(config.matcher).toEqual([...PROXY_MATCHER]);
    expect(config.matcher).toContain('/api/:path*');
  });
});
