import { INTERNAL_READ_PROXY_PATHS as PATHS } from '@kilocode/sts-contracts';
import { KWF_INTERNAL_BOT_SLUGS } from '@kilocode/uts-contracts';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import {
  auditShardStub,
  readConfig,
  tokenLedgerStub,
  type Env,
  type ProxyConfig,
} from '../../src/env';
import { createFailingVerifier, createStsVerifier, createWorkloadProxy } from './workload-harness';

const TOKEN_NAME = 'IRP_SENTRY_READ_TOKEN';
const UPSTREAM_TOKEN = ['sntrys', 'synthetic-only'].join('_');
const SECRETS = { [TOKEN_NAME]: UPSTREAM_TOKEN };
const TEST_JTI = '00000000-0000-4000-8000-000000000002';
const SCANNER_WORKLOAD = KWF_INTERNAL_BOT_SLUGS[0];
const TARGET_SERVICES = ['db', 'r2', 'analytics-engine'] as const;
const AUDIT_SHARDS = [0, 1, 2, 3] as const;

async function snapshotProxyState(
  targetEnv: Env = env,
  config: ProxyConfig = readConfig(targetEnv)
) {
  const ledgers = await Promise.all(
    TARGET_SERVICES.map(async service => {
      const stub = tokenLedgerStub(targetEnv, config, service);
      const snapshot = await runInDurableObject(stub, (_instance, state) => ({
        rateWindow: state.storage.sql
          .exec<{ token_id: string; count: number }>(
            'SELECT token_id, count FROM token_rate_window ORDER BY token_id'
          )
          .toArray(),
        auditCount: state.storage.sql
          .exec<{ n: number }>('SELECT COUNT(*) AS n FROM audit_event')
          .one().n,
      }));
      return [service, snapshot] as const;
    })
  );
  const auditShards = await Promise.all(
    AUDIT_SHARDS.map(async shard => {
      const stub = auditShardStub(targetEnv, config, shard);
      const count = await runInDurableObject(
        stub,
        (_instance, state) =>
          state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM audit_event').one().n
      );
      return [shard, count] as const;
    })
  );
  return { ledgers: Object.fromEntries(ledgers), auditShards: Object.fromEntries(auditShards) };
}

const ISSUES_UPSTREAM = [
  {
    id: '32',
    shortId: 'KILOCODE-WEB-1',
    title: 'render failed',
    project: { id: '5', slug: 'kilocode-web' },
  },
];

describe('Sentry STS workload authentication', () => {
  it('(b) refuses the same bearer on every non-Sentry route before verify, body-driven execution, or ledger writes', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json([]));
    const verifier = createStsVerifier({ workload: SCANNER_WORKLOAD, jti: TEST_JTI });
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
      durationMs: 1,
    }));
    const proxy = await createWorkloadProxy({
      fetch: fetchUpstream,
      verifier,
      secrets: SECRETS,
      executeQuery,
    });
    const cases: [string, unknown][] = [
      [PATHS.dbQuery, { sql: 'SELECT 1' }],
      [PATHS.r2List, { bucket: 'cloud-agent-runtime' }],
      [PATHS.r2Head, { bucket: 'cloud-agent-runtime', key: 'object-key' }],
      [PATHS.r2Get, { bucket: 'cloud-agent-runtime', key: 'object-key' }],
      [PATHS.analyticsEngineSql, { sql: 'SELECT 1' }],
    ];

    const stateBefore = await snapshotProxyState();
    for (const [path, body] of cases) {
      const result = await proxy.post(path, body);
      expect(result.status, path).toBe(401);
      expect(result.body, path).toEqual({ status: 'unauthorized' });
    }
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(executeQuery).not.toHaveBeenCalled();
    expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
    expect(await snapshotProxyState()).toEqual(stateBefore);
  });

  it('(b2) refuses a missing bearer on a Sentry route before verification', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
    const verifier = createStsVerifier({ workload: SCANNER_WORKLOAD });
    const proxy = await createWorkloadProxy({ fetch: fetchUpstream, verifier, secrets: SECRETS });
    const result = await proxy.post(PATHS.sentryIssuesList, {}, null);
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ status: 'unauthorized' });
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('(c) refuses a token minted for another workload (web or retired kwf-janitor-sentry) with 401', async () => {
    for (const workload of ['web', 'kwf-janitor-sentry']) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
      const proxy = await createWorkloadProxy({
        fetch: fetchUpstream,
        verifier: createStsVerifier({ workload }),
        secrets: SECRETS,
      });
      const result = await proxy.post(PATHS.sentryIssuesList, {});
      expect(result.status, workload).toBe(401);
      expect(result.body, workload).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it('(c2) refuses a non-access-token credential and a non-UUID jti with 401', async () => {
    for (const overrides of [
      { credential: 'pat' as const },
      { issuerKind: 'uts' as const },
      { jti: 'not-a-uuid' },
    ]) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
      const proxy = await createWorkloadProxy({
        fetch: fetchUpstream,
        verifier: createStsVerifier({ workload: SCANNER_WORKLOAD, ...overrides }),
        secrets: SECRETS,
      });
      const result = await proxy.post(PATHS.sentryIssuesList, {});
      expect(result.status, JSON.stringify(overrides)).toBe(401);
      expect(result.body).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it('(c3) maps Sentry workload verifier failures to 401/503 without calling upstream', async () => {
    for (const status of [401, 503] as const) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(ISSUES_UPSTREAM));
      const verifier = createFailingVerifier(status);
      const refused = await (
        await createWorkloadProxy({ fetch: fetchUpstream, verifier, secrets: SECRETS })
      ).post(PATHS.sentryIssuesList, {});
      expect(refused.status, `verifier status ${status}`).toBe(status);
      expect(verifier.verify).toHaveBeenCalledTimes(1);
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });
});
