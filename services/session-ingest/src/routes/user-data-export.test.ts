import { STS_ISSUERS, STS_SESSION_INGEST_SESSION_EXPORT_READ } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';

const mocks = vi.hoisted(() => {
  const state = {
    rows: [] as Array<{ session_id: string }>,
    stream: null as ReadableStream<Uint8Array> | null,
    dbError: undefined as unknown,
    whereCondition: undefined as unknown,
    doIdentity: undefined as { kiloUserId: string; sessionId: string } | undefined,
  };
  const limit = vi.fn(async () => {
    if (state.dbError !== undefined) throw state.dbError;
    return state.rows;
  });
  const where = vi.fn((condition: unknown) => {
    state.whereCondition = condition;
    return { limit };
  });
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const getWorkerDb = vi.fn(() => ({ select }));
  const getAllStream = vi.fn(async () => state.stream);
  const getSessionIngestDO = vi.fn(
    (_env: unknown, identity: { kiloUserId: string; sessionId: string }) => {
      state.doIdentity = identity;
      return { getAllStream };
    }
  );
  return { state, select, getWorkerDb, getAllStream, getSessionIngestDO };
});

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: mocks.getWorkerDb,
}));
vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: mocks.getSessionIngestDO,
}));

import {
  USER_DATA_EXPORT_SESSION_EXPORT_PATH,
  userDataExportApi,
  userDataExportReceiver,
} from './user-data-export';

const ISSUER = STS_ISSUERS.production;
const { audience, scope } = STS_SESSION_INGEST_SESSION_EXPORT_READ;
const SESSION_ID = 'ses_12345678901234567890123456';
const USER_ID = 'synthetic-user-canary';
const ORGANIZATION_ID = '00000000-0000-0000-0000-000000000000';

const app = new Hono<{ Bindings: Env }>().route('/', userDataExportApi);
const env = {
  WORKER_ENV: 'production',
  STS_ENVIRONMENT: 'production',
  HYPERDRIVE: { connectionString: 'postgres://unused' },
} as unknown as Env;

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.rows = [];
  mocks.state.stream = null;
  mocks.state.dbError = undefined;
  mocks.state.whereCondition = undefined;
  mocks.state.doIdentity = undefined;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    expect(url).toBe(`${ISSUER}/.well-known/jwks.json`);
    return Response.json(signer.jwks);
  });
});

afterEach(() => vi.unstubAllGlobals());

async function token(overrides: Record<string, unknown> = {}, workload = 'user-data-export') {
  return signToken(
    signer,
    serviceClaims({
      issuer: ISSUER,
      workload,
      audience,
      scope,
      ...overrides,
    })
  );
}

async function authorizationHeader(
  overrides: Record<string, unknown> = {},
  workload = 'user-data-export'
) {
  return ['Bearer', await token(overrides, workload)].join(' ');
}

function request(
  options: {
    authorization?: string;
    headers?: Record<string, string>;
    caller?: string | null;
    query?: string;
  } = {}
) {
  const headers: Record<string, string> = {
    'x-kilo-user-id': USER_ID,
    ...(options.headers ?? {}),
  };
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  const executionCtx =
    options.caller === null
      ? undefined
      : { props: { caller: options.caller ?? 'user-data-export' }, waitUntil: () => undefined };
  const path =
    USER_DATA_EXPORT_SESSION_EXPORT_PATH.replace(':sessionId', SESSION_ID) + (options.query ?? '');
  return app.request(path, { method: 'GET', headers }, env, executionCtx as never);
}

function compiledWhere() {
  return new PgDialect().sqlToQuery(mocks.state.whereCondition as never);
}

describe('user-data-export session transcript route', () => {
  it('publishes protected-resource metadata at a path-specific route, not the origin root', () => {
    expect(userDataExportReceiver.metadataPath).toBe(
      '/.well-known/oauth-protected-resource/internal/user-data-export'
    );
  });

  it('streams the canonical transcript for a valid scoped service token and caller', async () => {
    mocks.state.rows = [{ session_id: SESSION_ID }];
    mocks.state.stream = new Response('synthetic transcript canary').body;

    const response = await request({ authorization: `Bearer ${await token()}` });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.text()).resolves.toBe('synthetic transcript canary');
    expect(mocks.state.doIdentity).toEqual({ kiloUserId: USER_ID, sessionId: SESSION_ID });
    const query = compiledWhere();
    expect(query.sql).toContain('kilo_user_id');
    expect(query.sql).toContain('session_id');
    expect(query.sql).not.toContain('organization_id');
    expect(query.params).toEqual(expect.arrayContaining([USER_ID, SESSION_ID]));
  });

  it('verifies the live organization tenant before reading the Durable Object', async () => {
    mocks.state.rows = [{ session_id: SESSION_ID }];
    mocks.state.stream = new Response('synthetic organization transcript').body;

    const response = await request({
      authorization: `Bearer ${await token()}`,
      headers: { 'x-kilo-organization-id': ORGANIZATION_ID },
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('synthetic organization transcript');
    const query = compiledWhere();
    expect(query.sql).toContain('kilo_user_id');
    expect(query.sql).toContain('organization_id');
    expect(query.params).toEqual(expect.arrayContaining([USER_ID, SESSION_ID, ORGANIZATION_ID]));
  });

  it('ignores identifier query parameters and reads only headers', async () => {
    mocks.state.rows = [{ session_id: SESSION_ID }];
    mocks.state.stream = new Response('synthetic transcript').body;
    const response = await request({
      authorization: `Bearer ${await token()}`,
      query: `?kiloUserId=synthetic-query-owner&organizationId=${ORGANIZATION_ID}`,
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('synthetic transcript');
    const query = compiledWhere();
    expect(query.sql).not.toContain('organization_id');
    expect(query.params).toEqual(expect.arrayContaining([USER_ID, SESSION_ID]));
    expect(query.params).not.toContain('synthetic-query-owner');
    expect(query.params).not.toContain(ORGANIZATION_ID);
  });

  it.each([
    ['present empty', ''],
    ['malformed', 'synthetic-org'],
  ] as const)(
    'rejects a %s organization header instead of dropping the tenant filter',
    async (_label, organizationHeader) => {
      const response = await request({
        authorization: await authorizationHeader(),
        headers: { 'x-kilo-organization-id': organizationHeader },
      });

      expect(response.status).toBe(400);
      expect(mocks.select).not.toHaveBeenCalled();
    }
  );

  it('rejects a missing user header', async () => {
    const response = await app.request(
      USER_DATA_EXPORT_SESSION_EXPORT_PATH.replace(':sessionId', SESSION_ID),
      {
        method: 'GET',
        headers: { authorization: await authorizationHeader() },
      },
      env,
      { props: { caller: 'user-data-export' }, waitUntil: () => undefined } as never
    );

    expect(response.status).toBe(400);
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it.each([
    ['tokenless', undefined, 'user-data-export'],
    ['wrong caller', 'token', 'web'],
  ] as const)('rejects %s requests', async (_label, auth, caller) => {
    const authorization = auth === 'token' ? `Bearer ${await token()}` : undefined;
    const response = await request({ authorization, caller });
    expect(response.status).toBe(401);
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('rejects a wrong scope, wrong workload, and a missing binding caller', async () => {
    expect(
      (await request({ authorization: `Bearer ${await token({ scope: 'session-ingest:other' })}` }))
        .status
    ).toBe(403);
    expect((await request({ authorization: `Bearer ${await token({}, 'web')}` })).status).toBe(403);
    expect((await request({ authorization: `Bearer ${await token()}`, caller: null })).status).toBe(
      401
    );
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('rejects the old x-kilo-service-authorization fallback header', async () => {
    const response = await app.request(
      USER_DATA_EXPORT_SESSION_EXPORT_PATH.replace(':sessionId', SESSION_ID),
      {
        method: 'GET',
        headers: {
          'x-kilo-user-id': USER_ID,
          'x-kilo-service-authorization': `Bearer ${await token()}`,
        },
      },
      env,
      { props: { caller: 'user-data-export' }, waitUntil: () => undefined } as never
    );
    expect(response.status).toBe(401);
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('returns 404 without touching storage when the live owner or tenant does not match', async () => {
    const response = await request({ authorization: `Bearer ${await token()}` });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'session_not_found' });
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('returns 404 when the Durable Object has no stream', async () => {
    mocks.state.rows = [{ session_id: SESSION_ID }];
    mocks.state.stream = null;
    const response = await request({ authorization: `Bearer ${await token()}` });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'session_not_found' });
  });

  it('reports an unavailable session with fixed errors only', async () => {
    mocks.state.rows = [{ session_id: SESSION_ID }];
    mocks.state.dbError = new Error(`database error ${USER_ID} ${SESSION_ID}`);
    const unavailable = await request({ authorization: `Bearer ${await token()}` });
    expect(unavailable.status).toBe(503);
    const body = await unavailable.text();
    expect(body).not.toContain(USER_ID);
    expect(body).not.toContain(SESSION_ID);
  });
});
