import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';

const dialect = new PgDialect();

const mocks = vi.hoisted(() => ({
  lockBotRuntime: vi.fn(),
  liveBotRuntimeLease: vi.fn(),
  lockSelectedOrgAuthority: vi.fn(),
  writeSessionAudit: vi.fn(),
  selects: 0,
  queries: [] as { sql: string; params: unknown[] }[],
  executeResults: [] as unknown[],
  selectResults: [] as unknown[][],
}));

vi.mock('../../src/exchange/bot-runtime-authority', () => ({
  lockBotRuntime: mocks.lockBotRuntime,
  liveBotRuntimeLease: mocks.liveBotRuntimeLease,
}));

vi.mock('../../src/subjects/selected-sso', () => ({
  lockSelectedOrgAuthority: mocks.lockSelectedOrgAuthority,
}));

vi.mock('../../src/bff/session-audit', () => ({
  writeSessionAudit: mocks.writeSessionAudit,
}));

import {
  issueDiscordStreamTicket,
  readDiscordStreamLink,
  redeemDiscordStreamTicket,
  registerDiscordStreamRun,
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

function selectBuilder() {
  let rows: unknown[] | undefined;
  const builder = {
    from() {
      return builder;
    },
    where() {
      rows = mocks.selectResults.shift() ?? [];
      return builder;
    },
    then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.resolve(rows ?? mocks.selectResults.shift() ?? []).then(
        onFulfilled,
        onRejected
      );
    },
  };
  return builder;
}

const tx = {
  select() {
    mocks.selects++;
    return selectBuilder();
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
  mocks.lockSelectedOrgAuthority.mockReset();
  mocks.writeSessionAudit.mockReset().mockResolvedValue(undefined);
  mocks.selects = 0;
  mocks.queries.length = 0;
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

  it('issues a ticket with one snapshot-anchored insert, delete, and update', async () => {
    mocks.selectResults.push([{ runId: RUN_ID }]);
    mocks.executeResults.push({ rows: [{ issued: true, superseded: 2 }], rowCount: 1 });

    const issued = await issueDiscordStreamTicket(tx, ENVIRONMENT, REF, HASH, GRANT_ID, null);

    expect(issued).toBe(true);
    expect(mocks.lockSelectedOrgAuthority).not.toHaveBeenCalled();
    expect(mocks.queries).toHaveLength(1);
    const text = normalized(mocks.queries[0]!.sql);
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

  it('issues a pre-resolved ticket with zero reference SELECT lookups', async () => {
    mocks.executeResults.push({ rows: [{ issued: true, superseded: 0 }], rowCount: 1 });

    const issued = await issueDiscordStreamTicket(
      tx,
      ENVIRONMENT,
      { runId: RUN_ID, reference: REF },
      HASH,
      GRANT_ID,
      null
    );

    expect(issued).toBe(true);
    expect(mocks.selects).toBe(0);
    expect(mocks.queries).toHaveLength(1);
    expect(normalized(mocks.queries[0]!.sql)).toMatch(/and reference =/);
  });

  it('does not delete or supersede tickets when issuance is refused', async () => {
    mocks.selectResults.push([{ runId: RUN_ID }]);
    mocks.executeResults.push({ rows: [{ issued: false, superseded: 0 }], rowCount: 1 });

    const issued = await issueDiscordStreamTicket(tx, ENVIRONMENT, REF, HASH, GRANT_ID, null);

    expect(issued).toBe(false);
    expect(mocks.queries).toHaveLength(1);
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

  it('reads a stream link through liveRun without repeating the authority fence', async () => {
    mocks.selectResults.push([{ runId: RUN_ID }]);

    const link = await readDiscordStreamLink(tx, ENVIRONMENT, { reference: REF }, null);

    expect(link).toEqual({
      grantId: GRANT_ID,
      subject: SUBJECT,
      organizationId: null,
      purpose: 'discord-bot',
      target: LIVE.target,
    });
    expect(mocks.liveBotRuntimeLease).toHaveBeenCalledWith(tx, ENVIRONMENT, RUN_ID, null);
    expect(mocks.lockSelectedOrgAuthority).not.toHaveBeenCalled();
  });

  it('reads a pre-resolved stream link without a lookup SELECT', async () => {
    const link = await readDiscordStreamLink(tx, ENVIRONMENT, { runId: RUN_ID }, null);

    expect(link).toEqual({
      grantId: GRANT_ID,
      subject: SUBJECT,
      organizationId: null,
      purpose: 'discord-bot',
      target: LIVE.target,
    });
    expect(mocks.selects).toBe(0);
    expect(mocks.queries).toHaveLength(0);
    expect(mocks.liveBotRuntimeLease).toHaveBeenCalledWith(tx, ENVIRONMENT, RUN_ID, null);
    expect(mocks.lockSelectedOrgAuthority).not.toHaveBeenCalled();
  });
});
