import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import {
  AUTO_EXCLUDED_WEB_API_PREFIXES,
  INTERNAL_ONLY_WORKERS,
  WEB_API_TRPC_PARITY,
  WORKER_API_TRPC_PARITY,
} from '@/lib/trpc/trpc-parity-manifest';
import { rootRouter } from './root-router';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const WEB_API_ROOT = path.join(REPO_ROOT, 'apps/web/src/app/api');
const SERVICES_ROOT = path.join(REPO_ROOT, 'services');

/**
 * Frozen grandfathered backlog of pending routes and worker API groups.
 * Entries may be removed as tRPC parity lands, but adding a brand-new `pending`
 * route or worker group fails CI — new endpoints must ship with tRPC (`covered`)
 * or an explicit `excluded` reason.
 */
const GRANDFATHERED_PENDING_WEB_API_ROUTES: Readonly<Record<string, true>> = {
  '/api/auto-routing/custom-routers': true,
  '/api/auto-routing/custom-routers/[scope]/[slug]': true,
  '/api/auto-routing/custom-routers/[scope]/[slug]/client-entries': true,
  '/api/auto-routing/mode': true,
  '/api/auto-routing/platform-measurements': true,
  '/api/defaults': true,
  '/api/marketplace/agents': true,
  '/api/marketplace/mcps': true,
  '/api/marketplace/modes': true,
  '/api/marketplace/plugins': true,
  '/api/marketplace/skills': true,
  '/api/models/stats': true,
  '/api/models/stats/[slug]': true,
  '/api/organizations/[id]/browser-policy': true,
  '/api/organizations/[id]/defaults': true,
  '/api/organizations/[id]/guardrails': true,
  '/api/organizations/[id]/policy/permission': true,
  '/api/profile': true,
  '/api/profile/redeem-promocode': true,
  '/api/profile/usage': true,
  '/api/public/leaderboard-model-provider-usage': true,
  '/api/public/leaderboard-model-usage': true,
  '/api/public/leaderboard-provider-race': true,
  '/api/public/oss-sponsors': true,
  '/api/users/notifications': true,
};

const GRANDFATHERED_PENDING_WORKER_GROUPS: Readonly<Record<string, true>> = {
  'ai-attribution/tracking': true,
  'cloud-agent-next/hosted-workspaces': true,
  'kilo-chat/conversations-and-messages': true,
  'notifications/badges': true,
  'session-sync/sessions': true,
};

function walkRouteFiles(root: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name !== 'route.ts') continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    const relativePosix = path.relative(root, fullPath).split(path.sep).join('/');
    if (AUTO_EXCLUDED_WEB_API_PREFIXES.some(prefix => relativePosix.startsWith(prefix))) {
      continue;
    }
    const routeSuffix =
      relativePosix === 'route.ts' ? '' : `/${relativePosix.slice(0, -'/route.ts'.length)}`;
    results.push(`/api${routeSuffix}`);
  }
  return results.sort();
}

function discoverRouteBearingWorkers(servicesRoot: string): string[] {
  const workers: string[] = [];
  for (const entry of fs.readdirSync(servicesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const wranglerPath = path.join(servicesRoot, entry.name, 'wrangler.jsonc');
    if (!fs.existsSync(wranglerPath)) continue;
    const source = fs.readFileSync(wranglerPath, 'utf8');
    if (/"routes"\s*:\s*\[/.test(source)) {
      workers.push(entry.name);
    }
  }
  return workers.sort();
}

function liveRootRouterProcedures(): Set<string> {
  const def: unknown = rootRouter._def;
  if (typeof def !== 'object' || def === null || !('procedures' in def)) {
    throw new Error('rootRouter exposed no procedures record');
  }
  const { procedures } = def;
  if (typeof procedures !== 'object' || procedures === null) {
    throw new Error('rootRouter exposed invalid procedures record');
  }
  return new Set(Object.keys(procedures));
}

describe('tRPC parity manifest', () => {
  const liveProcedures = liveRootRouterProcedures();

  test('every non-auto-excluded apps/web/src/app/api route is accounted for with no stale entries', () => {
    const discovered = walkRouteFiles(WEB_API_ROOT);
    const declared = Object.keys(WEB_API_TRPC_PARITY).sort();

    const missing = discovered.filter(route => !(route in WEB_API_TRPC_PARITY));
    const stale = declared.filter(route => !discovered.includes(route));

    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  test('WEB_API_TRPC_PARITY covered procedures exist in live rootRouter and are MCP-publishable', () => {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];

    for (const [route, entry] of Object.entries(WEB_API_TRPC_PARITY)) {
      if (entry.status !== 'covered') continue;
      for (const proc of entry.procedures) {
        if (!liveProcedures.has(proc)) {
          invalidProcedures.push(`${route} -> ${proc}`);
        }
        if (isDenylistedPath(proc)) {
          denylistedProcedures.push(`${route} -> ${proc}`);
        }
      }
    }

    expect({ invalidProcedures, denylistedProcedures }).toEqual({
      invalidProcedures: [],
      denylistedProcedures: [],
    });
  });

  test('WEB_API_TRPC_PARITY forbids new pending routes outside the grandfathered backlog', () => {
    const newPending: string[] = [];
    const weakRationales: string[] = [];

    for (const [route, entry] of Object.entries(WEB_API_TRPC_PARITY)) {
      if (entry.status === 'pending') {
        if (!Object.hasOwn(GRANDFATHERED_PENDING_WEB_API_ROUTES, route)) {
          newPending.push(route);
        }
        if (entry.resourceGroup.trim().length < 3 || entry.note.trim().length < 10) {
          weakRationales.push(route);
        }
      } else if (entry.status === 'excluded' && entry.rationale.trim().length < 10) {
        weakRationales.push(route);
      }
    }

    expect({ newPending, weakRationales }).toEqual({ newPending: [], weakRationales: [] });
  });

  test('every route-bearing Cloudflare Worker under services/ is classified in WORKER_API_TRPC_PARITY or INTERNAL_ONLY_WORKERS', () => {
    const discoveredWorkers = discoverRouteBearingWorkers(SERVICES_ROOT);
    const classifiedInParity = new Set(
      Object.values(WORKER_API_TRPC_PARITY).map(entry => entry.service)
    );
    const internalWorkers = new Set(Object.keys(INTERNAL_ONLY_WORKERS));

    const missingWorkers = discoveredWorkers.filter(
      name => !classifiedInParity.has(name) && !internalWorkers.has(name)
    );
    const overlappingWorkers = [...classifiedInParity].filter(name => internalWorkers.has(name));
    const missingServiceDirs = [...classifiedInParity, ...internalWorkers].filter(
      name => !fs.existsSync(path.join(SERVICES_ROOT, name))
    );

    expect({ missingWorkers, overlappingWorkers, missingServiceDirs }).toEqual({
      missingWorkers: [],
      overlappingWorkers: [],
      missingServiceDirs: [],
    });
  });

  test('WORKER_API_TRPC_PARITY entries reference live MCP-publishable procedures and forbid new pending groups', () => {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const newPending: string[] = [];
    const weakRationales: string[] = [];

    for (const [key, entry] of Object.entries(WORKER_API_TRPC_PARITY)) {
      if (entry.status === 'covered') {
        for (const proc of entry.procedures) {
          if (!liveProcedures.has(proc)) {
            invalidProcedures.push(`${key} -> ${proc}`);
          }
          if (isDenylistedPath(proc)) {
            denylistedProcedures.push(`${key} -> ${proc}`);
          }
        }
      } else if (entry.status === 'pending') {
        if (!Object.hasOwn(GRANDFATHERED_PENDING_WORKER_GROUPS, key)) {
          newPending.push(key);
        }
        if (entry.resourceGroup.trim().length < 3 || entry.note.trim().length < 10) {
          weakRationales.push(key);
        }
      } else if (entry.rationale.trim().length < 10) {
        weakRationales.push(key);
      }
    }

    expect({ invalidProcedures, denylistedProcedures, newPending, weakRationales }).toEqual({
      invalidProcedures: [],
      denylistedProcedures: [],
      newPending: [],
      weakRationales: [],
    });
  });
});
