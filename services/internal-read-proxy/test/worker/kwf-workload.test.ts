import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_PATHS as PATHS,
  INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE,
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  type BundleResult,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { verifyQueryWorkloadToken, verifyStsWorkload, type AuthDeps } from '../../src/auth';
import { auditShardStub, readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { fakeAuthDeps } from './fake-auth';

const CONFIG = readConfig(env);
const AXIOM_TOKEN_NAME = 'IRP_AXIOM_QUERY_TOKEN';
const UPSTREAM_AXIOM_TOKEN = ['xaat', 'synthetic-only'].join('-');
const SENTRY_TOKEN_NAME = 'IRP_SENTRY_READ_TOKEN';
const UPSTREAM_SENTRY_TOKEN = ['sntrys', 'synthetic-only'].join('_');
const PYLON_TOKEN_NAME = 'IRP_PYLON_READ_TOKEN';
const UPSTREAM_PYLON_TOKEN = ['pylon', 'synthetic', 'only'].join('-');
const STS_BEARER = 'sts-kwf-scanner-jwt';
const AXIOM_BODY = {
  apl: "['cloudflare-logpush'] | summarize count()",
  startTime: '2026-12-09T00:00:00Z',
  endTime: '2026-12-16T00:00:00Z',
};
const EXPLAIN_BODY = {
  sql: 'SELECT id FROM kilocode_users WHERE id = $1',
  params: ['00000000-0000-0000-0000-000000000000'],
};

type StsOverrides = {
  workload?: string;
  jti?: string;
  expOffsetSeconds?: number;
  credential?: string;
  issuerKind?: string;
};

let currentJti = crypto.randomUUID();

function stsVerifier(overrides: StsOverrides = {}) {
  const verify = vi.fn(async (_input: string, route: { scope: string }) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true as const,
      issuerKind: overrides.issuerKind ?? 'sts',
      credential: overrides.credential ?? 'access_token',
      caller: { kind: 'service' as const, workload: overrides.workload ?? 'kwf-scanner' },
      claims: {
        iss: 'http://localhost:8825',
        aud: 'internal-read-proxy',
        sub: `service:${overrides.workload ?? 'kwf-scanner'}`,
        client_id: overrides.workload ?? 'kwf-scanner',
        jti: overrides.jti ?? currentJti,
        iat: now,
        exp: now + (overrides.expOffsetSeconds ?? 300),
        env: 'development' as const,
        scope: route.scope,
      },
    };
  });
  return {
    verify,
    warm: vi.fn(),
    checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
    checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
    checkUtsPatRecord: vi.fn(async () => ({ ok: true as const })),
  } as unknown as AuthDeps['verifier'];
}

function failingVerifier(status: number) {
  const verify = vi.fn(async () => ({ ok: false as const, status, reason: 'verifier_refusal' }));
  return {
    verify,
    warm: vi.fn(),
    checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
    checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
  } as unknown as AuthDeps['verifier'];
}

async function setup(
  fetchUpstream: typeof fetch,
  verifier: AuthDeps['verifier'],
  options?: { nowMs?: () => number; envOverrides?: Partial<Env> }
) {
  currentJti = crypto.randomUUID();
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: {
      [AXIOM_TOKEN_NAME]: { value: UPSTREAM_AXIOM_TOKEN, version: 1 },
      [SENTRY_TOKEN_NAME]: { value: UPSTREAM_SENTRY_TOKEN, version: 1 },
      [PYLON_TOKEN_NAME]: { value: UPSTREAM_PYLON_TOKEN, version: 1 },
    },
    missing: [],
  };
  const testEnv: Env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    ...options?.envOverrides,
    DB_REPLICA: {
      connectionString: 'postgres://synthetic:synthetic@127.0.0.1:5432/synthetic',
    } as Env['DB_REPLICA'],
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const authDeps = fakeAuthDeps({ verifier });
  const executeExplain = vi.fn(async () => ({
    status: 'ok' as const,
    plan: [{ Plan: { 'Node Type': 'Index Scan' } }],
    durationMs: 3,
  }));
  const executeQuery = vi.fn(async () => ({
    status: 'ok' as const,
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    durationMs: 1,
  }));
  return {
    authDeps,
    executeExplain,
    executeQuery,
    jti: currentJti,
    async post(path: string, body: unknown, bearer: string | null = STS_BEARER) {
      const ctx = createExecutionContext();
      const response = await handleRequest(
        new Request(`https://read-proxy.test${path}`, {
          method: 'POST',
          headers: {
            ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        testEnv,
        ctx,
        {
          authDeps: () => authDeps,
          fetch: fetchUpstream,
          executeExplain,
          executeQuery,
          ...(options?.nowMs === undefined ? {} : { nowMs: options.nowMs }),
        }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return {
        status: response.status,
        headers: response.headers,
        body: JSON.parse(text) as unknown,
      };
    },
  };
}

async function queryAudit(service: 'axiom' | 'db' | 'pylon' | 'sentry', tokenId: string) {
  const events = [];
  const sources = [
    tokenLedgerStub(env, CONFIG, service),
    ...([0, 1, 2, 3] as const).map(shard => auditShardStub(env, CONFIG, shard)),
  ];
  for (const source of sources) {
    const rows = await runInDurableObject(source, (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
    );
    for (const row of rows) {
      const event = AuditEventSchema.parse(JSON.parse(row.event));
      if (event.data.attributes.tokenId === tokenId && event.type.includes('.query.')) {
        events.push(event);
      }
    }
  }
  events.sort((a, b) => a.time.localeCompare(b.time));
  return events;
}

describe('kwf-scanner STS workload authentication', () => {
  it('admits kwf-scanner on /v1/axiom/apl with workload scope and durable audit events', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['cloudflare-logpush'],
        status: { rowsMatched: 10, isPartial: false },
        tables: [{ fields: [{ name: 'count_', type: 'integer' }], columns: [[10]] }],
      })
    );
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const res = await proxy.post(PATHS.axiomApl, AXIOM_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', rowCount: 1, rows: [[10]] });
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_AXIOM_READ.scope },
      expect.anything()
    );
    expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
    const events = await queryAudit('axiom', proxy.jti);
    expect(events.map(e => e.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(event.data.actor).toEqual({ kind: 'workload', id: 'kwf-scanner' });
    }
  });

  it('admits kwf-scanner on /v1/db/explain with workload scope and durable audit events', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const res = await proxy.post(PATHS.dbExplain, EXPLAIN_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(proxy.executeExplain).toHaveBeenCalledTimes(1);
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope },
      expect.anything()
    );
    const events = await queryAudit('db', proxy.jti);
    expect(events.map(e => e.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
  });

  it('admits kwf-scanner on /v1/sentry/issues/list with workload scope, sort param, and durable audit events', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json([
        {
          id: '32',
          shortId: 'KILOCODE-WEB-1',
          title: 'render failed',
          project: { id: '5', slug: 'kilocode-web', name: 'Kilocode Web' },
        },
      ])
    );
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const res = await proxy.post(PATHS.sentryIssuesList, {
      project: 'kilocode-web',
      query: 'is:unresolved environment:production',
      sort: 'freq',
      statsPeriod: '14d',
      limit: 25,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', rowCount: 1 });
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const upstreamInput = fetchUpstream.mock.calls[0]?.[0];
    const upstreamUrl = new URL(
      upstreamInput instanceof URL
        ? upstreamInput.href
        : typeof upstreamInput === 'string'
          ? upstreamInput
          : (upstreamInput?.url ?? '')
    );
    expect(upstreamUrl.searchParams.get('project')).toBe('kilocode-web');
    expect(upstreamUrl.searchParams.get('sort')).toBe('freq');
    expect(upstreamUrl.searchParams.get('statsPeriod')).toBe('14d');
    expect(upstreamUrl.searchParams.get('limit')).toBe('25');
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_SENTRY_READ.scope },
      expect.anything()
    );
    const events = await queryAudit('sentry', proxy.jti);
    expect(events.map(e => e.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(event.data.actor).toEqual({ kind: 'workload', id: 'kwf-scanner' });
      expect(event.data.attributes.requestPreview).toBe(
        'issues.list project=kilocode-web sort=freq query=?'
      );
      expect(event.data.attributes.requestSha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('admits kwf-scanner on /v1/pylon/issues/search with the pylon.read scope and durable audit events', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [], pagination: { cursor: null, has_next_page: false } })
    );
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const res = await proxy.post(PATHS.pylonIssuesSearch, {
      startTime: '2026-11-17T20:00:00.000Z',
      endTime: '2026-12-17T20:00:00.000Z',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', nextCursor: null, issues: [] });
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_PYLON_READ.scope },
      expect.anything()
    );
    expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
    const events = await queryAudit('pylon', proxy.jti);
    expect(events.map(e => e.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(event.data.actor).toEqual({ kind: 'workload', id: 'kwf-scanner' });
      expect(event.data.attributes.requestPreview).toBe(
        'issues.search timeField=updated_at limit=100'
      );
    }
  });

  it('refuses non-admitted routes (/v1/db/query, /v1/r2/*, /v1/analytics-engine/sql) before verifier', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    for (const [path, body] of [
      [PATHS.dbQuery, { sql: 'SELECT 1' }],
      [PATHS.r2List, { bucket: 'cloud-agent-runtime' }],
      [PATHS.analyticsEngineSql, { sql: 'SELECT 1' }],
    ] as const) {
      const res = await proxy.post(path, body);
      expect(res.status, path).toBe(401);
      expect(res.body, path).toEqual({ status: 'unauthorized' });
    }
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(proxy.executeQuery).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('refuses other workloads (kwf-fixer, web), wrong credential, wrong issuer, and non-UUID jti', async () => {
    for (const overrides of [
      { workload: 'kwf-fixer' },
      { workload: 'web' },
      { credential: 'pat' },
      { issuerKind: 'uts' },
      { jti: 'not-a-uuid' },
    ]) {
      const fetchUpstream = vi.fn<typeof fetch>();
      const proxy = await setup(fetchUpstream, stsVerifier(overrides));
      const res = await proxy.post(PATHS.axiomApl, AXIOM_BODY);
      expect(res.status, JSON.stringify(overrides)).toBe(401);
      expect(res.body, JSON.stringify(overrides)).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it('maps verifier 503 to 503 unavailable with Retry-After', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const proxy = await setup(fetchUpstream, failingVerifier(503));
    const res = await proxy.post(PATHS.axiomApl, AXIOM_BODY);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('15');
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('records query.denied through AuditDO when the ledger refuses the audit', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const proxy = await setup(fetchUpstream, stsVerifier({ expOffsetSeconds: -10 }), {
      envOverrides: {
        TOKEN_LEDGER_DO: {
          ...env.TOKEN_LEDGER_DO,
          idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
          get: (id: DurableObjectId) => {
            const real = env.TOKEN_LEDGER_DO.get(id);
            return new Proxy(real, {
              get(target, prop, receiver) {
                if (prop === 'recordQueryAudit') {
                  return async () => ({ ok: false as const, reason: 'do_rpc_auth_refused' });
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          },
        } as typeof env.TOKEN_LEDGER_DO,
      },
    });
    const res = await proxy.post(PATHS.axiomApl, AXIOM_BODY);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'unauthorized' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    const events = await queryAudit('axiom', proxy.jti);
    expect(events.map(e => e.type)).toEqual(['ai.kilo.internal_read_proxy.query.denied']);
  });

  it('rejects an expired STS workload token and audits query.denied', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const proxy = await setup(fetchUpstream, stsVerifier({ expOffsetSeconds: -10 }));
    const res = await proxy.post(PATHS.axiomApl, AXIOM_BODY);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'unauthorized' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    const events = await queryAudit('axiom', proxy.jti);
    expect(events.map(e => e.type)).toEqual(['ai.kilo.internal_read_proxy.query.denied']);
  });

  it('fences backend execution when the STS workload JWT expires before dispatch', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    // First nowMs call is used for ledger admission (before exp); second call is post-admission
    // dispatch check (after exp), simulating a JWT expiring in flight during the admission RPC.
    const nowSec = Math.floor(Date.now() / 1000);
    let clockCalls = 0;
    const nowMs = () => {
      clockCalls += 1;
      return clockCalls === 1 ? (nowSec + 10) * 1000 : (nowSec + 400) * 1000;
    };
    const proxy = await setup(fetchUpstream, stsVerifier({ expOffsetSeconds: 300 }), { nowMs });
    const res = await proxy.post(PATHS.axiomApl, AXIOM_BODY);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'unauthorized' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    const events = await queryAudit('axiom', proxy.jti);
    expect(events.map(e => e.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.denied',
    ]);
  });

  it('enforces the per-workload per-minute rate limit on the service ledger', async () => {
    const baseNow = Date.now() + 120_000;
    const fetchUpstream = vi.fn<typeof fetch>();
    const proxy = await setup(fetchUpstream, stsVerifier(), { nowMs: () => baseNow });
    for (let i = 0; i < INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE; i += 1) {
      const ok = await proxy.post(PATHS.dbExplain, EXPLAIN_BODY);
      expect(ok.status, `call ${i}`).toBe(200);
    }
    const limited = await proxy.post(PATHS.dbExplain, EXPLAIN_BODY);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ status: 'rate_limited' });
  });
});

describe('shared STS workload verification', () => {
  const waitUntil = () => {};
  const scope = 'synthetic:read';
  const workload = 'synthetic-service';
  const queryTarget = { scope, workloads: [workload] };
  const request = (headers?: HeadersInit) =>
    new Request('https://example.test/resource', { headers });
  const authorized = () => request({ authorization: 'Bearer synthetic-token' });

  it('rejects a missing authorization header without calling the verifier', async () => {
    const verifier = stsVerifier({ workload });
    await expect(
      verifyStsWorkload(request(), scope, workload, verifier, waitUntil)
    ).resolves.toEqual({ ok: false, kind: 'identity_rejected' });
    await expect(
      verifyQueryWorkloadToken(request(), queryTarget, verifier, waitUntil)
    ).resolves.toEqual({ ok: false, kind: 'unauthorized' });
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('maps a verifier outage to unavailable', async () => {
    const verifier = failingVerifier(503);
    await expect(
      verifyStsWorkload(authorized(), scope, workload, verifier, waitUntil)
    ).resolves.toEqual({ ok: false, kind: 'unavailable', retryAfterSeconds: 15 });
    await expect(
      verifyQueryWorkloadToken(authorized(), queryTarget, verifier, waitUntil)
    ).resolves.toEqual({ ok: false, kind: 'unavailable', retryAfterSeconds: 15 });
    expect(verifier.verify).toHaveBeenCalledTimes(2);
  });

  it('rejects a mismatched credential, issuer, or workload in both paths', async () => {
    for (const overrides of [
      { workload, credential: 'pat' },
      { workload, issuerKind: 'uts' },
      { workload: 'other-service' },
    ]) {
      await expect(
        verifyStsWorkload(authorized(), scope, workload, stsVerifier(overrides), waitUntil)
      ).resolves.toEqual({ ok: false, kind: 'identity_rejected' });
      await expect(
        verifyQueryWorkloadToken(authorized(), queryTarget, stsVerifier(overrides), waitUntil)
      ).resolves.toEqual({ ok: false, kind: 'unauthorized' });
    }
  });

  it('returns the matched workload, token id, and expiry for a query token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const result = await verifyQueryWorkloadToken(
      authorized(),
      queryTarget,
      stsVerifier({ workload }),
      waitUntil
    );
    expect(result).toEqual({
      ok: true,
      workload,
      jti: currentJti,
      expiresAtMs: expect.any(Number),
    });
    if (result.ok) {
      expect(result.expiresAtMs).toBeGreaterThanOrEqual((now + 299) * 1000);
      expect(result.expiresAtMs).toBeLessThanOrEqual((now + 301) * 1000);
    }
  });
});
