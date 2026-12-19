import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  RuntimeHandleBinding,
  UtsOrgsListItem,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { is, sql, type SQL } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { runtimeHandles } from '../../src/db/tables';
import { verifyRuntimeHandle } from '../../src/local-credentials/runtime-handle-store';
import type { AuthorityPorts, OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { DRIZZLE_DIR, loadMigrations } from '../../scripts/migrator';

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const HASH = Buffer.alloc(32, 7);

const BINDING: RuntimeHandleBinding = {
  sessionId: 'agent_0123456789abcdef',
  sandboxSessionKey: 'agent_0123456789abcdef:0',
  kiloSessionId: 'ses_0123456789abcdef',
  grantId: '11111111-1111-4111-8111-111111111111',
  authorizationId: '22222222-2222-4222-8222-222222222222',
  allocationId: '33333333-3333-4333-8333-333333333333',
  fence: {
    plane: 'control',
    connectionId: '44444444-4444-4444-8444-444444444444',
    connectionOrdinal: 1,
    providerInstanceId: '55555555-5555-4555-8555-555555555555',
    wrapperInstanceId: '66666666-6666-4666-8666-666666666666',
  },
  mode: 'contained',
  nonce: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
  iat: 1_700_000_000,
  exp: 1_700_003_600,
};

type Row = Record<string, unknown>;
type RecordedQuery = { sql: string; params: unknown[] };

function fakeDb(rows: Row[][]) {
  const dialect = new PgDialect();
  const queries: RecordedQuery[] = [];
  let call = 0;
  const select = () => {
    let condition: SQL | undefined;
    const builder = {
      from() {
        return builder;
      },
      innerJoin() {
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where(value: SQL | undefined) {
        condition = value;
        return builder;
      },
      limit() {
        return builder;
      },
      then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        queries.push({ sql: compiled.sql, params: [...compiled.params] });
        return Promise.resolve(rows[call++] ?? []).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
  return { db: { select } as unknown as UtsDb, queries };
}

function organization(ssoEnforcement: UtsOrgsListItem['ssoEnforcement']): UtsOrgsListItem {
  return { id: ORG, name: 'Org', role: 'member', ssoEnforcement };
}

function portsFor(answer: OrgAuthorityAnswer): AuthorityPorts {
  if (answer.kind === 'unavailable') {
    return {
      orgs: async () => ({ outcome: 'retry' }),
      sso: async () => ({ outcome: 'retry' }),
    };
  }
  if (answer.kind === 'not_member') {
    return {
      orgs: async () => ({
        outcome: 'ok',
        organizations: [],
        ...(answer.authorityVersion === undefined
          ? {}
          : { authority_version: answer.authorityVersion }),
      }),
      sso: async () => ({ outcome: 'retry' }),
    };
  }
  const sso: UtsSsoResolveResponse = {
    outcome: 'ok',
    appOrganizationId: ORG,
    orgName: 'Org',
    workosOrganizationId: 'org_workos',
    workosConnectionIds: ['conn_1'],
    workosConnectionId: 'conn_1',
    verifiedDomains: [],
    enforcement: answer.organization.ssoEnforcement,
  };
  return {
    orgs: async () => ({
      outcome: 'ok',
      organizations: [answer.organization],
      ...(answer.authorityVersion === undefined
        ? {}
        : { authority_version: answer.authorityVersion }),
    }),
    sso: async () => sso,
  };
}

function member(
  ssoEnforcement: UtsOrgsListItem['ssoEnforcement'] = 'off',
  authorityVersion?: number
): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: organization(ssoEnforcement),
    sso: { kind: 'not_checked' },
    ...(authorityVersion === undefined ? {} : { authorityVersion }),
  };
}

function admittedRows(): Row[][] {
  return [[{ binding: BINDING, accountId: ACCOUNT, orgId: ORG }], [{ binding: BINDING }]];
}

describe('verifyRuntimeHandle query shape', () => {
  it('short-circuits not_member refusals with no post-authority query', async () => {
    const { db, queries } = fakeDb([[{ binding: BINDING, accountId: ACCOUNT, orgId: ORG }]]);
    const result = await verifyRuntimeHandle(
      db,
      portsFor({ kind: 'not_member', authorityVersion: 42 }),
      HASH,
      false
    );
    expect(result).toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('short-circuits required-SSO refusals with no post-authority query', async () => {
    const { db, queries } = fakeDb([[{ binding: BINDING, accountId: ACCOUNT, orgId: ORG }]]);
    const result = await verifyRuntimeHandle(db, portsFor(member('required', 42)), HASH, false);
    expect(result).toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('short-circuits unavailable authority with no post-authority query', async () => {
    const { db, queries } = fakeDb([[{ binding: BINDING, accountId: ACCOUNT, orgId: ORG }]]);
    await expect(
      verifyRuntimeHandle(db, portsFor({ kind: 'unavailable' }), HASH, false)
    ).rejects.toThrow();
    expect(queries).toHaveLength(1);
  });

  it('merges post-authority liveness and the authorityVersion fence into one query', async () => {
    const { db, queries } = fakeDb(admittedRows());
    const result = await verifyRuntimeHandle(db, portsFor(member('off', 42)), HASH, false);
    expect(result).toMatchObject({ ...BINDING, userId: ACCOUNT, orgId: ORG });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('subject_operations');
    expect(queries[1]!.sql).toContain('source_version');
    expect(queries[1]!.params).toContain('42');
  });

  it('omits the version fence for dual-accept answers without authorityVersion', async () => {
    const { db, queries } = fakeDb(admittedRows());
    const result = await verifyRuntimeHandle(db, portsFor(member('off')), HASH, false);
    expect(result).toMatchObject({ ...BINDING, userId: ACCOUNT, orgId: ORG });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).not.toContain('subject_operations');
  });

  it('checks account revocation inline without a correlated accounts subquery', async () => {
    const { db, queries } = fakeDb(admittedRows());
    await verifyRuntimeHandle(db, portsFor(member('off')), HASH, false);
    const predicate = queries[0]!.sql.toLowerCase();
    expect(predicate).toContain('"accounts"."revoked_before" is null');
    expect(predicate).toContain('from "uts"."revocations"');
    expect(predicate).not.toContain('subject_cutoff');
    expect(predicate).not.toContain('from "uts"."accounts"');
  });
});

describe('runtime_handles expires_at index', () => {
  const INDEX = 'runtime_handles_expires_idx';
  const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."runtime_handles" USING btree ("expires_at");`;

  it('declares the btree expires_at index on runtime_handles', () => {
    const config = getTableConfig(runtimeHandles).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['expires_at']);
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 128);
    expect(entry).toMatchObject({
      idx: 128,
      version: '7',
      tag: '0128_runtime_handles_expires_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 127);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const content = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(content.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      STATEMENT,
    ]);
    const migrations = await loadMigrations();
    expect(
      migrations.some(({ name }) => name.startsWith('drizzle/0128_runtime_handles_expires_idx.sql'))
    ).toBe(true);
  });
});
