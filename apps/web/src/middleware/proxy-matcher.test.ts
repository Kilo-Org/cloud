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

const MATCHER_CASES = [
  ['/api', true],
  ['/api/trpc/admin.users.list', true],
  ['/api/trpc/foo,admin.users.list.png', true],
  ['/api/users/avatar.webp', true],
  ['/api/uploads', true],
  ['/api/auth/session', true],
  ['/factory-workflow-approval', true],
  ['/admin/users', true],
  ['/admin/users/x.png', true],
  ['/admin/api/users/avatar.webp', true],
  ['/logo.png', false],
  ['/%61dmin/users/x.png', true],
  ['/%61dmin/users', true],
  ['/%61pi/trpc/admin.users.list', true],
  ['/api/%74rpc/admin.users.list', true],
  ['/foo%20bar.png', true],
  ['/favicon.ico', false],
  ['/_next/static/chunk.js', false],
  ['/_next/static/%2e%2e/%2e%2e/admin/users', true],
  ['/_next/image?url=%2Flogo.png', false],
  ['/_next/image/%2e%2e/%2e%2e/admin/users', true],
  // Public avatar asset route (owns its own CSP and avoids Set-Cookie / generic app CSP).
  ['/api/avatars', false],
  ['/api/avatars/', false],
  ['/api/avatars/12345678-1234-4234-8234-123456789abc', false],
  // AI Gateway `beforeFiles` rewrite sources (ai-gateway-rewrites.mjs).
  ['/api/gateway', false],
  ['/api/gateway/', false],
  ['/api/gateway/v1/chat/completions', false],
  ['/api/gateway/typesafe/v1/systemone', false],
  ['/api/gateway/v1/models', false],
  ['/api/openrouter', false],
  ['/api/openrouter/v1/chat/completions', false],
  ['/api/openrouter/chat/completions', false],
  ['/api/fim/completions', false],
  ['/api/fim/completions/', false],
  ['/api/organizations/org-1/models', false],
  ['/api/organizations/org-1/models/', false],
  ['/api/organizations/org-1/models/validate', false],
  ['/api/organizations/org-1/models/validate/', false],
  // Machine-to-machine API routes.
  ['/api/internal', false],
  ['/api/internal/health', false],
  ['/api/cron', false],
  ['/api/cron/nightly', false],
  ['/api/webhooks', false],
  ['/api/webhooks/github', false],
  ['/api/stripe/webhook', false],
  ['/api/stripe/webhook/', false],
  ['/api/up', false],
  ['/api/up/', false],
  // Server-to-server webhooks, cron, and health/liveness probes.
  ['/api/chat/webhooks/slack', false],
  ['/api/chat/webhooks/slack/events', false],
  ['/api/chat/webhooks/', false],
  ['/api/discord/gateway', false],
  ['/api/discord/gateway/', false],
  ['/api/kilo-pass/apple/notifications', false],
  ['/api/kilo-pass/apple/notifications/', false],
  ['/api/kilo-pass/play/notifications', false],
  ['/api/kilo-pass/play/notifications/', false],
  ['/api/auth/apple-notifications', false],
  ['/api/auth/apple-notifications/', false],
  ['/api/code-reviews/up', false],
  ['/api/models/up', false],
  ['/api/models/live', false],
  ['/api/cloud-agent/dispatch-health', false],
  ['/discord/webhook', false],
  ['/discord/webhook/', false],
  // Query strings do not affect matching.
  ['/api/models/live?probe=1', false],
  ['/api/models/live?probe=%20', false],
  ['/api/gateway/v1/models?x=1', false],
  ['/discord/webhook?token=abc', false],
  // Percent-encoded paths never take a bypass, even under excluded prefixes.
  ['/api/gateway/%2e%2e/%2e%2e/admin/users', true],
  ['/api/internal/%2e%2e/trpc/admin.users.list', true],
  ['/api/chat/webhooks/%2e%2e/admin', true],
  ['/api/organizations/org%2F..%2Fadmin/models', true],
  ['/api/avatars/%2e%2e/admin', true],
  ['/discord/%77ebhook', true],
  ['/discord/webhook%2F..%2Fadmin', true],
  // Strict boundaries: prefix-adjacent and non-rewrite routes still run.
  ['/api/chat/webhooks-other', true],
  ['/api/chat/link-account', true],
  ['/api/discord/bot-consent', true],
  ['/api/discord/gateway-other', true],
  ['/api/discord/gateway/extra', true],
  ['/api/kilo-pass/apple/notifications/extra', true],
  ['/api/kilo-pass/play/notifications-other', true],
  ['/api/auth/apple-notifications-extra', true],
  ['/api/auth/session', true],
  ['/api/auth/callback/apple', true],
  ['/api/code-reviews/up-other', true],
  ['/api/models/stats', true],
  ['/api/cloud-agent/dispatch-health-other', true],
  ['/discord/webhook-other', true],
  ['/discord/webhook/extra', true],
  ['/api/avatars-other', true],
  ['/api/gateway-other', true],
  ['/api/gateway-other/v1/models', true],
  ['/api/openrouter-other', true],
  ['/api/internal-other', true],
  ['/api/cron-other', true],
  ['/api/webhooks-other', true],
  ['/api/up-other', true],
  ['/api/fim/completions-extra', true],
  ['/api/stripe/webhook-extra', true],
  ['/api/organizations/org-1/user-tokens', true],
  ['/api/organizations/org-1/models-other', true],
  ['/api/organizations/org-1/models/extra', true],
] as const;

/**
 * Compile a Next.js `config.matcher` entry to a RegExp the way Next's
 * path-to-regexp handling treats the shapes used here: `:path*` segments,
 * literal prefixes, and raw regex groups such as `((?!...).*)`.
 */
function matcherEntryToRegExp(entry: string): RegExp {
  if (entry.includes(':path*')) {
    const base = entry.replace(/\/:path\*$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${base}(?:/.*)?$`);
  }
  if (entry.includes('(')) return new RegExp(`^${entry}$`);
  return new RegExp(`^${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

describe('proxy matcher', () => {
  test.each(MATCHER_CASES)('%s runs the proxy: %s', (pathname, expected) => {
    expect(proxyMatcherMatches(pathname)).toBe(expected);
  });

  test('compiled config.matcher entries agree with proxyMatcherMatches', () => {
    const compiled = (config.matcher as string[]).map(matcherEntryToRegExp);
    for (const [pathname, expected] of MATCHER_CASES) {
      const cleanPathname = pathname.split('?')[0];
      const compiledMatches = compiled.some(pattern => pattern.test(cleanPathname));
      expect({ pathname, compiledMatches }).toEqual({ pathname, compiledMatches: expected });
      expect(proxyMatcherMatches(pathname)).toBe(compiledMatches);
    }
  });

  test('the exported matcher keeps an API batch whatever its extension', () => {
    const apiBatch = new NextRequest('http://localhost/api/trpc/foo,admin.users.list.png');
    expect(apiBatch.nextUrl.pathname).toBe('/api/trpc/foo,admin.users.list.png');
    expect(proxyMatcherMatches(apiBatch.nextUrl.pathname)).toBe(true);
    expect(PROXY_MATCHER[0]).not.toBe('/api/:path*');
  });

  test('the proxy config runs the shared matcher', () => {
    expect(config.matcher).toEqual([...PROXY_MATCHER]);
    expect(config.matcher).not.toContain('/api/:path*');
    expect(config.matcher).toContain('/admin/:path*');
  });

  test('AI Gateway, M2M, and S2S exclusions appear in both matcher entries', () => {
    const [apiEntry, , catchAllEntry] = PROXY_MATCHER;
    for (const fragment of [
      'avatars(?:/[^%]*)?$',
      'gateway(?:/[^%]*)?$',
      'openrouter(?:/[^%]*)?$',
      'fim/completions/?$',
      'organizations/[^/%]+/models(?:/validate)?/?$',
      'internal(?:/[^%]*)?$',
      'cron(?:/[^%]*)?$',
      'webhooks(?:/[^%]*)?$',
      'stripe/webhook/?$',
      'up/?$',
      'chat/webhooks(?:/[^%]*)?$',
      'discord/gateway/?$',
      'kilo-pass/(?:apple|play)/notifications/?$',
      'auth/apple-notifications/?$',
      'code-reviews/up/?$',
      'models/(?:up|live)/?$',
      'cloud-agent/dispatch-health/?$',
    ]) {
      expect(apiEntry).toContain(fragment);
      expect(catchAllEntry).toContain(`api/${fragment}`);
    }
    expect(apiEntry).not.toContain('discord/webhook');
    expect(catchAllEntry).toContain('discord/webhook/?$');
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
    '/factory-auth',
    '/factory-auth/?resume=fixture',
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
    '/factory-workflow-approval-other',
  ])(
    'applies generic X-Frame-Options and Referrer-Policy on non-HTML-auth route %s',
    async pathname => {
      const response = await run(pathname);
      expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    }
  );

  test.each([
    '/s/abc',
    '/s',
    '/auth/verify-magic-link',
    '/api/factory-auth/access',
    '/api/factory-auth/exchange/',
    '/api/factory-auth/ready',
  ])('preserves no-referrer and SAMEORIGIN on %s', async pathname => {
    const response = await run(pathname);
    expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response?.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test('preserves DENY framing on /app-shell/handoff/continue', async () => {
    const response = await run('/app-shell/handoff/continue');
    expect(response?.headers.get('x-frame-options')).toBe('DENY');
    expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  test.each(['/factory-workflow-approval', '/factory-workflow-%61pproval/?request=fixture'])(
    'uses same-origin referrers on %s',
    async pathname => {
      const response = await run(pathname);
      expect(response?.headers.get('referrer-policy')).toBe('same-origin');
      expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(response?.headers.get('content-security-policy')).toContain("default-src 'self'");
    }
  );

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
