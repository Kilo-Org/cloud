import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { jest as JestGlobal } from '@jest/globals';

// Match the hoisting pattern used by client.test.ts so `pg` is mocked before
// the backfill script imports it.
declare const jest: typeof JestGlobal;

jest.mock('pg', () => {
  const Pool = jest.fn();
  return { __esModule: true, default: { Pool }, Pool };
});

import { Pool } from 'pg';
import { main } from './backfill-org-bot-keys-to-service-account';
import {
  buildOrganizationServiceAccountUserValues,
  organizationServiceAccountsLockKey,
} from './organization-service-account';
import { serviceAccountEmail, serviceAccountUserId } from '../../uts-contracts/src/bot-identities';

const PROVIDER_HASH_SALT = 'd20250815';
const computeHash = (salt: string, pepper: string, payload: string) =>
  crypto
    .createHash('sha256')
    .update(salt + pepper + payload)
    .digest('base64');
const openRouterDownstreamHash = (userId: string) =>
  computeHash(PROVIDER_HASH_SALT, 'henk is a boss', userId);
const vercelDownstreamHash = (userId: string) => computeHash(PROVIDER_HASH_SALT, 'vercel', userId);
const openRouterUpstreamHash = (organizationId: string, userHash: string) =>
  crypto.createHash('sha256').update(`${organizationId}-${userHash}-${userHash}`).digest('hex');

const APP_URL = 'postgres://app.example/db';
const UTS_URL = 'postgres://uts.example/db';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const MISSING_ORG_ID = '22222222-2222-4222-8222-222222222222';
const EXISTING_SA_USER_ID = 'bot-sa-33333333-3333-4333-8333-333333333333';

type QueryRecord = {
  sql: string;
  params: unknown[] | undefined;
};

type QueryResult = {
  rows: Array<Record<string, unknown>>;
  rowCount?: number;
};

type QueryHandler = (sql: string, params: unknown[] | undefined) => QueryResult;

interface FakeClient {
  queries: QueryRecord[];
  readonly released: boolean;
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  release(): void;
}

interface FakePool {
  connectionString: string;
  queries: QueryRecord[];
  clients: FakeClient[];
  on(): void;
  end(): Promise<void>;
  connect(): Promise<FakeClient>;
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
}

const poolConstructor = Pool as unknown as {
  mockReset(): void;
  mockImplementation(handler: (config: { connectionString: string }) => unknown): void;
};

type UnboundOrgRow = {
  org_id: string;
  key_count: string;
};

function createAppHandler(options: {
  liveOrg?: boolean;
  lockedOrg?: boolean;
  existingServiceAccount?: boolean;
}): QueryHandler {
  return (sql, params) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('FROM organizations')) {
      const answer = params?.[0] === ORG_ID && (options.liveOrg ?? true);
      const locked = sql.includes('FOR SHARE');
      const present = locked ? (options.lockedOrg ?? options.liveOrg ?? true) : answer;
      return { rows: present ? [{ id: ORG_ID }] : [] };
    }
    if (sql.includes('FROM organization_service_accounts')) {
      return {
        rows:
          params?.[0] === ORG_ID && options.existingServiceAccount
            ? [{ id: '44444444-4444-4444-8444-444444444444', kilo_user_id: EXISTING_SA_USER_ID }]
            : [],
      };
    }
    return { rows: [] };
  };
}

function createUtsHandler(unboundOrgs: UnboundOrgRow[], boundCount = 0): QueryHandler {
  return sql => {
    if (sql.includes('SELECT org_id::text AS org_id')) {
      return { rows: unboundOrgs };
    }
    if (sql.includes('UPDATE uts.org_bot_keys')) {
      return { rows: [], rowCount: boundCount };
    }
    return { rows: [] };
  };
}

function installPools(appHandler: QueryHandler, utsHandler: QueryHandler) {
  let appPool: FakePool | undefined;
  let utsPool: FakePool | undefined;

  poolConstructor.mockImplementation(function (config: { connectionString: string }) {
    const handler = config.connectionString === APP_URL ? appHandler : utsHandler;
    const queries: QueryRecord[] = [];
    const clients: FakeClient[] = [];

    const pool: FakePool = {
      connectionString: config.connectionString,
      queries,
      clients,
      on() {},
      async end() {},
      async query(sql, params) {
        queries.push({ sql, params });
        return handler(sql, params);
      },
      async connect() {
        const clientQueries: QueryRecord[] = [];
        let released = false;
        const client: FakeClient = {
          queries: clientQueries,
          get released() {
            return released;
          },
          async query(sql, params) {
            clientQueries.push({ sql, params });
            return handler(sql, params);
          },
          release() {
            released = true;
          },
        };
        clients.push(client);
        return client;
      },
    };

    if (config.connectionString === APP_URL) appPool = pool;
    else utsPool = pool;
    return pool;
  });

  return {
    get app(): FakePool {
      if (!appPool) throw new Error('app pool was not created');
      return appPool;
    },
    get uts(): FakePool {
      if (!utsPool) throw new Error('uts pool was not created');
      return utsPool;
    },
  };
}

const originalArgv = [...process.argv];
const originalPostgresUrl = process.env.POSTGRES_URL;
const originalUtsPostgresUrl = process.env.UTS_POSTGRES_URL;
const originalOpenRouterOrgId = process.env.OPENROUTER_ORG_ID;
let logs: string[] = [];
let logSpy: { mockRestore(): void };

beforeEach(() => {
  poolConstructor.mockReset();
  process.env.POSTGRES_URL = APP_URL;
  process.env.UTS_POSTGRES_URL = UTS_URL;
  process.argv = ['node', 'backfill-org-bot-keys-to-service-account.ts'];
  logs = [];
  logSpy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  logSpy.mockRestore();
  process.argv = [...originalArgv];
  if (originalPostgresUrl === undefined) delete process.env.POSTGRES_URL;
  else process.env.POSTGRES_URL = originalPostgresUrl;
  if (originalUtsPostgresUrl === undefined) delete process.env.UTS_POSTGRES_URL;
  else process.env.UTS_POSTGRES_URL = originalUtsPostgresUrl;
  if (originalOpenRouterOrgId === undefined) delete process.env.OPENROUTER_ORG_ID;
  else process.env.OPENROUTER_ORG_ID = originalOpenRouterOrgId;
});

describe('backfill-org-bot-keys-to-service-account', () => {
  it('logs dry-run reuse and missing-organization skips without taking locks', async () => {
    const pools = installPools(
      createAppHandler({ existingServiceAccount: true }),
      createUtsHandler([
        { org_id: ORG_ID, key_count: '2' },
        { org_id: MISSING_ORG_ID, key_count: '1' },
      ])
    );

    await main();

    expect(logs).toContain(
      `[DRY_RUN] org=${ORG_ID} keys=2 -> would reuse active Default Service Account (${EXISTING_SA_USER_ID})`
    );
    expect(logs).toContain(`[SKIP] org=${MISSING_ORG_ID} keys=1 (organization missing or deleted)`);
    expect(pools.app.queries).toHaveLength(3);
    expect(pools.app.clients).toHaveLength(0);
    expect(pools.app.queries.some(record => record.sql.includes('pg_advisory_xact_lock'))).toBe(
      false
    );
    expect(pools.uts.clients).toHaveLength(1);
  });

  it('reuses an existing service account in apply mode without unlocked app reads', async () => {
    process.argv.push('--apply');
    const pools = installPools(
      createAppHandler({ existingServiceAccount: true }),
      createUtsHandler([{ org_id: ORG_ID, key_count: '3' }], 3)
    );

    await main();

    expect(pools.app.queries).toHaveLength(0);
    expect(pools.app.clients).toHaveLength(1);
    const appQueries = pools.app.clients[0]!.queries;
    expect(appQueries.map(record => record.sql)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('BEGIN'),
        expect.stringContaining('pg_advisory_xact_lock'),
        expect.stringContaining('FROM organizations'),
        expect.stringContaining('FROM organization_service_accounts'),
        expect.stringContaining('COMMIT'),
      ])
    );
    expect(appQueries.some(record => record.sql.includes('INSERT INTO'))).toBe(false);
    const lockQuery = appQueries.find(record => record.sql.includes('pg_advisory_xact_lock'));
    expect(lockQuery?.params).toEqual([`org_service_accounts:${ORG_ID.toLowerCase()}`]);

    expect(pools.uts.clients).toHaveLength(2);
    const writeQueries = pools.uts.clients[1]!.queries;
    expect(writeQueries.some(record => record.sql.includes('SET LOCAL ROLE uts_owner'))).toBe(true);
    const updateQuery = writeQueries.find(record => record.sql.includes('UPDATE uts.org_bot_keys'));
    expect(updateQuery?.params).toEqual([EXISTING_SA_USER_ID, ORG_ID]);
    expect(logs).toContain(
      `[APPLY] org=${ORG_ID} bound 3 legacy org_bot_keys row(s) to ${EXISTING_SA_USER_ID}`
    );
  });

  it('creates a default service account atomically in apply mode before binding keys', async () => {
    process.argv.push('--apply');
    delete process.env.OPENROUTER_ORG_ID;
    const pools = installPools(
      createAppHandler({ existingServiceAccount: false }),
      createUtsHandler([{ org_id: ORG_ID, key_count: '4' }], 4)
    );

    await main();

    expect(pools.app.queries).toHaveLength(0);
    const appQueries = pools.app.clients[0]!.queries;
    const userInsert = appQueries.find(record => record.sql.includes('INSERT INTO kilocode_users'));
    const membershipInsert = appQueries.find(record =>
      record.sql.includes('INSERT INTO organization_memberships')
    );
    const accountInsert = appQueries.find(record =>
      record.sql.includes('INSERT INTO organization_service_accounts')
    );
    expect(userInsert).toBeDefined();
    expect(membershipInsert).toBeDefined();
    expect(accountInsert).toBeDefined();
    const botUserId = userInsert?.params?.[0];
    expect(typeof botUserId).toBe('string');
    const saId = accountInsert?.params?.[0];
    expect(typeof saId).toBe('string');
    expect(botUserId).toBe(`bot-sa-${String(saId)}`);
    const lockQuery = appQueries.find(record => record.sql.includes('pg_advisory_xact_lock'));
    expect(lockQuery?.params).toEqual([`org_service_accounts:${ORG_ID.toLowerCase()}`]);
    expect(userInsert?.sql).toContain('openrouter_upstream_safety_identifier');
    expect(userInsert?.sql).toContain('openrouter_downstream_safety_identifier');
    expect(userInsert?.sql).toContain('vercel_downstream_safety_identifier');
    expect(userInsert?.sql).toContain('email_domain');
    expect(userInsert?.params).toHaveLength(12);
    const expectedEmail = serviceAccountEmail(String(saId));
    expect(userInsert?.params?.[1]).toBe(expectedEmail);
    expect(userInsert?.params?.[2]).toBe(expectedEmail);
    expect(userInsert?.params?.[3]).toBe('kilocode.internal');
    expect(userInsert?.params?.[4]).toBe('Default Service Account');
    expect(userInsert?.params?.[5]).toBe('');
    expect(userInsert?.params?.[6]).toBe(true);
    expect(userInsert?.params?.[7]).toMatch(/^[0-9a-f]{64}$/);
    expect(userInsert?.params?.[8]).toBe(`bot_stripe_${String(botUserId)}`);
    expect(userInsert?.params?.[9]).toBeNull();
    expect(userInsert?.params?.[10]).toBe(openRouterDownstreamHash(String(botUserId)));
    expect(userInsert?.params?.[11]).toBe(vercelDownstreamHash(String(botUserId)));
    expect(membershipInsert?.params).toEqual([ORG_ID, botUserId]);
    expect(accountInsert?.params?.slice(1, 3)).toEqual([ORG_ID, botUserId]);
    expect(logs).toContain(
      `[APPLY] org=${ORG_ID} created Default Service Account (${String(botUserId)})`
    );

    expect(pools.uts.clients).toHaveLength(2);
    const updateQuery = pools.uts.clients[1]!.queries.find(record =>
      record.sql.includes('UPDATE uts.org_bot_keys')
    );
    expect(updateQuery?.params).toEqual([botUserId, ORG_ID]);
    expect(logs).toContain(
      `[APPLY] org=${ORG_ID} bound 4 legacy org_bot_keys row(s) to ${String(botUserId)}`
    );
  });

  it('populates provider safety identifiers from OPENROUTER_ORG_ID when set', async () => {
    process.argv.push('--apply');
    process.env.OPENROUTER_ORG_ID = 'synthetic-upstream-org';
    const pools = installPools(
      createAppHandler({ existingServiceAccount: false }),
      createUtsHandler([{ org_id: ORG_ID, key_count: '1' }], 1)
    );

    await main();

    const appQueries = pools.app.clients[0]!.queries;
    const userInsert = appQueries.find(record => record.sql.includes('INSERT INTO kilocode_users'));
    const botUserId = String(userInsert?.params?.[0]);
    const expectedDownstream = openRouterDownstreamHash(botUserId);
    expect(userInsert?.params?.[9]).toBe(
      openRouterUpstreamHash('synthetic-upstream-org', expectedDownstream)
    );
    expect(userInsert?.params?.[10]).toBe(expectedDownstream);
    expect(userInsert?.params?.[11]).toBe(vercelDownstreamHash(botUserId));
  });

  it('generates a distinct 64-hex api token pepper for each service account', () => {
    const firstSaId = '00000000-0000-4000-8000-000000000001';
    const secondSaId = '00000000-0000-4000-8000-000000000002';
    const first = buildOrganizationServiceAccountUserValues({
      kiloUserId: serviceAccountUserId(firstSaId),
      email: serviceAccountEmail(firstSaId),
      googleUserName: 'Default Service Account',
    });
    const second = buildOrganizationServiceAccountUserValues({
      kiloUserId: serviceAccountUserId(secondSaId),
      email: serviceAccountEmail(secondSaId),
      googleUserName: 'Default Service Account',
    });

    expect(first.api_token_pepper).toMatch(/^[0-9a-f]{64}$/);
    expect(second.api_token_pepper).toMatch(/^[0-9a-f]{64}$/);
    expect(first.api_token_pepper).not.toBe(second.api_token_pepper);
  });

  it('lowercases organization ids in advisory lock keys', () => {
    expect(organizationServiceAccountsLockKey('ORG-UPPERCASE-ID')).toBe(
      'org_service_accounts:org-uppercase-id'
    );
  });

  it('skips a missing or deleted organization in apply mode without account queries or UTS writes', async () => {
    process.argv.push('--apply');
    const pools = installPools(
      createAppHandler({ liveOrg: false, lockedOrg: false }),
      createUtsHandler([{ org_id: ORG_ID, key_count: '5' }])
    );

    await main();

    expect(pools.app.queries).toHaveLength(0);
    expect(pools.app.clients).toHaveLength(1);
    const appQueries = pools.app.clients[0]!.queries;
    expect(appQueries.map(record => record.sql)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('BEGIN'),
        expect.stringContaining('pg_advisory_xact_lock'),
        expect.stringContaining('FROM organizations'),
        expect.stringContaining('COMMIT'),
      ])
    );
    expect(
      appQueries.some(record => record.sql.includes('FROM organization_service_accounts'))
    ).toBe(false);
    expect(appQueries.some(record => record.sql.includes('INSERT INTO'))).toBe(false);
    expect(pools.uts.clients).toHaveLength(1);
    expect(logs).toContain(`[SKIP] org=${ORG_ID} keys=5 (organization missing or deleted)`);
    expect(logs).not.toContain(`[SKIP] org=${ORG_ID} deleted concurrently`);
  });
});
