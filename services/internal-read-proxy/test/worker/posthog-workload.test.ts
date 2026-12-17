import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_PATHS as PATHS,
  type BundleResult,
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
const TOKEN_NAME = 'IRP_POSTHOG_READ_TOKEN';
const UPSTREAM_TOKEN = ['phx', 'synthetic-only'].join('_');
const STS_BEARER = 'sts-workload-jwt-token';
const POSTHOG_WORKLOADS = ['kwf-scanner', 'kwf-fixer-launcher'] as const;

type StsOverrides = {
  workload?: string;
  jti?: string;
  credential?: string;
  issuerKind?: string;
};

let JTI = crypto.randomUUID();

function stsVerifier(overrides: StsOverrides = {}) {
  const workload = overrides.workload ?? 'kwf-scanner';
  const verify = vi.fn(async (_input: string, route: { scope: string }) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true as const,
      issuerKind: overrides.issuerKind ?? 'sts',
      credential: overrides.credential ?? 'access_token',
      caller: { kind: 'service' as const, workload },
      claims: {
        iss: 'http://localhost:8825',
        aud: 'internal-read-proxy',
        sub: `service:${workload}`,
        client_id: workload,
        jti: overrides.jti ?? JTI,
        iat: now,
        exp: now + 300,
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
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const authDeps = fakeAuthDeps({ verifier });
  return {
    authDeps,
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
        { authDeps: () => authDeps, fetch: fetchUpstream }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return { status: response.status, body: JSON.parse(text) as unknown };
    },
  };
}

async function queryAudit(tokenId: string) {
  const events = [];
  const sources = [
    tokenLedgerStub(env, CONFIG, 'posthog'),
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
  return events;
}

async function rateWindowRows(workload: string) {
  return await runInDurableObject(tokenLedgerStub(env, CONFIG, 'posthog'), (_instance, state) =>
    state.storage.sql
      .exec<{ count: number }>(
        'SELECT count FROM token_rate_window WHERE token_id = ?',
        `workload:${workload}:posthog`
      )
      .toArray()
  );
}

const DEPENDENTS_UPSTREAM = [{ id: 7, key: 'child-flag', active: true, name: 'free text' }];

describe('PostHog STS workload authentication', () => {
  it('admits kwf-scanner and kwf-fixer-launcher on a PostHog route and audits the matched workload', async () => {
    for (const workload of POSTHOG_WORKLOADS) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
      const verifier = stsVerifier({ workload });
      const proxy = await setup(fetchUpstream, verifier);
      const result = await proxy.post(PATHS.posthogFlagsDependents, { flagId: 42 });
      expect(result.status, workload).toBe(200);
      expect(result.body).toMatchObject({
        status: 'ok',
        dependents: [{ id: 7, key: 'child-flag', active: true }],
      });
      expect(verifier.verify).toHaveBeenCalledWith(
        `Bearer ${STS_BEARER}`,
        { issuer: 'sts', scope: 'internal-read-proxy:posthog.read' },
        expect.anything()
      );
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
      expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
      const events = await queryAudit(JTI);
      expect(events.map(event => event.type)).toEqual(
        expect.arrayContaining([
          'ai.kilo.internal_read_proxy.query.admitted',
          'ai.kilo.internal_read_proxy.query.executed',
        ])
      );
      for (const event of events) {
        expect(event.data.actor).toEqual({ kind: 'workload', id: workload });
        expect(event.data.attributes).toMatchObject({
          service: 'posthog',
          operation: 'flags.dependents',
          target: 'flag.42',
        });
      }
      // The rate window is keyed by the matched workload, not by a fixed route workload.
      expect((await rateWindowRows(workload)).length).toBeGreaterThan(0);
    }
  });

  it('refuses every other workload on PostHog routes before calling upstream', async () => {
    for (const workload of ['web', 'kwf-fixer', 'kwf-publisher', 'kwf-janitor-sentry']) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
      const proxy = await setup(fetchUpstream, stsVerifier({ workload }));
      const result = await proxy.post(PATHS.posthogFlagsGet, { flagId: 1 });
      expect(result.status, workload).toBe(401);
      expect(result.body, workload).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it('keeps kwf-fixer-launcher out of the scanner-only Axiom, DB, and Sentry routes', async () => {
    const cases: [string, unknown][] = [
      [
        PATHS.axiomApl,
        {
          apl: "['cloudflare-logpush'] | summarize count()",
          startTime: '2026-12-09T00:00:00Z',
          endTime: '2026-12-16T00:00:00Z',
        },
      ],
      [PATHS.dbExplain, { sql: 'SELECT id FROM kilocode_users WHERE id = $1', params: ['x'] }],
      [PATHS.sentryIssuesList, {}],
    ];
    for (const [path, body] of cases) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json([]));
      const proxy = await setup(fetchUpstream, stsVerifier({ workload: 'kwf-fixer-launcher' }));
      const result = await proxy.post(path, body);
      expect(result.status, path).toBe(401);
      expect(fetchUpstream, path).not.toHaveBeenCalled();
    }
  });

  it('refuses a missing bearer, a non-access-token credential, and a non-UUID jti', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
    const verifier = stsVerifier();
    const missing = await (await setup(fetchUpstream, verifier)).post(
      PATHS.posthogFlagsStatus,
      { flagId: 1 },
      null
    );
    expect(missing.status).toBe(401);
    expect(verifier.verify).not.toHaveBeenCalled();
    for (const overrides of [{ credential: 'pat' }, { issuerKind: 'uts' }, { jti: 'not-a-uuid' }]) {
      const proxy = await setup(fetchUpstream, stsVerifier(overrides));
      const result = await proxy.post(PATHS.posthogFlagsStatus, { flagId: 1 });
      expect(result.status, JSON.stringify(overrides)).toBe(401);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('maps verifier failures to 401/503 without calling upstream', async () => {
    for (const status of [401, 503]) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
      const verifier = failingVerifier(status);
      const refused = await (await setup(fetchUpstream, verifier)).post(PATHS.posthogFlagsList, {});
      expect(refused.status, `verifier status ${status}`).toBe(status);
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });
});
