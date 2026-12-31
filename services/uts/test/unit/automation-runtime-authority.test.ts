import { randomUUID } from 'node:crypto';
import type { AutomationRuntimeSource } from '@kilocode/uts-contracts';
import { getTableName, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  automationRuntimePurpose,
  type AutomationAuthorities,
} from '../../src/exchange/automation-runtime-authority';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../src/sso-authority/ports';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const dialect = new PgDialect();

type SelectRecord = {
  fields: unknown;
  table: string | undefined;
  sql: string;
  params: unknown[];
  lock: string | undefined;
  orderBy: string[];
  joins: number;
};

type ExecuteRecord = {
  sql: string;
  params: unknown[];
};

function orgBotSource(): AutomationRuntimeSource {
  return {
    scope: 'cloud-agent-next:webhook.org-bot.execute',
    grantId: randomUUID(),
    subject: `bot-webhook-${ORG}`,
    organizationId: ORG,
    target: `org/${ORG}/trigger`,
    requestId: randomUUID(),
  };
}

function creatorSource(subject = 'creator-account'): AutomationRuntimeSource {
  return {
    scope: 'cloud-agent-next:webhook.creator.execute',
    grantId: randomUUID(),
    subject,
    organizationId: ORG,
    target: `org/${ORG}/trigger`,
    requestId: randomUUID(),
  };
}

function personalSource(): AutomationRuntimeSource {
  return {
    scope: 'cloud-agent-next:webhook.personal.execute',
    grantId: randomUUID(),
    subject: 'user-1',
    organizationId: null,
    target: 'user/user-1/trigger',
    requestId: randomUUID(),
  };
}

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

function authorities(overrides: Partial<AutomationAuthorities> = {}): AutomationAuthorities {
  return {
    org: member('owner'),
    principal: member('member'),
    root: null,
    rootSso: null,
    sessionSso: null,
    ...overrides,
  };
}

function connectionAuthority(connectionId: string, organizationId = 'wos-org-1'): OrgAuthority {
  return {
    kind: 'ok',
    appOrganizationId: ORG,
    orgName: 'Org',
    workosOrganizationId: organizationId,
    workosConnectionIds: [connectionId],
    workosConnectionId: connectionId,
    verifiedDomains: [],
    enforcement: 'optional',
  };
}

type TxOptions = {
  candidate?: string;
  locked?: boolean;
  connection?: string | null;
  organization?: string | null;
  fenced?: (query: string, params: unknown[]) => boolean;
};

function makeTx(options: TxOptions = {}) {
  const selectLogs: SelectRecord[] = [];
  const executeLogs: ExecuteRecord[] = [];

  function selectBuilder(fields?: unknown) {
    let table: unknown;
    let condition: SQL | undefined;
    let lock: string | undefined;
    let orderBy: string[] = [];
    let joins = 0;
    const builder = {
      from(source: unknown) {
        table = source;
        return builder;
      },
      where(where: SQL) {
        condition = where;
        return builder;
      },
      orderBy(...columns: unknown[]) {
        orderBy = columns.map(column =>
          dialect.sqlToQuery(sql`${column as never}`).sql.toLowerCase()
        );
        return builder;
      },
      for(mode: string) {
        lock = mode;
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
        return sql`select 1`;
      },
      then<Result>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        const keys =
          fields !== null && typeof fields === 'object'
            ? Object.keys(fields as Record<string, unknown>)
            : [];
        selectLogs.push({
          fields,
          table: table === undefined ? undefined : getTableName(table as never),
          sql: compiled.sql,
          params: compiled.params,
          lock,
          orderBy,
          joins,
        });
        let rows: Record<string, unknown>[] = [];
        if (keys.includes('ssoConnectionId')) {
          rows = [
            {
              owner: options.candidate,
              ssoConnectionId: options.connection ?? null,
              ssoOrganizationId: options.organization ?? null,
            },
          ];
        } else if (keys.includes('owner')) {
          rows = options.candidate === undefined ? [] : [{ owner: options.candidate }];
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

describe('automationRuntimePurpose authority locking and fencing', () => {
  it('locks both account rows in id order and batches subject locks before the probe', async () => {
    const source = orgBotSource();
    const owner = 'owner-account';
    const { tx, selectLogs, executeLogs } = makeTx({ candidate: owner });

    await expect(automationRuntimePurpose(tx, 'production', source, authorities())).resolves.toBe(
      'webhook-trigger'
    );

    const authoritySelect = selectLogs.find(record => {
      const fields = record.fields as Record<string, unknown>;
      return fields.ssoConnectionId !== undefined;
    });
    expect(authoritySelect).toBeDefined();
    const authorityFields = authoritySelect!.fields as Record<string, unknown>;
    expect(dialect.sqlToQuery(authorityFields.ssoConnectionId as SQL).sql).toBe(
      'COALESCE("uts"."work_sources"."sso_connection_id", "runtime_grant"."sso_connection_id")'
    );
    expect(dialect.sqlToQuery(authorityFields.ssoOrganizationId as SQL).sql).toBe(
      'COALESCE("uts"."work_sources"."sso_organization_id", "runtime_grant"."sso_organization_id")'
    );

    const accountLocks = selectLogs.filter(
      record => record.table === 'accounts' && record.lock === 'share'
    );
    expect(accountLocks).toHaveLength(1);
    expect(accountLocks[0]?.orderBy.join(',')).toMatch(/\bid\b.*asc/);
    expect(accountLocks[0]?.params).toHaveLength(2);
    expect(accountLocks[0]?.params).toEqual(expect.arrayContaining([owner, source.subject]));

    const lockStatements = executeLogs.filter(record =>
      record.sql.includes('pg_try_advisory_xact_lock_shared')
    );
    const probes = executeLogs.filter(record => record.sql.includes('authority_holds'));
    expect(lockStatements).toHaveLength(1);
    expect(lockStatements[0]?.sql).not.toContain('authority_holds');
    expect(lockStatements[0]?.params).toEqual(expect.arrayContaining([owner, source.subject]));
    expect(probes).toHaveLength(1);
    expect(probes[0]?.sql).not.toContain('subject_operations');
    expect(executeLogs.indexOf(lockStatements[0]!)).toBeLessThan(executeLogs.indexOf(probes[0]!));
  });

  it('refuses a contended subject lock without reading authority tables', async () => {
    const source = orgBotSource();
    const { tx, executeLogs } = makeTx({ candidate: 'owner-account', locked: false });

    await expect(
      automationRuntimePurpose(tx, 'production', source, authorities())
    ).resolves.toBeNull();

    expect(executeLogs).toHaveLength(1);
    expect(executeLogs[0]?.sql).toContain('pg_try_advisory_xact_lock_shared');
    expect(executeLogs[0]?.sql).not.toContain('authority_holds');
    expect(executeLogs[0]?.sql).not.toContain('subject_operations');
  });

  it('refuses when the automation principal subject holds a prepared authority', async () => {
    const source = orgBotSource();
    const owner = 'owner-account';
    const { tx } = makeTx({
      candidate: owner,
      fenced: (query, params) =>
        query.includes('authority_holds') && params.includes(source.subject),
    });

    await expect(
      automationRuntimePurpose(tx, 'production', source, authorities())
    ).resolves.toBeNull();
  });

  it('refuses when the principal answer version is fenced by a newer subject operation', async () => {
    const source = orgBotSource();
    const owner = 'owner-account';
    const { tx, executeLogs } = makeTx({
      candidate: owner,
      fenced: (query, params) =>
        query.includes('subject_operations') &&
        params.includes(source.subject) &&
        params.includes('5'),
    });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({
          org: member('owner', 10),
          principal: member('member', 5),
        })
      )
    ).resolves.toBeNull();

    const probe = executeLogs.find(record => record.sql.includes('authority_holds'));
    expect(probe?.sql).toContain('subject_operations');
    expect(probe?.params).toEqual(expect.arrayContaining([source.subject, owner, '5', '10']));
  });

  it('collapses duplicate subjects to their minimum authority version', async () => {
    const source = orgBotSource();
    const { tx, executeLogs } = makeTx({ candidate: source.subject });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({
          org: member('owner', 10),
          principal: member('member', 5),
        })
      )
    ).resolves.toBe('webhook-trigger');

    const probe = executeLogs.find(record => record.sql.includes('authority_holds'));
    expect(probe?.sql).toContain('subject_operations');
    expect(probe?.params).toContain('5');
    expect(probe?.params).not.toContain('10');
  });

  it('omits the subject_operations probe for org-less sources', async () => {
    const source = personalSource();
    const { tx, executeLogs } = makeTx({ candidate: source.subject });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({
          org: member('owner', 10),
          principal: member('member', 5),
        })
      )
    ).resolves.toBe('webhook-trigger');

    const probe = executeLogs.find(record => record.sql.includes('authority_holds'));
    expect(probe?.sql).not.toContain('subject_operations');
  });

  it('refuses a personal source whose WorkOS connection authority is no longer live', async () => {
    const source = personalSource();
    const { tx } = makeTx({
      candidate: source.subject,
      connection: 'conn-1',
      organization: 'wos-org-1',
    });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({ sessionSso: { kind: 'absent' } })
      )
    ).resolves.toBeNull();
  });

  it('refuses an optional-SSO source whose WorkOS connection authority no longer matches', async () => {
    const source = orgBotSource();
    const { tx } = makeTx({
      candidate: source.subject,
      connection: 'conn-1',
      organization: 'wos-org-1',
    });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({ sessionSso: connectionAuthority('conn-other') })
      )
    ).resolves.toBeNull();
  });

  it('admits a personal source whose WorkOS connection authority is live', async () => {
    const source = personalSource();
    const { tx } = makeTx({
      candidate: source.subject,
      connection: 'conn-1',
      organization: 'wos-org-1',
    });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({ sessionSso: connectionAuthority('conn-1') })
      )
    ).resolves.toBe('webhook-trigger');
  });

  it('throws retryable when a named connection has no prefetched authority', async () => {
    const source = personalSource();
    const { tx } = makeTx({
      candidate: source.subject,
      connection: 'conn-1',
      organization: 'wos-org-1',
    });

    await expect(
      automationRuntimePurpose(tx, 'production', source, authorities({ sessionSso: null }))
    ).rejects.toThrow();
  });

  it('skips the connection check when a source stores no WorkOS connection', async () => {
    const source = personalSource();
    const { tx } = makeTx({ candidate: source.subject });

    await expect(
      automationRuntimePurpose(
        tx,
        'production',
        source,
        authorities({ sessionSso: { kind: 'absent' } })
      )
    ).resolves.toBe('webhook-trigger');
  });

  it('admits creator webhook leases for owner, admin, and member roles', async () => {
    for (const role of ['owner', 'admin', 'member'] as const) {
      const source = creatorSource();
      const { tx } = makeTx({ candidate: source.subject });

      await expect(
        automationRuntimePurpose(
          tx,
          'production',
          source,
          authorities({
            org: member(role),
            principal: member(role),
          })
        )
      ).resolves.toBe('webhook-trigger');
    }
  });

  it('rejects creator webhook leases for billing_manager roles', async () => {
    const source = creatorSource();

    await expect(
      automationRuntimePurpose(
        makeTx({ candidate: source.subject }).tx,
        'production',
        source,
        authorities({
          org: member('billing_manager'),
          principal: member('member'),
        })
      )
    ).resolves.toBeNull();

    await expect(
      automationRuntimePurpose(
        makeTx({ candidate: source.subject }).tx,
        'production',
        source,
        authorities({
          org: member('owner'),
          principal: member('billing_manager'),
        })
      )
    ).resolves.toBeNull();

    await expect(
      automationRuntimePurpose(
        makeTx({ candidate: source.subject }).tx,
        'production',
        source,
        authorities({
          org: member('billing_manager'),
          principal: member('billing_manager'),
        })
      )
    ).resolves.toBeNull();
  });

  it('admits org-bot webhook leases for owner and member principals and rejects other roles', async () => {
    const source = orgBotSource();
    for (const role of ['owner', 'member'] as const) {
      await expect(
        automationRuntimePurpose(
          makeTx({ candidate: source.subject }).tx,
          'production',
          source,
          authorities({ org: member('owner'), principal: member(role) })
        )
      ).resolves.toBe('webhook-trigger');
    }
    for (const role of ['admin', 'billing_manager'] as const) {
      await expect(
        automationRuntimePurpose(
          makeTx({ candidate: source.subject }).tx,
          'production',
          source,
          authorities({ org: member('owner'), principal: member(role) })
        )
      ).resolves.toBeNull();
    }
  });

  it('rejects creator webhook leases for non-member principals and subject mismatches', async () => {
    const source = creatorSource();

    await expect(
      automationRuntimePurpose(
        makeTx({ candidate: source.subject }).tx,
        'production',
        source,
        authorities({
          org: member('member'),
          principal: { kind: 'not_member' },
        })
      )
    ).resolves.toBeNull();

    await expect(
      automationRuntimePurpose(
        makeTx({ candidate: 'different-account' }).tx,
        'production',
        source,
        authorities({
          org: member('member'),
          principal: member('member'),
        })
      )
    ).resolves.toBeNull();
  });

  it('omits the subject_operations probe for null and unavailable org answers', async () => {
    const source = orgBotSource();
    const missing = makeTx({ candidate: 'owner-account' });
    await expect(
      automationRuntimePurpose(
        missing.tx,
        'production',
        source,
        authorities({ org: null, principal: null })
      )
    ).resolves.toBeNull();
    expect(
      missing.executeLogs.find(record => record.sql.includes('authority_holds'))?.sql
    ).not.toContain('subject_operations');

    const unavailable = makeTx({ candidate: 'owner-account' });
    await expect(
      automationRuntimePurpose(
        unavailable.tx,
        'production',
        source,
        authorities({ org: null, principal: { kind: 'unavailable' } })
      )
    ).rejects.toThrow();
    expect(
      unavailable.executeLogs.find(record => record.sql.includes('authority_holds'))?.sql
    ).not.toContain('subject_operations');
  });
});
