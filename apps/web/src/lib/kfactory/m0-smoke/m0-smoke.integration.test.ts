import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import {
  agent_environment_profiles,
  device_sessions,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { openKFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import { createSmokeClient } from '@/lib/kfactory/m0-smoke/client';
import { loadSmokeConfig } from '@/lib/kfactory/m0-smoke/config';
import { runApiSmoke } from '@/lib/kfactory/m0-smoke/api-flow';
import {
  createConfigRedactor,
  createSmokeManifest,
  createSmokeState,
  mergePhaseRun,
  writeSmokeReport,
} from '@/lib/kfactory/m0-smoke/report';
import { createSmokeRunner } from '@/lib/kfactory/m0-smoke/runner';
import { compareTaskManifest } from '@/lib/kfactory/m0-smoke/snapshot';
import { runVerifySmoke } from '@/lib/kfactory/m0-smoke/verify-flow';
import type { SmokeCaseResult } from '@/lib/kfactory/m0-smoke/types';

jest.setTimeout(300_000);

jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/database', () => ({
  ...jest.requireActual('@/lib/kfactory/database'),
  openKFactoryDatabase: jest.fn(),
}));

type MemoryStore = { store: KFactoryBlobStore };

function memoryStore(): MemoryStore {
  const objects = new Map<string, string>();
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { store };
}

type RouteHandler = (
  request: Request,
  context: { params: Promise<Record<string, string>> }
) => Promise<Response> | Response;

type RouteModule = Record<string, unknown>;

type RouteEntry = {
  regex: RegExp;
  paramNames: string[];
  load: () => Promise<RouteModule>;
};

function compilePattern(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const expression = pattern.replace(/\[([^\]]+)\]/g, (_match, name: string) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${expression}$`), paramNames };
}

function route(pattern: string, load: () => Promise<RouteModule>): RouteEntry {
  return { ...compilePattern(pattern), load };
}

const routes: RouteEntry[] = [
  route('/configurations', () => import('@/app/api/kfactory/configurations/route')),
  route(
    '/configurations/[configurationId]',
    () => import('@/app/api/kfactory/configurations/[configurationId]/route')
  ),
  route(
    '/configurations/[configurationId]/revisions/[revisionId]',
    () => import('@/app/api/kfactory/configurations/[configurationId]/revisions/[revisionId]/route')
  ),
  route(
    '/configurations/[configurationId]/journal',
    () => import('@/app/api/kfactory/configurations/[configurationId]/journal/route')
  ),
  route(
    '/configurations/[configurationId]/profile',
    () => import('@/app/api/kfactory/configurations/[configurationId]/profile/route')
  ),
  route(
    '/configurations/[configurationId]/publish',
    () => import('@/app/api/kfactory/configurations/[configurationId]/publish/route')
  ),
  route('/tasks', () => import('@/app/api/kfactory/tasks/route')),
  route('/tasks/[taskId]', () => import('@/app/api/kfactory/tasks/[taskId]/route')),
  route('/tasks/[taskId]/preview', () => import('@/app/api/kfactory/tasks/[taskId]/preview/route')),
  route(
    '/tasks/[taskId]/revisions/[revisionId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/revisions/[revisionId]/route')
  ),
  route('/tasks/[taskId]/journal', () => import('@/app/api/kfactory/tasks/[taskId]/journal/route')),
  route(
    '/tasks/[taskId]/transitions',
    () => import('@/app/api/kfactory/tasks/[taskId]/transitions/route')
  ),
  route(
    '/tasks/[taskId]/assertions',
    () => import('@/app/api/kfactory/tasks/[taskId]/assertions/route')
  ),
  route(
    '/tasks/[taskId]/documents',
    () => import('@/app/api/kfactory/tasks/[taskId]/documents/route')
  ),
  route(
    '/tasks/[taskId]/documents/[documentId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/route')
  ),
  route(
    '/tasks/[taskId]/documents/[documentId]/retire',
    () => import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/retire/route')
  ),
  route(
    '/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]',
    () =>
      import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/route')
  ),
  route(
    '/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download',
    () =>
      import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route')
  ),
  route(
    '/tasks/[taskId]/messages',
    () => import('@/app/api/kfactory/tasks/[taskId]/messages/route')
  ),
  route(
    '/tasks/[taskId]/messages/[messageId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/messages/[messageId]/route')
  ),
  route(
    '/tasks/[taskId]/artifacts',
    () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/route')
  ),
  route(
    '/tasks/[taskId]/artifacts/[publicationId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/route')
  ),
  route(
    '/tasks/[taskId]/artifacts/[publicationId]/accept',
    () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/accept/route')
  ),
  route(
    '/tasks/[taskId]/artifacts/[publicationId]/withdraw',
    () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/withdraw/route')
  ),
  route(
    '/tasks/[taskId]/artifacts/[publicationId]/consumers',
    () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/consumers/route')
  ),
  route(
    '/tasks/[taskId]/consumptions',
    () => import('@/app/api/kfactory/tasks/[taskId]/consumptions/route')
  ),
  route(
    '/tasks/[taskId]/consumptions/[consumptionId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/route')
  ),
  route(
    '/tasks/[taskId]/consumptions/[consumptionId]/acknowledge',
    () => import('@/app/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/acknowledge/route')
  ),
  route(
    '/tasks/[taskId]/handoffs',
    () => import('@/app/api/kfactory/tasks/[taskId]/handoffs/route')
  ),
  route(
    '/tasks/[taskId]/handoffs/[handoffId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/route')
  ),
  route(
    '/tasks/[taskId]/handoffs/[handoffId]/revisions/[revisionId]',
    () =>
      import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/revisions/[revisionId]/route')
  ),
  route(
    '/tasks/[taskId]/units/[unitId]/discovery',
    () => import('@/app/api/kfactory/tasks/[taskId]/units/[unitId]/discovery/route')
  ),
  route(
    '/tasks/[taskId]/context-links',
    () => import('@/app/api/kfactory/tasks/[taskId]/context-links/route')
  ),
  route(
    '/tasks/[taskId]/context-links/[linkId]',
    () => import('@/app/api/kfactory/tasks/[taskId]/context-links/[linkId]/route')
  ),
];

function nodeHeaders(headers: IncomingMessage['headers']): Headers {
  const result = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) result.append(key, item);
    } else {
      result.set(key, value);
    }
  }
  return result;
}

async function readBody(req: IncomingMessage): Promise<ArrayBuffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return undefined;
  const buffer = Buffer.concat(chunks);
  const arrayBuffer = new ArrayBuffer(buffer.length);
  new Uint8Array(arrayBuffer).set(buffer);
  return arrayBuffer;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  port: number
): Promise<void> {
  const url = `http://127.0.0.1:${port}${req.url ?? '/'}`;
  const method = req.method ?? 'GET';
  const body = await readBody(req);
  const request = new Request(url, {
    method,
    headers: nodeHeaders(req.headers),
    ...(body ? { body } : {}),
  });
  const pathname = new URL(url).pathname;
  const relative = pathname.replace(/^\/api\/kfactory/, '');
  let matchedRoute: RouteEntry | undefined;
  let params: Record<string, string> = {};
  for (const candidate of routes) {
    const match = candidate.regex.exec(relative);
    if (!match) continue;
    matchedRoute = candidate;
    params = {};
    candidate.paramNames.forEach((name, index) => {
      params[name] = decodeURIComponent(match[index + 1] ?? '');
    });
    break;
  }
  if (!matchedRoute) {
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'not_found' }));
    return;
  }
  const routeModule = await matchedRoute.load();
  const handler = routeModule[method];
  if (typeof handler !== 'function') {
    res.statusCode = 405;
    res.end();
    return;
  }
  const response = await (handler as RouteHandler)(request, {
    params: Promise.resolve(params),
  });
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(method === 'HEAD' ? undefined : buffer);
}

function failedCases(cases: SmokeCaseResult[]): SmokeCaseResult[] {
  return cases.filter(item => item.outcome !== 'passed');
}

describe('KFactory M0 smoke harness', () => {
  const databaseName = `kfactory_m0_smoke_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let db: ReturnType<typeof openKFactoryDatabase>['db'];
  let created = false;
  let restoreEnv: (() => void) | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let port = 0;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory M0 smoke integration tests require loopback PostgreSQL');
    }
    const config = {
      host: url.hostname,
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    await applyKFactoryMigrations(client);
    const pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory M0 smoke test connection failed'));
    db = drizzle(pool);
    server = createServer((req, res) => {
      handleRequest(req, res, port).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
    await new Promise<void>(resolve => {
      server?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Unable to bind test server');
    port = address.port;
  });

  afterAll(async () => {
    restoreEnv?.();
    await new Promise<void>(resolve => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    await db?.$client.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  function useFactory(database: string, store: KFactoryBlobStore) {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: database,
    });
    restoreEnv = () => env.restore();
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
  }

  async function createDeviceToken(
    user: Parameters<typeof generateApiToken>[0],
    organizationId?: string
  ) {
    const [session] = await cloudDb
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    if (!session) throw new Error('Expected a device session');
    return generateApiToken(
      user,
      {
        deviceSessionId: session.id,
        ...(organizationId ? { organizationId } : {}),
      },
      { expiresIn: 3600 }
    );
  }

  it('runs the M0 matrix, fresh-session readback, membership removal and grant revocation against real route handlers', async () => {
    const { store } = memoryStore();
    useFactory(databaseName, store);
    const ownerA = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `m0-a-${randomUUID()}@example.com`,
    });
    const memberB = await insertTestUser({
      is_admin: false,
      can_access_factory: true,
      google_user_email: `m0-b-${randomUUID()}@example.com`,
    });
    const ungranted = await insertTestUser({
      is_admin: false,
      can_access_factory: false,
      google_user_email: `m0-u-${randomUUID()}@example.com`,
    });
    const [orgX] = await cloudDb
      .insert(organizations)
      .values({ name: `M0 X ${randomUUID()}`, created_by_kilo_user_id: null })
      .returning({ id: organizations.id });
    const [orgY] = await cloudDb
      .insert(organizations)
      .values({ name: `M0 Y ${randomUUID()}`, created_by_kilo_user_id: null })
      .returning({ id: organizations.id });
    if (!orgX || !orgY) throw new Error('Expected organizations');
    for (const [organizationId, userId, role] of [
      [orgX.id, ownerA.id, 'member'],
      [orgY.id, ownerA.id, 'owner'],
      [orgX.id, memberB.id, 'member'],
      [orgX.id, ungranted.id, 'member'],
    ] as const) {
      await cloudDb.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: userId,
        role,
      });
    }
    const connectableProfile = randomUUID();
    await cloudDb.insert(agent_environment_profiles).values({
      id: connectableProfile,
      owned_by_user_id: ownerA.id,
      name: `M0 connectable ${randomUUID().slice(0, 8)}`,
    });
    const tokenA = await createDeviceToken(ownerA);
    const tokenB = await createDeviceToken(memberB);
    const tokenUngranted = await createDeviceToken(ungranted);
    const reportDir = mkdtempSync(path.join(os.tmpdir(), 'kfactory-m0-smoke-'));
    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('KFACTORY_M0_'))
    );
    const config = loadSmokeConfig(
      {
        ...inheritedEnv,
        KFACTORY_M0_BASE_URL: `http://127.0.0.1:${port}`,
        KFACTORY_M0_ORG_X_ID: orgX.id,
        KFACTORY_M0_ORG_Y_ID: orgY.id,
        KFACTORY_M0_TOKEN_A: tokenA,
        KFACTORY_M0_TOKEN_B: tokenB,
        KFACTORY_M0_TOKEN_UNGRANTED: tokenUngranted,
        KFACTORY_M0_CONNECT_PROFILE_ID: connectableProfile,
        KFACTORY_M0_DEPLOYMENT_SHA: 'abcdef1234567',
        KFACTORY_M0_SCHEMA_MIGRATIONS: '16',
        KFACTORY_M0_REPORT_DIR: reportDir,
      },
      { requireTokens: true, cwd: process.cwd() }
    );
    const redactor = createConfigRedactor(config);
    const apiRunner = createSmokeRunner({
      phase: 'api',
      manifest: createSmokeManifest(config),
      reportDir,
      redactor,
      metrics: { retries: 0 },
    });
    try {
      await runApiSmoke({ config, runner: apiRunner });
    } catch {
      // failed cases carry sanitized evidence below
    }
    const apiFailures = failedCases(apiRunner.cases);
    if (apiFailures.length > 0) {
      throw new Error(
        JSON.stringify(
          apiFailures.map(item => ({
            id: item.id,
            outcome: item.outcome,
            failureEvidence: item.failureEvidence,
          }))
        )
      );
    }
    expect(apiRunner.cases.length).toBeGreaterThanOrEqual(20);
    expect(apiRunner.cases.every(item => item.outcome === 'passed')).toBe(true);

    const state = mergePhaseRun(createSmokeState('api', apiRunner.manifest), {
      phase: 'api',
      cases: apiRunner.cases,
      cleanup: apiRunner.cleanup,
      operatorActions: apiRunner.operatorActions,
      operatorFollowUps: apiRunner.operatorFollowUps,
    });
    for (const workspace of Object.values(state.manifest.workspaces)) {
      if (!workspace) continue;
      for (const task of workspace.tasks) {
        for (const historical of task.historical) {
          expect(typeof historical.revisionId).toBe('string');
          expect(historical.revisionId).not.toBe('');
        }
        for (const entry of task.journalEntries) {
          expect(entry.version === null || typeof entry.version === 'number').toBe(true);
        }
      }
    }

    const verifyRunner = createSmokeRunner({
      phase: 'verify',
      manifest: state.manifest,
      reportDir,
      redactor,
      metrics: { retries: 0 },
    });
    await runVerifySmoke({ config, state, runner: verifyRunner });
    const verifyFailures = failedCases(verifyRunner.cases);
    if (verifyFailures.length > 0) {
      throw new Error(
        JSON.stringify(
          verifyFailures.map(item => ({
            id: item.id,
            outcome: item.outcome,
            failureEvidence: item.failureEvidence,
          }))
        )
      );
    }
    expect(verifyRunner.cases.map(item => item.id)).toEqual([
      'verify.versions',
      'verify.configurations',
      'verify.tasks',
      'verify.lists-isolation',
      'verify.header-discipline',
    ]);

    const report = writeSmokeReport(reportDir, state, { redactor });
    const reportText = `${JSON.stringify(report.evidence)}\n`;
    for (const secret of [tokenA, tokenB, tokenUngranted]) {
      expect(reportText).not.toContain(secret);
    }
    expect(reportText).not.toContain('M0SMOKE_');
    expect(report.evidence.counts).toMatchObject({ failed: 0, blocked: 0 });

    const personalTask = state.manifest.workspaces['a-personal']?.tasks[0];
    if (!personalTask) throw new Error('Expected a personal manifest task');
    const tamperedTask = {
      ...personalTask,
      currentPrompt: `${personalTask.currentPrompt} tampered`,
    };
    const tamperClient = createSmokeClient({
      baseUrl: config.baseUrl,
      token: tokenA,
      actorKey: 'a',
      scope: { kind: 'personal' },
    });
    const mismatches = await compareTaskManifest(tamperClient, tamperedTask);
    expect(mismatches).toContain('task.currentPrompt');

    await cloudDb
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, orgX.id),
          eq(organization_memberships.kilo_user_id, memberB.id)
        )
      );
    const membershipRunner = createSmokeRunner({
      phase: 'verify',
      manifest: state.manifest,
      reportDir,
      redactor,
      metrics: { retries: 0 },
    });
    await runVerifySmoke({
      config,
      state,
      runner: membershipRunner,
      operatorStep: 'membership-removed-b',
    });
    const membershipFailures = failedCases(membershipRunner.cases);
    if (membershipFailures.length > 0) {
      throw new Error(
        JSON.stringify(
          membershipFailures.map(item => ({
            id: item.id,
            failureEvidence: item.failureEvidence,
          }))
        )
      );
    }
    expect(membershipRunner.cases.map(item => item.id)).toEqual(['verify.membership-removed-b']);

    await cloudDb.insert(organization_memberships).values({
      organization_id: orgX.id,
      kilo_user_id: memberB.id,
      role: 'member',
    });
    const restoredClient = createSmokeClient({
      baseUrl: config.baseUrl,
      token: tokenB,
      actorKey: 'b',
      scope: { kind: 'organization', organizationId: orgX.id },
    });
    const restored = await restoredClient.request<{ tasks: Array<{ id: string }> }>(
      '/api/kfactory/tasks'
    );
    expect(restored.body.tasks.length).toBeGreaterThan(0);

    await cloudDb
      .update(kilocode_users)
      .set({ can_access_factory: false })
      .where(eq(kilocode_users.id, ownerA.id));
    const revokedUser = await cloudDb
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, ownerA.id));
    const revokedRow = revokedUser[0];
    if (!revokedRow) throw new Error('Expected revoked user row');
    const freshTokenA = await createDeviceToken(revokedRow);
    const revokedRunner = createSmokeRunner({
      phase: 'verify',
      manifest: state.manifest,
      reportDir,
      redactor,
      metrics: { retries: 0 },
    });
    await runVerifySmoke({
      config,
      state,
      runner: revokedRunner,
      operatorStep: 'revoked-a',
      freshTokenA,
    });
    const revokedFailures = failedCases(revokedRunner.cases);
    if (revokedFailures.length > 0) {
      throw new Error(
        JSON.stringify(
          revokedFailures.map(item => ({
            id: item.id,
            failureEvidence: item.failureEvidence,
          }))
        )
      );
    }
    expect(revokedRunner.cases.map(item => item.id)).toEqual([
      'verify.revoked-a-old-session',
      'verify.revoked-a-fresh-session',
    ]);
  });
});
