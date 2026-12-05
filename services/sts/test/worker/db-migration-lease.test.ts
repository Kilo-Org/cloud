import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  DbMigrationLeaseResultSchema,
  DbMigrationLeaseRevokeResultSchema,
  STS_DB_MIGRATION_LEASE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
  type DbMigrationLeaseResult,
  type DbMigrationLeaseRevokeResult,
} from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET, MINTING_FOLDER } from '../../src/constants';
import type {
  CreateLeaseOutcome,
  DbMigrationIssuerConnection,
  DbMigrationPostgresClient,
  DropLeaseOutcome,
} from '../../src/db-migration-leases/postgres';
import { SCRAM_VERIFIER_PATTERN } from '../../src/db-migration-leases/scram';
import { DbMigrationLeaseDO } from '../../src/dos/DbMigrationLeaseDO';
import { getDbMigrationLeaseStub, getDenialStub } from '../../src/dos/stubs';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import type { MintAuthority } from '../../src/tokens/mint';
import { stubOfflineNetwork } from './manager';
import { resetDbMigrationLeaseObject, resetDenialObject } from './reset';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env } from './test-env';

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const WORKFLOWS = 'Kilo-Org/cloud/.github/workflows';
const PROD_APP_WF = `${WORKFLOWS}/deploy-production.yml@refs/heads/main`;
const STAGING_APP_WF = `${WORKFLOWS}/deploy-staging.yml@refs/heads/main`;
const UTS_WF = `${WORKFLOWS}/uts-production-migrations.yml@refs/heads/main`;
const OTHER_WF = `${WORKFLOWS}/ci.yml@refs/heads/main`;

const authority: MintAuthority = {
  scopes: {},
  policies: loadPolicies({
    'ci-db-migrate-app-staging.yaml': `
workload: ci-db-migrate-app-staging
environments: [staging]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: staging
  refs: [refs/heads/main]
  jobWorkflowRefs: [${STAGING_APP_WF}]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app
    ttlSeconds: 900
    maxPerRun: 2
    maxPerHour: 4
`,
    'ci-db-migrate-uts-test.yaml': `
workload: ci-db-migrate-uts-test
environments: [staging]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: uts-production-migrations
  refs: [refs/heads/main]
  jobWorkflowRefs: [${UTS_WF}]
  events: [push, workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: uts
    ttlSeconds: 900
    maxPerRun: 2
    maxPerHour: 4
`,
    'ci-no-db-lease.yaml': `
workload: ci-no-db-lease
environments: [staging]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: staging
  refs: [refs/heads/main]
  jobWorkflowRefs: [${OTHER_WF}]
  events: [push]
secrets: []
`,
  }),
};

function makeClaims(overrides: Record<string, string> = {}): Record<string, string> {
  const environment = overrides.environment ?? 'staging';
  return {
    sub: `repo:Kilo-Org@201822503/cloud@1145038391:environment:${environment}`,
    repository: 'Kilo-Org/cloud',
    repository_id: '1145038391',
    repository_owner_id: '201822503',
    environment,
    ref: 'refs/heads/main',
    job_workflow_ref: STAGING_APP_WF,
    workflow_ref: STAGING_APP_WF,
    event_name: 'workflow_dispatch',
    run_id: '123456789',
    run_attempt: '1',
    ...overrides,
  };
}

type CreatedCall = {
  connection: DbMigrationIssuerConnection;
  roleName: string;
  passwordVerifier: string;
  validUntil: Date;
};

class FakePostgresClient implements DbMigrationPostgresClient {
  created: CreatedCall[] = [];
  dropped: string[] = [];
  createResult: CreateLeaseOutcome = { status: 'ok' };
  dropResult: DropLeaseOutcome = { status: 'dropped' };

  async createLease(
    connection: DbMigrationIssuerConnection,
    params: { roleName: string; passwordVerifier: string; validUntil: Date }
  ): Promise<CreateLeaseOutcome> {
    this.created.push({ connection, ...params });
    return this.createResult;
  }

  async dropLease(
    _connection: DbMigrationIssuerConnection,
    roleName: string
  ): Promise<DropLeaseOutcome> {
    this.dropped.push(roleName);
    return this.dropResult;
  }
}

function makeMintingFetch(provider: TestProvider): typeof fetch {
  const baseFetch = providerFetch([provider]).fetch;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    if (url.origin === config.manager.baseUrl) {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'infisical-minting-jwt', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        const secrets =
          url.searchParams.get('secretPath') === MINTING_FOLDER &&
          url.searchParams.get('recursive') === 'false'
            ? [
                {
                  id: 'db-issuer-app-pw-id',
                  secretKey: DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
                  secretValue: 'direct-issuer-secret-password-0123456789',
                  version: 1,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
              ]
            : [];
        return Response.json({ secrets, imports: [] });
      }
      return new Response('not found', { status: 404 });
    }
    return await baseFetch(input, init);
  }) as typeof fetch;
}

let github: TestProvider;
let fakePg: FakePostgresClient;
let originalClient: DbMigrationPostgresClient;

beforeAll(async () => {
  github = await createProvider(GITHUB_ISSUER, config.issuer);
  originalClient = DbMigrationLeaseDO.postgresClient;
});

beforeEach(async () => {
  vi.useRealTimers();
  clearDenialBuffers();
  fakePg = new FakePostgresClient();
  DbMigrationLeaseDO.postgresClient = fakePg;
  await resetDbMigrationLeaseObject(getDbMigrationLeaseStub(env, config));
  await resetDenialObject(getDenialStub(env, config));
  stubOfflineNetwork();
  vi.stubGlobal('fetch', makeMintingFetch(github));
});
afterEach(() => {
  vi.useRealTimers();
  DbMigrationLeaseDO.postgresClient = originalClient;
});

async function postJson<T>(
  path: string,
  body: unknown,
  claims: Record<string, string>,
  testEnv: Env = env
): Promise<{ status: number; body: T; headers: Headers; pending: Promise<unknown>[] }> {
  const token = await signToken(github, { aud: config.issuer, ...claims });
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  const response = await handleRequest(
    new Request(`${config.issuer}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    testEnv,
    ctx,
    authority
  );
  await Promise.all(pending);
  return {
    status: response.status,
    body: (await response.json()) as T,
    headers: response.headers,
    pending,
  };
}

describe('db-migration-lease policy validation', () => {
  it('loads the shipped app, app-staging, and uts migration lease policies', () => {
    const prodApp = policyIndex.get('production', 'ci-db-migrate-app');
    const stagingApp = policyIndex.get('staging', 'ci-db-migrate-app-staging');
    const prodUts = policyIndex.get('production', 'ci-uts-migrate');
    expect(prodApp?.dynamic).toEqual([
      { grant: 'db-migration-lease', target: 'app', ttlSeconds: 900, maxPerRun: 2, maxPerHour: 6 },
    ]);
    expect(stagingApp?.dynamic).toEqual([
      { grant: 'db-migration-lease', target: 'app', ttlSeconds: 900, maxPerRun: 2, maxPerHour: 6 },
    ]);
    expect(prodUts?.dynamic).toEqual([
      { grant: 'db-migration-lease', target: 'uts', ttlSeconds: 900, maxPerRun: 2, maxPerHour: 6 },
    ]);
  });

  it('refuses invalid db-migration-lease policies (non-main ref, unpinned workflow_run, missing env, minting secret)', () => {
    expect(() =>
      loadPolicies({
        'ci-bad-ref.yaml': `
workload: ci-bad-ref
environments: [staging]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: staging
  refs: [refs/heads/feature]
  jobWorkflowRefs: [${WORKFLOWS}/deploy-staging.yml@refs/heads/feature]
  events: [workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app
`,
      })
    ).toThrow(/refs\/heads\/main/);

    expect(() =>
      loadPolicies({
        'ci-bad-wfr.yaml': `
workload: ci-bad-wfr
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: uts-production-migrations
  refs: [refs/heads/main]
  jobWorkflowRefs: [${UTS_WF}]
  events: [workflow_run, workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: uts
`,
      })
    ).toThrow(/workflow_run/);

    expect(() =>
      loadPolicies({
        'ci-bad-secret.yaml': `
workload: ci-bad-secret
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${PROD_APP_WF}]
  events: [workflow_dispatch]
secrets: [${DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET}]
`,
      })
    ).toThrow(/minting credential/);
  });
});

describe('POST /v1/ci/db-migration-lease and /revoke', () => {
  it('issues a short-lived login with SCRAM verifier, masks secrets from DO storage/audit, and revokes on demand', async () => {
    const res = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims()
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const parsed = DbMigrationLeaseResultSchema.parse(res.body);
    if (parsed.status !== 'ok') throw new Error(`expected ok, got ${parsed.status}`);

    expect(parsed.target).toBe('app');
    expect(parsed.roleName).toMatch(/^kilo_mig_123456789_[a-z0-9]{12}$/);
    expect(parsed.connectionUrl).toContain(`${parsed.roleName}.abcdefghijklmnopqrst:`);
    expect(parsed.connectionUrl).toContain(
      '@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-full'
    );
    expect(parsed.ttlSeconds).toBe(900);

    // Postgres received ONLY a SCRAM-SHA-256 verifier, never the plaintext password.
    expect(fakePg.created).toHaveLength(1);
    const created = fakePg.created[0]!;
    expect(created.roleName).toBe(parsed.roleName);
    expect(created.passwordVerifier).toMatch(SCRAM_VERIFIER_PATTERN);
    const urlPassword = decodeURIComponent(new URL(parsed.connectionUrl).password);
    expect(created.passwordVerifier).not.toContain(urlPassword);

    // DO SQLite and audit events hold zero password or connectionUrl material.
    const auditEvents = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) => {
        const rows = state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray();
        const leases = state.storage.sql.exec('SELECT * FROM db_migration_lease').toArray();
        expect(JSON.stringify(leases)).not.toContain(urlPassword);
        expect(JSON.stringify(leases)).not.toContain(parsed.connectionUrl);
        return rows.map(
          r =>
            JSON.parse(r.event) as { type: string; data: { attributes: Record<string, unknown> } }
        );
      }
    );
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.type).toBe('ai.kilo.sts.db_migration_lease.issued');
    expect(JSON.stringify(auditEvents[0])).not.toContain(urlPassword);

    // Caller revokes at job end -> role dropped and audited; repeat revoke is idempotent.
    const revokeRes = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: parsed.leaseId },
      makeClaims()
    );
    expect(revokeRes.status).toBe(200);
    expect(DbMigrationLeaseRevokeResultSchema.parse(revokeRes.body)).toEqual({
      status: 'revoked',
      leaseId: parsed.leaseId,
    });
    expect(fakePg.dropped).toEqual([parsed.roleName]);

    const repeat = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: parsed.leaseId },
      makeClaims()
    );
    expect(repeat.status).toBe(200);
    expect(fakePg.dropped).toHaveLength(1);
  });

  it('refuses wrong workflow, wrong ref, wrong environment, missing grant, and target mismatch', async () => {
    const wrongWorkflow = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ job_workflow_ref: `${WORKFLOWS}/unlisted.yml@refs/heads/main` })
    );
    expect(wrongWorkflow.status).toBe(401);
    expect(wrongWorkflow.body).toEqual({ status: 'denied', reason: 'identity_rejected' });

    const wrongRef = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ ref: 'refs/heads/pr-branch' })
    );
    expect(wrongRef.status).toBe(401);

    const wrongEnv = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ environment: 'production' })
    );
    expect(wrongEnv.status).toBe(401);

    const noGrant = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ job_workflow_ref: OTHER_WF, workflow_ref: OTHER_WF, event_name: 'push' })
    );
    expect(noGrant.status).toBe(403);
    expect(noGrant.body).toEqual({ status: 'denied', reason: 'grant_not_allowed' });

    const targetMismatch = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'uts' },
      makeClaims()
    );
    expect(targetMismatch.status).toBe(403);
    expect(targetMismatch.body).toEqual({ status: 'denied', reason: 'target_mismatch' });
    expect(fakePg.created).toHaveLength(0);
  });

  it('refuses revoke from another GitHub run or another workload with 404 not_found', async () => {
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ run_id: '555001' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected ok');

    const otherRun = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      makeClaims({ run_id: '555002' })
    );
    expect(otherRun.status).toBe(404);
    expect(otherRun.body).toEqual({ status: 'not_found' });

    const otherWorkload = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      makeClaims({
        environment: 'uts-production-migrations',
        job_workflow_ref: UTS_WF,
        workflow_ref: UTS_WF,
        event_name: 'push',
        run_id: '555001',
      })
    );
    expect(otherWorkload.status).toBe(404);
    expect(fakePg.dropped).toHaveLength(0);
  });

  it('enforces per-run rate limit (429 with Retry-After)', async () => {
    const claims = makeClaims({ run_id: '777001' });
    const first = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    expect(first.status).toBe(200);
    if (first.body.status === 'ok') {
      await postJson(
        STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
        { leaseId: first.body.leaseId },
        claims
      );
    }
    const second = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    expect(second.status).toBe(200);
    if (second.body.status === 'ok') {
      await postJson(
        STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
        { leaseId: second.body.leaseId },
        claims
      );
    }

    const third = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    expect(third.status).toBe(429);
    expect(third.body).toMatchObject({ status: 'limited', reason: 'run_limit' });
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('drops expired leases automatically when the DO alarm runs and retries transient drop failures', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);

    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '888001' })
    );
    expect(issued.status).toBe(200);
    if (issued.body.status !== 'ok') throw new Error('expected ok');

    // First drop fails transiently, second alarm succeeds.
    fakePg.dropResult = { status: 'unavailable', detail: 'SQLSTATE 08006' };
    vi.setSystemTime(start + 301_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([issued.body.roleName]);

    fakePg.dropResult = { status: 'dropped' };
    vi.setSystemTime(start + 335_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([issued.body.roleName, issued.body.roleName]);

    const events = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(
            r =>
              JSON.parse(r.event) as {
                type: string;
                data: { outcome: string; outcomeDetail?: string };
              }
          )
    );
    expect(events.map(e => `${e.type}:${e.data.outcome}:${e.data.outcomeDetail ?? ''}`)).toEqual([
      'ai.kilo.sts.db_migration_lease.issued:success:',
      'ai.kilo.sts.db_migration_lease.dropped:failure:drop_failed',
      'ai.kilo.sts.db_migration_lease.dropped:success:expired',
    ]);
  });

  it('supports hyperdrive-mode target using the bound Hyperdrive connectionString', async () => {
    const hyperdrivePassword = crypto.randomUUID().replaceAll('-', '');
    const hyperdriveConnectionString = `postgresql://kilo_lease_issuer:${hyperdrivePassword}@hyperdrive.local:5432/postgres`;
    const hyperdriveEnv: Env = {
      ...env,
      DB_MIGRATION_LEASE_TARGETS: JSON.stringify({
        app: {
          mode: 'hyperdrive',
          binding: 'DB_MIGRATION_LEASE_APP',
          clientHost: 'aws-0-eu-central-1.pooler.supabase.com',
          clientPort: 5432,
          clientDatabase: 'postgres',
          poolerProjectRef: 'abcdefghijklmnopqrst',
          sslMode: 'verify-full',
        },
      }),
      DB_MIGRATION_LEASE_APP: {
        connectionString: hyperdriveConnectionString,
      } as unknown as Hyperdrive,
    };

    const result = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      async (_instance, state) => {
        const hdObject = new DbMigrationLeaseDO(state, hyperdriveEnv);
        return await hdObject.issue({
          environment: config.environment,
          caller: {
            workload: 'ci-db-migrate-app-staging',
            identity: 'github',
            channel: 'http',
            run: {
              jobWorkflowRef: STAGING_APP_WF,
              runId: '999001',
              runAttempt: '1',
            },
          },
          grant: {
            grant: 'db-migration-lease',
            target: 'app',
            ttlSeconds: 900,
            maxPerRun: 2,
            maxPerHour: 6,
          },
          ttlSeconds: 900,
          requestedAt: Date.now(),
        });
      }
    );
    expect(result.status).toBe('issued');
    expect(fakePg.created).toHaveLength(1);
    expect(fakePg.created[0]?.connection).toEqual({
      mode: 'hyperdrive',
      connectionString: hyperdriveConnectionString,
    });
  });

  it('rejects sslMode other than verify-full for non-loopback hosts', () => {
    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify({
          app: {
            mode: 'hyperdrive',
            binding: 'DB_MIGRATION_LEASE_APP',
            clientHost: 'aws-0-eu-central-1.pooler.supabase.com',
            clientPort: 5432,
            clientDatabase: 'postgres',
            sslMode: 'require',
          },
        }),
      })
    ).toThrow(/sslMode must be verify-full for non-loopback hosts/);

    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify({
          app: {
            mode: 'direct',
            host: 'db.example.supabase.co',
            port: 5432,
            database: 'postgres',
            user: 'kilo_lease_issuer',
            passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
            sslMode: 'require',
          },
        }),
      })
    ).toThrow(/sslMode must be verify-full for non-loopback hosts/);

    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify({
          app: {
            mode: 'direct',
            host: '127.0.0.1',
            port: 5432,
            database: 'postgres',
            user: 'kilo_lease_issuer',
            passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
            sslMode: 'disable',
          },
        }),
      })
    ).not.toThrow();
  });
});
