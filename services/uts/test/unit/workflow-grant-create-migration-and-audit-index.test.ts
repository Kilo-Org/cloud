import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getTableName, is, sql, type SQL } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import type { UtsDb } from '../../src/db/client';
import { auditEvents } from '../../src/db/schema';
import type * as Prefetch from '../../src/sso-authority/prefetch';
import type * as SsoAuthorityPorts from '../../src/sso-authority/ports';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import {
  identityStoreWorkflowGrants,
  migrateGitForgeGrant,
  type MigrateGitForgeGrantInput,
} from '../../src/workflow-grants/store';

const mocks = vi.hoisted(() => ({
  resolveOrgAuthorityOrNull: vi.fn(),
  ssoAuthorityForConnection: vi.fn(),
  liveHandleAuthorityTarget: vi.fn(),
  handleAccountId: vi.fn(),
}));

vi.mock('../../src/sso-authority/ports', async importOriginal => {
  const actual = await importOriginal<typeof SsoAuthorityPorts>();
  return {
    ...actual,
    resolveOrgAuthorityOrNull: mocks.resolveOrgAuthorityOrNull,
    ssoAuthorityForConnection: mocks.ssoAuthorityForConnection,
  };
});

vi.mock('../../src/sso-authority/prefetch', async importOriginal => {
  const actual = await importOriginal<typeof Prefetch>();
  return {
    ...actual,
    liveHandleAuthorityTarget: mocks.liveHandleAuthorityTarget,
    handleAccountId: mocks.handleAccountId,
  };
});

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_workflow';
const GITLAB_SCOPE = 'git-token-service:gitlab.credentials.read';
const dialect = new PgDialect();

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function member(orgId: string): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: { id: orgId, name: 'Org', role: 'owner', ssoEnforcement: 'off' },
    sso: { kind: 'not_checked' },
  };
}

function liveSso(orgId: string, connection: string) {
  return {
    kind: 'ok' as const,
    appOrganizationId: orgId,
    orgName: 'Org',
    workosOrganizationId: orgId,
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: [],
    enforcement: 'off' as const,
  };
}

const ports = {
  orgs: async () => ({ outcome: 'ok', organizations: [] }),
  sso: async () => ({ outcome: 'retry' }),
} as unknown as Parameters<typeof identityStoreWorkflowGrants>[1];

function fakeStore() {
  return {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => work({}),
    transaction: async () => ({ outcome: 'invalid_session' }),
  } as unknown as Parameters<typeof identityStoreWorkflowGrants>[0];
}

const createInput = {
  environment: 'development',
  handleHash: new Uint8Array(32).fill(1),
  assertion: {
    jti: '33333333-3333-4333-8333-333333333333',
    jkt: new Uint8Array(32).fill(2),
    expiresAt: new Date(Date.now() + 300_000),
  },
  purpose: 'webhook-trigger',
  requestingWorkload: 'webhook-agent-ingest',
  scopes: ['cloud-agent-next:webhook.session.launch'],
  orgId: ORG,
} as unknown as Parameters<ReturnType<typeof identityStoreWorkflowGrants>['create']>[0];

function migrationInput(): MigrateGitForgeGrantInput {
  return {
    environment: 'development',
    accountId: ACCOUNT,
    scopes: [GITLAB_SCOPE],
    org: ORG,
    authorizedAt: new Date(Date.now() - 60_000).toISOString(),
    idempotencyKey: '33333333-3333-4333-8333-333333333333',
    migratedByWorkload: 'web',
  };
}

type ProbeRow = {
  retired: boolean;
  tombstoned: boolean;
  existing_id: string | null;
  existing_account_id: string | null;
  existing_org_id: string | null;
  existing_purpose: string | null;
  existing_requesting_workload: string | null;
  existing_allowed_scopes: string[] | null;
  existing_status: string | null;
  existing_created_at: string | null;
  existing_server_migration: boolean | null;
};

function probe(overrides: Partial<ProbeRow> = {}): ProbeRow {
  return {
    retired: false,
    tombstoned: false,
    existing_id: null,
    existing_account_id: null,
    existing_org_id: null,
    existing_purpose: null,
    existing_requesting_workload: null,
    existing_allowed_scopes: null,
    existing_status: null,
    existing_created_at: null,
    existing_server_migration: null,
    ...overrides,
  };
}

function migrationDb(row: ProbeRow) {
  const queries: string[] = [];
  const params: unknown[][] = [];
  const tx = {
    select() {
      let table = '';
      let condition: SQL | undefined;
      const builder = {
        from(source: unknown) {
          table = getTableName(source as never);
          return builder;
        },
        where(where: SQL) {
          condition = where;
          return builder;
        },
        limit() {
          return builder;
        },
        for() {
          return builder;
        },
        then<Result = Record<string, unknown>[]>(
          onFulfilled?: (value: Record<string, unknown>[]) => Result
        ) {
          queries.push(`select:${table}:${dialect.sqlToQuery(condition ?? sql`true`).sql}`);
          params.push([]);
          return Promise.resolve([] as Record<string, unknown>[]).then(onFulfilled);
        },
      };
      return builder;
    },
    async execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      const text = compiled.sql;
      queries.push(text);
      params.push(compiled.params);
      if (text.includes('pg_try_advisory_xact_lock_shared')) return { rows: [{ locked: true }] };
      if (text.includes('AS fenced')) return { rows: [{ fenced: false }] };
      if (text.includes('account_status')) {
        return {
          rows: [{ account_status: 'active', not_revoked: true, held: false }],
        };
      }
      if (text.includes('retired_workflow_migrations')) return { rows: [row] };
      return { rows: [] };
    },
  } as unknown as UtsDb;
  return { tx, queries, params };
}

describe('workflow grant create authority overlap', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(member(ORG));
    mocks.ssoAuthorityForConnection.mockResolvedValue(liveSso(ORG, CONNECTION));
    mocks.liveHandleAuthorityTarget.mockResolvedValue({
      accountId: ACCOUNT,
      connection: CONNECTION,
      organization: ORG,
    });
  });

  it('starts organization and connection authority reads concurrently', async () => {
    const authority = deferred<OrgAuthorityAnswer>();
    const sso = deferred<ReturnType<typeof liveSso>>();
    mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);
    mocks.ssoAuthorityForConnection.mockReturnValue(sso.promise);

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const created = grants.create(createInput);
    await flush();
    await flush();

    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledTimes(1);
    expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledTimes(1);
    expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledWith(ports.sso, CONNECTION);

    authority.resolve(member(ORG));
    sso.resolve(liveSso(ORG, CONNECTION));
    await expect(created).resolves.toEqual({ outcome: 'invalid_session' });
  });

  it('keeps absent authority lookups null instead of calling out', async () => {
    mocks.liveHandleAuthorityTarget.mockResolvedValue(null);
    mocks.handleAccountId.mockResolvedValue(null);
    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    await grants.create(createInput);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();

    vi.resetAllMocks();
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(member(ORG));
    mocks.liveHandleAuthorityTarget.mockResolvedValue({
      accountId: ACCOUNT,
      connection: null,
      organization: null,
    });
    await grants.create(createInput);
    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledTimes(1);
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });
});

describe('git-forge migration single probe', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(member(ORG));
  });

  it('reads tombstones and the existing grant in one statement', async () => {
    const db = migrationDb(probe());
    const result = await migrateGitForgeGrant(db.tx, migrationInput(), member(ORG));

    expect(result.outcome).toBe('created');
    const probes = db.queries.filter(query => query.includes('existing_id'));
    expect(probes).toHaveLength(1);
    expect(probes[0]).toContain('retired_workflow_migrations');
    expect(probes[0]).toContain('"revocations"');
    expect(probes[0]).toContain('"workflow_grants"');
    expect(db.queries.some(query => query.trimStart().startsWith('insert into'))).toBe(true);
    expect(db.queries.some(query => query.trimStart().startsWith('INSERT INTO'))).toBe(true);
  });

  it('refuses a retired or tombstoned grant without inserting', async () => {
    for (const row of [probe({ retired: true }), probe({ tombstoned: true })]) {
      const db = migrationDb(row);
      const result = await migrateGitForgeGrant(db.tx, migrationInput(), member(ORG));
      expect(result.outcome).toBe('subject_revoked');
      expect(db.queries.some(query => query.includes('insert into'))).toBe(false);
    }
  });

  it('canonicalizes an uppercase organization UUID on replay and insertion', async () => {
    const existing = probe({
      existing_id: '44444444-4444-4444-8444-444444444444',
      existing_account_id: ACCOUNT,
      existing_org_id: ORG,
      existing_purpose: 'git-forge',
      existing_requesting_workload: 'web',
      existing_allowed_scopes: [GITLAB_SCOPE],
      existing_status: 'active',
      existing_created_at: '2026-01-01 00:00:00+00',
      existing_server_migration: true,
    });
    const replay = migrationDb(existing);
    const replayResult = await migrateGitForgeGrant(
      replay.tx,
      { ...migrationInput(), org: ORG.toUpperCase() },
      member(ORG)
    );
    expect(replayResult.outcome).toBe('created');
    expect(replay.queries.some(query => query.includes('insert into'))).toBe(false);

    const fresh = migrationDb(probe());
    const insertResult = await migrateGitForgeGrant(
      fresh.tx,
      { ...migrationInput(), org: ORG.toUpperCase() },
      member(ORG)
    );
    expect(insertResult.outcome).toBe('created');
    const insertIndex = fresh.queries.findIndex(query =>
      query.trimStart().startsWith('insert into')
    );
    expect(insertIndex).toBeGreaterThanOrEqual(0);
    expect(fresh.params[insertIndex]).toContain(ORG);
    expect(fresh.params[insertIndex]).not.toContain(ORG.toUpperCase());
  });

  it('canonicalizes the organization before resolving authority', async () => {
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(member(ORG));
    const db = migrationDb(probe());
    const store = {
      drizzle: async () => {
        throw new Error('unexpected drizzle call');
      },
      transaction: async <Result>(work: (tx: unknown) => Promise<Result>) => work(db.tx),
    } as unknown as Parameters<typeof identityStoreWorkflowGrants>[0];
    const grants = identityStoreWorkflowGrants(store, ports);
    const result = await grants.migrateGitForgeGrant({
      ...migrationInput(),
      org: ORG.toUpperCase(),
    });
    expect(result.outcome).toBe('created');
    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledWith(ports, ACCOUNT, ORG);
    const insertIndex = db.queries.findIndex(query => query.trimStart().startsWith('insert into'));
    expect(db.params[insertIndex]).toContain(ORG);
  });

  it('derives the same revocation grant id for uppercase and lowercase organization UUIDs', async () => {
    const tombstoneGrantId = async (org: string) => {
      const db = migrationDb(probe());
      const store = {
        drizzle: async () => {
          throw new Error('unexpected drizzle call');
        },
        transaction: async <Result>(work: (tx: unknown) => Promise<Result>) => work(db.tx),
      } as unknown as Parameters<typeof identityStoreWorkflowGrants>[0];
      const grants = identityStoreWorkflowGrants(store, ports);
      await grants.revokeMigratedGitForgeGrant({
        environment: 'development',
        accountId: ACCOUNT,
        revokedByWorkload: 'web',
        idempotencyKey: '33333333-3333-4333-8333-333333333333',
        scopes: [GITLAB_SCOPE],
        org,
      });
      const index = db.queries.findIndex(
        query =>
          query.trimStart().startsWith('insert into') &&
          query.includes('retired_workflow_migrations')
      );
      expect(index).toBeGreaterThanOrEqual(0);
      return db.params[index]?.[0];
    };
    const canonical = await tombstoneGrantId(ORG);
    expect(canonical).toEqual(expect.any(String));
    expect(await tombstoneGrantId(ORG.toUpperCase())).toBe(canonical);
  });

  it('replays only a matching active server-migrated grant and refuses mismatches', async () => {
    const existing = probe({
      existing_id: '44444444-4444-4444-8444-444444444444',
      existing_account_id: ACCOUNT,
      existing_org_id: ORG,
      existing_purpose: 'git-forge',
      existing_requesting_workload: 'web',
      existing_allowed_scopes: [GITLAB_SCOPE],
      existing_status: 'active',
      existing_created_at: '2026-01-01 00:00:00+00',
      existing_server_migration: true,
    });
    const replay = migrationDb(existing);
    expect((await migrateGitForgeGrant(replay.tx, migrationInput(), member(ORG))).outcome).toBe(
      'created'
    );
    expect(replay.queries.some(query => query.includes('insert into'))).toBe(false);

    for (const row of [
      { ...existing, existing_status: 'revoked' },
      { ...existing, existing_account_id: '55555555-5555-4555-8555-555555555555' },
    ]) {
      const db = migrationDb(row);
      const result = await migrateGitForgeGrant(db.tx, migrationInput(), member(ORG));
      expect(result.outcome).toBe('subject_revoked');
      expect(db.queries.some(query => query.includes('insert into'))).toBe(false);
    }
  });
});

const AUDIT_INDEX = 'audit_events_account_type_created_idx';
const AUDIT_INDEX_STATEMENT = `CREATE INDEX CONCURRENTLY "${AUDIT_INDEX}" ON "uts"."audit_events" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);`;

async function migration0139(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0139_audit_events_account_type_created_idx.sql')
  );
  if (!migration) throw new Error('0139 migration is missing from the Drizzle manifest');
  return migration;
}

type RecordedQuery = { text: string; values?: unknown[]; queryMode?: string };

function indexClient(options: {
  relkinds?: Record<string, string>;
  partitions?: { schema: string; name: string; relkind?: string }[];
  valid?: Record<string, boolean>;
  attached?: string[];
}) {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = options.valid ?? {};
  const query = async (
    config: string | { text: string; values?: unknown[]; queryMode?: string },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    queries.push({ text, values: params, queryMode });
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.includes('AS attached')) {
      return { rows: [{ attached: (options.attached ?? []).includes(params?.[1] as string) }] };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const value = valid[params?.[0] as string];
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.includes('FROM pg_catalog.pg_class')) {
      const kind = options.relkinds?.[params?.[0] as string];
      return { rows: kind === undefined ? [] : [{ relkind: kind }] };
    }
    if (text.includes('FROM pg_catalog.pg_inherits')) {
      return { rows: options.partitions ?? [] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

describe('audit_events provenance index', () => {
  it('declares the partial index alongside the relay index', () => {
    const config = getTableConfig(auditEvents);
    expect(config.indexes.map(({ config }) => config.name)).toContain('audit_events_relay_idx');
    const index = config.indexes.find(({ config }) => config.name === AUDIT_INDEX)?.config;
    expect(index).toBeDefined();
    expect(index!.unique).toBe(false);
    expect(index!.method).toBe('btree');
    const columns = index!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['account_id', 'event_type', 'created_at']);
    expect(dialect.sqlToQuery(index!.where!).sql).toBe('(account_id IS NOT NULL)');
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 139);
    expect(entry).toMatchObject({
      idx: 139,
      version: '7',
      tag: '0139_audit_events_account_type_created_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 138);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const text = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(text.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      AUDIT_INDEX_STATEMENT,
    ]);
    expect((await migration0139()).checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds a partitioned index through ON ONLY, per-partition concurrent builds, and attachment', async () => {
    const migration = await migration0139();
    const partitions = [
      { schema: 'uts', name: 'audit_events_20261220' },
      { schema: 'uts', name: 'audit_events_20261221' },
    ];
    const { client, queries, applied } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions,
    });

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === AUDIT_INDEX_STATEMENT)).toBe(false);
    const parent = queries.findIndex(
      query =>
        query.text ===
        `CREATE INDEX "${AUDIT_INDEX}" ON ONLY "uts"."audit_events" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);`
    );
    expect(parent).toBeGreaterThan(-1);
    let previous = parent;
    for (const partition of partitions) {
      const childName = `${AUDIT_INDEX}_${partition.name}`;
      const create = queries.findIndex(
        query =>
          query.text ===
          `CREATE INDEX CONCURRENTLY "${childName}" ON "${partition.schema}"."${partition.name}" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);`
      );
      const attach = queries.findIndex(
        query =>
          query.text ===
          `ALTER INDEX "uts"."${AUDIT_INDEX}" ATTACH PARTITION "${partition.schema}"."${childName}"`
      );
      expect(create).toBeGreaterThan(previous);
      expect(attach).toBeGreaterThan(create);
      previous = attach;
    }
    const insert = queries.findIndex(query =>
      query.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(insert).toBeGreaterThan(previous);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resumes a partial partitioned index build without dropping or redoing attached work', async () => {
    const migration = await migration0139();
    const partitions = [
      { schema: 'uts', name: 'audit_events_20261220' },
      { schema: 'uts', name: 'audit_events_20261221' },
      { schema: 'uts', name: 'audit_events_20261222' },
    ];
    const parentQualified = `"uts"."${AUDIT_INDEX}"`;
    const childName = (partition: { name: string }) => `${AUDIT_INDEX}_${partition.name}`;
    const childQualified = (partition: { schema: string; name: string }) =>
      `"${partition.schema}"."${childName(partition)}"`;
    const { client, queries, applied } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions,
      valid: {
        [parentQualified]: false,
        [childQualified(partitions[0])]: true,
        [childQualified(partitions[1])]: true,
        [childQualified(partitions[2])]: false,
      },
      attached: [`"${partitions[0].schema}"."${partitions[0].name}"`],
    });

    await applyMigrations(client, [migration]);

    expect(
      queries.some(query =>
        query.text.startsWith(`DROP INDEX CONCURRENTLY IF EXISTS ${parentQualified}`)
      )
    ).toBe(false);
    expect(
      queries.some(query => query.text.startsWith(`CREATE INDEX "${AUDIT_INDEX}" ON ONLY`))
    ).toBe(false);
    expect(queries.some(query => query.text.includes(childName(partitions[0])))).toBe(false);
    expect(
      queries.some(query =>
        query.text.startsWith(`CREATE INDEX CONCURRENTLY "${childName(partitions[1])}"`)
      )
    ).toBe(false);
    const dropInvalid = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${childQualified(partitions[2])}`
    );
    const createMissing = queries.findIndex(
      query =>
        query.text ===
        `CREATE INDEX CONCURRENTLY "${childName(partitions[2])}" ON "${partitions[2].schema}"."${partitions[2].name}" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);`
    );
    const attach = (partition: { schema: string; name: string }) =>
      queries.findIndex(
        query =>
          query.text ===
          `ALTER INDEX ${parentQualified} ATTACH PARTITION ${childQualified(partition)}`
      );
    expect(attach(partitions[1])).toBeGreaterThan(-1);
    expect(dropInvalid).toBeGreaterThan(attach(partitions[1]));
    expect(createMissing).toBeGreaterThan(dropInvalid);
    expect(attach(partitions[2])).toBeGreaterThan(createMissing);
    const insert = queries.findIndex(query =>
      query.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(insert).toBeGreaterThan(attach(partitions[2]));
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips building a partitioned index that is already valid', async () => {
    const migration = await migration0139();
    const { client, queries, applied } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions: [{ schema: 'uts', name: 'audit_events_20261220' }],
      valid: { [`"uts"."${AUDIT_INDEX}"`]: true },
    });

    await applyMigrations(client, [migration]);

    expect(
      queries.some(
        query =>
          query.text.startsWith('CREATE INDEX') ||
          query.text.startsWith('ALTER INDEX') ||
          query.text.startsWith('DROP INDEX')
      )
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('rejects sub-partitioned children before creating or altering any index', async () => {
    const migration = await migration0139();
    const { client, queries, applied } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions: [
        { schema: 'uts', name: 'audit_events_202612', relkind: 'p' },
        { schema: 'uts', name: 'audit_events_20261220', relkind: 'r' },
      ],
    });

    await expect(applyMigrations(client, [migration])).rejects.toThrow(
      /does not support sub-partitioned child "uts"\."audit_events_202612"/
    );
    expect(
      queries.some(
        query =>
          query.text.startsWith('CREATE INDEX') ||
          query.text.startsWith('ALTER INDEX') ||
          query.text.startsWith('DROP INDEX')
      )
    ).toBe(false);
    expect(applied).toEqual([]);
  });

  it('caps long and multibyte partition index names to 63 UTF-8 bytes without collisions', async () => {
    const migration = await migration0139();
    const asciiPrefix = 'audit_events_';
    const asciiSuffixLength = 63 - asciiPrefix.length - 1;
    const partitions = [
      { schema: 'uts', name: `${asciiPrefix}${'a'.repeat(asciiSuffixLength)}1`, relkind: 'r' },
      { schema: 'uts', name: `${asciiPrefix}${'a'.repeat(asciiSuffixLength)}2`, relkind: 'r' },
      { schema: 'uts', name: `${'日'.repeat(20)}甲`, relkind: 'r' },
      { schema: 'uts', name: `${'日'.repeat(20)}乙`, relkind: 'r' },
    ];
    expect(partitions.every(partition => Buffer.byteLength(partition.name, 'utf8') <= 63)).toBe(
      true
    );
    const { client, queries } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions,
    });

    await applyMigrations(client, [migration]);

    const childNames = queries
      .map(query => /^CREATE INDEX CONCURRENTLY "((?:[^"]|"")*)"/.exec(query.text)?.[1])
      .filter((name): name is string => name !== undefined);
    expect(childNames).toHaveLength(partitions.length);
    expect(new Set(childNames).size).toBe(partitions.length);
    for (const name of childNames) {
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(63);
      expect(name).toBe(name.toWellFormed());
    }
  });

  it('preserves unique, IF NOT EXISTS, and the index suffix on partitioned child builds', async () => {
    const migration: Migration = {
      name: 'drizzle/9999_unique_partitioned_idx.sql',
      sql: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "idx" ON "uts"."t" USING btree ("c") WHERE (c IS NOT NULL);',
      checksum: 'unique-partitioned',
    };
    const { client, queries } = indexClient({
      relkinds: { '"uts"."t"': 'p' },
      partitions: [{ schema: 'uts', name: 't_20261220', relkind: 'r' }],
    });

    await applyMigrations(client, [migration]);

    expect(queries.map(query => query.text)).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx" ON ONLY "uts"."t" USING btree ("c") WHERE (c IS NOT NULL);'
    );
    expect(queries.map(query => query.text)).toContain(
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "idx_t_20261220" ON "uts"."t_20261220" USING btree ("c") WHERE (c IS NOT NULL);'
    );
  });

  it('builds a valid index directly when a partitioned table has no partitions', async () => {
    const migration = await migration0139();
    const { client, queries, applied } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions: [],
    });

    await applyMigrations(client, [migration]);

    expect(queries.map(query => query.text)).toContain(
      `CREATE INDEX "${AUDIT_INDEX}" ON "uts"."audit_events" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);`
    );
    expect(queries.some(query => query.text.startsWith('ALTER INDEX'))).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('replaces an invalid partitioned index when a partitioned table has no partitions', async () => {
    const migration = await migration0139();
    const parentQualified = `"uts"."${AUDIT_INDEX}"`;
    const { client, queries, applied } = indexClient({
      relkinds: { '"uts"."audit_events"': 'p' },
      partitions: [],
      valid: { [parentQualified]: false },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX IF EXISTS ${parentQualified}`
    );
    const create = queries.findIndex(
      query =>
        query.text ===
        `CREATE INDEX "${AUDIT_INDEX}" ON "uts"."audit_events" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);`
    );
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
    expect(queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY'))).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });
});
