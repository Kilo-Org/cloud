import { testSts } from './sts-test-fixture';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { ACTIVE_SESSIONS_REFUSAL_ID_HEADER } from '@kilocode/session-ingest-contracts';
import { clearSecretCacheForTest, signModernKiloToken } from '@kilocode/worker-utils';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees, kilocode_users } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { app } from './app';
import { getUserConnectionDO, type UserConnectionDO } from './dos/UserConnectionDO';
import { getSessionAccessCacheDO, type SessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./dos/SessionIngestDO', () => ({ getSessionIngestDO: vi.fn() }));
vi.mock('./dos/SessionAccessCacheDO', () => ({ getSessionAccessCacheDO: vi.fn() }));
vi.mock('./dos/UserConnectionDO', () => ({ getUserConnectionDO: vi.fn() }));

const USER_ID = 'usr_fixture';
const SESSION_ID = 'ses_12345678901234567890123456';
const ACTIVE_SCOPE = 'session-ingest:active-sessions.read';
const RENAME_SCOPE = 'session-ingest:session-rename.notify';
const WORKSPACE_SCOPE = 'session-ingest:workspace-updates.notify';
const INVALIDATE_SCOPE = 'session-ingest:session-access.invalidate';
const ACTIVE_PATH = '/api/sessions/active';
const RENAME_PATH = `/api/session/${SESSION_ID}/rename-notify`;
const WORKSPACE_PATH = '/api/workspaces/notify';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const WORKSPACE_BODY = JSON.stringify({ organizationId: null, worktreeIds: [WORKTREE_ID] });
const METADATA_PATH = '/.well-known/oauth-protected-resource/api';
const ISSUER = STS_ISSUERS.production;
const ORIGIN = 'https://ingest.kilosessions.ai';
const fixtureKey = 'fixture-user-assertion-hmac-key';
const activeSession = { id: SESSION_ID, title: 'Heartbeat title' };
const overlay = { session_id: SESSION_ID, title: 'Persisted title' };
const getActiveSessions = vi.fn(async () => [{ ...activeSession }]);
const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
const notifyOrganizationSessionRenamed = vi.fn(async () => ({ delivered: true }));
const notifyWorkspaceUpdates = vi.fn(async () => ({ delivered: 1 }));
const sessionAccess = vi.fn();
const invalidateOrganization = vi.fn();
const secretRead = vi.fn(async () => fixtureKey);

let signer: TestSigner;
let utsFixture: UtsFixture;
let utsRenameBearer: string;
let userBearer: string;
let accountBlocked: boolean;
let authorizedSessions: object[];
const jwksFetch = vi.fn(async (input: RequestInfo | URL) => {
  // `RequestInfo` is a URL string, a `URL`, or a `Request`: `String()` would
  // stringify the last one as `[object Request]`, not its URL.
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  expect(url).toBe(`${ISSUER}/.well-known/jwks.json`);
  return Response.json(signer.jwks);
});

beforeAll(async () => {
  signer = await testSigner();
  const { token } = await signModernKiloToken({
    userId: USER_ID,
    secret: fixtureKey,
    expiresInSeconds: 3600,
    audience: 'session-ingest',
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  });
  userBearer = `Bearer ${token}`;
  utsFixture = await createUtsFixture('development');
  utsRenameBearer = `Bearer ${await utsFixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.rename-notify',
    client_id: 'kilo-web',
    sub: USER_ID,
  })}`;
});

const dialect = new PgDialect();

function sessionPredicate(predicate: SQL): string {
  const { sql, params } = dialect.sqlToQuery(predicate);
  expect(sql).toContain('"cli_sessions_v2"."kilo_user_id"');
  expect(sql).toContain('"cli_sessions_v2"."session_id"');
  expect(params).toEqual([USER_ID, SESSION_ID]);
  return sql;
}

beforeEach(() => {
  clearSecretCacheForTest();
  vi.clearAllMocks();
  vi.stubGlobal('fetch', jwksFetch);
  accountBlocked = false;
  authorizedSessions = [];
  vi.mocked(getWorkerDb).mockReturnValue({
    select: (columns: object) => ({
      from: (table: unknown) => {
        if (table === kilocode_users) {
          return {
            where: () => ({
              limit: async () => [{ api_token_pepper: null, blocked_at: accountBlocked }],
            }),
          };
        }
        if (table === cloud_agent_worktrees) {
          const rows = [{ worktreeId: WORKTREE_ID }];
          const query = {
            leftJoin: () => query,
            // The manifest-first access read chains `.limit(1)`; other reads await the rows.
            where: () => ({
              limit: async () => rows,
              then: (resolve: (value: unknown) => unknown) => resolve(rows),
            }),
          };
          return query;
        }
        expect(table).toBe(cli_sessions_v2);
        if ('organizationId' in columns && !('kiloSessionId' in columns)) {
          // The rename cutover's primary tenant read.
          return { where: () => ({ limit: async () => authorizedSessions }) };
        }
        if ('title' in columns) {
          return {
            where: async (predicate: SQL) => {
              sessionPredicate(predicate);
              return [overlay];
            },
          };
        }
        const query = {
          leftJoin: () => query,
          where: (predicate: SQL) => {
            // The expected-tenant access query varies with the tenant being authorized.
            const { sql } = dialect.sqlToQuery(predicate);
            expect(sql).toContain('"cli_sessions_v2"');
            return { limit: async () => authorizedSessions };
          },
        };
        return query;
      },
    }),
  } as unknown as WorkerDb);
  vi.mocked(getUserConnectionDO).mockReturnValue({
    getActiveSessions,
    notifyPersonalSessionRenamed,
    notifyOrganizationSessionRenamed,
    notifyWorkspaceUpdates,
  } as unknown as DurableObjectStub<UserConnectionDO>);
  vi.mocked(getSessionAccessCacheDO).mockReturnValue({
    getAccess: sessionAccess,
    putValidated: vi.fn(async () => undefined),
    invalidateOrganization,
  } as unknown as DurableObjectStub<SessionAccessCacheDO>);
  sessionAccess.mockResolvedValue(null);
});

afterEach(() => vi.unstubAllGlobals());

async function serviceBearer(scope: string, workload = 'web'): Promise<string> {
  return `Bearer ${await signToken(
    signer,
    serviceClaims({
      issuer: ISSUER,
      workload,
      audience: 'session-ingest',
      scope,
    })
  )}`;
}

function env(mode?: string, extra: object = {}) {
  return {
    SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: mode,
    STS_ENVIRONMENT: 'production',
    HYPERDRIVE: { connectionString: 'postgres://fixture.invalid' },
    STS: testSts({ NEXTAUTH_SECRET: secretRead }),
    ...extra,
  };
}

function request(
  path: string,
  options: {
    mode?: string;
    bearer?: string;
    service?: string;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    env?: object;
  } = {}
) {
  const headers = new Headers(options.headers);
  if (options.bearer !== undefined) headers.set('Authorization', options.bearer);
  if (options.service !== undefined)
    headers.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, options.service);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return app.request(
    `${ORIGIN}${path}`,
    {
      method: options.method,
      body: options.body,
      headers,
    },
    env(options.mode, options.env)
  );
}

const routes = [
  {
    path: ACTIVE_PATH,
    method: 'GET',
    body: undefined,
    scope: ACTIVE_SCOPE,
    otherScope: RENAME_SCOPE,
  },
  {
    path: RENAME_PATH,
    method: 'POST',
    body: JSON.stringify({ title: 'Fixture title' }),
    scope: RENAME_SCOPE,
    otherScope: ACTIVE_SCOPE,
  },
  {
    path: WORKSPACE_PATH,
    method: 'POST',
    body: WORKSPACE_BODY,
    scope: WORKSPACE_SCOPE,
    otherScope: RENAME_SCOPE,
  },
] as const;

it('correlates service refusals to their deciding reason without exposing it in the response', async () => {
  const warn = vi.spyOn(console, 'warn');
  const error = vi.spyOn(console, 'error');
  try {
    const valid = await serviceBearer(ACTIVE_SCOPE);
    const cases = [
      { mode: 'sts-only', service: 'Bearer malformed', status: 401, reason: 'malformed_token' },
      { mode: 'disabled', service: valid, status: 401, reason: 'receiver_disabled' },
      {
        mode: 'legacy-only',
        service: valid,
        env: { STS_ENVIRONMENT: 'development' },
        status: 401,
        reason: 'service_credential_not_supported',
      },
      {
        mode: 'sts-only',
        service: await serviceBearer(RENAME_SCOPE),
        status: 403,
        reason: 'scope_mismatch',
      },
      {
        mode: 'sts-only',
        service: await serviceBearer(ACTIVE_SCOPE, 'cloud-agent-next'),
        status: 403,
        reason: 'workload_not_allowed',
      },
      {
        mode: 'legacy-and-sts',
        service: valid,
        headers: { 'x-internal-secret': 'fixture-secret' },
        status: 400,
        reason: 'mixed_credentials',
      },
      { mode: 'unsupported-mode', service: valid, status: 500, reason: 'accept_mode' },
      {
        mode: 'sts-only',
        service: valid,
        env: { STS_ENVIRONMENT: undefined },
        status: 500,
        reason: 'sts_environment',
      },
      {
        mode: 'sts-only',
        service: valid,
        env: { STS_ENVIRONMENT: 'development', STS_ISSUER: 'https://sts.example.test' },
        status: 500,
        reason: 'sts_issuer',
      },
    ];
    const refusalIds = new Set<string>();
    for (const { status, reason, ...options } of cases) {
      const response = await request(ACTIVE_PATH, {
        ...options,
        bearer: userBearer,
        headers: { ...options.headers, [ACTIVE_SESSIONS_REFUSAL_ID_HEADER]: 'caller-supplied' },
      });
      expect(response.status).toBe(status);
      const refusalId = response.headers.get(ACTIVE_SESSIONS_REFUSAL_ID_HEADER);
      expect(refusalId).toMatch(/^[0-9a-f-]{36}$/);
      if (!refusalId) throw new Error('Missing refusal ID');
      refusalIds.add(refusalId);
      expect(await response.text()).not.toContain(reason);
      expect(JSON.stringify([...response.headers])).not.toContain(reason);
      const records = [...warn.mock.calls, ...error.mock.calls].filter(
        ([line]) => typeof line === 'string' && line.includes(refusalId)
      );
      expect(records).toEqual([
        [
          JSON.stringify({
            event: 'session_ingest_active_sessions_auth_refusal',
            reason,
            status,
            refusalId,
          }),
        ],
      ]);
    }
    expect(refusalIds.size).toBe(cases.length);
    expect(getActiveSessions).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

it.each([
  ['missing_token', 'none'],
  ['token_verification_failed', 'malformed'],
  ['account_blocked', 'blocked'],
] as const)('reports one safe active read refusal for %s', async (reason, bearer) => {
  const warn = vi.spyOn(console, 'warn');
  try {
    accountBlocked = bearer === 'blocked';
    const response = await request(ACTIVE_PATH, {
      mode: 'sts-only',
      bearer:
        bearer === 'none' ? undefined : bearer === 'malformed' ? 'Bearer malformed' : userBearer,
      service: await serviceBearer(ACTIVE_SCOPE),
      headers: { [ACTIVE_SESSIONS_REFUSAL_ID_HEADER]: 'caller-supplied' },
    });
    expect(response.status).toBe(401);
    expect(getActiveSessions).not.toHaveBeenCalled();
    const refusalId = response.headers.get(ACTIVE_SESSIONS_REFUSAL_ID_HEADER);
    expect(refusalId).toMatch(/^[0-9a-f-]{36}$/);
    const records = warn.mock.calls.filter(
      ([line]) =>
        typeof line === 'string' && line.includes('session_ingest_active_sessions_auth_refusal')
    );
    expect(records).toEqual([
      [
        JSON.stringify({
          event: 'session_ingest_active_sessions_auth_refusal',
          reason,
          status: 401,
          refusalId,
        }),
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
});

describe.each(routes)('$method $path', route => {
  it.each(['legacy-and-sts', 'sts-only'])(
    'requires the right Web scope in %s without falling back to a valid user assertion',
    async mode => {
      for (const [service, status] of [
        [await serviceBearer(INVALIDATE_SCOPE), 403],
        [await serviceBearer(route.otherScope), 403],
        [await serviceBearer(route.scope, 'cloud-agent-next'), 403],
        ['Bearer malformed', 401],
        ['', 401],
      ] as const) {
        expect(
          (
            await request(route.path, {
              ...route,
              mode,
              bearer: userBearer,
              service,
            })
          ).status
        ).toBe(status);
      }
      expect(secretRead).not.toHaveBeenCalled();
      expect(getUserConnectionDO).not.toHaveBeenCalled();
    }
  );

  it('requires the same admitted user when STS succeeds', async () => {
    const service = await serviceBearer(route.scope);
    expect((await request(route.path, { ...route, mode: 'sts-only', service })).status).toBe(401);
    accountBlocked = true;
    expect(
      (await request(route.path, { ...route, mode: 'sts-only', service, bearer: userBearer }))
        .status
    ).toBe(401);
    expect(getUserConnectionDO).not.toHaveBeenCalled();
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it('refuses the shared secret alone in a strict receiver', async () => {
    // The strict cutover's behavior change: `sts-only` never falls through to the legacy check.
    const response = await request(route.path, {
      ...route,
      mode: 'sts-only',
      bearer: userBearer,
      headers: { 'x-internal-secret': 'fixture-secret' },
    });
    expect(response.status).toBe(401);
    expect(getActiveSessions).not.toHaveBeenCalled();
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  });

  it('keeps sender and receiver switches independent', async () => {
    const service = await serviceBearer(route.scope);
    expect(
      (
        await request(route.path, {
          ...route,
          bearer: userBearer,
          service,
          env: { STS_ENVIRONMENT: 'development' },
        })
      ).status
    ).toBe(401);
    expect(
      (await request(route.path, { ...route, mode: 'sts-only', bearer: userBearer })).status
    ).toBe(401);
    expect(
      (await request(route.path, { ...route, mode: 'disabled', bearer: userBearer, service }))
        .status
    ).toBe(401);
    expect(
      (await request(route.path, { ...route, mode: 'invalid', bearer: userBearer, service })).status
    ).toBe(500);
    expect(jwksFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  });
});

it('returns the same user-keyed active list and title overlay in every credential arm', async () => {
  const service = await serviceBearer(ACTIVE_SCOPE);
  for (const options of [
    { env: { STS_ENVIRONMENT: 'development' } },
    { mode: 'legacy-and-sts', env: { STS_ENVIRONMENT: 'development' } },
    { mode: 'legacy-and-sts', service },
    { mode: 'sts-only', service },
  ]) {
    const response = await request(`${ACTIVE_PATH}?userId=usr_untrusted`, {
      ...options,
      bearer: userBearer,
      headers: { 'X-Kilo-User-Id': 'usr_untrusted' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessions: [{ ...activeSession, title: overlay.title }],
    });
  }
  expect(getUserConnectionDO).toHaveBeenCalledTimes(4);
  expect(getUserConnectionDO).toHaveBeenLastCalledWith(expect.anything(), { kiloUserId: USER_ID });
});

it.each([
  ['legacy-only', false],
  ['legacy-and-sts', false],
  ['legacy-and-sts', true],
  ['sts-only', true],
])('admits the workspace batch in %s with workload proof: %s', async (mode, withProof) => {
  const response = await request(WORKSPACE_PATH, {
    method: 'POST',
    body: WORKSPACE_BODY,
    bearer: userBearer,
    mode,
    service: withProof ? await serviceBearer(WORKSPACE_SCOPE) : undefined,
    env: withProof ? undefined : { STS_ENVIRONMENT: 'development' },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ delivered: 1 });
  expect(notifyWorkspaceUpdates.mock.calls).toEqual([[[WORKTREE_ID]]]);
});

it.each(['GET', 'HEAD', 'PUT', 'DELETE'])(
  'does not admit a workspace batch over %s',
  async method => {
    const response = await request(WORKSPACE_PATH, {
      method,
      mode: 'sts-only',
      bearer: userBearer,
      service: await serviceBearer(WORKSPACE_SCOPE),
    });
    expect(response.status).toBe(404);
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  }
);

it('does not route authenticated requests to the former single-workspace endpoint', async () => {
  const response = await request(`/api/workspaces/${WORKTREE_ID}/notify`, {
    method: 'POST',
    body: JSON.stringify({ organizationId: null }),
    bearer: userBearer,
    mode: 'sts-only',
    service: await serviceBearer(WORKSPACE_SCOPE),
  });
  expect(response.status).toBe(404);
  expect(getUserConnectionDO).not.toHaveBeenCalled();
});

it.each([{}, { mode: 'legacy-and-sts' }, { mode: 'sts-only' }])(
  'keeps rename validation and access checks in %j',
  async ({ mode }: { mode?: string }) => {
    const service = mode ? await serviceBearer(RENAME_SCOPE) : undefined;
    const env = mode === undefined ? { STS_ENVIRONMENT: 'development' } : undefined;
    const options = { method: 'POST', mode, service, bearer: userBearer, env };
    expect(
      (await request('/api/session/not-a-session/rename-notify', { ...options, body: '{}' })).status
    ).toBe(400);
    expect(
      (await request(RENAME_PATH, { ...options, body: JSON.stringify({ title: '' }) })).status
    ).toBe(400);
    expect(
      (
        await request(RENAME_PATH, {
          ...options,
          body: JSON.stringify({ title: 'x'.repeat(5_000) }),
        })
      ).status
    ).toBe(413);
    expect(sessionAccess).not.toHaveBeenCalled();

    const validBody = JSON.stringify({
      title: 'Fixture title',
      userId: 'usr_untrusted',
      organizationId: 'org_untrusted',
    });
    expect((await request(RENAME_PATH, { ...options, body: validBody })).status).toBe(404);
    // The scoped STS arm resolves access on the primary; the legacy arm uses the cache DO.
    if (mode === undefined) {
      expect(getSessionAccessCacheDO).toHaveBeenCalledWith(expect.anything(), {
        kiloUserId: USER_ID,
      });
      expect(sessionAccess).toHaveBeenCalledWith(SESSION_ID);
    }
    expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();

    authorizedSessions = [
      { kiloSessionId: SESSION_ID, organizationId: null, cloudAgentSessionScopeId: null },
    ];
    const response = await request(RENAME_PATH, { ...options, body: validBody });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: true });
    expect(getUserConnectionDO).toHaveBeenCalledWith(expect.anything(), { kiloUserId: USER_ID });
    expect(notifyPersonalSessionRenamed).toHaveBeenCalledExactlyOnceWith(
      USER_ID,
      SESSION_ID,
      'Fixture title'
    );
  }
);

function scopedUtsEnv(overrides: Record<string, unknown> = {}) {
  return {
    UTS_FEED: utsFixture.feed,
    WORKER_ENV: 'development',
    ...overrides,
  };
}

it('requires the exact STS workload proof beside the scoped user bearer', async () => {
  const selected = {
    method: 'POST',
    mode: 'legacy-and-sts',
    bearer: utsRenameBearer,
    env: scopedUtsEnv(),
    body: JSON.stringify({ title: 'Fixture title', organization_id: null }),
  };
  const service = await serviceBearer(RENAME_SCOPE);

  const accepted = await request(RENAME_PATH, { ...selected, service });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ delivered: true });
  expect(notifyPersonalSessionRenamed).toHaveBeenCalledExactlyOnceWith(
    USER_ID,
    SESSION_ID,
    'Fixture title'
  );

  // No secondary proof at all: the STS workload proof stays required.
  expect((await request(RENAME_PATH, selected)).status).toBe(401);
  // The shared secret never substitutes for the STS proof on the selected arm.
  expect(
    (
      await request(RENAME_PATH, {
        ...selected,
        headers: { 'x-internal-secret': 'fixture-secret' },
      })
    ).status
  ).toBe(401);
  // Another route's STS scope is not the rename proof.
  expect(
    (await request(RENAME_PATH, { ...selected, service: await serviceBearer(ACTIVE_SCOPE) })).status
  ).toBe(403);
  // A non-web workload token is not the rename proof either.
  expect(
    (
      await request(RENAME_PATH, {
        ...selected,
        service: await serviceBearer(RENAME_SCOPE, 'cloud-agent-next'),
      })
    ).status
  ).toBe(403);
  expect(notifyPersonalSessionRenamed).toHaveBeenCalledTimes(1);
});

it('requires STS in production even when the selector is unset', async () => {
  const service = await serviceBearer(ACTIVE_SCOPE);
  // No selector: production pins the receiver to STS, so the user bearer alone is refused, and
  // the admitted request never falls back to the shared internal secret.
  expect((await request(ACTIVE_PATH, { bearer: userBearer })).status).toBe(401);
  expect((await request(ACTIVE_PATH, { bearer: userBearer, service })).status).toBe(200);
});

it('honors the configured STS admission policy instead of substituting sts-only', async () => {
  const service = await serviceBearer(RENAME_SCOPE);
  const body = JSON.stringify({ title: 'Fixture title', organization_id: null });
  const request0 = {
    method: 'POST',
    bearer: utsRenameBearer,
    env: scopedUtsEnv(),
    body,
    service,
  };
  // One decision covers discovery and admission: an opted-in arm that this receiver cannot
  // serve (disabled, invalid, or no STS) refuses before the route.
  const nonProduction = scopedUtsEnv({ STS_ENVIRONMENT: 'development' });
  expect(
    (await request(RENAME_PATH, { ...request0, env: nonProduction, mode: 'disabled' })).status
  ).toBe(401);
  expect(
    (await request(RENAME_PATH, { ...request0, env: nonProduction, mode: 'unsupported-mode' }))
      .status
  ).toBe(500);
  expect(
    (await request(RENAME_PATH, { ...request0, env: nonProduction, mode: 'legacy-only' })).status
  ).toBe(401);
  expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
  // Both STS-capable receivers serve the scoped arm through the same workload proof.
  for (const mode of ['legacy-and-sts', 'sts-only']) {
    const accepted = await request(RENAME_PATH, { ...request0, mode });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ delivered: true });
  }
  expect(notifyPersonalSessionRenamed).toHaveBeenCalledTimes(2);
});

it('keeps grandfathered legacy renames on their own path in a mixed receiver', async () => {
  const service = await serviceBearer(RENAME_SCOPE);
  const body = JSON.stringify({ title: 'Fixture title', organization_id: null });
  const legacy = {
    method: 'POST',
    mode: 'legacy-and-sts',
    bearer: userBearer,
    env: scopedUtsEnv(),
    body,
    service,
  };
  // A server-minted internal assertion keeps the grandfathered personal path, under the
  // committed-title/owner check the Durable Object applies.
  authorizedSessions = [
    { kiloSessionId: SESSION_ID, organizationId: null, cloudAgentSessionScopeId: null },
  ];
  expect((await request(RENAME_PATH, legacy)).status).toBe(200);
  expect(notifyPersonalSessionRenamed).toHaveBeenCalledExactlyOnceWith(
    USER_ID,
    SESSION_ID,
    'Fixture title'
  );

  // An organization session keeps the legacy workload path, held by the tenant lock; a mixed
  // receiver never forces that legacy sender to present the STS proof.
  authorizedSessions = [
    { kiloSessionId: SESSION_ID, organizationId: 'org_fixture', cloudAgentSessionScopeId: null },
  ];
  expect(
    (
      await request(RENAME_PATH, {
        ...legacy,
        body: JSON.stringify({ title: 'Fixture title', organization_id: 'org_fixture' }),
        service: undefined,
        env: scopedUtsEnv({ STS_ENVIRONMENT: 'development' }),
        headers: { 'x-internal-secret': 'fixture-secret' },
      })
    ).status
  ).toBe(200);
  expect(notifyOrganizationSessionRenamed).toHaveBeenLastCalledWith(
    USER_ID,
    'org_fixture',
    SESSION_ID,
    'Fixture title'
  );
  expect(
    (
      await request(RENAME_PATH, {
        ...legacy,
        body: JSON.stringify({ title: 'Fixture title', organization_id: 'org_fixture' }),
      })
    ).status
  ).toBe(200);
  expect(notifyOrganizationSessionRenamed).toHaveBeenCalledTimes(2);
  expect(notifyPersonalSessionRenamed).toHaveBeenCalledTimes(1);
});

it('grants no access to adjacent routes or to invalidation', async () => {
  const mode = 'legacy-and-sts';
  const service = await serviceBearer(ACTIVE_SCOPE);
  expect(
    (await request(ACTIVE_PATH, { mode, method: 'HEAD', service, bearer: userBearer })).status
  ).toBe(401);
  // A UTS-shaped bearer on a deployment without a UTS binding answers the gate's 500, and the
  // adjacent route still grants no access.
  expect(
    (
      await request('/api/instances/active', {
        mode,
        bearer: service,
        env: { STS_ENVIRONMENT: 'development' },
      })
    ).status
  ).toBe(500);
  expect(
    (
      await request('/internal/session-access/invalidate', {
        mode,
        method: 'POST',
        bearer: service,
        body: '{}',
      })
    ).status
  ).toBe(403);
  expect(getUserConnectionDO).not.toHaveBeenCalled();
  expect(invalidateOrganization).not.toHaveBeenCalled();
});

it('advertises the exact Web service scopes on separate, opt-in metadata', async () => {
  expect((await request(METADATA_PATH, { env: { STS_ENVIRONMENT: 'development' } })).status).toBe(
    404
  );
  expect(
    (
      await request(METADATA_PATH, {
        mode: 'legacy-and-sts',
        env: { STS_ENVIRONMENT: 'development', STS_ISSUER: 'https://sts.example.test' },
      })
    ).status
  ).toBe(404);
  for (const mode of ['legacy-and-sts', 'sts-only']) {
    const response = await request(METADATA_PATH, { mode });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: `${ORIGIN}/api`,
      authorization_servers: [ISSUER],
      scopes_supported: [ACTIVE_SCOPE, RENAME_SCOPE, WORKSPACE_SCOPE],
    });
  }
  // The invalidation route no longer has a credential mode: its document is served whenever
  // STS_ENVIRONMENT is configured, alongside the web routes' own opt-in document.
  const invalidation = await request('/.well-known/oauth-protected-resource', {
    mode: 'legacy-and-sts',
  });
  expect(invalidation.status).toBe(200);
  expect(await invalidation.json()).toEqual({
    resource: 'https://ingest.kilosessions.ai',
    authorization_servers: [ISSUER],
    bearer_methods_supported: ['header'],
    scopes_supported: [INVALIDATE_SCOPE],
  });
  expect(jwksFetch).not.toHaveBeenCalled();
});
