import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditWrite } from '../../src/audit/write';
import type { UtsDb } from '../../src/db/client';
import type * as AuditWriteModule from '../../src/audit/write';
import type * as GrantsEnd from '../../src/grants/end';
import type * as RevocationStore from '../../src/revocation/store';
import type { VerifiedLogoutToken } from '../../src/signin/providers/backchannel-logout';
import { applyBackchannelLogout } from '../../src/signin/providers/backchannel-logout-store';
import { SUBJECT_REVOCATION_RETENTION_MINUTES } from '../../src/subjects/revocation-cutoff';

const mocks = vi.hoisted(() => ({
  writeAuditEvent: vi.fn(),
  revokeFirstPartyGrants: vi.fn(),
  revokeThirdPartyFamilies: vi.fn(),
  endGrant: vi.fn(),
  feedEntriesOfTransaction: vi.fn(),
  verifiedFeedEntries: vi.fn(),
}));

vi.mock('../../src/audit/write', async importOriginal => ({
  ...(await importOriginal<typeof AuditWriteModule>()),
  writeAuditEvent: mocks.writeAuditEvent,
}));

vi.mock('../../src/grants/end', async importOriginal => ({
  ...(await importOriginal<typeof GrantsEnd>()),
  revokeFirstPartyGrants: mocks.revokeFirstPartyGrants,
  revokeThirdPartyFamilies: mocks.revokeThirdPartyFamilies,
  endGrant: mocks.endGrant,
}));

vi.mock('../../src/revocation/store', async importOriginal => ({
  ...(await importOriginal<typeof RevocationStore>()),
  feedEntriesOfTransaction: mocks.feedEntriesOfTransaction,
  verifiedFeedEntries: mocks.verifiedFeedEntries,
}));

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'oaiapp_test_client';
const SID = 'session-1';
const dialect = new PgDialect();

type Statement = {
  kind: 'execute' | 'select' | 'update' | 'delete' | 'audit';
  table: string;
  text: string;
  params?: unknown[];
  setColumns?: string[];
};
type SelectResult = { match: RegExp; rows: Record<string, unknown>[] };
type UpdateResult = { rows?: unknown[]; rowCount?: number };
type DeleteResult = { rows?: unknown[]; rowCount?: number };

const state = {
  statements: [] as Statement[],
  selects: [] as SelectResult[],
  executeSelects: [] as SelectResult[],
  updates: new Map<string, UpdateResult>(),
  deletes: new Map<string, DeleteResult>(),
  audits: [] as AuditWrite[],
};

function token(overrides: Partial<VerifiedLogoutToken> = {}): VerifiedLogoutToken {
  return {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    jti: 'logout-jti-1',
    exp: Math.floor(Date.now() / 1000) + 60,
    sid: SID,
    ...overrides,
  };
}

beforeEach(() => {
  state.statements.length = 0;
  state.selects.length = 0;
  state.executeSelects.length = 0;
  state.updates.clear();
  state.deletes.clear();
  state.audits.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.revokeFirstPartyGrants.mockResolvedValue([]);
  mocks.revokeThirdPartyFamilies.mockResolvedValue([]);
  mocks.feedEntriesOfTransaction.mockResolvedValue([]);
  mocks.verifiedFeedEntries.mockResolvedValue([]);
  // Simulate one SQL round trip per legacy per-grant `endGrant` call so a reverted loop makes the
  // statement count grow with the number of revoked grants.
  mocks.endGrant.mockImplementation(async () => {
    state.statements.push({ kind: 'execute', table: 'end_grant', text: '' });
    return 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  });
  mocks.writeAuditEvent.mockImplementation(async (_tx: unknown, input: AuditWrite) => {
    state.statements.push({ kind: 'audit', table: 'audit_events', text: input.accountId ?? '' });
    state.audits.push(input);
    return 'audit-event-id';
  });
});

function fakeTx() {
  const execute = async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.statements.push({
      kind: 'execute',
      table: 'execute',
      text: compiled.sql,
      params: compiled.params,
    });
    const rows = state.executeSelects.find(entry => entry.match.test(compiled.sql))?.rows ?? [];
    return { rows, rowCount: rows.length } as never;
  };

  const SUBQUERY_TABLE = Symbol('subquery_table');
  const select = (fields?: Record<string, unknown>) => {
    let from = '';
    let where = '';
    const builder = {
      from(table: unknown) {
        from =
          typeof table === 'object' && table !== null && SUBQUERY_TABLE in table
            ? String((table as Record<symbol, string>)[SUBQUERY_TABLE])
            : String(getTableName(table as never));
        return builder;
      },
      innerJoin() {
        return builder;
      },
      where(condition: SQL) {
        where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        return builder;
      },
      as(alias: string) {
        const subquery: Record<string | symbol, unknown> = { [SUBQUERY_TABLE]: from || alias };
        for (const key of Object.keys(fields ?? {})) {
          subquery[key] = sql.raw(`"${alias}"."${key}"`);
        }
        return subquery;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        state.statements.push({ kind: 'select', table: from, text: where });
        const rows = state.selects.find(entry => entry.match.test(`${from} ${where}`))?.rows ?? [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const update = (table: unknown) => {
    const name = String(getTableName(table as never));
    let where = '';
    let setColumns: string[] = [];
    const builder = {
      set(values: Record<string, unknown>) {
        setColumns = Object.keys(values);
        return builder;
      },
      where(condition: SQL) {
        where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      returning() {
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        state.statements.push({ kind: 'update', table: name, text: where, setColumns });
        const configured = state.updates.get(name);
        const value =
          configured?.rows !== undefined
            ? configured.rows
            : { rowCount: configured?.rowCount ?? 0 };
        return Promise.resolve(value).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const remove = (table: unknown) => {
    const name = String(getTableName(table as never));
    let where = '';
    let compiledParams: unknown[] = [];
    const builder = {
      where(condition: SQL) {
        const compiled = dialect.sqlToQuery(condition);
        where = compiled.sql;
        compiledParams = compiled.params;
        return builder;
      },
      returning() {
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        state.statements.push({ kind: 'delete', table: name, text: where, params: compiledParams });
        const configured = state.deletes.get(name);
        const value =
          configured?.rows !== undefined
            ? configured.rows
            : { rowCount: configured?.rowCount ?? 0 };
        return Promise.resolve(value).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    tx: {
      execute,
      select,
      selectDistinct: select,
      update,
      delete: remove,
    } as unknown as UtsDb,
  };
}

describe('backchannel logout session revocation', () => {
  it('revokes device grants in one set-based call and attributes root grants per account', async () => {
    state.selects.push(
      { match: /browser_sessions/, rows: [{ accountId: 'acct-a' }] },
      { match: /device_sessions/, rows: [{ accountId: 'acct-c' }] }
    );
    state.updates.set('browser_sessions', {
      rows: [
        { id: 'browser-a', accountId: 'acct-a' },
        { id: 'browser-b', accountId: 'acct-b' },
      ],
    });
    state.updates.set('device_sessions', {
      rows: [{ accountId: 'acct-c' }, { accountId: 'acct-d' }],
    });
    mocks.revokeFirstPartyGrants.mockResolvedValue([
      { id: 'root-a', accountId: 'acct-a', root: true, sessionAmr: [] },
      { id: 'child-a', accountId: 'acct-a', root: false, sessionAmr: [] },
      { id: 'root-b', accountId: 'acct-b', root: true, sessionAmr: [] },
      { id: 'root-c', accountId: 'acct-c', root: true, sessionAmr: [] },
    ]);
    const { tx } = fakeTx();

    const result = await applyBackchannelLogout(tx, 'development', token());

    expect(result).toMatchObject({
      outcome: 'applied',
      scope: 'session',
      accounts: 4,
      browserSessions: 2,
      deviceGrants: 3,
      feedEntries: [],
    });
    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledTimes(1);
    expect(mocks.endGrant).not.toHaveBeenCalled();
    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'session_ended',
      'credential'
    );
    const [, match] = mocks.revokeFirstPartyGrants.mock.calls[0] ?? [];
    const compiledMatch = dialect.sqlToQuery(match as SQL);
    expect(compiledMatch.sql).toMatch(/EXISTS/i);
    expect(compiledMatch.sql).toContain('"device_sessions"');
    expect(compiledMatch.sql).toContain('"device_session_id"');
    expect(compiledMatch.sql).toContain('"provider_sid"');
    expect(compiledMatch.sql).not.toContain('"account_id"');

    expect(state.audits.map(audit => audit.accountId)).toEqual([
      'acct-a',
      'acct-b',
      'acct-c',
      'acct-d',
    ]);
    expect(
      state.audits.map(audit => ({
        accountId: audit.accountId,
        browserSessions: audit.attributes.browserSessions,
        deviceGrants: audit.attributes.deviceGrants,
      }))
    ).toEqual([
      { accountId: 'acct-a', browserSessions: 1, deviceGrants: 1 },
      { accountId: 'acct-b', browserSessions: 1, deviceGrants: 1 },
      { accountId: 'acct-c', browserSessions: 0, deviceGrants: 1 },
      { accountId: 'acct-d', browserSessions: 0, deviceGrants: 0 },
    ]);

    const firstAudit = state.statements.findIndex(statement => statement.kind === 'audit');
    const authorizationDelete = state.statements.findIndex(
      statement => statement.kind === 'delete' && statement.table === 'authorization_codes'
    );
    expect(firstAudit).toBeGreaterThan(-1);
    expect(authorizationDelete).toBeGreaterThan(firstAudit);
    expect(
      state.statements.find(
        statement => statement.kind === 'update' && statement.table === 'device_codes'
      )?.setColumns
    ).toEqual([
      'status',
      'deniedAt',
      'approvedAt',
      'gatePassId',
      'authTime',
      'amr',
      'selectedSsoConnection',
      'selectedSsoOrganization',
      'selectedSsoActivation',
    ]);
  });

  it('keeps SQL statements constant as revoked grant rows grow', async () => {
    const run = async (grantCount: number) => {
      state.statements.length = 0;
      state.selects.length = 0;
      state.updates.clear();
      state.audits.length = 0;
      mocks.revokeFirstPartyGrants.mockReset();
      mocks.endGrant.mockReset();
      mocks.endGrant.mockImplementation(async () => {
        state.statements.push({ kind: 'execute', table: 'end_grant', text: '' });
        return 'acct-a';
      });
      state.selects.push(
        { match: /sign_in_methods/, rows: [{ accountId: 'acct-a' }] },
        {
          match: /refresh_grants/,
          rows: Array.from({ length: grantCount }, (_, index) => ({
            id: `grant-${index}`,
            accountId: 'acct-a',
          })),
        }
      );
      state.updates.set('browser_sessions', {
        rows: [{ id: 'browser-a', accountId: 'acct-a' }],
      });
      state.updates.set('device_sessions', { rows: [] });
      mocks.revokeFirstPartyGrants.mockResolvedValue(
        Array.from({ length: grantCount }, (_, index) => ({
          id: `grant-${index}`,
          accountId: 'acct-a',
          root: true,
          sessionAmr: [],
        }))
      );
      const { tx } = fakeTx();

      const result = await applyBackchannelLogout(
        tx,
        'development',
        token({ sub: 'openai-subject' })
      );
      expect(result).toMatchObject({
        outcome: 'applied',
        scope: 'session',
        accounts: 1,
        browserSessions: 1,
        deviceGrants: grantCount,
      });
      expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledTimes(1);
      expect(mocks.endGrant).not.toHaveBeenCalled();
      const [, match] = mocks.revokeFirstPartyGrants.mock.calls[0] ?? [];
      const compiledMatch = dialect.sqlToQuery(match as SQL);
      expect(compiledMatch.sql).toContain('"account_id"');
      expect(compiledMatch.params).toContain('acct-a');
      return state.statements.length;
    };

    const baseline = await run(1);
    const many = await run(12);

    expect(many).toBe(baseline);
  });

  it('revokes runtime parents, sandbox grants, and the subject cutoff on user logout', async () => {
    state.selects.push(
      { match: /sign_in_methods/, rows: [{ accountId: 'acct-a' }] },
      { match: /accounts/, rows: [{ id: 'acct-a' }] }
    );
    state.updates.set('browser_sessions', { rows: [] });
    state.updates.set('session_ingest_runtime_parents', { rows: [{ id: 'parent-1' }] });
    state.deletes.set('runtime_delegations', { rows: [{ id: 'delegation-1' }] });
    state.updates.set('sandbox_grants', { rows: [] });
    state.executeSelects.push({
      match: /AS cutoff/,
      rows: [{ cutoff: '2026-12-20T00:00:00.000Z' }],
    });
    const { tx } = fakeTx();

    const result = await applyBackchannelLogout(
      tx,
      'development',
      token({ sub: 'openai-subject', sid: undefined })
    );

    expect(result).toMatchObject({
      outcome: 'applied',
      scope: 'user',
      accounts: 1,
      feedEntries: [],
    });
    expect(
      state.statements.find(
        statement =>
          statement.kind === 'update' && statement.table === 'session_ingest_runtime_parents'
      )?.setColumns
    ).toEqual(['endedAt']);
    expect(
      state.statements.some(
        statement => statement.kind === 'delete' && statement.table === 'runtime_delegations'
      )
    ).toBe(true);
    const runtimeLeaseFeed = state.statements.find(
      statement => statement.kind === 'execute' && statement.text.includes('runtime_lease')
    );
    expect(runtimeLeaseFeed).toBeDefined();
    expect(JSON.stringify(runtimeLeaseFeed?.params)).toContain('parent-1');
    expect(JSON.stringify(runtimeLeaseFeed?.params)).toContain('delegation-1');
    const deniedDeviceCodes = state.statements.find(
      statement => statement.kind === 'update' && statement.table === 'device_codes'
    );
    expect(deniedDeviceCodes?.setColumns).toEqual([
      'status',
      'deniedAt',
      'approvedAt',
      'gatePassId',
      'authTime',
      'amr',
      'selectedSsoConnection',
      'selectedSsoOrganization',
      'selectedSsoActivation',
    ]);
    expect(
      state.statements.find(
        statement => statement.kind === 'update' && statement.table === 'sandbox_grants'
      )?.setColumns
    ).toEqual(['status', 'endedAt']);
    const subjectCutoff = state.statements.find(
      statement =>
        statement.kind === 'execute' &&
        statement.text.includes("'subject'") &&
        statement.params?.includes('acct-a')
    );
    expect(subjectCutoff).toBeDefined();
    expect(subjectCutoff?.params).toContain(SUBJECT_REVOCATION_RETENTION_MINUTES);
    expect(
      state.statements.find(
        statement => statement.kind === 'update' && statement.table === 'accounts'
      )?.setColumns
    ).toEqual(['revokedBefore', 'updatedAt']);
  });

  it.each([
    ['session', { sub: 'openai-subject' }],
    ['user', { sub: 'openai-subject', sid: undefined }],
  ])('consumes parked sign-ups before any account read on %s logout', async (_scope, claims) => {
    state.selects.push({ match: /sign_in_methods/, rows: [] });
    const { tx } = fakeTx();

    await applyBackchannelLogout(tx, 'development', token(claims));

    // The marker comes first: a sign-up parked after it was written sees it.
    const marked = state.statements.findIndex(statement =>
      statement.params?.some(param => typeof param === 'string' && param.startsWith('uts:bcl-'))
    );
    // A sign-up completion locks its parked row, then the account: the reverse order deadlocks.
    const consumed = state.statements.findIndex(
      statement => statement.kind === 'update' && statement.table === 'sign_in_pending_signups'
    );
    const accountRead = state.statements.findIndex(
      statement => statement.kind === 'select' && statement.table === 'sign_in_methods'
    );
    expect(state.statements[consumed]?.setColumns).toEqual(['consumedAt']);
    expect(marked).toBeGreaterThan(-1);
    expect(consumed).toBeGreaterThan(marked);
    expect(accountRead).toBeGreaterThan(consumed);
  });

  it('does not widen an unknown sub with a sid to user logout', async () => {
    state.selects.push({ match: /sign_in_methods/, rows: [] });
    const { tx } = fakeTx();

    const result = await applyBackchannelLogout(
      tx,
      'development',
      token({ sub: 'unknown-subject', sid: SID })
    );

    expect(result).toMatchObject({
      outcome: 'applied',
      scope: 'session',
      accounts: 0,
      browserSessions: 0,
      deviceGrants: 0,
    });
    expect(mocks.revokeFirstPartyGrants).not.toHaveBeenCalled();
    expect(
      state.statements.some(
        statement => statement.kind === 'update' && statement.table === 'browser_sessions'
      )
    ).toBe(false);
  });
});
