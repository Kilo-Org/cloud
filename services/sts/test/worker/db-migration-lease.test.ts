import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  DB_MIGRATION_LEASE_TARGETS,
  DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS,
  DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS,
  DbMigrationLeaseResultSchema,
  DbMigrationLeaseRevokeResultSchema,
  STS_DB_MIGRATION_LEASE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
  type DbMigrationLeaseResult,
  type DbMigrationLeaseRevokeResult,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { AuditLog, STALE_ALARM_GRACE_MS } from '../../src/audit/log';
import {
  AUDIT_RETENTION_MS,
  DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
  DB_MIGRATION_LEASE_DROP_CLEANUP_MS,
  DB_MIGRATION_LEASE_ISSUE_BUDGET_MS,
  DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
  DB_MIGRATION_LEASE_REVOKE_CHECK_MS,
  MINTING_FOLDER,
  RELAY_DELAY_MS,
} from '../../src/constants';
import {
  DB_LEASE_CLOSE_TIMEOUT_MS,
  DB_LEASE_QUERY_TIMEOUT_MS,
  DbMigrationTargetConfigSchema,
  PgDbMigrationClient,
  buildMigrationConnectionUrl,
  classifyDbError,
  resolveMigrationClientEndpoint,
  type CreateLeaseOutcome,
  type DbMigrationIssuerConnection,
  type DbMigrationPostgresClient,
  type DropLeaseOutcome,
} from '../../src/db-migration-leases/postgres';
import { SCRAM_VERIFIER_PATTERN, scramVerifier } from '@kilocode/worker-utils';
import {
  DbMigrationLeaseDO,
  type DbMigrationLeaseIssueRequest,
} from '../../src/dos/DbMigrationLeaseDO';
import { getDbMigrationLeaseStub, getDenialStub } from '../../src/dos/stubs';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import type { MintAuthority } from '../../src/tokens/mint';
import { stubOfflineNetwork } from './manager';
import { resetDbMigrationLeaseObject, resetDenialObject } from './reset';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env, fixtureIdentityDigest } from './test-env';

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const WORKFLOWS = 'Kilo-Org/cloud/.github/workflows';
const MAIN = 'refs/heads/main';
const PROD_APP_WF = `${WORKFLOWS}/deploy-production.yml@refs/heads/main`;
const TEST_APP_WF = `${WORKFLOWS}/deploy-workers.yml@refs/heads/main`;
const UTS_WF = `${WORKFLOWS}/uts-production-migrations.yml@refs/heads/main`;
const OPERATOR_WF = `${WORKFLOWS}/prod-operator-script.yml@refs/heads/main`;
const OTHER_WF = `${WORKFLOWS}/ci.yml@refs/heads/main`;

const authority: MintAuthority = {
  scopes: {},
  policies: loadPolicies({
    'ci-db-migrate-app-test.yaml': `
workload: ci-db-migrate-app-test
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development
  refs: [refs/heads/main]
  jobWorkflowRefs: [${TEST_APP_WF}]
  events: [workflow_dispatch]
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
environments: [development]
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
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development
  refs: [refs/heads/main]
  jobWorkflowRefs: [${OTHER_WF}]
  events: [push]
secrets: []
`,
    'ci-prod-operator-read-test.yaml': `
workload: ci-prod-operator-read-test
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development-operator-scripts-read
  refs: [refs/heads/main]
  jobWorkflowRefs: [${OPERATOR_WF}]
  events: [workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app-readonly
    ttlSeconds: 1800
    maxPerRun: 2
    maxPerHour: 30
    defaultStatementTimeoutMs: 120000
    maxStatementTimeoutMs: 1800000
`,
    'ci-prod-operator-write-test.yaml': `
workload: ci-prod-operator-write-test
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development-operator-scripts-write
  refs: [refs/heads/main]
  jobWorkflowRefs: [${OPERATOR_WF}]
  events: [workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app-dml
    ttlSeconds: 1800
    maxPerRun: 2
    maxPerHour: 20
    defaultStatementTimeoutMs: 120000
    maxStatementTimeoutMs: 1800000
`,
    'ci-prod-operator-clamp-test.yaml': `
workload: ci-prod-operator-clamp-test
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development-operator-scripts-clamp
  refs: [refs/heads/main]
  jobWorkflowRefs: [${OPERATOR_WF}]
  events: [workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app-readonly
    ttlSeconds: 900
    maxPerRun: 2
    maxPerHour: 10
    defaultStatementTimeoutMs: 30000
    maxStatementTimeoutMs: 60000
`,
  }),
};

function makeClaims(overrides: Record<string, string> = {}): Record<string, string> {
  const environment = overrides.environment ?? 'development';
  return {
    sub: `repo:Kilo-Org@201822503/cloud@1145038391:environment:${environment}`,
    repository: 'Kilo-Org/cloud',
    repository_id: '1145038391',
    repository_owner_id: '201822503',
    environment,
    ref: 'refs/heads/main',
    job_workflow_ref: TEST_APP_WF,
    workflow_ref: TEST_APP_WF,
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
  target: DbMigrationLeaseTarget;
  statementTimeoutMs?: number;
};

class FakePostgresClient implements DbMigrationPostgresClient {
  created: CreatedCall[] = [];
  dropped: string[] = [];
  createResult: CreateLeaseOutcome = { status: 'ok' };
  dropResult: DropLeaseOutcome = { status: 'dropped' };

  async createLease(
    connection: DbMigrationIssuerConnection,
    params: {
      roleName: string;
      passwordVerifier: string;
      validUntil: Date;
      target: DbMigrationLeaseTarget;
      statementTimeoutMs?: number;
    }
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

/** A drop that stays in flight until the test releases it, for concurrent-revoke tests. */
class GatedPostgresClient extends FakePostgresClient {
  readonly dropEntered = Promise.withResolvers<void>();
  readonly dropRelease = Promise.withResolvers<void>();

  override async dropLease(
    connection: DbMigrationIssuerConnection,
    roleName: string
  ): Promise<DropLeaseOutcome> {
    this.dropEntered.resolve();
    await this.dropRelease.promise;
    return await super.dropLease(connection, roleName);
  }
}

/** Records the alarm state when Postgres is reached, before the create answers. */
class ObservedCreateClient extends FakePostgresClient {
  observer: (() => Promise<void>) | null = null;

  override async createLease(
    connection: DbMigrationIssuerConnection,
    params: {
      roleName: string;
      passwordVerifier: string;
      validUntil: Date;
      target: DbMigrationLeaseTarget;
      statementTimeoutMs?: number;
    }
  ): Promise<CreateLeaseOutcome> {
    await this.observer?.();
    return await super.createLease(connection, params);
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
  DbMigrationLeaseDO.policyIndexOverride = authority.policies;
});

beforeEach(async () => {
  vi.useRealTimers();
  clearDenialBuffers();
  fakePg = new FakePostgresClient();
  DbMigrationLeaseDO.postgresClient = fakePg;
  DbMigrationLeaseDO.policyIndexOverride = authority.policies;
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
  claims: Record<string, string | number | undefined>,
  testEnv: Env = env,
  signOptions?: Parameters<typeof signToken>[2]
): Promise<{
  status: number;
  body: T;
  headers: Headers;
  pending: Promise<unknown>[];
  token: string;
}> {
  const token = await signToken(github, { aud: config.issuer, ...claims }, signOptions);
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
    token,
  };
}

describe('db-migration-lease policy validation', () => {
  it('loads the shipped app and uts migration lease policies', () => {
    const prodApp = policyIndex.get('production', 'ci-db-migrate-app');
    const prodUts = policyIndex.get('production', 'ci-uts-migrate');
    expect(prodApp?.dynamic).toEqual([
      {
        grant: 'db-migration-lease',
        target: 'app',
        ttlSeconds: 1800,
        maxPerRun: 2,
        maxPerHour: 60,
      },
    ]);
    expect(prodUts?.dynamic).toEqual([
      { grant: 'db-migration-lease', target: 'uts', ttlSeconds: 900, maxPerRun: 2, maxPerHour: 60 },
    ]);
    expect(prodApp).toMatchObject({
      environments: ['production'],
      identity: {
        environment: 'production',
        refs: [MAIN],
        jobWorkflowRefs: [PROD_APP_WF],
        events: ['schedule', 'workflow_dispatch'],
      },
    });
  });

  it('refuses invalid db-migration-lease policies (non-main ref, unpinned workflow_run, missing env, minting secret)', () => {
    expect(() =>
      loadPolicies({
        'ci-bad-ref.yaml': `
workload: ci-bad-ref
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development
  refs: [refs/heads/feature]
  jobWorkflowRefs: [${WORKFLOWS}/deploy-workers.yml@refs/heads/feature]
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

  it('loads the shipped operator read and write policies with bounded statement timeouts', () => {
    const read = policyIndex.get('production', 'ci-prod-operator-read');
    const write = policyIndex.get('production', 'ci-prod-operator-write');
    expect(read?.dynamic).toEqual([
      {
        grant: 'db-migration-lease',
        target: 'app-readonly',
        ttlSeconds: 1800,
        maxPerRun: 2,
        maxPerHour: 30,
        defaultStatementTimeoutMs: 120000,
        maxStatementTimeoutMs: 1800000,
      },
    ]);
    expect(write?.dynamic).toEqual([
      {
        grant: 'db-migration-lease',
        target: 'app-dml',
        ttlSeconds: 1800,
        maxPerRun: 2,
        maxPerHour: 20,
        defaultStatementTimeoutMs: 120000,
        maxStatementTimeoutMs: 1800000,
      },
    ]);
    for (const [workload, environment] of [
      ['ci-prod-operator-read', 'production-operator-scripts-read'],
      ['ci-prod-operator-write', 'production-operator-scripts-write'],
    ] as const) {
      expect(policyIndex.get('production', workload)).toMatchObject({
        environments: ['production'],
        secrets: [],
        identity: {
          environment,
          refs: [MAIN],
          jobWorkflowRefs: [`${WORKFLOWS}/prod-operator-script.yml@refs/heads/main`],
          events: ['workflow_dispatch'],
        },
      });
      expect(policyIndex.get('development', workload)).toBeNull();
    }
  });

  it('refuses operator lease policies on push, schedule or workflow_run, and timeout fields on migration targets', () => {
    const operatorPolicy = (
      extra: string,
      target = 'app-readonly',
      events = '[workflow_dispatch]'
    ) => `
workload: ci-operator-bad
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production-operator-scripts-read
  refs: [refs/heads/main]
  jobWorkflowRefs: [${OPERATOR_WF}]
  events: ${events}
secrets: []
dynamic:
  - grant: db-migration-lease
    target: ${target}
    ttlSeconds: 1800
    maxPerRun: 2
    maxPerHour: 30
${extra}`;
    for (const events of ['[push]', '[schedule]', '[workflow_run]', '[workflow_dispatch, push]']) {
      expect(() =>
        loadPolicies({ 'ci-operator-bad.yaml': operatorPolicy('', 'app-readonly', events) })
      ).toThrow(/only workflow_dispatch|workflow_run/);
    }
    expect(() =>
      loadPolicies({
        'ci-operator-bad.yaml': operatorPolicy(
          '    defaultStatementTimeoutMs: 120000\n    maxStatementTimeoutMs: 1800000\n',
          'app'
        ),
      })
    ).toThrow(/only for an operator target/);
    expect(() =>
      loadPolicies({
        'ci-operator-bad.yaml': operatorPolicy(
          '    defaultStatementTimeoutMs: 600000\n    maxStatementTimeoutMs: 120000\n'
        ),
      })
    ).toThrow(/defaultStatementTimeoutMs is above maxStatementTimeoutMs/);
    expect(() =>
      loadPolicies({
        'ci-operator-bad.yaml': operatorPolicy('    maxStatementTimeoutMs: 1800001\n'),
      })
    ).toThrow(/1800000|too_big/);
    expect(() =>
      loadPolicies({
        'ci-operator-bad.yaml': operatorPolicy('').replace(
          '  events: [workflow_dispatch]',
          '  events: [workflow_dispatch]\n  jobWorkflowEvents:\n    prod-operator-script.yml: [workflow_dispatch]'
        ),
      })
    ).toThrow(/jobWorkflowEvents/);
  });

  it('accepts maxPerHour up to 120 and refuses values above 120', () => {
    const atCeiling = loadPolicies({
      'ci-high-hour.yaml': `
workload: ci-high-hour
environments: [production]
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
    maxPerRun: 2
    maxPerHour: 120
`,
    });
    expect(atCeiling.get('production', 'ci-high-hour')?.dynamic).toEqual([
      {
        grant: 'db-migration-lease',
        target: 'uts',
        ttlSeconds: 900,
        maxPerRun: 2,
        maxPerHour: 120,
      },
    ]);

    expect(() =>
      loadPolicies({
        'ci-over-hour.yaml': `
workload: ci-over-hour
environments: [production]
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
    maxPerRun: 2
    maxPerHour: 121
`,
      })
    ).toThrow(/120/);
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
    expect(parsed.connectionUrl).toContain(`postgresql://${parsed.roleName}:`);
    expect(parsed.connectionUrl).toContain(
      '@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full'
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

  it('accepts a fractional OIDC exp once, refuses jti replay without a second lease, and fails closed without jti', async () => {
    const fractionalExp = Math.floor(Date.now() / 1000) + 600.5;
    const replayClaims = makeClaims({ run_id: '555100', jti: 'lease-replay-jti-1' });
    const first = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      { ...replayClaims, exp: fractionalExp },
      env,
      { expiresAt: null }
    );
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('ok');
    expect(fakePg.created).toHaveLength(1);
    const decodedExp = decodeJwt(first.token).exp;
    expect(decodedExp).toBe(fractionalExp);
    expect(Number.isInteger(decodedExp)).toBe(false);

    const replay = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      { ...replayClaims, exp: fractionalExp },
      env,
      { expiresAt: null }
    );
    expect(replay.status).toBe(401);
    expect(replay.body).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(fakePg.created).toHaveLength(1);

    const missingJti = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      { ...makeClaims({ run_id: '555101' }), jti: undefined }
    );
    expect(missingJti.status).toBe(401);
    expect(missingJti.body).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(fakePg.created).toHaveLength(1);
  });

  it('issues a read-only operator lease with a bounded statement timeout and revokes it', async () => {
    const claims = makeClaims({
      environment: 'development-operator-scripts-read',
      job_workflow_ref: OPERATOR_WF,
      workflow_ref: OPERATOR_WF,
    });
    const res = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app-readonly', ttlSeconds: 1800, statementTimeoutMs: 60000 },
      claims
    );
    expect(res.status).toBe(200);
    const parsed = DbMigrationLeaseResultSchema.parse(res.body);
    if (parsed.status !== 'ok') throw new Error(`expected ok, got ${parsed.status}`);
    expect(parsed.target).toBe('app-readonly');
    expect(parsed.roleName).toMatch(/^kilo_ro_123456789_[a-z0-9]{12}$/);
    expect(parsed.ttlSeconds).toBe(1800);
    expect(parsed.statementTimeoutMs).toBe(60000);
    expect(parsed.connectionUrl).toContain(
      '@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=verify-full'
    );

    expect(fakePg.created).toHaveLength(1);
    expect(fakePg.created[0]).toMatchObject({
      roleName: parsed.roleName,
      target: 'app-readonly',
      statementTimeoutMs: 60000,
    });
    expect(fakePg.created[0]?.passwordVerifier).toMatch(SCRAM_VERIFIER_PATTERN);

    const auditEvents = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(
            row =>
              JSON.parse(row.event) as {
                type: string;
                data: { attributes: Record<string, unknown> };
              }
          )
    );
    expect(auditEvents[0]?.type).toBe('ai.kilo.sts.db_migration_lease.issued');
    expect(auditEvents[0]?.data.attributes).toMatchObject({
      target: 'app-readonly',
      statementTimeoutMs: 60000,
    });

    const revoked = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: parsed.leaseId },
      claims
    );
    expect(revoked.status).toBe(200);
    expect(fakePg.dropped).toEqual([parsed.roleName]);
  });

  it('issues a DML operator lease and clamps the requested timeout to the policy maximum', async () => {
    const writeClaims = makeClaims({
      environment: 'development-operator-scripts-write',
      job_workflow_ref: OPERATOR_WF,
      workflow_ref: OPERATOR_WF,
    });
    const dml = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app-dml', ttlSeconds: 1800, statementTimeoutMs: 900000 },
      writeClaims
    );
    expect(dml.status).toBe(200);
    const parsedDml = DbMigrationLeaseResultSchema.parse(dml.body);
    if (parsedDml.status !== 'ok') throw new Error('expected ok');
    expect(parsedDml.roleName).toMatch(/^kilo_op_123456789_[a-z0-9]{12}$/);
    expect(parsedDml.statementTimeoutMs).toBe(900000);
    expect(fakePg.created[0]).toMatchObject({ target: 'app-dml', statementTimeoutMs: 900000 });

    const clampClaims = makeClaims({
      environment: 'development-operator-scripts-clamp',
      job_workflow_ref: OPERATOR_WF,
      workflow_ref: OPERATOR_WF,
      run_id: '123450',
    });
    const clamped = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app-readonly', statementTimeoutMs: 120000 },
      clampClaims
    );
    expect(clamped.status).toBe(200);
    const parsedClamped = DbMigrationLeaseResultSchema.parse(clamped.body);
    if (parsedClamped.status !== 'ok') throw new Error('expected ok');
    expect(parsedClamped.statementTimeoutMs).toBe(60000);
    expect(fakePg.created[1]).toMatchObject({
      target: 'app-readonly',
      statementTimeoutMs: 60000,
    });

    const defaulted = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app-readonly' },
      makeClaims({
        environment: 'development-operator-scripts-clamp',
        job_workflow_ref: OPERATOR_WF,
        workflow_ref: OPERATOR_WF,
        run_id: '123451',
      })
    );
    expect(defaulted.status).toBe(200);
    const parsedDefaulted = DbMigrationLeaseResultSchema.parse(defaulted.body);
    if (parsedDefaulted.status !== 'ok') throw new Error('expected ok');
    expect(parsedDefaulted.statementTimeoutMs).toBe(30000);
  });

  it('refuses a statement timeout on a migration target and out-of-range timeouts', async () => {
    const migration = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', statementTimeoutMs: 60000 },
      makeClaims()
    );
    expect(migration.status).toBe(400);
    expect(migration.body).toEqual({ status: 'invalid_request' });

    for (const statementTimeoutMs of [
      DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS - 1,
      DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS + 1,
    ]) {
      const outOfRange = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app-readonly', statementTimeoutMs },
        makeClaims({
          environment: 'development-operator-scripts-read',
          job_workflow_ref: OPERATOR_WF,
          workflow_ref: OPERATOR_WF,
        })
      );
      expect(outOfRange.status).toBe(400);
      expect(outOfRange.body).toEqual({ status: 'invalid_request' });
    }
    expect(fakePg.created).toHaveLength(0);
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

  it('keeps failed DB issues out of issued limits and enforces separate per-run (5) and hourly (30) failure caps', async () => {
    const claims = makeClaims({ run_id: '777050' });
    fakePg.createResult = {
      status: 'unavailable',
      errorClass: 'DatabaseError',
      sqlState: '08006',
      detail: 'DatabaseError SQLSTATE 08006: connection failure',
    };

    // Four failed DB attempts exceed both maxPerRun (2) and equal maxPerHour (4) in the fixture
    // policy, yet every attempt returns 503 (never 429) and records its cause in issue_failed.
    for (let i = 0; i < 4; i += 1) {
      const failed = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app' },
        claims
      );
      expect(failed.status).toBe(503);
      expect(failed.body).toMatchObject({ status: 'unavailable' });
    }

    // Once Postgres recovers, the same run still gets its full maxPerRun (2) issued leases.
    fakePg.createResult = { status: 'ok' };
    for (let i = 0; i < 2; i += 1) {
      const ok = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app' },
        claims
      );
      expect(ok.status).toBe(200);
      if (ok.body.status === 'ok') {
        await postJson(
          STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
          { leaseId: ok.body.leaseId },
          claims
        );
      }
    }

    // Repeated 429 run_limit refusals on this run do not insert rows or block other runs' hourly budget.
    for (let i = 0; i < 3; i += 1) {
      const limited = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app' },
        claims
      );
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ status: 'limited', reason: 'run_limit' });
    }

    // Two more distinct runs fill the remaining 2 of the fixture's maxPerHour (4), then a 5th issued
    // lease hits rate_limited.
    for (const runId of ['777051', '777052']) {
      const runClaims = makeClaims({ run_id: runId });
      const ok = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app' },
        runClaims
      );
      expect(ok.status).toBe(200);
      if (ok.body.status === 'ok') {
        await postJson(
          STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
          { leaseId: ok.body.leaseId },
          runClaims
        );
      }
    }

    const rateLimited = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ run_id: '777053' })
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body).toMatchObject({ status: 'limited', reason: 'rate_limited' });

    const failedEvents = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(
            r =>
              JSON.parse(r.event) as {
                type: string;
                data: { outcomeDetail?: string; attributes: Record<string, unknown> };
              }
          )
          .filter(e => e.type === 'ai.kilo.sts.db_migration_lease.issue_failed')
    );
    expect(failedEvents).toHaveLength(4);
    expect(failedEvents[0]?.data.outcomeDetail).toBe('unavailable');
    expect(failedEvents[0]?.data.attributes).toMatchObject({
      outcome: 'unavailable',
      errorClass: 'DatabaseError',
      sqlState: '08006',
      detail: 'DatabaseError SQLSTATE 08006: connection failure',
    });
  });

  it('retries a transient connection failure before answering 503', async () => {
    const claims = makeClaims({ run_id: '779001' });
    fakePg.createResult = {
      status: 'unavailable',
      errorClass: 'DatabaseError',
      sqlState: '08006',
      detail: 'DatabaseError SQLSTATE 08006: connection failure',
    };
    const failed = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    expect(failed.status).toBe(503);
    // The initial call and its two quick retries.
    expect(fakePg.created).toHaveLength(3);

    // The one failed row spent none of maxPerRun (2): two leases still issue on this run.
    fakePg.createResult = { status: 'ok' };
    for (let i = 0; i < 2; i += 1) {
      const issued = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app' },
        claims
      );
      expect(issued.status).toBe(200);
      if (issued.body.status === 'ok') {
        await postJson(
          STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
          { leaseId: issued.body.leaseId },
          claims
        );
      }
    }
    const limited = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ status: 'limited', reason: 'run_limit' });
  });

  it('retries a transient connection failure on a drop before scheduling the alarm', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const claims = makeClaims({ run_id: '779002' });
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    fakePg.dropResult = {
      status: 'unavailable',
      errorClass: 'DatabaseError',
      sqlState: '08006',
      detail: 'DatabaseError SQLSTATE 08006: connection failure',
    };
    const failed = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      claims
    );
    expect(failed.status).toBe(503);
    expect(fakePg.dropped).toHaveLength(3);

    const retryAt = (await leaseRow()).drop_retry_at;
    if (retryAt === null) throw new Error('expected a scheduled retry');
    vi.setSystemTime(retryAt);
    fakePg.dropResult = { status: 'dropped' };
    const revoked = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      claims
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ status: 'revoked', leaseId: issued.body.leaseId });
  });

  it('enforces 5 failed attempts per run and 30 per workload per hour before any DB work', async () => {
    fakePg.createResult = {
      status: 'unavailable',
      errorClass: 'Error',
      errno: 'ECONNREFUSED',
      detail: 'Error ECONNREFUSED',
    };

    // Six distinct runs each fail 5 times (30 total). A 6th attempt within each run hits
    // failure_limit (429) without calling Postgres or inserting a row.
    for (let runIdx = 0; runIdx < 6; runIdx += 1) {
      const runClaims = makeClaims({ run_id: `77800${runIdx}` });
      for (let i = 0; i < 5; i += 1) {
        const res = await postJson<DbMigrationLeaseResult>(
          STS_DB_MIGRATION_LEASE_HTTP_PATH,
          { target: 'app' },
          runClaims
        );
        expect(res.status).toBe(503);
      }
      const pgCallsBefore = fakePg.created.length;
      const sixthInRun = await postJson<DbMigrationLeaseResult>(
        STS_DB_MIGRATION_LEASE_HTTP_PATH,
        { target: 'app' },
        runClaims
      );
      expect(sixthInRun.status).toBe(429);
      expect(sixthInRun.body).toMatchObject({ status: 'limited', reason: 'failure_limit' });
      expect(Number(sixthInRun.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(fakePg.created).toHaveLength(pgCallsBefore);
    }

    // A 7th fresh run hits the 30/hour workload failure cap before touching Postgres or SQLite.
    const pgCallsBeforeHourlyCap = fakePg.created.length;
    const seventhRun = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ run_id: '778099' })
    );
    expect(seventhRun.status).toBe(429);
    expect(seventhRun.body).toMatchObject({ status: 'limited', reason: 'failure_limit' });
    expect(Number(seventhRun.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(fakePg.created).toHaveLength(pgCallsBeforeHourlyCap);

    const storedRows = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>('SELECT COUNT(*) AS count FROM db_migration_lease')
          .one()
    );
    expect(storedRows.count).toBe(30);
  });

  it('classifies DB errors strictly from the allowlist and never emits raw error or cause text', () => {
    const pgConnErr = Object.assign(new Error('connection failure on internal-host.example'), {
      name: 'DatabaseError',
      code: '08006',
    });
    expect(classifyDbError(pgConnErr)).toEqual({
      status: 'unavailable',
      errorClass: 'DatabaseError',
      sqlState: '08006',
      detail: 'DatabaseError SQLSTATE 08006: connection failure',
    });

    const authErr = Object.assign(
      new Error('password authentication failed for user "kilo_lease_issuer"'),
      { name: 'DatabaseError', code: '28P01' }
    );
    expect(classifyDbError(authErr)).toEqual({
      status: 'auth_failed',
      errorClass: 'DatabaseError',
      sqlState: '28P01',
      detail: 'DatabaseError SQLSTATE 28P01: password authentication failed',
    });

    const innerCause = Object.assign(
      new Error('raw inner secret-cause-token connect ECONNREFUSED 198.51.100.10:5432'),
      { name: 'SystemError', code: 'ECONNREFUSED' }
    );
    const socketErr = Object.assign(new Error('connect ETIMEDOUT 198.51.100.10:5432'), {
      code: 'ETIMEDOUT',
      cause: innerCause,
    });
    expect(classifyDbError(socketErr)).toEqual({
      status: 'unavailable',
      errorClass: 'Error',
      errno: 'ETIMEDOUT',
      detail: 'Error ETIMEDOUT: timeout (cause: SystemError ECONNREFUSED)',
    });

    // Adversarial credential formats that bypass regex redaction must never leak:
    // passwords with @ or / in URLs, E'...' escapes, dollar quotes, JSON keys, truncated literals,
    // raw cause messages, and hostile error.name values.
    const s1 = `p@ss/w0rd-${crypto.randomUUID().slice(0, 8)}`;
    const s2 = `esc-${crypto.randomUUID().slice(0, 8)}`;
    const s3 = `dollar-${crypto.randomUUID().slice(0, 8)}`;
    const s4 = `json-${crypto.randomUUID().slice(0, 8)}`;
    const s5 = `trunc-${crypto.randomUUID().slice(0, 8)}`;
    const s6 = `cause-${crypto.randomUUID().slice(0, 8)}`;
    const s7 = `name-${crypto.randomUUID().slice(0, 8)}`;
    const hostileCause = Object.assign(new Error(`Connection terminated with ${s6}`), {
      name: `Bad Name ${s7}`,
      code: '08003',
    });
    const adversarial = Object.assign(
      new Error(
        [
          'Connection terminated:',
          `${'postgresql'}://user:${s1}@db.example:5432/postgres`,
          `PASSWORD E'${s2}\\''`,
          `PASSWORD $q$${s3}$q$`,
          `{"password":"${s4}"}`,
          `PASSWORD '${s5}`,
        ].join(' ')
      ),
      { name: `Hostile Error ${s7}`, cause: hostileCause }
    );
    const classified = classifyDbError(adversarial);
    expect(classified).toEqual({
      status: 'unavailable',
      errorClass: 'Error',
      detail: 'Error: Connection terminated (cause: Error SQLSTATE 08003)',
    });
    for (const secret of [s1, s2, s3, s4, s5, s6, s7, 'db.example', 'postgresql']) {
      expect(classified.detail).not.toContain(secret);
      expect(classified.errorClass).not.toContain(secret);
    }

    // Arbitrary unrecognized error message emits only class (no raw message text at all).
    const unknownMsg = new Error('unrecognized diagnostic payload with arbitrary user data');
    expect(classifyDbError(unknownMsg)).toEqual({
      status: 'unavailable',
      errorClass: 'Error',
      detail: 'Error',
    });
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

  it('issues leases with omitted and matching policy identity digests but refuses a mismatch', async () => {
    const stub = getDbMigrationLeaseStub(env, config);
    const request: DbMigrationLeaseIssueRequest = {
      environment: config.environment,
      caller: {
        workload: 'ci-db-migrate-app-test',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: TEST_APP_WF, runId: '999001', runAttempt: '1' },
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
    };

    expect(await stub.issue({ ...request, policyIdentityDigest: 'A'.repeat(43) })).toMatchObject({
      status: 'unavailable',
    });
    expect(fakePg.created).toEqual([]);
    expect(await stub.issue(request)).toMatchObject({ status: 'issued' });
    expect(
      await stub.issue({
        ...request,
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          config.environment,
          'ci-db-migrate-app-test'
        ),
      })
    ).toMatchObject({ status: 'issued' });
    expect(fakePg.created).toHaveLength(2);
  });

  it('consumes fractional attestation exp in the DO and refuses replayed or expired-in-skew jti values', async () => {
    const stub = getDbMigrationLeaseStub(env, config);
    const request: DbMigrationLeaseIssueRequest = {
      environment: config.environment,
      caller: {
        workload: 'ci-db-migrate-app-test',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: TEST_APP_WF, runId: '999100', runAttempt: '1' },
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
    };
    const fractionalExp = Date.now() / 1000 + 300.5;

    expect(
      await stub.issue({
        ...request,
        attestationJti: 'lease-do-fractional-jti',
        attestationExp: fractionalExp,
      })
    ).toMatchObject({ status: 'issued' });
    expect(fakePg.created).toHaveLength(1);

    expect(
      await stub.issue({
        ...request,
        attestationJti: 'lease-do-fractional-jti',
        attestationExp: fractionalExp,
      })
    ).toEqual({ status: 'refused', reason: 'identity_rejected' });
    expect(fakePg.created).toHaveLength(1);

    const boundaryMs = 1_800_000_000_500;
    vi.useFakeTimers();
    vi.setSystemTime(boundaryMs);
    expect(
      await stub.issue({
        ...request,
        requestedAt: boundaryMs,
        attestationJti: 'lease-do-expired-jti',
        attestationExp: 1_799_999_940.5,
      })
    ).toEqual({ status: 'refused', reason: 'identity_rejected' });
    expect(fakePg.created).toHaveLength(1);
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
          clientHost: 'db.abcdefghijklmnopqrst.supabase.co',
          clientPort: 5432,
          clientDatabase: 'postgres',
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
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            config.environment,
            'ci-db-migrate-app-test'
          ),
          caller: {
            workload: 'ci-db-migrate-app-test',
            identity: 'github',
            channel: 'http',
            run: {
              jobWorkflowRef: TEST_APP_WF,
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

  it('refuses a workload with no compiled lease grant, never falling back to the request grant', async () => {
    const result = await getDbMigrationLeaseStub(env, config).issue({
      environment: config.environment,
      caller: {
        workload: 'ci-unknown',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: TEST_APP_WF, runId: '999002', runAttempt: '1' },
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
    expect(result).toEqual({ status: 'refused', reason: 'grant_not_allowed' });
    expect(fakePg.created).toHaveLength(0);
  });

  it('accepts every contract lease target and rejects unknown targets', () => {
    const directTarget = {
      mode: 'direct',
      host: '127.0.0.1',
      port: 5432,
      database: 'postgres',
      user: 'kilo_lease_issuer',
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
      sslMode: 'disable',
    } as const;
    for (const target of DB_MIGRATION_LEASE_TARGETS) {
      expect(() =>
        readConfig({
          ...env,
          DB_MIGRATION_LEASE_TARGETS: JSON.stringify({ [target]: directTarget }),
        })
      ).not.toThrow();
    }
    const allTargets = Object.fromEntries(
      DB_MIGRATION_LEASE_TARGETS.map(target => [target, directTarget])
    );
    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify(allTargets),
      })
    ).not.toThrow();
    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: '{}',
      })
    ).not.toThrow();
    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify({ unknown: directTarget }),
      })
    ).toThrow(/DB_MIGRATION_LEASE_TARGETS is invalid/);
  });

  it('requires operator lease targets to match app transport and client endpoint', () => {
    const appHyperdrive = {
      mode: 'hyperdrive',
      binding: 'DB_MIGRATION_LEASE_APP',
      clientHost: 'db.abcdefghijklmnopqrst.supabase.co',
      clientPort: 5432,
      clientDatabase: 'postgres',
      sslMode: 'verify-full',
    } as const;
    const appDirect = {
      mode: 'direct',
      host: '127.0.0.1',
      port: 5432,
      database: 'postgres',
      user: 'kilo_lease_issuer',
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
      clientHost: 'db.abcdefghijklmnopqrst.supabase.co',
      clientPort: 5432,
      sslMode: 'verify-full',
    } as const;
    const appLoopback = {
      mode: 'direct',
      host: '127.0.0.1',
      port: 5432,
      database: 'postgres',
      user: 'kilo_lease_issuer',
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
      sslMode: 'disable',
    } as const;
    const readTargets = (targets: Record<string, unknown>) =>
      readConfig({ ...env, DB_MIGRATION_LEASE_TARGETS: JSON.stringify(targets) });

    expect(() =>
      readTargets({
        app: appHyperdrive,
        'app-readonly': appHyperdrive,
        'app-dml': appHyperdrive,
      })
    ).not.toThrow();
    expect(() =>
      readTargets({
        app: appDirect,
        'app-readonly': appDirect,
        'app-dml': appDirect,
      })
    ).not.toThrow();
    expect(() => readTargets({ 'app-readonly': appDirect })).not.toThrow();

    for (const [app, divergent] of [
      [appHyperdrive, { ...appHyperdrive, binding: 'DB_MIGRATION_LEASE_UTS' }],
      [appHyperdrive, appDirect],
      [appDirect, { ...appDirect, host: '127.0.0.2' }],
      [appDirect, { ...appDirect, port: 5433 }],
      [appDirect, { ...appDirect, database: 'other' }],
      [appDirect, { ...appDirect, user: 'other_user' }],
      [appDirect, { ...appDirect, passwordSecret: 'DB_MIGRATION_ISSUER_UTS_PASSWORD' }],
    ] as const) {
      expect(() => readTargets({ app, 'app-readonly': divergent })).toThrow(
        /must use the same database transport as app/
      );
    }

    for (const [app, divergent] of [
      [appHyperdrive, { ...appHyperdrive, clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co' }],
      [appHyperdrive, { ...appHyperdrive, clientPort: 5433 }],
      [appDirect, { ...appDirect, clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co' }],
      [appDirect, { ...appDirect, clientPort: 5433 }],
      [appLoopback, { ...appLoopback, sslMode: 'verify-full' }],
    ] as const) {
      expect(() => readTargets({ app, 'app-dml': divergent })).toThrow(
        /must resolve to the same client endpoint as app/
      );
    }
  });

  it('rejects sslMode other than verify-full for non-loopback hosts', () => {
    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify({
          app: {
            mode: 'hyperdrive',
            binding: 'DB_MIGRATION_LEASE_APP',
            clientHost: 'db.abcdefghijklmnopqrst.supabase.co',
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
          uts: {
            mode: 'hyperdrive',
            binding: 'DB_MIGRATION_LEASE_UTS',
            clientHost: 'db.ngggrkxdmuyzmfcuopql.supabase.co',
            clientPort: 5432,
            clientDatabase: 'postgres',
            poolerProjectRef: 'ngggrkxdmuyzmfcuopql',
            sslMode: 'verify-full',
          },
        }),
      })
    ).toThrow(/Unrecognized key.*poolerProjectRef/);

    expect(() =>
      readConfig({
        ...env,
        DB_MIGRATION_LEASE_TARGETS: JSON.stringify({
          uts: {
            mode: 'hyperdrive',
            binding: 'DB_MIGRATION_LEASE_UTS',
            clientHost: 'aws-0-eu-central-1.pooler.supabase.com',
            clientPort: 5432,
            clientDatabase: 'postgres',
            sslMode: 'verify-full',
          },
        }),
      })
    ).toThrow(/must connect directly, not through a Supabase pooler/);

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

describe('db migration client endpoint resolution', () => {
  const configuredTarget = config.dbMigrationLeaseTargets.app;
  if (configuredTarget?.mode !== 'direct') throw new Error('missing direct test migration target');
  const directInput = {
    mode: 'direct',
    host: 'example.test',
    port: 5433,
    database: 'appdb',
    user: 'kilo_lease_issuer',
    clientHost: undefined,
    clientPort: undefined,
    sslMode: 'verify-full',
  } as const;

  const expectConnectionUrl = (
    url: string,
    expected: { host: string; port: number; database: string; sslMode: string }
  ) => {
    const parsed = new URL(url);
    expect(parsed.protocol).toBe('postgresql:');
    expect(parsed.username).toBe('kilo_mig_run');
    expect(parsed.hostname).toBe(expected.host);
    expect(parsed.port).toBe(String(expected.port));
    expect(parsed.pathname).toBe(`/${expected.database}`);
    expect(parsed.searchParams.get('sslmode')).toBe(expected.sslMode);
  };

  it('resolves hyperdrive targets from their client fields', () => {
    const target = DbMigrationTargetConfigSchema.parse({
      mode: 'hyperdrive',
      binding: 'DB_MIGRATION_LEASE_APP',
      clientHost: 'example.test',
      clientPort: 6543,
      clientDatabase: 'appdb',
      sslMode: 'verify-full',
    });
    expect(resolveMigrationClientEndpoint(target)).toEqual({
      host: 'example.test',
      port: 6543,
      database: 'appdb',
      sslMode: 'verify-full',
    });
    expectConnectionUrl(buildMigrationConnectionUrl(target, 'kilo_mig_run', 'fixture'), {
      host: 'example.test',
      port: 6543,
      database: 'appdb',
      sslMode: 'verify-full',
    });
  });

  it('resolves direct targets and client overrides for validation and URL construction', () => {
    const direct = DbMigrationTargetConfigSchema.parse({ ...configuredTarget, ...directInput });
    expect(resolveMigrationClientEndpoint(direct)).toEqual({
      host: 'example.test',
      port: 5433,
      database: 'appdb',
      sslMode: 'verify-full',
    });
    expectConnectionUrl(buildMigrationConnectionUrl(direct, 'kilo_mig_run', 'fixture'), {
      host: 'example.test',
      port: 5433,
      database: 'appdb',
      sslMode: 'verify-full',
    });

    const overridden = DbMigrationTargetConfigSchema.parse({
      ...configuredTarget,
      ...directInput,
      host: 'localhost',
      clientHost: 'example.test',
      clientPort: 6543,
    });
    expect(resolveMigrationClientEndpoint(overridden)).toEqual({
      host: 'example.test',
      port: 6543,
      database: 'appdb',
      sslMode: 'verify-full',
    });
    expectConnectionUrl(buildMigrationConnectionUrl(overridden, 'kilo_mig_run', 'fixture'), {
      host: 'example.test',
      port: 6543,
      database: 'appdb',
      sslMode: 'verify-full',
    });
  });

  it('validates direct-mode client overrides against the resolved endpoint', () => {
    expect(() =>
      DbMigrationTargetConfigSchema.parse({
        ...configuredTarget,
        ...directInput,
        host: 'localhost',
        clientHost: 'example.test',
        sslMode: 'disable',
      })
    ).toThrow(/sslMode must be verify-full for non-loopback hosts/);

    expect(() =>
      DbMigrationTargetConfigSchema.parse({
        ...configuredTarget,
        ...directInput,
        host: 'localhost',
        clientHost: 'aws-0-eu-central-1.pooler.supabase.com',
      })
    ).toThrow(/must connect directly, not through a Supabase pooler/);

    expect(
      DbMigrationTargetConfigSchema.parse({
        ...configuredTarget,
        ...directInput,
        host: 'localhost',
        clientHost: 'localhost',
        clientPort: 6543,
        sslMode: 'disable',
      })
    ).toMatchObject({ clientHost: 'localhost', clientPort: 6543, sslMode: 'disable' });
  });

  it('rejects Supabase pooler hostnames with trailing DNS root dots in every host field', () => {
    const rejectedHosts = [
      'aws-0-eu-central-1.pooler.supabase.com.',
      'aws-0-eu-central-1.pooler.supabase.co.',
      'pooler.supabase.com.',
      'pooler.supabase.co.',
      'AWS-0-EU-CENTRAL-1.POOLER.SUPABASE.COM.',
      'aws-0-eu-central-1.pooler.supabase.com...',
    ];
    for (const poolerHost of rejectedHosts) {
      expect(() =>
        DbMigrationTargetConfigSchema.parse({
          mode: 'hyperdrive',
          binding: 'DB_MIGRATION_LEASE_APP',
          clientHost: poolerHost,
          clientPort: 5432,
          clientDatabase: 'postgres',
          sslMode: 'verify-full',
        })
      ).toThrow(/must connect directly, not through a Supabase pooler/);

      expect(() =>
        DbMigrationTargetConfigSchema.parse({
          ...configuredTarget,
          ...directInput,
          host: poolerHost,
        })
      ).toThrow(/must connect directly, not through a Supabase pooler/);

      expect(() =>
        DbMigrationTargetConfigSchema.parse({
          ...configuredTarget,
          ...directInput,
          host: 'db.ngggrkxdmuyzmfcuopql.supabase.co',
          clientHost: poolerHost,
        })
      ).toThrow(/must connect directly, not through a Supabase pooler/);
    }

    const acceptedHosts = [
      'db.ngggrkxdmuyzmfcuopql.supabase.co',
      'db.ngggrkxdmuyzmfcuopql.supabase.co.',
      'aws-0-eu-central-1.pooler.supabase.com.example.test',
    ];
    for (const host of acceptedHosts) {
      expect(
        DbMigrationTargetConfigSchema.parse({
          mode: 'hyperdrive',
          binding: 'DB_MIGRATION_LEASE_APP',
          clientHost: host,
          clientPort: 5432,
          clientDatabase: 'postgres',
          sslMode: 'verify-full',
        }).clientHost
      ).toBe(host);

      expect(
        DbMigrationTargetConfigSchema.parse({
          ...configuredTarget,
          ...directInput,
          host,
        })
      ).toMatchObject({ host });
    }
  });
});

const leaseRow = () =>
  runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{
        state: string;
        drop_cause: string | null;
        drop_retry_at: number | null;
        drop_attempts: number;
        pending_drop: string | null;
      }>(
        'SELECT state, drop_cause, drop_retry_at, drop_attempts, pending_drop FROM db_migration_lease'
      )
      .one()
  );

const droppedEvents = () =>
  runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(
        row =>
          JSON.parse(row.event) as {
            type: string;
            data: { outcome: string; outcomeDetail?: string };
          }
      )
      .filter(event => event.type === 'ai.kilo.sts.db_migration_lease.dropped')
      .map(event => `${event.data.outcome}:${event.data.outcomeDetail ?? ''}`)
  );

const droppedEventAttributes = () =>
  runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(
        row =>
          JSON.parse(row.event) as {
            type: string;
            data: { attributes: Record<string, unknown> };
          }
      )
      .filter(event => event.type === 'ai.kilo.sts.db_migration_lease.dropped')
      .map(event => event.data.attributes)
  );

/** The KV keys of confirmed drops still owed an audit row. */
const pendingDropKeys = () =>
  runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
    [...state.storage.kv.list({ prefix: 'db-migration-lease:pending-drop:' })].map(([key]) => key)
  );

const directCaller = (runId: string) => ({
  workload: 'ci-db-migrate-app-test',
  identity: 'github' as const,
  channel: 'http' as const,
  run: { jobWorkflowRef: TEST_APP_WF, runId, runAttempt: '1' },
});

describe('db migration lease drop and create races', () => {
  const grant = {
    grant: 'db-migration-lease' as const,
    target: 'app' as const,
    ttlSeconds: 900,
    maxPerRun: 2,
    maxPerHour: 6,
  };

  it('retries the drop of an unconfirmed lease and answers revoked only once Postgres confirms it', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);

    const claims = makeClaims({ run_id: '889001' });
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      claims
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    // The drop keeps failing; 24 hours past expiry the alarm gives up and marks the lease
    // unconfirmed, which is not a confirmed drop.
    fakePg.dropResult = { status: 'unavailable', detail: 'SQLSTATE 08006' };
    vi.setSystemTime(start + 301_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    vi.setSystemTime(start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    const unconfirmed = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql.exec<{ state: string }>('SELECT state FROM db_migration_lease').one()
          .state
    );
    expect(unconfirmed).toBe('unconfirmed');

    // Still failing: no idempotent success for a lease whose role may exist.
    const dropsBefore = fakePg.dropped.length;
    const failed = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      claims
    );
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
    });
    expect(fakePg.dropped.length).toBe(dropsBefore + 1);

    const inBackoff = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      claims
    );
    const retryAt = (await leaseRow()).drop_retry_at;
    if (retryAt === null) throw new Error('expected a scheduled retry');
    expect(inBackoff.body).toEqual({
      status: 'unavailable',
      retryAfterSeconds: Math.ceil((retryAt - Date.now()) / 1_000),
    });
    expect(fakePg.dropped.length).toBe(dropsBefore + 1);

    // Postgres confirms the drop when the retry comes due.
    vi.setSystemTime(retryAt);
    fakePg.dropResult = { status: 'dropped' };
    const revoked = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      claims
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ status: 'revoked', leaseId: issued.body.leaseId });
    expect(fakePg.dropped.length).toBe(dropsBefore + 2);

    const dropped = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ state: string; drop_cause: string | null }>(
            'SELECT state, drop_cause FROM db_migration_lease'
          )
          .one()
    );
    expect(dropped).toEqual({ state: 'dropped', drop_cause: null });
  });

  it('shares one Postgres drop between concurrent revokes of the same lease', async () => {
    const gated = new GatedPostgresClient();
    DbMigrationLeaseDO.postgresClient = gated;
    const claims = makeClaims({ run_id: '889101' });
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      claims
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    const outcomes = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      async instance => {
        const request = {
          environment: config.environment,
          caller: directCaller('889101'),
          leaseId: issued.body.status === 'ok' ? issued.body.leaseId : '',
        };
        const first = instance.revoke(request);
        await gated.dropEntered.promise;
        const second = instance.revoke(request);
        gated.dropRelease.resolve();
        return await Promise.all([first, second]);
      }
    );
    expect(outcomes).toEqual([{ status: 'revoked' }, { status: 'revoked' }]);
    expect(gated.dropped).toEqual([issued.body.status === 'ok' ? issued.body.roleName : '']);
  });

  it('arms the recovery alarm before the Postgres create and keeps the creating slot out of the alarm', async () => {
    const observed = new ObservedCreateClient();
    DbMigrationLeaseDO.postgresClient = observed;
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);

    let armedAt: number | null = null;
    let stateDuringAlarm = '';
    const result = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      async (instance, state) => {
        observed.observer = async () => {
          armedAt = await state.storage.getAlarm();
          // The alarm fires at the pending row's budget while the create is still running.
          vi.setSystemTime(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + 1);
          await instance.alarm();
          stateDuringAlarm = state.storage.sql
            .exec<{ state: string }>('SELECT state FROM db_migration_lease')
            .one().state;
          vi.setSystemTime(start);
          observed.observer = null;
        };
        return await instance.issue({
          environment: config.environment,
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            config.environment,
            'ci-db-migrate-app-test'
          ),
          caller: directCaller('990001'),
          grant,
          ttlSeconds: grant.ttlSeconds,
          requestedAt: start,
        });
      }
    );

    expect(armedAt).toBe(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS);
    expect(stateDuringAlarm).toBe('pending');
    expect(result.status).toBe('issued');
    expect(observed.created).toHaveLength(1);
  });

  it('keeps an ambiguous create that failed near its budget owed for the whole window', async () => {
    const observed = new ObservedCreateClient();
    DbMigrationLeaseDO.postgresClient = observed;
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    observed.createResult = { status: 'unavailable', detail: 'timeout' };
    observed.observer = async () => {
      // The create spends almost the whole budget and then fails: it may still commit.
      vi.setSystemTime(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS - 1_000);
    };

    const result = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      async instance =>
        await instance.issue({
          environment: config.environment,
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            config.environment,
            'ci-db-migrate-app-test'
          ),
          caller: directCaller('889210'),
          grant,
          ttlSeconds: grant.ttlSeconds,
          requestedAt: start,
        })
    );
    expect(result.status).toBe('unavailable');
    expect(await leaseRow()).toMatchObject({
      state: 'failed',
      drop_cause: 'late',
      drop_attempts: 0,
    });

    // A `gone` just past the budget still races the create's last statement.
    observed.dropResult = { status: 'gone' };
    vi.setSystemTime(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({
      drop_cause: 'late',
      drop_attempts: 0,
      drop_retry_at: start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + DB_LEASE_QUERY_TIMEOUT_MS,
    });

    vi.setSystemTime(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + DB_LEASE_QUERY_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ drop_cause: null });
  });
});

describe('db migration lease drop ambiguity and audit', () => {
  it('keeps an ambiguous create owed until its budget plus one statement passes', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    fakePg.createResult = { status: 'unavailable', detail: 'timeout' };
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ run_id: '889201' })
    );
    expect(issued.status).toBe(503);
    expect(await leaseRow()).toMatchObject({
      state: 'failed',
      drop_cause: 'late',
      drop_attempts: 0,
    });

    // A `gone` inside the issue budget plus one statement may race a create that still commits.
    fakePg.dropResult = { status: 'gone' };
    vi.setSystemTime(start + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({
      drop_cause: 'late',
      drop_attempts: 0,
      drop_retry_at: start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + DB_LEASE_QUERY_TIMEOUT_MS,
    });

    // Past that window no create can commit: the drop ends the row.
    vi.setSystemTime(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + DB_LEASE_QUERY_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ drop_cause: null });
  });

  it('leaves a confirmed drop owed when its audit row cannot be committed', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889202' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    const prepareAppend = vi
      .spyOn(AuditLog.prototype, 'prepareAppend')
      .mockRejectedValueOnce(new Error('queue down'));
    vi.setSystemTime(start + 301_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    prepareAppend.mockRestore();
    // Postgres dropped the login, but the row and its audit row must commit together: the row
    // stays owed and waits out the first drop backoff rather than retrying at once.
    expect(await leaseRow()).toMatchObject({
      state: 'active',
      drop_cause: 'expired',
      drop_attempts: 1,
      drop_retry_at: start + 331_000,
    });

    vi.setSystemTime(start + 335_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ state: 'dropped', drop_cause: null });
    expect(await droppedEvents()).toEqual(['success:expired']);
  });

  it('records a gone for an active lease as dropped at once', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ run_id: '889212' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    fakePg.dropResult = { status: 'gone' };
    // Inside the create window, but this lease became active long before it: nothing is in flight.
    vi.setSystemTime(start + 1_000);
    const revoked = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      makeClaims({ run_id: '889212' })
    );
    expect(revoked.status).toBe(200);
    expect(await leaseRow()).toMatchObject({ state: 'dropped', drop_cause: null });
  });

  it('leaves a lease owed when its give-up cannot be audited', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889213' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    fakePg.dropResult = { status: 'unavailable', detail: 'SQLSTATE 08006' };
    vi.setSystemTime(start + 301_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ drop_attempts: 1 });

    const giveUpAt = start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS;
    vi.setSystemTime(giveUpAt);
    const prepareAppend = vi
      .spyOn(AuditLog.prototype, 'prepareAppend')
      .mockRejectedValueOnce(new Error('queue down'));
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    prepareAppend.mockRestore();
    // Clearing the drop cause without its audit row would lose the record: the row stays owed.
    expect(await leaseRow()).toMatchObject({
      state: 'active',
      drop_cause: 'expired',
      drop_attempts: 2,
      drop_retry_at: giveUpAt + 60_000,
    });

    vi.setSystemTime(giveUpAt + 60_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ state: 'unconfirmed', drop_cause: null });
    expect(await droppedEvents()).toEqual(['failure:drop_failed', 'failure:unconfirmed']);
  });

  it('audits the run attempt that revoked the lease, not the one that issued it', async () => {
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app' },
      makeClaims({ run_id: '889301', run_attempt: '1' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    // A later attempt of the same run revokes it: the drop's audit row names that attempt.
    const revoked = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      makeClaims({ run_id: '889301', run_attempt: '2' })
    );
    expect(revoked.status).toBe(200);

    const events = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(
            row =>
              JSON.parse(row.event) as {
                type: string;
                data: { attributes: Record<string, unknown> };
              }
          )
          .filter(event => event.type === 'ai.kilo.sts.db_migration_lease.dropped')
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.data.attributes).toMatchObject({ runId: '889301', runAttempt: '2' });
  });

  it('commits a confirmed drop whose audit failed even after its lease is unconfirmed', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const claims = makeClaims({ run_id: '889302' });
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      claims
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    // The drops keep failing; past the cleanup window the alarm gives up on the row, which then
    // owes no drop on its own state.
    fakePg.dropResult = { status: 'unavailable', detail: 'SQLSTATE 08006' };
    vi.setSystemTime(start + 301_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    const giveUpAt = start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS;
    vi.setSystemTime(giveUpAt);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ state: 'unconfirmed', drop_cause: null });

    // Postgres confirms the drop, but its audit row cannot commit: the pending entry keeps it.
    fakePg.dropResult = { status: 'gone' };
    const prepareAppend = vi
      .spyOn(AuditLog.prototype, 'prepareAppend')
      .mockRejectedValueOnce(new Error('queue down'));
    const failed = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      claims
    );
    prepareAppend.mockRestore();
    expect(failed.status).toBe(503);
    const pending = await leaseRow();
    expect(pending).toMatchObject({ state: 'unconfirmed', drop_cause: null, drop_attempts: 2 });
    expect(pending.pending_drop).not.toBeNull();
    expect(JSON.parse(pending.pending_drop ?? 'null')).toMatchObject({
      result: 'gone',
      cause: 'caller',
    });
    expect(await pendingDropKeys()).toEqual([]);

    // The alarm retries the confirmed drop and commits its state with the audit row.
    vi.setSystemTime(giveUpAt + 60_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({
      state: 'dropped',
      drop_cause: null,
      pending_drop: null,
    });
    expect(await pendingDropKeys()).toEqual([]);
    expect(await droppedEvents()).toEqual([
      'failure:drop_failed',
      'failure:unconfirmed',
      'success:caller',
    ]);
  });

  it('does not give up on a lease whose drop is confirmed while the alarm awaits another pending drop', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const pendingIssued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889320' })
    );
    if (pendingIssued.body.status !== 'ok') throw new Error('expected an issued lease');
    const pendingLeaseId = pendingIssued.body.leaseId;
    const owedIssued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889321' })
    );
    if (owedIssued.body.status !== 'ok') throw new Error('expected an issued lease');
    const owedLeaseId = owedIssued.body.leaseId;

    const giveUpAt = start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS;
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE db_migration_lease SET state = 'unconfirmed', drop_cause = NULL, drop_attempts = 1, drop_retry_at = ?, pending_drop = ? WHERE lease_id = ?",
        giveUpAt,
        JSON.stringify({
          result: 'gone',
          caller: directCaller('889320'),
          cause: 'caller',
        }),
        pendingLeaseId
      );
      state.storage.sql.exec(
        "UPDATE db_migration_lease SET state = 'active', drop_cause = 'expired', drop_attempts = 1, drop_retry_at = ?, expires_at = ? WHERE lease_id = ?",
        start + 301_000,
        start + 301_000,
        owedLeaseId
      );
    });
    vi.setSystemTime(giveUpAt);

    // The alarm's first pending-drop audit is held so a revoke can confirm the other lease's drop
    // and fail to commit its audit row while the alarm still holds the pre-loop snapshot.
    const originalPrepare = AuditLog.prototype.prepareAppend;
    const firstAuditEntered = Promise.withResolvers<void>();
    const firstAuditRelease = Promise.withResolvers<void>();
    let auditCalls = 0;
    const prepareAppend = vi
      .spyOn(AuditLog.prototype, 'prepareAppend')
      .mockImplementation(async function (
        this: AuditLog,
        stream: string,
        events: Parameters<AuditLog['prepareAppend']>[1]
      ) {
        const call = (auditCalls += 1);
        if (call === 1) {
          firstAuditEntered.resolve();
          await firstAuditRelease.promise;
        }
        if (call === 2) throw new Error('queue down');
        return await originalPrepare.call(this, stream, events);
      });

    let revoked: Awaited<ReturnType<DbMigrationLeaseDO['revoke']>> | undefined;
    try {
      revoked = await runInDurableObject(getDbMigrationLeaseStub(env, config), async instance => {
        const alarm = instance.alarm();
        await firstAuditEntered.promise;
        const result = await instance.revoke({
          environment: config.environment,
          caller: directCaller('889321'),
          leaseId: owedLeaseId,
        });
        firstAuditRelease.resolve();
        await alarm;
        return result;
      });
    } finally {
      firstAuditRelease.resolve();
      prepareAppend.mockRestore();
    }
    expect(revoked).toMatchObject({ status: 'unavailable' });

    const target = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{
            state: string;
            drop_cause: string | null;
            drop_retry_at: number | null;
            drop_attempts: number;
            pending_drop: string | null;
          }>(
            'SELECT state, drop_cause, drop_retry_at, drop_attempts, pending_drop FROM db_migration_lease WHERE lease_id = ?',
            owedLeaseId
          )
          .one()
    );
    expect(target).toMatchObject({
      state: 'active',
      drop_cause: 'expired',
      drop_attempts: 2,
    });
    expect(target.drop_retry_at).toBe(giveUpAt + 60_000);
    expect(target.pending_drop).not.toBeNull();
    expect(await droppedEvents()).toEqual(['success:caller']);

    // Its next retry commits the confirmed drop with its audit row instead of giving up on it.
    vi.setSystemTime(giveUpAt + 60_001);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    const dropped = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ state: string; drop_cause: string | null; pending_drop: string | null }>(
            'SELECT state, drop_cause, pending_drop FROM db_migration_lease WHERE lease_id = ?',
            owedLeaseId
          )
          .one()
    );
    expect(dropped).toEqual({ state: 'dropped', drop_cause: null, pending_drop: null });
    expect(await droppedEvents()).toEqual(['success:caller', 'success:expired']);
  });

  it('lazily imports a pre-deploy KV pending drop into the lease row on alarm', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const claims = makeClaims({ run_id: '889310' });
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      claims
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    const slot = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) => {
        const row = state.storage.sql
          .exec<{ slot: number }>('SELECT slot FROM db_migration_lease')
          .one();
        state.storage.sql.exec(
          "UPDATE db_migration_lease SET state = 'unconfirmed', ended_at = ? WHERE slot = ?",
          start,
          row.slot
        );
        state.storage.kv.put(`db-migration-lease:pending-drop:${row.slot}`, {
          result: 'gone',
          caller: directCaller('889310'),
          cause: 'caller',
          attempts: 1,
          retryAt: start + 60_000,
        });
        return row.slot;
      }
    );
    expect(await pendingDropKeys()).toEqual([`db-migration-lease:pending-drop:${slot}`]);

    vi.setSystemTime(start + 60_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({
      state: 'dropped',
      drop_cause: null,
      pending_drop: null,
    });
    expect(await pendingDropKeys()).toEqual([]);
    expect(fakePg.dropped).toEqual([]);
    expect(await droppedEvents()).toEqual(['success:caller']);
  });

  it('audits the attempt that started an owed drop when the alarm gives up on it', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889304', run_attempt: '1' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    // The expiry drop fails; a later attempt of the same run starts the lease's next drop, and
    // the alarm gives up on that attempt's drop 24 hours past expiry.
    fakePg.dropResult = { status: 'unavailable', detail: 'SQLSTATE 08006' };
    vi.setSystemTime(start + 301_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    const revoked = await postJson<DbMigrationLeaseRevokeResult>(
      STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
      { leaseId: issued.body.leaseId },
      makeClaims({ run_id: '889304', run_attempt: '2' })
    );
    expect(revoked.status).toBe(503);

    vi.setSystemTime(start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(await leaseRow()).toMatchObject({ state: 'unconfirmed', drop_cause: null });
    expect((await droppedEventAttributes()).at(-1)).toMatchObject({
      runId: '889304',
      runAttempt: '2',
      cause: 'expired',
      result: 'unconfirmed',
    });
  });
});

describe('db migration lease delayed alarm cleanup window', () => {
  it('drops a zero-attempt expired lease past the cleanup window when the alarm is delayed', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889401' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');
    expect(await leaseRow()).toMatchObject({ state: 'active', drop_attempts: 0 });

    // No alarm ran before the 24h cleanup window: the expired row still owes its first attempt.
    vi.setSystemTime(start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));

    expect(fakePg.dropped).toEqual([issued.body.roleName]);
    expect(await leaseRow()).toMatchObject({
      state: 'dropped',
      drop_cause: null,
      drop_attempts: 0,
    });
    expect(await droppedEvents()).toEqual(['success:expired']);
  });

  it('attempts a zero-attempt expired lease past the cleanup window before giving up next alarm', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '889402' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');

    fakePg.dropResult = { status: 'unavailable', detail: 'SQLSTATE 08006' };
    const giveUpAt = start + 301_000 + DB_MIGRATION_LEASE_DROP_CLEANUP_MS;
    vi.setSystemTime(giveUpAt);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));

    expect(fakePg.dropped).toEqual([issued.body.roleName]);
    expect(await leaseRow()).toMatchObject({
      state: 'active',
      drop_cause: 'expired',
      drop_attempts: 1,
    });
    expect(await droppedEvents()).toEqual(['failure:drop_failed']);

    // With one recorded attempt, the next alarm past the window gives up instead of retrying.
    vi.setSystemTime(giveUpAt + 60_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toHaveLength(1);
    expect(await leaseRow()).toMatchObject({
      state: 'unconfirmed',
      drop_cause: null,
      drop_retry_at: null,
      drop_attempts: 1,
    });
    expect(await droppedEvents()).toEqual(['failure:drop_failed', 'failure:unconfirmed']);
  });

  it('drops a zero-attempt crashed pending lease past the cleanup window as failed/late', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    await runInDurableObject(getDbMigrationLeaseStub(env, config), async (instance, state) => {
      const originalPut = state.storage.kv.put.bind(state.storage.kv);
      const putSpy = vi.spyOn(state.storage.kv, 'put').mockImplementation((key, value) => {
        if (key.startsWith('db-migration-lease:grant:')) throw new Error('kv unavailable');
        return originalPut(key, value);
      });
      try {
        await expect(
          instance.issue({
            environment: config.environment,
            caller: {
              workload: 'ci-db-migrate-app-test',
              identity: 'github',
              channel: 'http',
              run: { jobWorkflowRef: TEST_APP_WF, runId: '889403', runAttempt: '1' },
            },
            grant: {
              grant: 'db-migration-lease',
              target: 'app',
              ttlSeconds: 900,
              maxPerRun: 2,
              maxPerHour: 4,
            },
            ttlSeconds: 900,
            requestedAt: Date.now(),
          })
        ).rejects.toThrow('kv unavailable');
      } finally {
        putSpy.mockRestore();
      }
    });
    expect(fakePg.created).toHaveLength(1);
    expect(fakePg.dropped).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'pending', drop_cause: null });

    vi.setSystemTime(
      start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + DB_MIGRATION_LEASE_DROP_CLEANUP_MS + 1
    );
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));

    expect(fakePg.dropped).toEqual([fakePg.created[0]!.roleName]);
    await expect(leaseRow()).resolves.toMatchObject({
      state: 'failed',
      drop_cause: null,
      drop_attempts: 0,
    });
    expect(await droppedEvents()).toEqual(['success:late']);
  });
});

describe('db migration lease grant withdrawal revocation', () => {
  type IssuedLease = Extract<
    Awaited<ReturnType<ReturnType<typeof getDbMigrationLeaseStub>['issue']>>,
    { status: 'issued' }
  >;
  type LeasePolicy = NonNullable<ReturnType<typeof authority.policies.get>>;

  async function issueLease(input: {
    workload: string;
    jobWorkflowRef: string;
    grant: DbMigrationLeaseIssueRequest['grant'];
    ttlSeconds: number;
    statementTimeoutMs?: number;
    runId: string;
  }): Promise<IssuedLease> {
    const result = await getDbMigrationLeaseStub(env, config).issue({
      environment: config.environment,
      caller: {
        workload: input.workload,
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: input.jobWorkflowRef, runId: input.runId, runAttempt: '1' },
      },
      grant: input.grant,
      ttlSeconds: input.ttlSeconds,
      ...(input.statementTimeoutMs === undefined
        ? {}
        : { statementTimeoutMs: input.statementTimeoutMs }),
      requestedAt: Date.now(),
    });
    if (result.status !== 'issued') {
      throw new Error(`expected an issued lease, got ${result.status}`);
    }
    return result;
  }

  const issueAppLease = (runId: string) =>
    issueLease({
      workload: 'ci-db-migrate-app-test',
      jobWorkflowRef: TEST_APP_WF,
      grant: {
        grant: 'db-migration-lease',
        target: 'app',
        ttlSeconds: 900,
        maxPerRun: 2,
        maxPerHour: 4,
      },
      ttlSeconds: 900,
      runId,
    });

  /**
   * A policy index serving one workload's policy as cloned (and optionally mutated), or no
   * policy at all when `mutate` is null: the compiled policy as it stands after a change.
   */
  function indexWithPolicy(
    workload: string,
    mutate: ((policy: LeasePolicy) => void) | null
  ): typeof authority.policies {
    if (mutate === null) {
      return { get: () => null } as unknown as typeof authority.policies;
    }
    const original = authority.policies.get(config.environment, workload);
    if (original === null) throw new Error(`no fixture policy for ${workload}`);
    const policy = JSON.parse(JSON.stringify(original)) as LeasePolicy;
    mutate(policy);
    return {
      get: (_environment: string, name: string) => (name === workload ? policy : null),
    } as unknown as typeof authority.policies;
  }

  const grantSnapshotKeys = () =>
    runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      [...state.storage.kv.list({ prefix: 'db-migration-lease:grant:' })].map(([key]) => key)
    );

  async function expectGrantWithdrawn(roleName: string): Promise<void> {
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped.at(-1)).toBe(roleName);
    const row = await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ state: string; drop_cause: string | null }>(
          'SELECT state, drop_cause FROM db_migration_lease WHERE role_name = ?',
          roleName
        )
        .one()
    );
    expect(row).toMatchObject({ state: 'dropped', drop_cause: null });
    expect(await droppedEvents()).toContain('success:grant_withdrawn');
    expect(await grantSnapshotKeys()).toEqual([]);
  }

  it('drops an active lease in the same alarm when its policy is removed', async () => {
    const issued = await issueAppLease('990001');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', null);
    await expectGrantWithdrawn(issued.roleName);
  });

  it('drops an active lease when its grant is removed or its target changes', async () => {
    const removed = await issueAppLease('990002');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      policy.dynamic = [];
    });
    await expectGrantWithdrawn(removed.roleName);

    DbMigrationLeaseDO.policyIndexOverride = authority.policies;
    const retargeted = await issueAppLease('990003');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      for (const entry of policy.dynamic) {
        if (entry.grant === 'db-migration-lease') entry.target = 'uts';
      }
    });
    await expectGrantWithdrawn(retargeted.roleName);
    expect(fakePg.dropped).toEqual([removed.roleName, retargeted.roleName]);
    expect(removed.roleName).not.toBe(retargeted.roleName);
  });

  it('drops an active lease when its policy identity or TTL ceiling narrows', async () => {
    const identityLease = await issueAppLease('990004');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') {
        // The issuing identity admitted only `workflow_dispatch`; dropping it narrows.
        policy.identity.events = ['push'];
      }
    });
    await expectGrantWithdrawn(identityLease.roleName);

    DbMigrationLeaseDO.policyIndexOverride = authority.policies;
    const ttlLease = await issueAppLease('990005');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      for (const entry of policy.dynamic) {
        if (entry.grant === 'db-migration-lease') entry.ttlSeconds = 300;
      }
    });
    await expectGrantWithdrawn(ttlLease.roleName);
  });

  it('keeps an active lease when its policy identity only widens', async () => {
    const issued = await issueAppLease('990011');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') {
        policy.identity.events = ['workflow_dispatch', 'push'];
        policy.identity.refs = ['refs/heads/main', 'refs/heads/other'];
        policy.identity.jobWorkflowRefs = [...policy.identity.jobWorkflowRefs, OTHER_WF];
      }
    });
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'active', drop_cause: null });
    expect(await grantSnapshotKeys()).toHaveLength(1);

    // Adding a caller-workflow restriction the issuing identity lacked narrows it again.
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') {
        policy.identity.callerWorkflowRefs = [OTHER_WF];
      }
    });
    await expectGrantWithdrawn(issued.roleName);
  });

  it('drops an active lease when its policy adds or removes the direct-workflow binding', async () => {
    const added = await issueAppLease('990013');
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') policy.identity.directWorkflow = true;
    });
    await expectGrantWithdrawn(added.roleName);

    // Removing the binding stops admitting direct runs whose token omits `job_workflow_ref`.
    const direct = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') policy.identity.directWorkflow = true;
    });
    DbMigrationLeaseDO.policyIndexOverride = direct;
    const removed = await issueAppLease('990014');
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([added.roleName]);
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') delete policy.identity.directWorkflow;
    });
    await expectGrantWithdrawn(removed.roleName);
    expect(fakePg.dropped).toEqual([added.roleName, removed.roleName]);
  });

  it('judges per-workflow event overrides by the events the issued workflow still admits', async () => {
    const issued = await issueAppLease('990012');
    // The base events no longer list `workflow_dispatch`, but the issued workflow's override does.
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') {
        policy.identity.events = ['push'];
        policy.identity.jobWorkflowEvents = { [TEST_APP_WF]: ['workflow_dispatch', 'push'] };
      }
    });
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'active', drop_cause: null });

    // The base events still list `workflow_dispatch`, but the override replacing them does not.
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy('ci-db-migrate-app-test', policy => {
      if (policy.identity.kind === 'github-oidc') {
        policy.identity.jobWorkflowEvents = { [TEST_APP_WF]: ['push'] };
      }
    });
    await expectGrantWithdrawn(issued.roleName);
  });

  it('drops an active operator lease when its statement-timeout ceiling narrows', async () => {
    const issued = await issueLease({
      workload: 'ci-prod-operator-read-test',
      jobWorkflowRef: OPERATOR_WF,
      grant: {
        grant: 'db-migration-lease',
        target: 'app-readonly',
        ttlSeconds: 1800,
        maxPerRun: 2,
        maxPerHour: 30,
        defaultStatementTimeoutMs: 120000,
        maxStatementTimeoutMs: 1800000,
      },
      ttlSeconds: 1800,
      statementTimeoutMs: 60000,
      runId: '990006',
    });
    DbMigrationLeaseDO.policyIndexOverride = indexWithPolicy(
      'ci-prod-operator-read-test',
      policy => {
        for (const entry of policy.dynamic) {
          if (entry.grant === 'db-migration-lease') entry.maxStatementTimeoutMs = 30000;
        }
      }
    );
    await expectGrantWithdrawn(issued.roleName);
  });

  it('schedules a periodic revocation check while a lease stays active', async () => {
    const issued = await issueAppLease('990007');
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'active', drop_cause: null });

    const alarmAt = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) => state.storage.getAlarm()
    );
    expect(alarmAt).not.toBeNull();
    expect(alarmAt!).toBeGreaterThan(Date.now());
    expect(alarmAt!).toBeLessThanOrEqual(Date.now() + DB_MIGRATION_LEASE_REVOKE_CHECK_MS + 1_000);
    expect(issued.expiresAt).toBeGreaterThan(Date.now() + DB_MIGRATION_LEASE_REVOKE_CHECK_MS);
  });

  it('revokes a lease whose grant snapshot is missing', async () => {
    const issued = await issueAppLease('990008');
    await runInDurableObject(getDbMigrationLeaseStub(env, config), async (_instance, state) => {
      const keys = [...state.storage.kv.list({ prefix: 'db-migration-lease:grant:' })].map(
        ([key]) => key
      );
      await state.storage.delete(keys);
    });
    await expectGrantWithdrawn(issued.roleName);
  });

  it('revokes a lease whose grant snapshot is unreadable', async () => {
    const issued = await issueAppLease('990009');
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      const key = [...state.storage.kv.list({ prefix: 'db-migration-lease:grant:' })].map(
        ([key]) => key
      )[0]!;
      state.storage.kv.put(key, 'not-a-grant-snapshot');
    });
    await expectGrantWithdrawn(issued.roleName);
  });

  it('leaves a lease pending, not active, when its grant snapshot write fails', async () => {
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    // The snapshot must land before the row turns active: if its write fails, the created role
    // is still owed the deadline/late drop of a pending row, never an active lease without one.
    await runInDurableObject(getDbMigrationLeaseStub(env, config), async (instance, state) => {
      const originalPut = state.storage.kv.put.bind(state.storage.kv);
      const putSpy = vi.spyOn(state.storage.kv, 'put').mockImplementation((key, value) => {
        if (key.startsWith('db-migration-lease:grant:')) throw new Error('kv unavailable');
        return originalPut(key, value);
      });
      try {
        await expect(
          instance.issue({
            environment: config.environment,
            caller: {
              workload: 'ci-db-migrate-app-test',
              identity: 'github',
              channel: 'http',
              run: { jobWorkflowRef: TEST_APP_WF, runId: '990010', runAttempt: '1' },
            },
            grant: {
              grant: 'db-migration-lease',
              target: 'app',
              ttlSeconds: 900,
              maxPerRun: 2,
              maxPerHour: 4,
            },
            ttlSeconds: 900,
            requestedAt: Date.now(),
          })
        ).rejects.toThrow('kv unavailable');
      } finally {
        putSpy.mockRestore();
      }
    });
    expect(fakePg.created).toHaveLength(1);
    expect(fakePg.dropped).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'pending', drop_cause: null });
    expect(await grantSnapshotKeys()).toEqual([]);

    vi.setSystemTime(start + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([fakePg.created[0]!.roleName]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'failed', drop_cause: null });
    expect(await droppedEvents()).toEqual(['success:late']);
  });
});

describe('db migration lease alarm and prune indexes', () => {
  const leaseIndexes = () =>
    runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'db_migration_lease'"
        )
        .toArray()
        .map(row => row.name)
    );

  const queryPlan = (sql: string) =>
    runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .toArray()
        .map(row => row.detail)
    );

  const expectIndexPlan = (plan: string[], index: string) => {
    const detail = plan.join('\n');
    expect(detail).toContain(index);
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).not.toMatch(/\bSCAN db_migration_lease\b(?! USING)/);
  };

  it('creates the additive lease lookup indexes', async () => {
    expect(await leaseIndexes()).toEqual(
      expect.arrayContaining([
        'db_migration_lease_state_expires',
        'db_migration_lease_drop_retry',
        'db_migration_lease_pending_drop_retry',
        'db_migration_lease_prune',
      ])
    );
  });

  it('creates the pending-drop partial index once per schema version, not on every cold start', async () => {
    expect(await leaseIndexes()).toContain('db_migration_lease_pending_drop_retry');

    const schemaVersion = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      (_instance, state) => {
        state.storage.sql.exec('DROP INDEX db_migration_lease_pending_drop_retry');
        return state.storage.kv.get<number>('schema-version');
      }
    );
    expect(typeof schemaVersion).toBe('number');

    // A cold start while schema-version is current skips the migration callback and executes no DDL.
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.abort('test restart')
    ).catch(() => undefined);
    expect(await leaseIndexes()).not.toContain('db_migration_lease_pending_drop_retry');

    // Lowering schema-version commits before restart, then the next cold start recreates the index.
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      state.storage.kv.put('schema-version', (schemaVersion as number) - 1);
    });
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.abort('test migrate restart')
    ).catch(() => undefined);
    expect(await leaseIndexes()).toContain('db_migration_lease_pending_drop_retry');
  });

  it('uses index range scans for alarm expiry updates and scheduling', async () => {
    expectIndexPlan(
      await queryPlan(
        "UPDATE db_migration_lease SET state = 'failed', drop_cause = 'late', drop_retry_at = 0 WHERE state = 'pending' AND expires_at <= 0"
      ),
      'db_migration_lease_state_expires'
    );
    expectIndexPlan(
      await queryPlan(
        "UPDATE db_migration_lease SET drop_cause = 'expired', drop_retry_at = 0 WHERE state = 'active' AND drop_cause IS NULL AND expires_at <= 0"
      ),
      'db_migration_lease_state_expires'
    );
    expectIndexPlan(
      await queryPlan(
        "SELECT expires_at FROM db_migration_lease WHERE state = 'pending' AND drop_cause IS NULL ORDER BY expires_at ASC LIMIT 1"
      ),
      'db_migration_lease_state_expires'
    );
    expectIndexPlan(
      await queryPlan(
        "SELECT expires_at FROM db_migration_lease WHERE state = 'active' AND drop_cause IS NULL ORDER BY expires_at ASC LIMIT 1"
      ),
      'db_migration_lease_state_expires'
    );
  });

  it('uses the partial drop index for owed drops and next retry', async () => {
    expectIndexPlan(
      await queryPlan(
        'SELECT slot FROM db_migration_lease WHERE drop_cause IS NOT NULL AND (drop_retry_at IS NULL OR drop_retry_at <= 0) ORDER BY drop_retry_at ASC, slot ASC LIMIT 10'
      ),
      'db_migration_lease_drop_retry'
    );
    expectIndexPlan(
      await queryPlan(
        'SELECT drop_retry_at FROM db_migration_lease WHERE drop_cause IS NOT NULL ORDER BY drop_retry_at ASC LIMIT 1'
      ),
      'db_migration_lease_drop_retry'
    );
    expectIndexPlan(
      await queryPlan(
        'SELECT drop_retry_at FROM db_migration_lease WHERE pending_drop IS NOT NULL ORDER BY drop_retry_at ASC LIMIT 1'
      ),
      'db_migration_lease_pending_drop_retry'
    );
  });

  it('uses the partial prune index for retention cleanup', async () => {
    expectIndexPlan(
      await queryPlan(
        'SELECT slot, lease_id FROM db_migration_lease WHERE drop_cause IS NULL AND ended_at IS NOT NULL AND ended_at < 0'
      ),
      'db_migration_lease_prune'
    );
  });
});

describe('db migration lease cold-start alarm restoration', () => {
  const START = 1_800_200_000_000;

  async function coldStartAlarm(): Promise<number | null> {
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.abort('test restart')
    ).catch(() => undefined);
    return await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
      state.storage.getAlarm()
    );
  }

  async function seedLeaseRow(input: {
    leaseId?: string;
    state: 'pending' | 'active' | 'failed' | 'unconfirmed' | 'dropped';
    createdAt: number;
    expiresAt: number;
    endedAt?: number | null;
    dropCause?: 'caller' | 'expired' | 'late' | 'grant_withdrawn' | null;
    dropRetryAt?: number | null;
    dropAttempts?: number;
    pendingDrop?: string | null;
  }): Promise<number> {
    const leaseId = input.leaseId ?? '00000000-0000-4000-8000-000000000001';
    return await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO db_migration_lease (lease_id, workload, caller, run_id, run_attempt, target, role_name, state, created_at, expires_at, ended_at, drop_cause, drop_retry_at, drop_attempts, pending_drop)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        leaseId,
        'ci-db-migrate-app-test',
        JSON.stringify(directCaller('990099')),
        '990099',
        '1',
        'app',
        'kilo_mig_990099_seeded',
        input.state,
        input.createdAt,
        input.expiresAt,
        input.endedAt ?? null,
        input.dropCause ?? null,
        input.dropRetryAt ?? null,
        input.dropAttempts ?? 0,
        input.pendingDrop ?? null
      );
      return state.storage.sql
        .exec<{ slot: number }>('SELECT slot FROM db_migration_lease WHERE lease_id = ?', leaseId)
        .one().slot;
    });
  }

  async function clearAuditState(): Promise<void> {
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      for (const table of ['audit_event', 'audit_watermark', 'audit_prune']) {
        state.storage.sql.exec(`DELETE FROM ${table}`);
      }
    });
  }

  it.each([
    ['past', -60_000, 1_000],
    ['future', 7_000, 7_000],
  ] as const)(
    'restores an orphaned pending lease alarm (%s expiresAt) and drops it as late',
    async (_label, expiryOffset, expectedOffset) => {
      vi.useFakeTimers();
      vi.setSystemTime(START);
      await seedLeaseRow({
        state: 'pending',
        createdAt: START - 1_000,
        expiresAt: START + expiryOffset,
      });

      expect(await coldStartAlarm()).toBe(START + expectedOffset);

      vi.setSystemTime(START + expectedOffset);
      await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
      expect(fakePg.dropped).toEqual(['kilo_mig_990099_seeded']);
      await expect(leaseRow()).resolves.toMatchObject({ state: 'failed', drop_cause: null });
      expect(await droppedEvents()).toEqual(['success:late']);
    }
  );

  it('restores the periodic active check and drops an expired lease when the alarm fires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '990101' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');
    const { leaseId, roleName } = issued.body;
    await runInDurableObject(getDbMigrationLeaseStub(env, config), async (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE db_migration_lease SET expires_at = ? WHERE lease_id = ?',
        START + 120_000,
        leaseId
      );
      await state.storage.deleteAlarm();
    });
    await clearAuditState();

    expect(await coldStartAlarm()).toBe(START + DB_MIGRATION_LEASE_REVOKE_CHECK_MS);

    vi.setSystemTime(START + 120_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([roleName]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'dropped', drop_cause: null });
    expect(await droppedEvents()).toEqual(['success:expired']);
  });

  it('restores an immediate expiry alarm for an active lease already past expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const issued = await postJson<DbMigrationLeaseResult>(
      STS_DB_MIGRATION_LEASE_HTTP_PATH,
      { target: 'app', ttlSeconds: 300 },
      makeClaims({ run_id: '990102' })
    );
    if (issued.body.status !== 'ok') throw new Error('expected an issued lease');
    const { leaseId, roleName } = issued.body;
    await runInDurableObject(getDbMigrationLeaseStub(env, config), async (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE db_migration_lease SET expires_at = ? WHERE lease_id = ?',
        START - 60_000,
        leaseId
      );
      await state.storage.deleteAlarm();
    });
    await clearAuditState();

    expect(await coldStartAlarm()).toBe(START + 1_000);

    vi.setSystemTime(START + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([roleName]);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'dropped', drop_cause: null });
    expect(await droppedEvents()).toEqual(['success:expired']);
  });

  it('restores an owed drop immediately and retries it after restart', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    await seedLeaseRow({
      state: 'failed',
      createdAt: START - 7_200_000,
      expiresAt: START - 3_600_000,
      dropCause: 'expired',
      dropRetryAt: null,
    });

    expect(await coldStartAlarm()).toBe(START + 1_000);

    vi.setSystemTime(START + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual(['kilo_mig_990099_seeded']);
    await expect(leaseRow()).resolves.toMatchObject({ state: 'failed', drop_cause: null });
    expect(await droppedEvents()).toEqual(['success:expired']);
  });

  it('preserves a persisted dropRetryAt backoff on cold start', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const retryAt = START + 120_000;
    await seedLeaseRow({
      state: 'failed',
      createdAt: START - 7_200_000,
      expiresAt: START - 3_600_000,
      dropCause: 'expired',
      dropRetryAt: retryAt,
    });

    expect(await coldStartAlarm()).toBe(retryAt);
  });

  it('restores a confirmed-drop audit retry and commits without calling Postgres', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    await seedLeaseRow({
      state: 'unconfirmed',
      createdAt: START - 3_600_000,
      expiresAt: START - 3_600_000,
      endedAt: START - 60_000,
      pendingDrop: JSON.stringify({
        result: 'gone',
        caller: directCaller('990099'),
        cause: 'caller',
      }),
    });

    expect(await coldStartAlarm()).toBe(START + 1_000);

    vi.setSystemTime(START + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({
      state: 'dropped',
      drop_cause: null,
      pending_drop: null,
    });
    expect(await droppedEvents()).toEqual(['success:caller']);
  });

  it('restores a legacy KV pending-drop alarm and imports it without calling Postgres', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const slot = await seedLeaseRow({
      state: 'unconfirmed',
      createdAt: START - 3_600_000,
      expiresAt: START - 3_600_000,
      endedAt: START - 60_000,
    });
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      state.storage.kv.put(`db-migration-lease:pending-drop:${slot}`, {
        result: 'gone',
        caller: directCaller('990099'),
        cause: 'caller',
        attempts: 1,
        retryAt: START,
      });
    });

    expect(await coldStartAlarm()).toBe(START + 1_000);

    vi.setSystemTime(START + 1_000);
    await runDurableObjectAlarm(getDbMigrationLeaseStub(env, config));
    expect(fakePg.dropped).toEqual([]);
    expect(await pendingDropKeys()).toEqual([]);
    await expect(leaseRow()).resolves.toMatchObject({
      state: 'dropped',
      drop_cause: null,
      pending_drop: null,
    });
    expect(await droppedEvents()).toEqual(['success:caller']);
  });

  it('restores an alarm for unrelayed audit rows', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO audit_event (event, created_at) VALUES ('{}', ?)", START);
    });

    expect(await coldStartAlarm()).toBe(START + RELAY_DELAY_MS);
  });

  it('restores an alarm for relayed audit rows awaiting retention pruning', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO audit_event (event, created_at) VALUES ('{}', ?)",
        START - AUDIT_RETENTION_MS + 120_000
      );
      state.storage.sql.exec('INSERT INTO audit_watermark (id, relayed_seq) VALUES (1, 1)');
    });

    expect(await coldStartAlarm()).toBe(START + 120_001);
  });

  it.each([
    ['replaces a stale past alarm', 7_000, -STALE_ALARM_GRACE_MS - 60_000, 7_000],
    ['preserves a live due alarm inside the grace window', 7_000, -5_000, -5_000],
    ['preserves an earlier live alarm', 120_000, 7_000, 7_000],
  ] as const)(
    'cold-start scheduling %s',
    async (_label, expiresOffset, existingOffset, expectedOffset) => {
      vi.useFakeTimers();
      vi.setSystemTime(START);
      await seedLeaseRow({
        state: 'pending',
        createdAt: START - 1_000,
        expiresAt: START + expiresOffset,
      });
      await runInDurableObject(getDbMigrationLeaseStub(env, config), (_instance, state) =>
        state.storage.setAlarm(START + existingOffset)
      );

      expect(await coldStartAlarm()).toBe(START + expectedOffset);
    }
  );

  it('leaves an empty cold-started object unarmed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    expect(await coldStartAlarm()).toBeNull();
  });

  it('recovers alarm scheduling on the next authorized revoke after a transient cold-start setAlarm failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    await seedLeaseRow({
      state: 'pending',
      createdAt: START - 1_000,
      expiresAt: START + 7_000,
    });

    const observed = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      async (_instance, state) => {
        let initialization = Promise.resolve();
        const block = vi.spyOn(state, 'blockConcurrencyWhile').mockImplementation(((
          callback: () => void | Promise<void>
        ) => {
          initialization = Promise.resolve(callback());
          return initialization;
        }) as typeof state.blockConcurrencyWhile);
        const setAlarm = vi
          .spyOn(state.storage, 'setAlarm')
          .mockRejectedValue(new Error('seeded setAlarm failure'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const instance = new DbMigrationLeaseDO(state, env);
          await initialization;
          setAlarm.mockRestore();
          const afterFailedStart = await state.storage.getAlarm();
          const revoked = await instance.revoke({
            environment: config.environment,
            caller: directCaller('990099'),
            leaseId: '00000000-0000-4000-8000-000000000002',
          });
          const recovered = await state.storage.getAlarm();
          return { afterFailedStart, revoked, recovered };
        } finally {
          block.mockRestore();
          setAlarm.mockRestore();
          warn.mockRestore();
        }
      }
    );

    expect(observed.afterFailedStart).toBeNull();
    expect(observed.revoked).toEqual({ status: 'not_found', reason: 'unknown_lease' });
    expect(observed.recovered).toBe(START + 7_000);
  });

  it('does not mask a completed revoke outcome when post-RPC alarm scheduling fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    await seedLeaseRow({
      state: 'unconfirmed',
      createdAt: START - 3_600_000,
      expiresAt: START - 3_600_000,
      endedAt: START - 60_000,
      pendingDrop: JSON.stringify({
        result: 'gone',
        caller: directCaller('990099'),
        cause: 'caller',
      }),
    });

    const observed = await runInDurableObject(
      getDbMigrationLeaseStub(env, config),
      async (instance, state) => {
        const setAlarm = vi
          .spyOn(state.storage, 'setAlarm')
          .mockRejectedValue(new Error('seeded setAlarm failure'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const revoked = await instance.revoke({
            environment: config.environment,
            caller: directCaller('990099'),
            leaseId: '00000000-0000-4000-8000-000000000001',
          });
          const afterFailedSchedule = await state.storage.getAlarm();
          setAlarm.mockRestore();
          const next = await instance.revoke({
            environment: config.environment,
            caller: directCaller('990099'),
            leaseId: '00000000-0000-4000-8000-000000000002',
          });
          const recovered = await state.storage.getAlarm();
          return { revoked, afterFailedSchedule, next, recovered };
        } finally {
          setAlarm.mockRestore();
          warn.mockRestore();
        }
      }
    );

    expect(observed.revoked).toEqual({ status: 'revoked' });
    expect(observed.afterFailedSchedule).toBeNull();
    expect(observed.next).toEqual({ status: 'not_found', reason: 'unknown_lease' });
    expect(observed.recovered).toBe(START + RELAY_DELAY_MS);
    await expect(leaseRow()).resolves.toMatchObject({
      state: 'dropped',
      drop_cause: null,
      pending_drop: null,
    });
  });
});

describe('PgDbMigrationClient error classification', () => {
  it('classifies a socket EPIPE as an ambiguous outcome, not a refusal', () => {
    const pipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(classifyDbError(pipe)).toEqual({
      status: 'unavailable',
      errorClass: 'Error',
      errno: 'EPIPE',
      detail: 'Error EPIPE: socket closed',
    });
  });

  it('closes the socket when the connect is refused', async () => {
    const original = PgDbMigrationClient.createClient;
    const ended: string[] = [];
    PgDbMigrationClient.createClient = async () =>
      ({
        connect: async () => {
          throw new Error('connection refused');
        },
        end: async () => {
          ended.push('end');
        },
      }) as unknown as Awaited<ReturnType<typeof PgDbMigrationClient.createClient>>;
    try {
      const outcome = await new PgDbMigrationClient().createLease(
        {
          mode: 'direct',
          host: '127.0.0.1',
          port: 5432,
          database: 'postgres',
          user: 'kilo_lease_issuer',
          password: 'issuer-password',
        },
        {
          roleName: 'kilo_mig_test',
          passwordVerifier: await scramVerifier('issuer-password'),
          validUntil: new Date(),
          target: 'app',
        }
      );
      expect(outcome.status).toBe('unavailable');
      expect(ended).toEqual(['end']);
    } finally {
      PgDbMigrationClient.createClient = original;
    }
  });

  it('sends the operator access mode and validates statement timeouts before connecting', async () => {
    const original = PgDbMigrationClient.createClient;
    const queries: { text: string; values: string[] }[] = [];
    let created = 0;
    PgDbMigrationClient.createClient = async () => {
      created++;
      return {
        connect: async () => {},
        query: async (config: { text: string; values: string[] }) => {
          queries.push(config);
          return { rows: [] };
        },
        end: async () => {},
      } as unknown as Awaited<ReturnType<typeof PgDbMigrationClient.createClient>>;
    };
    try {
      const connection = {
        mode: 'direct',
        host: '127.0.0.1',
        port: 5432,
        database: 'postgres',
        user: 'kilo_lease_issuer',
        password: 'issuer-password',
      } as const;
      const params = {
        roleName: 'kilo_ro_42_ab12cd34ef56',
        passwordVerifier: await scramVerifier('issuer-password'),
        validUntil: new Date(),
        target: 'app-readonly' as const,
      };
      const client = new PgDbMigrationClient();
      expect(await client.createLease(connection, params)).toEqual({
        status: 'refused',
        detail: 'operator lease requires a statement timeout',
      });
      expect(
        (
          await client.createLease(connection, {
            ...params,
            statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS + 1,
          })
        ).status
      ).toBe('refused');
      expect(
        await client.createLease(connection, {
          ...params,
          target: 'app',
          statementTimeoutMs: 60000,
        })
      ).toEqual({ status: 'refused', detail: 'migration lease takes no statement timeout' });
      expect(created).toBe(0);

      expect(
        (await client.createLease(connection, { ...params, statementTimeoutMs: 60000 })).status
      ).toBe('ok');
      const create = queries.find(query =>
        query.text.startsWith('SELECT kilo_mig_lease.create_operator_lease')
      );
      expect(create?.values[3]).toBe('readonly');
      expect(create?.values[4]).toBe('60000');
    } finally {
      PgDbMigrationClient.createClient = original;
    }
  });

  const stalledConnection: DbMigrationIssuerConnection = {
    mode: 'direct',
    host: '127.0.0.1',
    port: 5432,
    database: 'postgres',
    user: 'kilo_lease_issuer',
    password: 'issuer-password',
  };

  async function createLeaseParams() {
    return {
      roleName: 'kilo_mig_42_ab12cd34ef56',
      passwordVerifier: await scramVerifier('issuer-password'),
      validUntil: new Date(),
      target: 'app' as const,
    };
  }

  function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`operation did not settle within ${ms}ms`)), ms);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  function stubClient(client: {
    connect: () => Promise<void>;
    query: (config: { text: string; values?: string[] }) => Promise<{ rows: unknown[] }>;
    end: () => Promise<void>;
    connection: { stream: { destroy: () => void } };
  }) {
    PgDbMigrationClient.createClient = async () =>
      client as unknown as Awaited<ReturnType<typeof PgDbMigrationClient.createClient>>;
  }

  it('bounds createLease cleanup when client.end() never settles after success', async () => {
    const original = PgDbMigrationClient.createClient;
    const destroy = vi.fn();
    stubClient({
      connect: async () => {},
      query: async () => ({ rows: [] }),
      end: () => new Promise<void>(() => {}),
      connection: { stream: { destroy } },
    });
    try {
      const outcome = await settleWithin(
        new PgDbMigrationClient().createLease(stalledConnection, await createLeaseParams()),
        DB_LEASE_CLOSE_TIMEOUT_MS * 3
      );
      expect(outcome).toEqual({ status: 'ok' });
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledWith();
    } finally {
      PgDbMigrationClient.createClient = original;
    }
  });

  it('bounds createLease cleanup when client.end() never settles after an error', async () => {
    const original = PgDbMigrationClient.createClient;
    const destroy = vi.fn();
    stubClient({
      connect: async () => {},
      query: async config => {
        if (config.text.startsWith('SELECT kilo_mig_lease.create_lease')) {
          throw new Error('write failed');
        }
        return { rows: [] };
      },
      end: () => new Promise<void>(() => {}),
      connection: { stream: { destroy } },
    });
    try {
      const outcome = await settleWithin(
        new PgDbMigrationClient().createLease(stalledConnection, await createLeaseParams()),
        DB_LEASE_CLOSE_TIMEOUT_MS * 3
      );
      expect(outcome.status).toBe('unavailable');
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledWith();
    } finally {
      PgDbMigrationClient.createClient = original;
    }
  });

  it('bounds dropLease cleanup when client.end() never settles', async () => {
    const original = PgDbMigrationClient.createClient;
    const destroy = vi.fn();
    stubClient({
      connect: async () => {},
      query: async config => {
        if (config.text.includes('drop_lease($1) AS outcome')) {
          return { rows: [{ outcome: 'dropped' }] };
        }
        return { rows: [] };
      },
      end: () => new Promise<void>(() => {}),
      connection: { stream: { destroy } },
    });
    try {
      const outcome = await settleWithin(
        new PgDbMigrationClient().dropLease(stalledConnection, 'kilo_mig_42_ab12cd34ef56'),
        DB_LEASE_CLOSE_TIMEOUT_MS * 3
      );
      expect(outcome).toEqual({ status: 'dropped' });
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledWith();
    } finally {
      PgDbMigrationClient.createClient = original;
    }
  });

  it('does not destroy the stream when client.end() settles cleanly or throws synchronously', async () => {
    const original = PgDbMigrationClient.createClient;
    const destroy = vi.fn();
    const ended = vi.fn(async () => {});
    stubClient({
      connect: async () => {},
      query: async () => ({ rows: [] }),
      end: ended,
      connection: { stream: { destroy } },
    });
    try {
      const client = new PgDbMigrationClient();
      expect(await client.createLease(stalledConnection, await createLeaseParams())).toEqual({
        status: 'ok',
      });
      expect(ended).toHaveBeenCalledTimes(1);
      expect(destroy).not.toHaveBeenCalled();

      stubClient({
        connect: async () => {},
        query: async () => ({ rows: [] }),
        end: () => {
          throw new Error('synchronous close failure');
        },
        connection: { stream: { destroy } },
      });
      expect(await client.createLease(stalledConnection, await createLeaseParams())).toEqual({
        status: 'ok',
      });
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      PgDbMigrationClient.createClient = original;
    }
  });
});
