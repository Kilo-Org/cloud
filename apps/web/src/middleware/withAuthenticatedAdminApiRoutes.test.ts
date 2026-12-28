import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { privilegedGuardTiers } from '@kilocode/web-shared/lib/admin/privileged-inventory';
import {
  browserSessionCookieNames,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { rootRouter } from '@/routers/root-router';
import {
  REPO_ROOT,
  importedRouteFactoryGuardProblem,
} from '@/routers/privileged-inventory-test-helpers';
import type { NextFetchEvent, NextMiddleware } from 'next/server';
import {
  ADMIN_API_ROUTES_WITH_OWN_ADMIN_CHECK,
  toRoutePattern,
  withAuthenticatedAdminApiRoutes,
} from './withAuthenticatedAdminApiRoutes';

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

const NEXT_MIDDLEWARE_BODY = 'next-middleware';

function nextFetchEvent(): NextFetchEvent {
  return {} as NextFetchEvent;
}

async function callMiddleware(pathname: string, cookie?: string) {
  const nextMiddleware: NextMiddleware = jest.fn(
    async () => new Response(NEXT_MIDDLEWARE_BODY, { status: 200 })
  );
  const middleware = withAuthenticatedAdminApiRoutes(nextMiddleware);
  const request = new NextRequest(`http://localhost${pathname}`, {
    ...(cookie === undefined ? {} : { headers: { cookie } }),
  });
  const result = await middleware(request, nextFetchEvent());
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
  it.each(OWN_ADMIN_CHECK_PATHS)('passes %s to the next middleware', async pathname => {
    const { result, nextMiddleware } = await callMiddleware(pathname);
    expect(result.status).toBe(200);
    expect(await result.text()).toBe(NEXT_MIDDLEWARE_BODY);
    expect(nextMiddleware).toHaveBeenCalledTimes(1);
  });

  it.each(MIDDLEWARE_CHECKED_PATHS)(
    'returns 401 Unauthorized on %s without a UTS browser session cookie',
    async pathname => {
      const anonymous = await callMiddleware(pathname);
      expect(anonymous.result.status).toBe(401);
      expect(anonymous.nextMiddleware).not.toHaveBeenCalled();
    }
  );

  it.each(MIDDLEWARE_CHECKED_PATHS)(
    'leaves %s to the handler’s staff admission where the browser holds a UTS session',
    async pathname => {
      const environment = utsBrowserSessionEnvironment();
      if (environment === null) throw new Error('expected a serving deployment');
      const utsCookie = `${browserSessionCookieNames(environment).session}=handle`;
      const { result, nextMiddleware } = await callMiddleware(pathname, utsCookie);
      expect(result.status).toBe(200);
      expect(nextMiddleware).toHaveBeenCalledTimes(1);
    }
  );

  it('leaves the admin API to the handler where the browser holds only a scoped authority', async () => {
    const environment = utsBrowserSessionEnvironment();
    if (environment === null) throw new Error('expected a serving deployment');
    const prefix = environment === 'development' ? '' : '__Host-';
    const scoped = `${prefix}kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential`;
    const result = await callMiddleware('/admin/api/users-export', scoped);
    expect(result.result.status).toBe(200);
    expect(result.nextMiddleware).toHaveBeenCalledTimes(1);
  });

  it('leaves paths outside the admin API alone', async () => {
    const { result, nextMiddleware } = await callMiddleware('/admin/users');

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
