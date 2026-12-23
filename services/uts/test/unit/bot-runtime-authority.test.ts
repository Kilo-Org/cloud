import { randomUUID } from 'node:crypto';
import { getTableName, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  authorizeBotRuntimeAuthority,
  botRuntimeSource,
  liveBotRuntimeLease,
} from '../../src/exchange/bot-runtime-authority';
import { failureResponse } from '../../src/oauth/errors';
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
  accountHeld?: boolean;
};

type TxOptions = {
  source?: SourceRow;
  generation?: number;
  lease?: { grantId: string; scope: string; issuedAt: string; deadline: string };
  pepperMissing?: boolean;
  locked?: boolean;
  /** The row is visible only when the query allows an active-began prepared hold mask. */
  masked?: boolean;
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
        const allowsPreparedHoldMask =
          compiled.sql.includes('authority_holds') &&
          compiled.sql.includes("saved_status = 'active'");
        const visible = options.masked !== true || allowsPreparedHoldMask;
        const projectSource = (source: SourceRow) => {
          const row: Record<string, unknown> = {
            subject: source.subject,
            organizationId: source.organizationId,
            purpose: source.purpose,
            target: source.target,
            ssoConnectionId: source.ssoConnectionId,
            ssoOrganizationId: source.ssoOrganizationId,
          };
          if (keys.includes('accountHeld')) row.accountHeld = source.accountHeld ?? false;
          return row;
        };
        let rows: Record<string, unknown>[] = [];
        if (keys.includes('scope')) {
          rows =
            !visible ||
            options.source === undefined ||
            options.lease === undefined ||
            options.pepperMissing
              ? []
              : [
                  {
                    ...projectSource(options.source),
                    ...options.lease,
                    pepperGeneration: options.generation ?? 1,
                  },
                ];
        } else if (keys.includes('ssoConnectionId')) {
          rows = !visible || options.source === undefined ? [] : [projectSource(options.source)];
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

function expectEffectiveSsoBinding(record: SelectRecord) {
  const fields = record.fields as Record<string, unknown>;
  const connection = dialect.sqlToQuery(fields.ssoConnectionId as SQL);
  const organization = dialect.sqlToQuery(fields.ssoOrganizationId as SQL);
  expect(connection.sql).toBe(
    'COALESCE("uts"."work_sources"."sso_connection_id", "grant_row"."sso_connection_id")'
  );
  expect(organization.sql).toBe(
    'COALESCE("uts"."work_sources"."sso_organization_id", "grant_row"."sso_organization_id")'
  );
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
    expectEffectiveSsoBinding(joined);
  });

  it('folds the issuedAt revocation cutoff into both accounts and revocations checks', async () => {
    const grantId = randomUUID();
    const { tx, selectLogs } = makeTx({ source: orgSource() });

    await expect(
      botRuntimeSource(tx, 'production', grantId, LAUNCH_SCOPE, member('owner'), null, ISSUED_AT)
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
      liveBotRuntimeLease(tx, 'production', id, member('owner', 7), null, 'slack-bot')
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
    expectEffectiveSsoBinding(joined);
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

const LEASE = {
  grantId: '00000000-0000-0000-0000-000000000000',
  scope: LAUNCH_SCOPE,
  issuedAt: ISSUED_AT,
  deadline: '2026-01-02T04:04:05.000Z',
};

function expectRetryable503(error: unknown) {
  expect(error).toMatchObject({
    name: 'IdentityStoreError',
    failure: 'retryable',
    sqlState: '40001',
  });
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = failureResponse(error, 'bot_runtime_issue');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    return response.json();
  } finally {
    spy.mockRestore();
  }
}

describe('bot runtime authority fence failures are retryable', () => {
  it('rejects with retryable 503 on shared subject advisory lock contention', async () => {
    const grantId = randomUUID();
    const id = randomUUID();
    const sourceTx = makeTx({ source: orgSource(), locked: false });
    const leaseTx = makeTx({
      source: orgSource(),
      lease: LEASE,
      generation: 3,
      locked: false,
    });

    const sourceError = await botRuntimeSource(
      sourceTx.tx,
      'production',
      grantId,
      LAUNCH_SCOPE,
      member('owner', 7)
    ).catch(error => error);
    const leaseError = await liveBotRuntimeLease(
      leaseTx.tx,
      'production',
      id,
      member('owner', 7),
      null,
      'slack-bot'
    ).catch(error => error);

    await Promise.all([
      expectRetryable503(sourceError).then(body =>
        expect(body).toEqual({ error: 'temporarily_unavailable' })
      ),
      expectRetryable503(leaseError).then(body =>
        expect(body).toEqual({ error: 'temporarily_unavailable' })
      ),
    ]);
    expect(sourceTx.executeLogs.some(record => record.sql.includes('authority_holds'))).toBe(false);
    expect(leaseTx.executeLogs.some(record => record.sql.includes('authority_holds'))).toBe(false);
  });

  it('rejects with retryable 503 on authority version skew from a newer subject operation', async () => {
    const grantId = randomUUID();
    const id = randomUUID();
    const skewed = (sqlText: string, params: unknown[]) =>
      sqlText.includes('subject_operations') && params.includes('7');
    const sourceTx = makeTx({ source: orgSource(), fenced: skewed });
    const leaseTx = makeTx({ source: orgSource(), lease: LEASE, generation: 3, fenced: skewed });

    const sourceError = await botRuntimeSource(
      sourceTx.tx,
      'production',
      grantId,
      LAUNCH_SCOPE,
      member('owner', 7)
    ).catch(error => error);
    const leaseError = await liveBotRuntimeLease(
      leaseTx.tx,
      'production',
      id,
      member('owner', 7),
      null,
      'slack-bot'
    ).catch(error => error);

    await Promise.all([
      expectRetryable503(sourceError).then(body =>
        expect(body).toEqual({ error: 'temporarily_unavailable' })
      ),
      expectRetryable503(leaseError).then(body =>
        expect(body).toEqual({ error: 'temporarily_unavailable' })
      ),
    ]);
  });

  it('rejects with retryable 503 while a prepared authority hold fences the subject', async () => {
    const grantId = randomUUID();
    const id = randomUUID();
    const held = (sqlText: string) => sqlText.includes('authority_holds');
    const sourceTx = makeTx({ source: orgSource(), fenced: held });
    const leaseTx = makeTx({ source: orgSource(), lease: LEASE, generation: 3, fenced: held });

    const sourceError = await botRuntimeSource(
      sourceTx.tx,
      'production',
      grantId,
      LAUNCH_SCOPE,
      member('owner', 7)
    ).catch(error => error);
    const leaseError = await liveBotRuntimeLease(
      leaseTx.tx,
      'production',
      id,
      member('owner', 7),
      null,
      'slack-bot'
    ).catch(error => error);

    await Promise.all([
      expectRetryable503(sourceError).then(body =>
        expect(body).toEqual({ error: 'temporarily_unavailable' })
      ),
      expectRetryable503(leaseError).then(body =>
        expect(body).toEqual({ error: 'temporarily_unavailable' })
      ),
    ]);
  });

  it('keeps terminal authorization failures as null invalid_grant without probing authority state', async () => {
    const grantId = randomUUID();
    const sourceTx = makeTx({
      source: { ...orgSource(), purpose: 'github-bot', accountHeld: true },
      masked: true,
      fenced: () => true,
    });

    await expect(
      botRuntimeSource(
        sourceTx.tx,
        'production',
        grantId,
        'cloud-agent-next:github-bot.session.launch',
        { kind: 'not_member' }
      )
    ).resolves.toBeNull();
    expect(sourceTx.selectLogs).toHaveLength(1);
    expect(sourceTx.executeLogs).toHaveLength(0);
  });
});

describe('active-began prepared hold masking', () => {
  it('refuses botRuntimeSource retryably even when a hold commits before the fence', async () => {
    const grantId = randomUUID();
    const { tx, selectLogs, executeLogs } = makeTx({
      source: { ...orgSource(), accountHeld: true },
      masked: true,
      fenced: () => false,
    });

    const error = await botRuntimeSource(
      tx,
      'production',
      grantId,
      LAUNCH_SCOPE,
      member('owner', 7)
    ).catch(error => error);

    await expectRetryable503(error).then(body =>
      expect(body).toEqual({ error: 'temporarily_unavailable' })
    );
    expect(sourceSelect(selectLogs).keys).toContain('accountHeld');
    expect(executeLogs).toHaveLength(0);
  });

  it('refuses liveBotRuntimeLease retryably even when a hold commits before the fence', async () => {
    const id = randomUUID();
    const { tx, selectLogs, executeLogs } = makeTx({
      source: { ...orgSource(), accountHeld: true },
      lease: LEASE,
      generation: 3,
      masked: true,
      fenced: () => false,
    });

    const error = await liveBotRuntimeLease(
      tx,
      'production',
      id,
      member('owner', 7),
      null,
      'slack-bot'
    ).catch(error => error);

    await expectRetryable503(error).then(body =>
      expect(body).toEqual({ error: 'temporarily_unavailable' })
    );
    expect(sourceSelect(selectLogs).keys).toContain('accountHeld');
    expect(executeLogs).toHaveLength(0);
  });
});

function connectionAuthority(connections: readonly string[], organization: string): OrgAuthority {
  return {
    kind: 'ok',
    appOrganizationId: ORG,
    orgName: 'Org',
    workosOrganizationId: organization,
    workosConnectionIds: connections,
    workosConnectionId: connections[0] ?? null,
    verifiedDomains: [],
    enforcement: 'off',
  };
}

function personalSource(ssoConnectionId: string | null): SourceRow {
  return {
    subject: 'account-1',
    organizationId: null,
    purpose: 'slack-bot',
    target: 'workspace-1',
    ssoConnectionId,
    ssoOrganizationId: 'workos-org-1',
  };
}

describe('authorizeBotRuntimeAuthority original connection liveness', () => {
  it('admits a personal source whose original WorkOS connection is live', () => {
    expect(
      authorizeBotRuntimeAuthority(
        null,
        LAUNCH_SCOPE,
        personalSource('conn-1'),
        connectionAuthority(['conn-1'], 'workos-org-1')
      )
    ).toMatchObject({ subject: 'account-1', organizationId: null, purpose: 'slack-bot' });
  });

  it('denies a personal source whose original WorkOS connection was disabled or rotated', () => {
    expect(
      authorizeBotRuntimeAuthority(
        null,
        LAUNCH_SCOPE,
        personalSource('conn-1'),
        connectionAuthority(['conn-2'], 'workos-org-1')
      )
    ).toBeNull();
  });

  it('denies an optional-SSO organization source whose original connection is dead', () => {
    expect(
      authorizeBotRuntimeAuthority(
        member('member'),
        LAUNCH_SCOPE,
        { ...orgSource(), ssoConnectionId: 'conn-1', ssoOrganizationId: 'workos-org-1' },
        connectionAuthority(['conn-2'], 'workos-org-1')
      )
    ).toBeNull();
  });

  it('fails closed when a source names a connection but its authority was not resolved', () => {
    expect(() =>
      authorizeBotRuntimeAuthority(null, LAUNCH_SCOPE, personalSource('conn-1'), null)
    ).toThrow();
    expect(() =>
      authorizeBotRuntimeAuthority(null, LAUNCH_SCOPE, personalSource('conn-1'), {
        kind: 'unavailable',
      })
    ).toThrow();
  });

  it('leaves a source with no original connection unaffected', () => {
    expect(
      authorizeBotRuntimeAuthority(null, LAUNCH_SCOPE, personalSource(null), null)
    ).toMatchObject({ subject: 'account-1', organizationId: null, purpose: 'slack-bot' });
  });
});
