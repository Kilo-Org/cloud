import { randomUUID } from 'node:crypto';
import { getTableName, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  authorizeBotRuntimeAuthority,
  botRuntimeSource,
  liveBotRuntimeLease,
} from '../../src/exchange/bot-runtime-authority';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../src/sso-authority/ports';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LAUNCH_SCOPE = 'cloud-agent-next:slack.session.launch';
const ISSUED_AT = '2026-01-02T03:04:05.000Z';
const dialect = new PgDialect();

type SelectRecord = {
  fields: unknown;
  keys: string[];
  table: string | undefined;
  sql: string;
  params: unknown[];
  lock: string | undefined;
  lockTables: string[];
  joins: number;
};

type ExecuteRecord = {
  sql: string;
  params: unknown[];
};

type SourceRow = {
  subject: string;
  organizationId: string | null;
  purpose: string;
  target: string;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

type TxOptions = {
  source?: SourceRow;
  generation?: number;
  lease?: { grantId: string; scope: string; issuedAt: string; deadline: string };
  pepperMissing?: boolean;
  locked?: boolean;
  fenced?: (query: string, params: unknown[]) => boolean;
};

function member(
  role: 'owner' | 'admin' | 'member' | 'billing_manager',
  authorityVersion?: number
): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: { id: ORG, name: 'Org', role, ssoEnforcement: 'off' },
    sso: { kind: 'not_checked' },
    ...(authorityVersion === undefined ? {} : { authorityVersion }),
  };
}

function makeTx(options: TxOptions = {}) {
  const selectLogs: SelectRecord[] = [];
  const executeLogs: ExecuteRecord[] = [];

  function selectBuilder(fields?: unknown) {
    let table: unknown;
    let condition: SQL | undefined;
    let lock: string | undefined;
    let lockTables: string[] = [];
    let joins = 0;
    const keys =
      fields !== null && typeof fields === 'object'
        ? Object.keys(fields as Record<string, unknown>)
        : [];
    const builder = {
      from(source: unknown) {
        table = source;
        return builder;
      },
      where(where: SQL) {
        condition = where;
        return builder;
      },
      for(mode: string, config?: { of?: unknown }) {
        lock = mode;
        const of = config?.of;
        lockTables = (Array.isArray(of) ? of : of === undefined ? [] : [of]).map(target =>
          getTableName(target as never)
        );
        return builder;
      },
      innerJoin() {
        joins += 1;
        return builder;
      },
      limit() {
        return builder;
      },
      getSQL() {
        const tableName = table === undefined ? 'unknown' : getTableName(table as never);
        return sql`select 1 from ${sql.raw(tableName)} where ${condition ?? sql`true`}`;
      },
      then<Result>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        selectLogs.push({
          fields,
          keys,
          table: table === undefined ? undefined : getTableName(table as never),
          sql: compiled.sql,
          params: compiled.params,
          lock,
          lockTables,
          joins,
        });
        let rows: Record<string, unknown>[] = [];
        if (keys.includes('scope')) {
          rows =
            options.source === undefined || options.lease === undefined || options.pepperMissing
              ? []
              : [
                  {
                    ...options.source,
                    ...options.lease,
                    pepperGeneration: options.generation ?? 1,
                  },
                ];
        } else if (keys.includes('ssoConnectionId')) {
          rows = options.source === undefined ? [] : [options.source];
        } else if (keys.includes('generation')) {
          rows = [{ generation: options.generation ?? 1 }];
        } else if (keys.includes('grantId')) {
          rows =
            options.lease === undefined || options.pepperMissing
              ? []
              : [{ ...options.lease, pepperGeneration: options.generation ?? 1 }];
        }
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const tx = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      executeLogs.push({ sql: compiled.sql, params: compiled.params });
      if (compiled.sql.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: options.locked ?? true }] };
      }
      return {
        rows: [{ fenced: options.fenced?.(compiled.sql, compiled.params) ?? false }],
      };
    },
    select: selectBuilder,
  } as unknown as UtsDb;

  return { tx, selectLogs, executeLogs };
}

function orgSource(): SourceRow {
  return {
    subject: 'account-1',
    organizationId: ORG,
    purpose: 'slack-bot',
    target: 'workspace-1',
    ssoConnectionId: null,
    ssoOrganizationId: null,
  };
}

function sourceSelect(selectLogs: SelectRecord[]) {
  const record = selectLogs.find(log => log.keys.includes('ssoConnectionId'));
  expect(record).toBeDefined();
  return record!;
}

function expectFoldedCutoff(record: SelectRecord, cutoff: 'issuedAt' | 'lease') {
  expect(record.sql.match(/least\(/g)).toHaveLength(2);
  if (cutoff === 'issuedAt') {
    expect(record.params).toContain(ISSUED_AT);
  } else {
    expect(record.sql).toMatch(/least\([^)]*"lease_row"\."launch_issued_at"\)/);
  }
  expect(record.sql).toMatch(/"accounts"\."revoked_before" < least\(/);
  expect(record.sql).toMatch(/"revocations"\."revoked_before" >= least\(/);
}

describe('authorizeBotRuntimeAuthority WorkOS connection liveness', () => {
  const CONNECTION = 'conn_original';
  const WORKOS_ORG = 'org_workos_1';
  const source = (): SourceRow => ({
    subject: 'account-1',
    organizationId: ORG,
    purpose: 'slack-bot',
    target: 'workspace-1',
    ssoConnectionId: CONNECTION,
    ssoOrganizationId: WORKOS_ORG,
  });
  const sso = (connections: string[]): OrgAuthority => ({
    kind: 'ok',
    appOrganizationId: ORG,
    orgName: 'Org',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: connections,
    workosConnectionId: connections[0] ?? null,
    verifiedDomains: [],
    enforcement: 'off',
  });

  it('rejects a grant whose WorkOS connection was disabled or rotated', () => {
    expect(
      authorizeBotRuntimeAuthority(member('owner'), LAUNCH_SCOPE, source(), sso(['conn_rotated']))
    ).toBeNull();
  });

  it('throws retryably when connection authority is unavailable', () => {
    let error: unknown;
    try {
      authorizeBotRuntimeAuthority(member('owner'), LAUNCH_SCOPE, source(), {
        kind: 'unavailable',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ failure: 'retryable' });
  });

  it('accepts a grant whose WorkOS connection is live', () => {
    expect(
      authorizeBotRuntimeAuthority(member('owner'), LAUNCH_SCOPE, source(), sso([CONNECTION]))
    ).toMatchObject({ subject: 'account-1', organizationId: ORG });
  });

  it('enforces the WorkOS connection on the launch source and live lease entries', async () => {
    const grantId = randomUUID();
    const id = randomUUID();
    const connected = source();
    const liveLease = {
      grantId,
      scope: LAUNCH_SCOPE,
      issuedAt: ISSUED_AT,
      deadline: '2026-01-02T04:04:05.000Z',
    };

    const sourceTx = makeTx({ source: connected });
    await expect(
      botRuntimeSource(
        sourceTx.tx,
        'production',
        grantId,
        LAUNCH_SCOPE,
        member('owner'),
        undefined,
        sso([CONNECTION])
      )
    ).resolves.toMatchObject({ subject: 'account-1', organizationId: ORG });
    const rotatedSourceTx = makeTx({ source: connected });
    await expect(
      botRuntimeSource(
        rotatedSourceTx.tx,
        'production',
        grantId,
        LAUNCH_SCOPE,
        member('owner'),
        undefined,
        sso(['conn_rotated'])
      )
    ).resolves.toBeNull();

    const leaseTx = makeTx({ source: connected, lease: liveLease, generation: 3 });
    await expect(
      liveBotRuntimeLease(
        leaseTx.tx,
        'production',
        id,
        member('owner'),
        'slack-bot',
        sso([CONNECTION])
      )
    ).resolves.toMatchObject({ subject: 'account-1', grantId, pepperGeneration: 3 });
    const rotatedLeaseTx = makeTx({ source: connected, lease: liveLease, generation: 3 });
    await expect(
      liveBotRuntimeLease(
        rotatedLeaseTx.tx,
        'production',
        id,
        member('owner'),
        'slack-bot',
        sso(['conn_rotated'])
      )
    ).resolves.toBeNull();
  });
});

describe('botRuntimeSource query shape and authority fencing', () => {
  it('drops the unused workflow_grants pre-select and locks the joined grant query FOR SHARE', async () => {
    const grantId = randomUUID();
    const { tx, selectLogs } = makeTx({ source: orgSource() });

    await expect(
      botRuntimeSource(tx, 'production', grantId, LAUNCH_SCOPE, member('owner'))
    ).resolves.toMatchObject({ subject: 'account-1', organizationId: ORG });

    expect(selectLogs).toHaveLength(1);
    const joined = sourceSelect(selectLogs);
    expect(joined.joins).toBe(2);
    expect(joined.lock).toBe('share');
    expect(joined.sql).toContain('revocations');
  });

  it('folds the issuedAt revocation cutoff into both accounts and revocations checks', async () => {
    const grantId = randomUUID();
    const { tx, selectLogs } = makeTx({ source: orgSource() });

    await expect(
      botRuntimeSource(tx, 'production', grantId, LAUNCH_SCOPE, member('owner'), ISSUED_AT)
    ).resolves.toMatchObject({ subject: 'account-1' });

    const joined = sourceSelect(selectLogs);
    expectFoldedCutoff(joined, 'issuedAt');
    expect(joined.sql).toContain('revocations');
  });

  it('probes authority holds and the subject operation fence in one statement after the lock', async () => {
    const grantId = randomUUID();
    const { tx, selectLogs, executeLogs } = makeTx({ source: orgSource() });

    await expect(
      botRuntimeSource(tx, 'production', grantId, LAUNCH_SCOPE, member('owner', 7))
    ).resolves.toMatchObject({ subject: 'account-1' });

    expect(selectLogs).toHaveLength(1);
    const lockStatements = executeLogs.filter(record =>
      record.sql.includes('pg_try_advisory_xact_lock_shared')
    );
    const probes = executeLogs.filter(record => record.sql.includes('authority_holds'));
    expect(lockStatements).toHaveLength(1);
    expect(lockStatements[0]?.sql).not.toContain('authority_holds');
    expect(probes).toHaveLength(1);
    expect(probes[0]?.sql).toContain('subject_operations');
    expect(probes[0]?.params).toEqual(expect.arrayContaining(['account-1', '7']));
    expect(executeLogs.indexOf(lockStatements[0]!)).toBeLessThan(executeLogs.indexOf(probes[0]!));
  });

  it('omits the subject operation fence for org-less grants', async () => {
    const grantId = randomUUID();
    const { tx, executeLogs } = makeTx({
      source: {
        subject: 'account-1',
        organizationId: null,
        purpose: 'slack-bot',
        target: 'workspace-1',
        ssoConnectionId: null,
        ssoOrganizationId: null,
      },
    });

    await expect(
      botRuntimeSource(tx, 'production', grantId, LAUNCH_SCOPE, member('owner', 7))
    ).resolves.toMatchObject({ organizationId: null });

    const probe = executeLogs.find(record => record.sql.includes('authority_holds'));
    expect(probe?.sql).not.toContain('subject_operations');
  });
});

describe('liveBotRuntimeLease query shape', () => {
  it('resolves the lease, pepper, grant, source, and account in one locked query', async () => {
    const grantId = randomUUID();
    const id = randomUUID();
    const { tx, selectLogs, executeLogs } = makeTx({
      generation: 3,
      lease: {
        grantId,
        scope: LAUNCH_SCOPE,
        issuedAt: ISSUED_AT,
        deadline: '2026-01-02T04:04:05.000Z',
      },
      source: orgSource(),
    });

    await expect(
      liveBotRuntimeLease(tx, 'production', id, member('owner', 7), 'slack-bot')
    ).resolves.toMatchObject({ subject: 'account-1', grantId, pepperGeneration: 3 });

    expect(selectLogs).toHaveLength(1);
    const joined = sourceSelect(selectLogs);
    expect(joined).toMatchObject({ joins: 4, lock: 'share' });
    expect(joined.lockTables).toEqual(
      expect.arrayContaining(['lease_row', 'pepper_row', 'grant_row'])
    );
    expect(joined.lockTables.every(table => !table.includes('.'))).toBe(true);
    expect(joined.keys).toEqual(
      expect.arrayContaining(['grantId', 'pepperGeneration', 'scope', 'ssoConnectionId'])
    );
    expectFoldedCutoff(joined, 'lease');
    expect(joined.sql).toContain('revocations');
    expect(joined.params).toContain('slack-bot');
    const lockStatement = executeLogs.find(record =>
      record.sql.includes('pg_try_advisory_xact_lock_shared')
    );
    const probe = executeLogs.find(record => record.sql.includes('authority_holds'));
    expect(lockStatement).toBeDefined();
    expect(probe).toBeDefined();
    expect(executeLogs.indexOf(lockStatement!)).toBeLessThan(executeLogs.indexOf(probe!));
  });

  it('returns null without a matching pepper generation row', async () => {
    const id = randomUUID();
    const { tx, selectLogs } = makeTx({
      lease: {
        grantId: randomUUID(),
        scope: LAUNCH_SCOPE,
        issuedAt: ISSUED_AT,
        deadline: '2026-01-02T04:04:05.000Z',
      },
      pepperMissing: true,
      source: orgSource(),
    });

    await expect(liveBotRuntimeLease(tx, 'production', id, member('owner', 7))).resolves.toBeNull();

    expect(selectLogs).toHaveLength(1);
  });
});
