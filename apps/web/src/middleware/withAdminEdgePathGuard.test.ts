/* eslint-disable @typescript-eslint/no-require-imports -- @swc/jest does not hoist jest.mock above static imports, so mocked modules load after registration. */
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/admin/admin-network-policy', () => {
  const actual = jest.requireActual<typeof AdminNetworkPolicy>(
    '@kilocode/web-shared/lib/admin/admin-network-policy'
  );
  return {
    ...actual,
    classifyAdminEdgePath: jest.fn(actual.classifyAdminEdgePath),
  };
});

import { NextRequest } from 'next/server';
import type { NextFetchEvent } from 'next/server';
import type * as AdminNetworkPolicy from '@kilocode/web-shared/lib/admin/admin-network-policy';
import type * as AdminNetwork from '@kilocode/web-shared/lib/admin/admin-network';
import type * as ProxyModule from '@/proxy';
import type * as AdminEdgePathGuardModule from './withAdminEdgePathGuard';

const { classifyAdminEdgePath } =
  require('@kilocode/web-shared/lib/admin/admin-network-policy') as typeof AdminNetworkPolicy;
const { resetAdminNetworkConfigForTest } =
  require('@kilocode/web-shared/lib/admin/admin-network') as typeof AdminNetwork;
const { baseProxy, proxy } = require('@/proxy') as typeof ProxyModule;
const { getAdminEdgePathClassification, withAdminEdgePathGuard } =
  require('./withAdminEdgePathGuard') as typeof AdminEdgePathGuardModule;

const NEXT_MIDDLEWARE_BODY = 'next-middleware';

type EnvKey = 'VERCEL' | 'VERCEL_ENV' | 'NODE_ENV' | 'ADMIN_ALLOWED_NETWORKS';
const ENV_KEYS: EnvKey[] = ['VERCEL', 'VERCEL_ENV', 'NODE_ENV', 'ADMIN_ALLOWED_NETWORKS'];
const env = process.env as Record<string, string | undefined>;
const originalEnv = new Map(ENV_KEYS.map(key => [key, env[key]]));

function nextFetchEvent(): NextFetchEvent {
  return {} as NextFetchEvent;
}

async function guard(
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; reachedNext: boolean }> {
  const nextMiddleware = jest.fn(async () => new Response(NEXT_MIDDLEWARE_BODY, { status: 200 }));
  const result = await withAdminEdgePathGuard(nextMiddleware)(
    new NextRequest(`http://localhost${path}`, { headers }),
    nextFetchEvent()
  );
  if (!(result instanceof Response)) throw new Error(`No response for ${path}`);
  return { status: result.status, reachedNext: nextMiddleware.mock.calls.length > 0 };
}

function enforceAllowlist(networks = '203.0.113.7') {
  env.VERCEL = '1';
  env.ADMIN_ALLOWED_NETWORKS = networks;
  delete env.VERCEL_ENV;
  resetAdminNetworkConfigForTest();
}

function fromAddress(address: string): Record<string, string> {
  return { 'x-vercel-forwarded-for': address };
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete env[key];
  env.NODE_ENV = 'test';
  jest.mocked(classifyAdminEdgePath).mockClear();
  resetAdminNetworkConfigForTest();
});

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  resetAdminNetworkConfigForTest();
});

describe('withAdminEdgePathGuard', () => {
  test.each([
    '/%61dmin/api/users',
    '/%2561dmin/api/users',
    '/%2Fadmin',
    '/api/trpc/%61dmin.users.list',
    '/api/trpc/%61dmin.users.list%2F',
    // The proxy matcher runs for every API path, so the guard sees a batch
    // that ends in an image extension.
    '/api/trpc/%61dmin.users.list.png',
  ])('refuses the encoded admin path %s before routing', async path => {
    await expect(guard(path)).resolves.toEqual({ status: 403, reachedNext: false });
  });

  test.each(['/admin/api/users', '/ADMIN/api/users', '/admin/users'])(
    'passes the plain admin path %s to the next middleware outside enforcement',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 200, reachedNext: true });
    }
  );

  test.each(['/admin%2E', '/administrator', '/users/profile', '/api/scim/v2/Users/%25FF'])(
    'passes the non-admin path %s',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 200, reachedNext: true });
    }
  );

  test.each(['/admin/%ZZ', '/api/trpc/%ZZ'])(
    'refuses the malformed admin path %s with 400',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 400, reachedNext: false });
    }
  );

  test.each(['/%ZZadmin', '/users/%ZZ'])(
    'leaves the malformed non-admin path %s to the router',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 200, reachedNext: true });
    }
  );

  test('ignores a malformed percent sequence in the query string', async () => {
    await expect(guard('/users/profile?next=%ZZ')).resolves.toEqual({
      status: 200,
      reachedNext: true,
    });
  });

  test('enforces the admin network allowlist itself for a plain admin path', async () => {
    enforceAllowlist();

    await expect(guard('/admin/api/users', fromAddress('198.51.100.9'))).resolves.toEqual({
      status: 403,
      reachedNext: false,
    });
    await expect(guard('/admin/api/users', fromAddress('203.0.113.7'))).resolves.toEqual({
      status: 200,
      reachedNext: true,
    });
    await expect(guard('/admin/api/users')).resolves.toEqual({
      status: 403,
      reachedNext: false,
    });
  });

  test('enforces the allowlist for a normalized alias of an admin path', async () => {
    enforceAllowlist();

    // Next normalizes the dot segment before building nextUrl, so the guard
    // sees the resolved admin path whatever the request line said.
    const request = new NextRequest('http://localhost/x/../admin/api/users', {
      headers: fromAddress('198.51.100.9'),
    });
    expect(request.nextUrl.pathname).toBe('/admin/api/users');
    const nextMiddleware = jest.fn(async () => new Response(NEXT_MIDDLEWARE_BODY, { status: 200 }));
    const result = await withAdminEdgePathGuard(nextMiddleware)(request, nextFetchEvent());
    if (!(result instanceof Response)) throw new Error('Expected a refusal');
    expect(result.status).toBe(403);
    expect(nextMiddleware).not.toHaveBeenCalled();
  });

  test.each([
    '/admin/users/oauth%2Fgoogle%3A123?tab=kiloclaw',
    '/admin/users/oauth%2Fgithub%3A456/usage',
    '/admin/api/users/oauth%2Fgitlab%3Aabc123/referrals',
  ])('enforces the network allowlist for legacy OAuth user URL %s', async path => {
    enforceAllowlist();

    await expect(guard(path, fromAddress('203.0.113.7'))).resolves.toEqual({
      status: 200,
      reachedNext: true,
    });
    await expect(guard(path, fromAddress('198.51.100.9'))).resolves.toEqual({
      status: 403,
      reachedNext: false,
    });
  });

  test('refuses an encoded admin path even from an allowlisted address', async () => {
    enforceAllowlist();

    await expect(guard('/%61dmin/api/users', fromAddress('203.0.113.7'))).resolves.toEqual({
      status: 403,
      reachedNext: false,
    });
  });

  test.each(['/users/profile', '/admin/users', '/api/trpc/user.getMe'])(
    'classifies the path once for the proxied request %s',
    async path => {
      const request = Object.assign(new NextRequest(`https://example.test${path}`), {
        nextauth: { token: null },
      });

      await proxy(request, nextFetchEvent());

      expect(classifyAdminEdgePath).toHaveBeenCalledTimes(1);
    }
  );

  test('falls back to classifying when the pathname changes before baseProxy', async () => {
    const request = new NextRequest('https://example.test/users/profile');
    const nextMiddleware = jest.fn(async (req: NextRequest) => {
      req.nextUrl.pathname = '/admin';
      return baseProxy(req);
    });

    const result = await withAdminEdgePathGuard(nextMiddleware)(request, nextFetchEvent());
    if (!(result instanceof Response)) throw new Error('Expected a response');

    expect(classifyAdminEdgePath).toHaveBeenCalledTimes(2);
    expect(result.headers.get('x-middleware-request-x-pathname')).toBe('/admin');
  });

  test('removes the cached classification after the middleware completes or throws', async () => {
    const completed = new NextRequest('https://example.test/users/profile');
    const nextMiddleware = jest.fn(async (req: NextRequest) => {
      expect(getAdminEdgePathClassification(req)).toEqual({ kind: 'other' });
      return new Response(NEXT_MIDDLEWARE_BODY, { status: 200 });
    });
    await withAdminEdgePathGuard(nextMiddleware)(completed, nextFetchEvent());
    expect(getAdminEdgePathClassification(completed)).toBeUndefined();

    const failed = new NextRequest('https://example.test/users/profile');
    const throwingMiddleware = jest.fn(async () => {
      throw new Error('middleware failed');
    });
    await expect(
      withAdminEdgePathGuard(throwingMiddleware)(failed, nextFetchEvent())
    ).rejects.toThrow('middleware failed');
    expect(getAdminEdgePathClassification(failed)).toBeUndefined();
  });
});
