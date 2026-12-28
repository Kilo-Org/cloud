import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { privilegedGuardTiers } from '@kilocode/web-shared/lib/admin/privileged-inventory';
import {
  browserSessionCookieNames,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { rootRouter } from '@/routers/root-router';
import {
  REPO_ROOT,
  importedRouteFactoryGuardProblem,
} from '@/routers/privileged-inventory-test-helpers';
import type { NextFetchEvent, NextMiddleware } from 'next/server';
import type { JWT } from 'next-auth/jwt';
import type {
  NextAuthMiddlewareOptions,
  NextMiddlewareWithAuth,
  NextRequestWithAuth,
} from 'next-auth/middleware';
import {
  ADMIN_API_ROUTES_WITH_OWN_ADMIN_CHECK,
  toRoutePattern,
  withAuthenticatedAdminApiRoutes,
} from './withAuthenticatedAdminApiRoutes';

jest.mock('next-auth/middleware', () => ({ withAuth: mockWithAuth }));
const mockInstallWebRuntimeSecrets = jest.fn();
jest.mock('@/runtime-secrets', () => ({
  installWebRuntimeSecrets: () => mockInstallWebRuntimeSecrets(),
}));
let mockOptions: NextAuthMiddlewareOptions | undefined;

// The mounted router carries every module its routers import, and those modules
// construct clients at load time that this suite never exercises.
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {};
  return {
    redisClient,
    getRedisClient: async () => redisClient,
    getDeferredRedisClient: async () => redisClient,
  };
});
jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => ({
    capture: () => {},
    isFeatureEnabled: async () => false,
    getFeatureFlag: async () => undefined,
    debug: () => {},
    alias: () => {},
  }),
  flushPostHog: async () => undefined,
}));

/**
 * Stands in for `next-auth/middleware`'s `withAuth`: it runs the configured
 * `authorized` callback against the token the request carries and answers a
 * denied request the way the real middleware does, with a redirect to the
 * sign-in page that keeps the callback URL.
 */
function mockWithAuth(
  nextMiddleware: NextMiddlewareWithAuth,
  options?: NextAuthMiddlewareOptions
): NextMiddlewareWithAuth {
  mockOptions = options;
  return async (request, event) => {
    const authorized = await options?.callbacks?.authorized?.({
      token: request.nextauth.token,
      req: request,
    });
    if (authorized) {
      return nextMiddleware(request, event);
    }

    const signInUrl = new URL('/api/auth/signin', request.nextUrl.origin);
    signInUrl.searchParams.append('callbackUrl', request.nextUrl.pathname);
    return Response.redirect(signInUrl, 307);
  };
}

type Session = 'anonymous' | 'non-admin' | 'admin';

const TOKENS: Record<Session, JWT | null> = {
  anonymous: null,
  'non-admin': { isAdmin: false },
  admin: { isAdmin: true },
};

const NEXT_MIDDLEWARE_BODY = 'next-middleware';

function requestWithSession(
  pathname: string,
  session: Session,
  cookie?: string
): NextRequestWithAuth {
  const request = new NextRequest(`http://localhost${pathname}`, {
    ...(cookie === undefined ? {} : { headers: { cookie } }),
  });
  // `withAuth` adds this property at runtime; the test supplies the same shape.
  return Object.assign(request, { nextauth: { token: TOKENS[session] } });
}

// `next/server` exports `NextFetchEvent` as a type only, and the middleware
// under test just forwards the event to the next middleware, so a stub keeps
// the test off Next internals that an upgrade may move. A real event cannot be
// built from its public type, because its state lives behind private symbols.
function nextFetchEvent(): NextFetchEvent {
  return {} as NextFetchEvent;
}

async function callMiddleware(pathname: string, session: Session, cookie?: string) {
  const nextMiddleware: NextMiddleware = jest.fn(
    async () => new Response(NEXT_MIDDLEWARE_BODY, { status: 200 })
  );
  const middleware = withAuthenticatedAdminApiRoutes(nextMiddleware);
  const result = await middleware(requestWithSession(pathname, session, cookie), nextFetchEvent());
  if (!(result instanceof Response)) {
    throw new Error(`Middleware answered without a response for ${pathname}`);
  }
  return { result, nextMiddleware };
}

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000001';

// Driven from the list itself, so a path added there is also driven here. The
// trailing-slash entry is the request path Next.js serves the same handler on.
const OWN_ADMIN_CHECK_PATHS = [
  ...ADMIN_API_ROUTES_WITH_OWN_ADMIN_CHECK.map(route => route.replace('[id]', USER_ID)),
  '/admin/api/users/',
];

const MIDDLEWARE_CHECKED_PATHS = [
  '/admin/api/users/audit-log',
  `/admin/api/users/${USER_ID}`,
  `/admin/api/users/${USER_ID}/dev`,
  `/admin/api/users/${USER_ID}/kill-balance-cache/now`,
  '/admin/api/users-export',
  '/admin/api/enrichment-data/upsert-v2',
  '/admin/api/abuse/blacklisted-domains',
];

// The NextAuth claim layer serves only where the deployment serves no UTS browser sessions.
const savedDeployment = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};
const UNREGISTERED_DEPLOYMENT = {
  VERCEL: '1',
  VERCEL_ENV: 'preview',
  VERCEL_TARGET_ENV: 'preview',
} as const;
const DEVELOPMENT_DEPLOYMENT = {
  VERCEL: undefined,
  VERCEL_ENV: undefined,
  VERCEL_TARGET_ENV: undefined,
} as const;
function setVercelDeployment(env: Readonly<Record<string, string | undefined>>): void {
  if (env.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (env.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = env.VERCEL_ENV;
  if (env.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = env.VERCEL_TARGET_ENV;
}
beforeEach(() => {
  setVercelDeployment(UNREGISTERED_DEPLOYMENT);
});
afterEach(() => {
  setVercelDeployment(savedDeployment);
});

test('uses NextAuth’s legacy AUTH_SECRET fallback without a selected reader', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    NEXTAUTH_SECRET: undefined,
    AUTH_SECRET: 'legacy-proxy-secret',
  });
  try {
    await callMiddleware('/admin/api/users-export', 'admin');
    expect(mockOptions?.secret).toBe('legacy-proxy-secret');
  } finally {
    env.restore();
  }
});

test('installs runtime secrets before authenticating a protected proxy route', async () => {
  const priorRead = globalThis.__kilocodeServerSecretRead;
  const read = jest.fn(async (name: string) => {
    expect(name).toBe('NEXTAUTH_SECRET');
    return 'selected-proxy-secret';
  });
  mockInstallWebRuntimeSecrets.mockImplementationOnce(() =>
    installServerSecretRead(Object.assign(read, { fromSts: () => true }))
  );
  try {
    await callMiddleware('/admin/api/users-export', 'admin');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('NEXTAUTH_SECRET', '');
    expect(mockOptions?.secret).toBe('selected-proxy-secret');
  } finally {
    globalThis.__kilocodeServerSecretRead = priorRead;
  }
});

test('a missing selected signer prevents the protected middleware from running', async () => {
  const priorRead = globalThis.__kilocodeServerSecretRead;
  const missing = new Error('Selected signer is missing');
  mockOptions = undefined;
  installServerSecretRead(
    Object.assign(
      async () => {
        throw missing;
      },
      { fromSts: () => true }
    )
  );
  try {
    await expect(callMiddleware('/admin/api/users-export', 'admin')).rejects.toBe(missing);
    expect(mockOptions).toBeUndefined();
  } finally {
    globalThis.__kilocodeServerSecretRead = priorRead;
  }
});

const APP_ROOT = path.resolve(__dirname, '../app');
const ADMIN_API_ROOT = path.join(APP_ROOT, 'admin/api');

function adminApiRouteFiles(): string[] {
  return fs
    .readdirSync(ADMIN_API_ROOT, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name === 'route.ts')
    .map(entry => path.join(entry.parentPath, entry.name))
    .sort();
}

function routePathOf(routeFile: string): string {
  return `/${path.relative(APP_ROOT, path.dirname(routeFile)).split(path.sep).join('/')}`;
}

function routeFileOf(route: string): string {
  return path.join(APP_ROOT, `${route.replace(/^\//, '')}/route.ts`);
}

const HANDLER_DECLARATION =
  /^export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/;

type Handler = { method: string; body: string };

/**
 * Splits a route file into top-level blocks. A block starts at a top-level
 * statement keyword in column 0, so a continuation line of a multi-line
 * signature stays inside its block. Only a block that declares an HTTP method is
 * a handler, so a top-level helper or constant is never credited to the handler
 * above it.
 */
const TOP_LEVEL_STATEMENT =
  /^(?:export|import|const|let|var|function|async|class|type|interface|declare|enum|namespace)\b/;

function topLevelBlocks(source: string): string[][] {
  const blocks: string[][] = [];
  let block: string[] = [];
  for (const line of source.split('\n')) {
    if (TOP_LEVEL_STATEMENT.test(line) && block.length > 0) {
      blocks.push(block);
      block = [];
    }
    block.push(line);
  }
  if (block.length > 0) blocks.push(block);
  return blocks;
}

function exportedHandlers(source: string): Handler[] {
  return topLevelBlocks(source).flatMap(lines => {
    const declaration = HANDLER_DECLARATION.exec(lines[0]);
    return declaration ? [{ method: declaration[1], body: lines.join('\n') }] : [];
  });
}

type MountedProcedure = { _def?: { middlewares?: readonly unknown[] } };

const MOUNTED_PROCEDURES = rootRouter._def.procedures as Record<string, MountedProcedure>;

/**
 * A handler proves admin access either by calling
 * `getUserFromAuth({ adminOnly: true })` itself, by importing a guarded route
 * factory, or by reaching a mounted tRPC procedure that carries a privileged
 * guard. Every privileged guard tier chains on `adminProcedure`, so any tier
 * proves the admin check.
 */
function hasAdminCheck(routeFile: string, handler: Handler): boolean {
  if (/getUserFromAuth\(\s*\{\s*adminOnly:\s*true/.test(handler.body)) return true;
  const calls = handler.body.matchAll(/\bcaller\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\s*\(/g);
  const factory = /^export\s+const\s+\w+\s*=\s*([A-Za-z_$][\w$]*)/.exec(handler.body);
  return (
    importedRouteFactoryGuardProblem(path.relative(REPO_ROOT, routeFile), factory?.[1] ?? '') ===
      null ||
    [...calls].some(
      call => privilegedGuardTiers(MOUNTED_PROCEDURES[call[1]]?._def?.middlewares ?? []).length > 0
    )
  );
}

function unguardedHandlerNames(routeFile: string): string[] {
  const route = routePathOf(routeFile);
  const handlers = exportedHandlers(fs.readFileSync(routeFile, 'utf8'));
  if (handlers.length === 0) return [`${route} exports no HTTP handler`];
  return handlers
    .filter(handler => !hasAdminCheck(routeFile, handler))
    .map(handler => `${handler.method} ${route}`);
}

describe('withAuthenticatedAdminApiRoutes', () => {
  it.each(OWN_ADMIN_CHECK_PATHS)(
    'passes %s to the next middleware for anonymous, non-admin and admin sessions',
    async pathname => {
      for (const session of ['anonymous', 'non-admin', 'admin'] as const) {
        const { result, nextMiddleware } = await callMiddleware(pathname, session);

        expect(result.status).toBe(200);
        expect(await result.text()).toBe(NEXT_MIDDLEWARE_BODY);
        expect(nextMiddleware).toHaveBeenCalledTimes(1);
      }
    }
  );

  it.each(MIDDLEWARE_CHECKED_PATHS)('applies the admin check to %s', async pathname => {
    const anonymous = await callMiddleware(pathname, 'anonymous');
    expect(anonymous.result.status).toBe(307);
    expect(anonymous.result.headers.get('location')).toContain('/api/auth/signin');
    expect(anonymous.nextMiddleware).not.toHaveBeenCalled();

    const nonAdmin = await callMiddleware(pathname, 'non-admin');
    expect(nonAdmin.result.status).toBe(307);
    expect(nonAdmin.result.headers.get('location')).toContain('/api/auth/signin');
    expect(nonAdmin.nextMiddleware).not.toHaveBeenCalled();

    const admin = await callMiddleware(pathname, 'admin');
    expect(admin.result.status).toBe(200);
    expect(await admin.result.text()).toBe(NEXT_MIDDLEWARE_BODY);
    expect(admin.nextMiddleware).toHaveBeenCalledTimes(1);
  });

  it.each(MIDDLEWARE_CHECKED_PATHS)(
    'leaves %s to the handler’s staff admission where the browser holds a UTS session',
    async pathname => {
      setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
      const environment = utsBrowserSessionEnvironment();
      if (environment === null) throw new Error('expected a serving deployment');
      const utsCookie = `${browserSessionCookieNames(environment).session}=handle`;
      // A UTS staff browser carries the session cookie and no NextAuth claim; the handler admits
      // staff for either family.
      for (const session of ['anonymous', 'non-admin', 'admin'] as const) {
        const { result, nextMiddleware } = await callMiddleware(pathname, session, utsCookie);
        expect(result.status).toBe(200);
        expect(nextMiddleware).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('leaves the admin API to the handler where the browser holds only a scoped authority', async () => {
    setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
    const environment = utsBrowserSessionEnvironment();
    if (environment === null) throw new Error('expected a serving deployment');
    const prefix = environment === 'development' ? '' : '__Host-';
    const scoped = `${prefix}kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential`;
    const anonymous = await callMiddleware('/admin/api/users-export', 'anonymous', scoped);
    expect(anonymous.result.status).toBe(200);
    expect(anonymous.nextMiddleware).toHaveBeenCalledTimes(1);
  });

  it('still applies the NextAuth admin check to a browser without a UTS session', async () => {
    setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
    const anonymous = await callMiddleware('/admin/api/users-export', 'anonymous');
    expect(anonymous.result.status).toBe(307);
    expect(anonymous.result.headers.get('location')).toContain('/api/auth/signin');
    expect(anonymous.nextMiddleware).not.toHaveBeenCalled();
  });

  it('leaves paths outside the admin API alone', async () => {
    const { result, nextMiddleware } = await callMiddleware('/admin/users', 'anonymous');

    expect(result.status).toBe(200);
    expect(nextMiddleware).toHaveBeenCalledTimes(1);
  });

  // Every admin API handler confirms admin access itself, so the middleware's
  // token claim is only a first layer. A handler that drops its check fails
  // here, whether it sits on the exempt list or behind the middleware check.
  // A listed path with no route file is a stale exemption and fails here too.
  it('checks admin access in every handler of every admin API route', () => {
    expect(adminApiRouteFiles().flatMap(unguardedHandlerNames)).toEqual([]);
    expect(
      ADMIN_API_ROUTES_WITH_OWN_ADMIN_CHECK.filter(route => !fs.existsSync(routeFileOf(route)))
    ).toEqual([]);
  });

  it('treats only a one-segment dynamic name as a wildcard', () => {
    const dynamic = new RegExp(`^${toRoutePattern('/admin/api/users/[id]/referrals')}$`);
    expect(dynamic.test(`/admin/api/users/${USER_ID}/referrals`)).toBe(true);
    expect(dynamic.test(`/admin/api/users/${USER_ID}/nested/referrals`)).toBe(false);

    const catchAll = new RegExp(`^${toRoutePattern('/admin/api/users/[...slug]')}$`);
    expect(catchAll.test('/admin/api/users/audit-log')).toBe(false);
    expect(catchAll.test('/admin/api/users/audit-log/nested')).toBe(false);
  });
});
