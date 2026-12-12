import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_PATHS as PATHS,
  isInternalReadProxyAuditEvent,
  type BundleResult,
  type InternalReadProxySentryResult,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { auditShardStub, readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { fakeAuthDeps } from './fake-auth';

const CONFIG = readConfig(env);
const TOKEN_NAME = 'IRP_SENTRY_READ_TOKEN';
const UPSTREAM_TOKEN = ['sntrys', 'synthetic-only'].join('_');
const STS_BEARER = 'sts-workload-jwt-token';

type StsOverrides = {
  workload?: string;
  jti?: string;
  expOffsetSeconds?: number;
  credential?: string;
  issuerKind?: string;
};

function stsVerifier(overrides: StsOverrides = {}) {
  const verify = vi.fn(async (_input: string, route: { scope: string }) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true as const,
      issuerKind: overrides.issuerKind ?? 'sts',
      credential: overrides.credential ?? 'access_token',
      caller: { kind: 'service' as const, workload: overrides.workload ?? 'kwf-janitor-sentry' },
      claims: {
        iss: 'http://localhost:8825',
        aud: 'internal-read-proxy',
        sub: 'service:kwf-janitor-sentry',
        client_id: 'kwf-janitor-sentry',
        jti: overrides.jti ?? JTI,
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

let JTI = crypto.randomUUID();

async function setup(fetchUpstream: typeof fetch, verifier: AuthDeps['verifier']) {
  JTI = crypto.randomUUID();
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: { [TOKEN_NAME]: { value: UPSTREAM_TOKEN, version: 1 } },
    missing: [],
  };
  const testEnv: Env = {
    ...env,
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const authDeps = fakeAuthDeps({ verifier });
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
    executeQuery,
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
        { authDeps: () => authDeps, fetch: fetchUpstream, executeQuery }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return {
        status: response.status,
        headers: response.headers,
        text,
        body: JSON.parse(text) as unknown,
      };
    },
  };
}

async function queryAudit(tokenId: string) {
  const events = [];
  const sources = [
    tokenLedgerStub(env, CONFIG, 'sentry'),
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
const ISSUES_UPSTREAM = [
  { id: '32', shortId: 'WEB-1', title: 'render failed', project: { id: '5', slug: 'web' } },
];

describe('Sentry STS workload authentication', () => {
  it('(a) admits the kwf-janitor-sentry STS token on issues.list with workload audits keyed by jti', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const result = await proxy.post(PATHS.sentryIssuesList, {});
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', issues: [{ id: '32', shortId: 'WEB-1' }] });
    expect(verifier.verify).toHaveBeenCalledTimes(1);
    expect(vi.mocked(verifier.verify).mock.calls[0]?.[1]).toEqual({
      issuer: 'sts',
      scope: 'internal-read-proxy:sentry.read',
    });
    expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
    expect(verifier.checkBrowserSession).not.toHaveBeenCalled();
    const events = await queryAudit(JTI);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(event.data.actor).toEqual({ kind: 'workload', id: 'kwf-janitor-sentry' });
      expect(event.data.attributes.tokenId).toBe(JTI);
      expect(event.data.attributes.service).toBe('sentry');
      expect(event.data.attributes.operation).toBe('issues.list');
      expect(isInternalReadProxyAuditEvent(event)).toBe(true);
    }
  });

  it('(b) refuses the same bearer on every non-Sentry route before verify, body-driven execution, or ledger writes', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json([]));
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const cases: [string, unknown][] = [
      [PATHS.dbQuery, { sql: 'SELECT 1' }],
      [PATHS.dbExplain, { sql: 'SELECT 1' }],
      [PATHS.axiomApl, { apl: "['kilo-gateway'] | take 1" }],
      [PATHS.r2List, { bucket: 'cloud-agent-runtime' }],
      [PATHS.r2Head, { bucket: 'cloud-agent-runtime', key: 'object-key' }],
      [PATHS.r2Get, { bucket: 'cloud-agent-runtime', key: 'object-key' }],
      [PATHS.analyticsEngineSql, { sql: 'SELECT 1' }],
    ];
    const rateRowsBefore = await runInDurableObject(
      tokenLedgerStub(env, CONFIG, 'sentry'),
      (_instance, state) =>
        state.storage.sql
          .exec<{ token_id: string; count: number }>(
            "SELECT token_id, count FROM token_rate_window WHERE token_id = 'workload:kwf-janitor-sentry'"
          )
          .toArray()
    );
    for (const [path, body] of cases) {
      const result = await proxy.post(path, body);
      expect(result.status, path).toBe(401);
      expect(result.body, path).toEqual({ status: 'unauthorized' });
    }
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(proxy.executeQuery).not.toHaveBeenCalled();
    expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
    // No audit writes happened for this workload identity.
    expect(await queryAudit(JTI)).toEqual([]);
    const rateRowsAfter = await runInDurableObject(
      tokenLedgerStub(env, CONFIG, 'sentry'),
      (_instance, state) =>
        state.storage.sql
          .exec<{ token_id: string; count: number }>(
            "SELECT token_id, count FROM token_rate_window WHERE token_id = 'workload:kwf-janitor-sentry'"
          )
          .toArray()
    );
    expect(rateRowsAfter).toEqual(rateRowsBefore);
  });

  it('(b2) refuses a missing bearer on a Sentry route before verification', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const result = await proxy.post(PATHS.sentryIssuesList, {}, null);
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ status: 'unauthorized' });
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('(c) refuses a token minted for another workload (web) with 401', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const proxy = await setup(fetchUpstream, stsVerifier({ workload: 'web' }));
    const result = await proxy.post(PATHS.sentryIssuesList, {});
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ status: 'unauthorized' });
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('(c2) refuses a non-access-token credential and a non-UUID jti with 401', async () => {
    for (const overrides of [{ credential: 'pat' }, { issuerKind: 'uts' }, { jti: 'not-a-uuid' }]) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
      const proxy = await setup(fetchUpstream, stsVerifier(overrides));
      const result = await proxy.post(PATHS.sentryIssuesList, {});
      expect(result.status, JSON.stringify(overrides)).toBe(401);
      expect(result.body).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it('(c3) maps a verifier 401 to 401 and a verifier 503 to 503 with retry-after', async () => {
    const deniedFetch = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const denied = await (
      await setup(deniedFetch, failingVerifier(401))
    ).post(PATHS.sentryIssuesList, {});
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ status: 'unauthorized' });
    expect(deniedFetch).not.toHaveBeenCalled();

    const unavailableFetch = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const unavailable = await (
      await setup(unavailableFetch, failingVerifier(503))
    ).post(PATHS.sentryIssuesList, {});
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ status: 'unavailable', retryAfterSeconds: 15 });
    expect(unavailable.headers.get('retry-after')).toBe('15');
    expect(unavailableFetch).not.toHaveBeenCalled();
  });

  it('denies an expired workload credential at dispatch with an audited credential_expired', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const proxy = await setup(fetchUpstream, stsVerifier({ expOffsetSeconds: -10 }));
    const result = await proxy.post(PATHS.sentryIssuesList, {});
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ status: 'unauthorized' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    const events = await queryAudit(JTI);
    expect(events.map(event => event.type)).toEqual(['ai.kilo.internal_read_proxy.query.denied']);
    expect(events[0]?.data.attributes).toMatchObject({
      service: 'sentry',
      operation: 'issues.list',
      tokenId: JTI,
      reason: 'credential_expired',
    });
    expect(events[0]?.data.actor).toEqual({ kind: 'workload', id: 'kwf-janitor-sentry' });
    expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
  });

  it('(d) admitWorkloadExecution rate-limits the 61st call in a minute and the third concurrent lease', async () => {
    const stub = env.TOKEN_LEDGER_DO.get(
      env.TOKEN_LEDGER_DO.idFromName('sentry-workload-ledger-test')
    );
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    const workload = 'kwf-janitor-sentry';
    for (let i = 0; i < 60; i += 1) {
      const admitted = await stub.admitWorkloadExecution({
        workload,
        service: 'sentry',
        nowMs: now,
      });
      expect(admitted.status).toBe('acquired');
      if (admitted.status === 'acquired') {
        await stub.releaseWorkloadLease({ workload, leaseId: admitted.leaseId });
      }
    }
    expect(await stub.admitWorkloadExecution({ workload, service: 'sentry', nowMs: now })).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 60,
    });

    const other = 'kwf-janitor-sentry-concurrent';
    const first = await stub.admitWorkloadExecution({
      workload: other,
      service: 'sentry',
      nowMs: now,
    });
    const second = await stub.admitWorkloadExecution({
      workload: other,
      service: 'sentry',
      nowMs: now,
    });
    expect(first.status).toBe('acquired');
    expect(second.status).toBe('acquired');
    expect(
      await stub.admitWorkloadExecution({ workload: other, service: 'sentry', nowMs: now })
    ).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 2,
    });
    const inflight = await runInDurableObject(stub, (_instance, state) =>
      state.storage.kv.get<Record<string, number>>(`workload-inflight:${other}`)
    );
    expect(Object.keys(inflight ?? {})).toHaveLength(2);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get<Record<string, number>>(`inflight:${other}`)
      )
    ).toBeUndefined();
    if (first.status === 'acquired') {
      await stub.releaseWorkloadLease({ workload: other, leaseId: first.leaseId });
    }
    const afterRelease = await stub.admitWorkloadExecution({
      workload: other,
      service: 'sentry',
      nowMs: now,
    });
    expect(afterRelease.status).toBe('acquired');
  });

  it('serves release.get to the workload token within the Sentry response contract', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        version: 'v1.2.3',
        dateCreated: '2026-01-01T00:00:00.000Z',
        lastCommit: { id: 'abc123', author: { email: 'dev@example.com' } },
      })
    );
    const proxy = await setup(fetchUpstream, stsVerifier());
    const result = await proxy.post(PATHS.sentryReleasesGet, { version: 'v1.2.3' });
    expect(result.status).toBe(200);
    const body = result.body as InternalReadProxySentryResult;
    expect(body).toMatchObject({
      status: 'ok',
      release: { version: 'v1.2.3', lastCommit: { id: 'abc123' } },
    });
    expect(result.text).not.toContain('dev@example.com');
  });
});
