import { NextRequest, type NextFetchEvent } from 'next/server';
import { config, proxy } from '@/proxy';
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
    ['/admin/users/x.png', true],
    ['/admin/api/users/avatar.webp', true],
    ['/logo.png', false],
    ['/%61dmin/users/x.png', true],
    ['/foo%20bar.png', true],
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
    expect(config.matcher).toContain('/admin/:path*');
  });
});

describe('proxy CSP on self-contained UTS HTML routes', () => {
  const event = {} as NextFetchEvent;
  const priorCspMode = process.env.CSP_MODE;

  beforeEach(() => {
    process.env.CSP_MODE = 'enforce';
  });

  afterEach(() => {
    if (priorCspMode === undefined) delete process.env.CSP_MODE;
    else process.env.CSP_MODE = priorCspMode;
  });

  async function run(
    pathname: string,
    method: 'GET' | 'POST' = 'GET',
    headers: Record<string, string> = {}
  ) {
    const request = Object.assign(
      new NextRequest(`http://localhost:3000${pathname}`, { method, headers }),
      { nextauth: { token: null } }
    );
    return proxy(request, event);
  }

  test.each([
    '/api/auth/uts/start',
    '/api/auth/uts/start/',
    '/api/auth/uts/callback',
    '/api/auth/uts/callback/',
    '/api/auth/uts/sso/initiate',
    '/api/auth/uts/sso/initiate/',
    '/pages-auth',
    '/pages-auth/',
    '/api/auth/callback/google',
    '/api/auth/callback/google/',
    '/api/auth/callback',
    '/api/auth/%63allback/google',
    '/api/%61uth/callback/google',
    '/api/%61uth/uts/start',
    '/pages-%61uth',
  ])('skips generic CSP, X-Frame-Options and Referrer-Policy on %s', async pathname => {
    const response = await run(pathname);
    expect(response?.headers.get('content-security-policy')).toBeNull();
    expect(response?.headers.get('content-security-policy-report-only')).toBeNull();
    expect(response?.headers.get('x-frame-options')).toBeNull();
    expect(response?.headers.get('referrer-policy')).toBeNull();
  });

  test('skips generic CSP, X-Frame-Options and Referrer-Policy on a browser POST callback (Apple form_post)', async () => {
    const response = await run('/api/auth/callback/apple', 'POST', {
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      accept: 'text/html',
    });
    expect(response?.headers.get('content-security-policy')).toBeNull();
    expect(response?.headers.get('content-security-policy-report-only')).toBeNull();
    expect(response?.headers.get('x-frame-options')).toBeNull();
    expect(response?.headers.get('referrer-policy')).toBeNull();
  });

  test('keeps the generic CSP on a credential fetch POST callback', async () => {
    const response = await run('/api/auth/callback/credentials', 'POST', {
      'sec-fetch-mode': 'cors',
      accept: 'application/json',
    });
    expect(response?.headers.get('content-security-policy')).toBeTruthy();
  });

  test.each([
    '/api/auth/uts/session',
    '/api/auth/session',
    '/api/auth/csrf',
    '/api/auth/providers',
    '/api/trpc/foo',
    '/profile',
    '/users/sign_in',
  ])(
    'applies generic X-Frame-Options and Referrer-Policy on non-HTML-auth route %s',
    async pathname => {
      const response = await run(pathname);
      expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    }
  );

  test.each(['/s/abc', '/s', '/auth/verify-magic-link'])(
    'preserves no-referrer and SAMEORIGIN on %s',
    async pathname => {
      const response = await run(pathname);
      expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(response?.headers.get('referrer-policy')).toBe('no-referrer');
    }
  );

  test('preserves DENY framing on /app-shell/handoff/continue', async () => {
    const response = await run('/app-shell/handoff/continue');
    expect(response?.headers.get('x-frame-options')).toBe('DENY');
    expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  test.each([
    '/api/auth/uts/session',
    '/api/auth/session',
    '/api/auth/csrf',
    '/api/auth/providers',
    '/api/trpc/foo',
    '/profile',
    '/users/sign_in',
  ])('keeps the generic CSP on %s', async pathname => {
    const response = await run(pathname);
    expect(response?.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});
