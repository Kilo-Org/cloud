import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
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
const ROUTE_FILE_PATTERN = /^route\.(?:[jt]sx?|mdx?)$/;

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
  '/api/organizations': true,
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
  '/api/user': true,
  '/api/users/notifications': true,
};

const GRANDFATHERED_PENDING_WORKER_GROUPS: Readonly<Record<string, true>> = {
  'ai-attribution/tracking': true,
  'auto-routing/cli-eval': true,
  'cloud-agent-next/hosted-workspaces': true,
  'kilo-chat/conversations-and-messages': true,
  'notifications/badges': true,
  'session-sync/sessions': true,
};

function stripRouteGroups(segments: readonly string[]): string[] {
  return segments.filter(segment => !(segment.startsWith('(') && segment.endsWith(')')));
}

function walkRouteFiles(root: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !ROUTE_FILE_PATTERN.test(entry.name)) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    const relativePosix = path.relative(root, fullPath).split(path.sep).join('/');
    if (AUTO_EXCLUDED_WEB_API_PREFIXES.some(prefix => relativePosix.startsWith(prefix))) {
      continue;
    }
    const dirSegments = relativePosix.split('/').slice(0, -1);
    const urlSegments = stripRouteGroups(dirSegments);
    results.push(urlSegments.length === 0 ? '/api' : `/api/${urlSegments.join('/')}`);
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

function readProcedureType(entry: unknown): string {
  if ((typeof entry !== 'object' && typeof entry !== 'function') || entry === null) {
    return '';
  }
  if (!('_def' in entry)) {
    return '';
  }
  const { _def } = entry;
  if (typeof _def !== 'object' || _def === null || !('type' in _def)) {
    return '';
  }
  return typeof _def.type === 'string' ? _def.type : '';
}

function liveRootRouterProcedureTypes(): Map<string, string> {
  const def: unknown = rootRouter._def;
  if (typeof def !== 'object' || def === null || !('procedures' in def)) {
    throw new Error('rootRouter exposed no procedures record');
  }
  const { procedures } = def;
  if (typeof procedures !== 'object' || procedures === null) {
    throw new Error('rootRouter exposed invalid procedures record');
  }
  const result = new Map<string, string>();
  for (const [procPath, procEntry] of Object.entries(procedures)) {
    result.set(procPath, readProcedureType(procEntry));
  }
  return result;
}

function readServiceSources(serviceDir: string): string {
  const srcRoot = path.join(serviceDir, 'src');
  if (!fs.existsSync(srcRoot)) {
    const readmePath = path.join(serviceDir, 'README.md');
    return fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
  }
  const chunks: string[] = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) continue;
    if (/\.test\./.test(entry.name)) continue;
    chunks.push(fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
  }
  // Also include packages/auto-routing-contracts when validating constant-backed paths in auto-routing.
  const contractsPath = path.join(
    REPO_ROOT,
    'packages/auto-routing-contracts/src/custom-router.ts'
  );
  if (path.basename(serviceDir) === 'auto-routing' && fs.existsSync(contractsPath)) {
    chunks.push(fs.readFileSync(contractsPath, 'utf8'));
  }
  return chunks.join('\n');
}

function workerRouteExistsInSource(source: string, routeSpec: string): boolean {
  if (routeSpec.startsWith('trpc:')) {
    const procName = routeSpec.slice('trpc:'.length);
    return source.includes(procName);
  }
  const spaceIndex = routeSpec.indexOf(' ');
  const rawPath = spaceIndex === -1 ? routeSpec : routeSpec.slice(spaceIndex + 1);
  if (rawPath === '/*') return true;
  // Match full path or sub-router path after stripping a mounted prefix (/api, /api/kiloclaw, etc.).
  if (source.includes(rawPath)) return true;
  if (
    rawPath.startsWith('/api/kiloclaw/') &&
    source.includes(rawPath.slice('/api/kiloclaw'.length))
  ) {
    return true;
  }
  if (rawPath.startsWith('/api/') && source.includes(rawPath.slice('/api'.length))) {
    return true;
  }
  return false;
}

describe('tRPC parity manifest', () => {
  const liveProcedureTypes = liveRootRouterProcedureTypes();

  function checkCoveredProcedures(
    label: string,
    procedures: readonly string[]
  ): {
    invalidProcedures: string[];
    denylistedProcedures: string[];
    guardedProcedures: string[];
    nonCallableTypes: string[];
  } {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const guardedProcedures: string[] = [];
    const nonCallableTypes: string[] = [];

    for (const proc of procedures) {
      const procType = liveProcedureTypes.get(proc);
      if (procType === undefined) {
        invalidProcedures.push(`${label} -> ${proc}`);
        continue;
      }
      if (procType !== 'query' && procType !== 'mutation') {
        nonCallableTypes.push(`${label} -> ${proc} (${procType || 'unknown'})`);
      }
      if (isDenylistedPath(proc)) {
        denylistedProcedures.push(`${label} -> ${proc}`);
      }
      if (isGuardedMcpTarget(proc)) {
        guardedProcedures.push(`${label} -> ${proc}`);
      }
    }

    return { invalidProcedures, denylistedProcedures, guardedProcedures, nonCallableTypes };
  }

  test('every non-auto-excluded apps/web/src/app/api route is accounted for with no stale entries', () => {
    const discovered = walkRouteFiles(WEB_API_ROOT);
    const declared = Object.keys(WEB_API_TRPC_PARITY).sort();

    const missing = discovered.filter(route => !(route in WEB_API_TRPC_PARITY));
    const stale = declared.filter(route => !discovered.includes(route));

    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  test('WEB_API_TRPC_PARITY covered procedures exist in live rootRouter and are unguarded MCP queries/mutations', () => {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const guardedProcedures: string[] = [];
    const nonCallableTypes: string[] = [];

    for (const [route, entry] of Object.entries(WEB_API_TRPC_PARITY)) {
      if (entry.status !== 'covered') continue;
      const checked = checkCoveredProcedures(route, entry.procedures);
      invalidProcedures.push(...checked.invalidProcedures);
      denylistedProcedures.push(...checked.denylistedProcedures);
      guardedProcedures.push(...checked.guardedProcedures);
      nonCallableTypes.push(...checked.nonCallableTypes);
    }

    expect({
      invalidProcedures,
      denylistedProcedures,
      guardedProcedures,
      nonCallableTypes,
    }).toEqual({
      invalidProcedures: [],
      denylistedProcedures: [],
      guardedProcedures: [],
      nonCallableTypes: [],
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

  test('WORKER_API_TRPC_PARITY entries reference live unguarded MCP procedures, real worker routes, and forbid new pending groups', () => {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const guardedProcedures: string[] = [];
    const nonCallableTypes: string[] = [];
    const missingRoutes: string[] = [];
    const newPending: string[] = [];
    const weakRationales: string[] = [];
    const sourceCache = new Map<string, string>();

    for (const [key, entry] of Object.entries(WORKER_API_TRPC_PARITY)) {
      let serviceSource = sourceCache.get(entry.service);
      if (serviceSource === undefined) {
        serviceSource = readServiceSources(path.join(SERVICES_ROOT, entry.service));
        sourceCache.set(entry.service, serviceSource);
      }
      for (const routeSpec of entry.routes) {
        if (!workerRouteExistsInSource(serviceSource, routeSpec)) {
          missingRoutes.push(`${key} -> ${routeSpec}`);
        }
      }

      if (entry.status === 'covered') {
        const checked = checkCoveredProcedures(key, entry.procedures);
        invalidProcedures.push(...checked.invalidProcedures);
        denylistedProcedures.push(...checked.denylistedProcedures);
        guardedProcedures.push(...checked.guardedProcedures);
        nonCallableTypes.push(...checked.nonCallableTypes);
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

    expect({
      invalidProcedures,
      denylistedProcedures,
      guardedProcedures,
      nonCallableTypes,
      missingRoutes,
      newPending,
      weakRationales,
    }).toEqual({
      invalidProcedures: [],
      denylistedProcedures: [],
      guardedProcedures: [],
      nonCallableTypes: [],
      missingRoutes: [],
      newPending: [],
      weakRationales: [],
    });
  });
});
