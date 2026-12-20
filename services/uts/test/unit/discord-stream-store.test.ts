import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import type * as BotRuntimeAuthorityModule from '../../src/exchange/bot-runtime-authority';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import type * as SelectedSsoModule from '../../src/subjects/selected-sso';

const dialect = new PgDialect();

const mocks = vi.hoisted(() => ({
  lockBotRuntime: vi.fn(),
  liveBotRuntimeLease: vi.fn(),
  realLease: false,
  lockSelectedOrgAuthority: vi.fn(),
  writeSessionAudit: vi.fn(),
  queries: [] as { sql: string; params: unknown[] }[],
  selectQueries: [] as {
    fields: unknown;
    keys: string[];
    table: string | undefined;
    joins: string[];
    sql: string;
    params: unknown[];
    lock: string | undefined;
    lockTables: string[];
  }[],
  executeResults: [] as unknown[],
  selectResults: [] as unknown[][],
}));

vi.mock('../../src/exchange/bot-runtime-authority', async importOriginal => {
  const actual = await importOriginal<typeof BotRuntimeAuthorityModule>();
  return {
    ...actual,
    lockBotRuntime: mocks.lockBotRuntime,
    liveBotRuntimeLease: (...args: Parameters<typeof actual.liveBotRuntimeLease>) =>
      mocks.realLease ? actual.liveBotRuntimeLease(...args) : mocks.liveBotRuntimeLease(...args),
  };
});

vi.mock('../../src/subjects/selected-sso', async importOriginal => {
  const actual = await importOriginal<typeof SelectedSsoModule>();
  return {
    ...actual,
    lockSelectedOrgAuthority: mocks.lockSelectedOrgAuthority,
    membershipAuthorityFenced: async () => false,
    authorityForBoundRow: (_orgId: string | null, answer: unknown) => answer,
    orgAuthorityIsMember: () => true,
    orgAuthorityRole: () => null,
    selectedOrgAuthorityIsCurrent: () => true,
  };
});

vi.mock('../../src/bff/session-audit', () => ({
  writeSessionAudit: mocks.writeSessionAudit,
}));

import {
  issueDiscordStreamTicket,
  redeemDiscordStreamTicket,
  registerDiscordStreamRun,
  verifyDiscordStreamTarget,
} from '../../src/tickets/discord-stream-store';

const RUN_ID = '22222222-2222-4222-8222-222222222222';
const REF = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '44444444-4444-4444-8444-444444444444';
const SUBJECT = 'account-1';
const SESSION = 'kilo-session-1';
const HASH = Buffer.alloc(32, 1);
const DEADLINE = new Date('2026-12-19T00:00:00.000Z');
const ENVIRONMENT = 'development';

const LIVE = {
  subject: SUBJECT,
  organizationId: null,
  grantId: GRANT_ID,
  purpose: 'discord-bot',
  target: 'installation:55555555-5555-4555-8555-555555555555',
  deadline: DEADLINE,
  pepperGeneration: 1,
};

const LEASE_ROW = {
  subject: SUBJECT,
  organizationId: null,
  purpose: 'discord-bot',
  target: LIVE.target,
  ssoConnectionId: null,
  ssoOrganizationId: null,
  grantId: GRANT_ID,
  scope: 'cloud-agent-next:discord.session.launch',
  issuedAt: '2026-12-18T23:00:00.000Z',
  deadline: DEADLINE.toISOString(),
  pepperGeneration: 1,
};

function tableName(table: unknown) {
  return getTableName(table as never);
}

function selectBuilder(fields?: unknown) {
  let table: unknown;
  let condition: SQL | undefined;
  let lock: string | undefined;
  let lockTables: string[] = [];
  const joins: unknown[] = [];
  const keys =
    fields !== null && typeof fields === 'object'
      ? Object.keys(fields as Record<string, unknown>)
      : [];
  const builder = {
    from(source: unknown) {
      table = source;
      return builder;
    },
    innerJoin(source: unknown) {
      joins.push(source);
      return builder;
    },
    where(where: SQL | undefined) {
      condition = where;
      return builder;
    },
    for(mode: string, config?: { of?: unknown[] }) {
      lock = mode;
      lockTables = (config?.of ?? []).map(tableName);
      return builder;
    },
    getSQL() {
      const name = table === undefined ? 'unknown' : tableName(table);
      return sql`select 1 from ${sql.raw(name)} where ${condition ?? sql`true`}`;
    },
    then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      const compiled = dialect.sqlToQuery(condition ?? sql`true`);
      mocks.selectQueries.push({
        fields,
        keys,
        table: table === undefined ? undefined : tableName(table),
        joins: joins.map(tableName),
        sql: compiled.sql,
        params: compiled.params,
        lock,
        lockTables,
      });
      return Promise.resolve(mocks.selectResults.shift() ?? []).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const tx = {
  select(fields?: unknown) {
    return selectBuilder(fields);
  },
  execute(query: SQL) {
    const compiled = dialect.sqlToQuery(query);
    mocks.queries.push(compiled);
    return Promise.resolve(mocks.executeResults.shift() ?? { rows: [], rowCount: 0 });
  },
} as unknown as UtsDb;

function normalized(text: string) {
  return text.replace(/\s+/g, ' ').toLowerCase();
}

beforeEach(() => {
  mocks.lockBotRuntime.mockReset().mockResolvedValue(undefined);
  mocks.liveBotRuntimeLease.mockReset().mockResolvedValue(LIVE);
  mocks.realLease = false;
  mocks.lockSelectedOrgAuthority.mockReset();
  mocks.writeSessionAudit.mockReset().mockResolvedValue(undefined);
  mocks.queries.length = 0;
  mocks.selectQueries.length = 0;
  mocks.executeResults.length = 0;
  mocks.selectResults.length = 0;
});

describe('Discord stream transaction batching', () => {
  it('registers a run with one deadline-checked idempotent insert', async () => {
    mocks.executeResults.push({ rows: [{ reference: REF, inserted: true }], rowCount: 1 });

    const reference = await registerDiscordStreamRun(
      tx,
      ENVIRONMENT,
      {
        runId: RUN_ID,
        kiloSessionId: SESSION,
        subject: SUBJECT,
        organizationId: null,
        payerId: SUBJECT,
        payerOrganizationId: null,
        rootId: GRANT_ID,
        deadline: Math.floor(DEADLINE.getTime() / 1000),
      },
      null
    );

    expect(reference).toBe(REF);
    expect(mocks.lockSelectedOrgAuthority).not.toHaveBeenCalled();
    expect(mocks.queries).toHaveLength(1);
    const text = normalized(mocks.queries[0]!.sql);
    expect(text).toMatch(/insert into .*discord_run_streams/);
    expect(text).toMatch(/select .* to_timestamp\(.* as same/);
    expect(text).toMatch(/from deadline_ok where deadline_ok\.same/);
    expect(text).toMatch(/on conflict \(run_id\) do nothing/);
    expect(text).toMatch(/and not exists \(select 1 from inserted\)/);
    expect(text).toMatch(/r\.kilo_session_id =/);
    expect(text).toMatch(/r\.payer_id =/);
    expect(text).toMatch(/r\.payer_org is not distinct from/);
    expect(mocks.writeSessionAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: 'ai.kilo.uts.discord_stream.registered',
        attributes: expect.objectContaining({ runId: RUN_ID, grantId: GRANT_ID }),
      })
    );
  });

  it('registers a connection-bound run only while its WorkOS connection is live', async () => {
    const org = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const workosOrg = 'org_workos_1';
    const connection = 'conn_original';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: org, name: 'Org', role: 'owner', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
    };
    const live = {
      kind: 'ok' as const,
      appOrganizationId: org,
      orgName: 'Org',
      workosOrganizationId: workosOrg,
      workosConnectionIds: [connection],
      workosConnectionId: connection,
      verifiedDomains: [],
      enforcement: 'off' as const,
    };
    const rotated = {
      ...live,
      workosConnectionIds: ['conn_rotated'],
      workosConnectionId: 'conn_rotated',
    };
    const connectedLease = {
      ...LEASE_ROW,
      organizationId: org,
      ssoConnectionId: connection,
      ssoOrganizationId: workosOrg,
    };
    const input = {
      runId: RUN_ID,
      kiloSessionId: SESSION,
      subject: SUBJECT,
      organizationId: org,
      payerId: SUBJECT,
      payerOrganizationId: org,
      rootId: GRANT_ID,
      deadline: Math.floor(DEADLINE.getTime() / 1000),
    };
    mocks.realLease = true;

    mocks.selectResults.push([connectedLease]);
    mocks.executeResults.push({ rows: [{ reference: REF, inserted: true }], rowCount: 1 });
    await expect(registerDiscordStreamRun(tx, ENVIRONMENT, input, authority, live)).resolves.toBe(
      REF
    );
    expect(
      mocks.queries.some(query => /insert into[\s\S]*discord_run_streams/i.test(query.sql))
    ).toBe(true);

    mocks.queries.length = 0;
    mocks.selectResults.push([connectedLease]);
    await expect(
      registerDiscordStreamRun(tx, ENVIRONMENT, input, authority, rotated)
    ).resolves.toBeNull();
    expect(mocks.queries).toHaveLength(0);
    expect(mocks.writeSessionAudit).toHaveBeenCalledTimes(1);
  });

  it('returns a matching reference without auditing a duplicate registration', async () => {
    mocks.executeResults.push({ rows: [{ reference: REF, inserted: false }], rowCount: 1 });

    const reference = await registerDiscordStreamRun(
      tx,
      ENVIRONMENT,
      {
        runId: RUN_ID,
        kiloSessionId: SESSION,
        subject: SUBJECT,
        organizationId: null,
        payerId: SUBJECT,
        payerOrganizationId: null,
        rootId: GRANT_ID,
        deadline: Math.floor(DEADLINE.getTime() / 1000),
      },
      null
    );

    expect(reference).toBe(REF);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.writeSessionAudit).not.toHaveBeenCalled();
  });

  it('returns null without auditing when the registration does not match', async () => {
    mocks.executeResults.push({ rows: [], rowCount: 0 });

    const reference = await registerDiscordStreamRun(
      tx,
      ENVIRONMENT,
      {
        runId: RUN_ID,
        kiloSessionId: SESSION,
        subject: SUBJECT,
        organizationId: null,
        payerId: SUBJECT,
        payerOrganizationId: null,
        rootId: GRANT_ID,
        deadline: Math.floor(DEADLINE.getTime() / 1000),
      },
      null
    );

    expect(reference).toBeNull();
    expect(mocks.writeSessionAudit).not.toHaveBeenCalled();
  });

  it('issues a ticket with one combined lookup and lock followed by one CTE', async () => {
    mocks.executeResults.push({
      rows: [{ runId: RUN_ID, payerId: SUBJECT, payerOrg: null }],
      rowCount: 1,
    });
    mocks.executeResults.push({ rows: [{ issued: true, superseded: 2 }], rowCount: 1 });

    const issued = await issueDiscordStreamTicket(tx, ENVIRONMENT, REF, HASH, GRANT_ID, null);

    expect(issued).toBe(true);
    expect(mocks.lockBotRuntime).not.toHaveBeenCalled();
    expect(mocks.lockSelectedOrgAuthority).not.toHaveBeenCalled();
    expect(mocks.selectQueries).toHaveLength(0);
    expect(mocks.queries).toHaveLength(2);
    const targetText = normalized(mocks.queries[0]!.sql);
    expect(targetText).toMatch(/with target as \( select run_id, payer_id, payer_org/);
    expect(targetText).toMatch(/from .*discord_run_streams"? where reference =/);
    expect(targetText).toMatch(/pg_advisory_xact_lock\(/);
    expect(targetText).toMatch(/hashtextextended\('bot_runtime:' \|\|/);
    expect(mocks.queries[0]!.params).toEqual(expect.arrayContaining([REF, ENVIRONMENT]));
    const text = normalized(mocks.queries[1]!.sql);
    expect((text.match(/clock_timestamp\(\)/g) ?? []).length).toBe(1);
    expect(text).toMatch(/with timing as \( select clock_timestamp\(\) as at \)/);
    expect(text).toMatch(/insert into .*discord_run_stream_tickets/);
    expect(text).toMatch(/from .*discord_run_streams"? cross join timing/);
    expect(text).toMatch(/and payer_id =/);
    expect(text).toMatch(/and payer_org is not distinct from/);
    expect(text).toMatch(/delete from .*discord_run_stream_tickets"? as existing/);
    expect(text).toMatch(/existing\.consumed_at is not null or existing\.superseded_at/);
    expect(text).toMatch(/existing\.superseded_at is not null/);
    expect(text).toMatch(/or existing\.expires_at <= timing\.at/);
    expect(text).toMatch(/update .*discord_run_stream_tickets"? as existing/);
    expect(text).toMatch(/existing\.consumed_at is null and existing\.superseded_at is null/);
    expect(text).toMatch(/and existing\.expires_at > timing\.at/);
    expect((text.match(/and exists \(select 1 from issued\)/g) ?? []).length).toBe(2);
    expect(mocks.writeSessionAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: 'ai.kilo.uts.ticket.issued',
        attributes: expect.objectContaining({ runId: RUN_ID, superseded: 2 }),
      })
    );
  });

  it('issues a ticket from a resolved run without re-reading discord_run_streams by reference', async () => {
    mocks.executeResults.push({ rows: [{ issued: true, superseded: 1 }], rowCount: 1 });

    const issued = await issueDiscordStreamTicket(tx, ENVIRONMENT, REF, HASH, GRANT_ID, null, {
      runId: RUN_ID,
      payerId: SUBJECT,
      payerOrg: null,
    });

    expect(issued).toBe(true);
    expect(mocks.lockBotRuntime).toHaveBeenCalledWith(tx, ENVIRONMENT, RUN_ID);
    expect(mocks.liveBotRuntimeLease).toHaveBeenCalledWith(
      tx,
      ENVIRONMENT,
      RUN_ID,
      null,
      'discord-bot'
    );
    expect(mocks.queries).toHaveLength(1);
    const text = normalized(mocks.queries[0]!.sql);
    expect(text).toMatch(/insert into .*discord_run_stream_tickets/);
    expect(text).toMatch(/where run_id =/);
    expect(text).toMatch(/and reference =/);
    expect(mocks.queries[0]!.params).toContain(REF);
    expect(mocks.writeSessionAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: 'ai.kilo.uts.ticket.issued',
        attributes: expect.objectContaining({ runId: RUN_ID, superseded: 1 }),
      })
    );
  });

  it('rejects a payer mismatch before running the ticket issuance CTE', async () => {
    mocks.executeResults.push({
      rows: [{ runId: RUN_ID, payerId: 'other-account', payerOrg: null }],
      rowCount: 1,
    });

    const issued = await issueDiscordStreamTicket(tx, ENVIRONMENT, REF, HASH, GRANT_ID, null);

    expect(issued).toBe(false);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.writeSessionAudit).not.toHaveBeenCalled();
  });

  it('does not delete or supersede tickets when issuance is refused', async () => {
    mocks.executeResults.push({
      rows: [{ runId: RUN_ID, payerId: SUBJECT, payerOrg: null }],
      rowCount: 1,
    });
    mocks.executeResults.push({ rows: [{ issued: false, superseded: 0 }], rowCount: 1 });

    const issued = await issueDiscordStreamTicket(tx, ENVIRONMENT, REF, HASH, GRANT_ID, null);

    expect(issued).toBe(false);
    expect(mocks.queries).toHaveLength(2);
    expect(mocks.writeSessionAudit).not.toHaveBeenCalled();
  });

  it('redeems a ticket atomically with stream ownership in one UPDATE FROM statement', async () => {
    mocks.executeResults.push({
      rows: [{ runId: RUN_ID, kiloSessionId: SESSION }],
      rowCount: 1,
    });

    const redeemed = await redeemDiscordStreamTicket(tx, ENVIRONMENT, HASH, RUN_ID, GRANT_ID, null);

    expect(redeemed).toEqual({
      runId: RUN_ID,
      kiloSessionId: SESSION,
      subject: SUBJECT,
      organizationId: null,
    });
    expect(mocks.lockSelectedOrgAuthority).not.toHaveBeenCalled();
    expect(mocks.queries).toHaveLength(1);
    const text = normalized(mocks.queries[0]!.sql);
    expect(text).toMatch(/update .*discord_run_stream_tickets"? as ticket/);
    expect(text).toMatch(/set consumed_at = now\(\)/);
    expect(text).toMatch(/from .*discord_run_streams"? as stream/);
    expect(text).toMatch(/ticket\.ticket_hash =/);
    expect(text).toMatch(/ticket\.consumed_at is null and ticket\.superseded_at is null/);
    expect(text).toMatch(/ticket\.expires_at > clock_timestamp\(\)/);
    expect(text).toMatch(/stream\.run_id =/);
    expect(text).toMatch(/stream\.payer_id =/);
    expect(text).toMatch(/stream\.payer_org is not distinct from/);
    expect(text).toMatch(/returning stream\.run_id as "runid"/);
    expect(mocks.writeSessionAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: 'ai.kilo.uts.ticket.redeemed',
        attributes: expect.objectContaining({ runId: RUN_ID }),
      })
    );
  });

  it('returns null without auditing when the ticket or ownership does not match', async () => {
    mocks.executeResults.push({ rows: [], rowCount: 0 });

    const redeemed = await redeemDiscordStreamTicket(tx, ENVIRONMENT, HASH, RUN_ID, GRANT_ID, null);

    expect(redeemed).toBeNull();
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.writeSessionAudit).not.toHaveBeenCalled();
  });

  it('verifies a prefetched target through the shared authority check', () => {
    const link = verifyDiscordStreamTarget(
      {
        runId: RUN_ID,
        grantId: GRANT_ID,
        subject: SUBJECT,
        organizationId: null,
        purpose: 'discord-bot',
        scope: LEASE_ROW.scope,
        target: LIVE.target,
        ssoConnectionId: null,
        ssoOrganizationId: null,
      },
      null
    );

    expect(link).toEqual({
      grantId: GRANT_ID,
      subject: SUBJECT,
      organizationId: null,
      purpose: 'discord-bot',
      target: LIVE.target,
    });
  });

  it('rejects a prefetched target whose WorkOS connection was disabled or rotated', () => {
    const link = verifyDiscordStreamTarget(
      {
        runId: RUN_ID,
        grantId: GRANT_ID,
        subject: SUBJECT,
        organizationId: 'org-1',
        purpose: 'discord-bot',
        scope: LEASE_ROW.scope,
        target: LIVE.target,
        ssoConnectionId: 'conn_original',
        ssoOrganizationId: 'org_workos_1',
      },
      null,
      {
        kind: 'ok',
        appOrganizationId: 'org-1',
        orgName: 'Org',
        workosOrganizationId: 'org_workos_1',
        workosConnectionIds: ['conn_rotated'],
        workosConnectionId: 'conn_rotated',
        verifiedDomains: [],
        enforcement: 'off',
      }
    );

    expect(link).toBeNull();
  });

  it('fails retryably when the prefetched target connection authority is unavailable', () => {
    let error: unknown;
    try {
      verifyDiscordStreamTarget(
        {
          runId: RUN_ID,
          grantId: GRANT_ID,
          subject: SUBJECT,
          organizationId: 'org-1',
          purpose: 'discord-bot',
          scope: LEASE_ROW.scope,
          target: LIVE.target,
          ssoConnectionId: 'conn_original',
          ssoOrganizationId: 'org_workos_1',
        },
        null,
        { kind: 'unavailable' }
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ failure: 'retryable' });
  });
});
