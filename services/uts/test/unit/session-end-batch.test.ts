import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import type * as GrantsEnd from '../../src/grants/end';
import type * as RevocationStore from '../../src/revocation/store';
import type * as SessionAudit from '../../src/bff/session-audit';
import type * as SessionQueries from '../../src/bff/session-queries';
import type * as WorkflowStore from '../../src/workflow-grants/store';
import { endBrowserSessionsOf, revokeWebDevice } from '../../src/bff/session-end';

const mocks = vi.hoisted(() => ({
  revokeFirstPartyGrants: vi.fn(),
  endGrant: vi.fn(),
  writeSessionAudit: vi.fn(),
  feedEntriesOfTransaction: vi.fn(),
  liveFeedEntries: vi.fn(),
  lockWebSessionForWriteWithAssertion: vi.fn(),
  acceptClientAssertion: vi.fn(),
  revokeWorkflowGrant: vi.fn(),
}));

vi.mock('../../src/grants/end', async importOriginal => ({
  ...(await importOriginal<typeof GrantsEnd>()),
  revokeFirstPartyGrants: mocks.revokeFirstPartyGrants,
  endGrant: mocks.endGrant,
}));

vi.mock('../../src/bff/session-audit', async importOriginal => ({
  ...(await importOriginal<typeof SessionAudit>()),
  writeSessionAudit: mocks.writeSessionAudit,
}));

vi.mock('../../src/revocation/store', async importOriginal => ({
  ...(await importOriginal<typeof RevocationStore>()),
  feedEntriesOfTransaction: mocks.feedEntriesOfTransaction,
  liveFeedEntries: mocks.liveFeedEntries,
}));

vi.mock('../../src/bff/session-queries', async importOriginal => ({
  ...(await importOriginal<typeof SessionQueries>()),
  lockWebSessionForWriteWithAssertion: mocks.lockWebSessionForWriteWithAssertion,
  acceptClientAssertion: mocks.acceptClientAssertion,
}));

vi.mock('../../src/workflow-grants/store', async importOriginal => ({
  ...(await importOriginal<typeof WorkflowStore>()),
  revokeWorkflowGrant: mocks.revokeWorkflowGrant,
}));

const SUBJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const dialect = new PgDialect();

type Statement = { kind: 'execute' | 'select' | 'update' | 'delete'; table: string; text: string };
type SelectResult = { match: RegExp; rows: Record<string, unknown>[] };

const state = {
  statements: [] as Statement[],
  selects: [] as SelectResult[],
  updates: new Map<string, { rows?: unknown[]; rowCount?: number }>(),
};

beforeEach(() => {
  state.statements.length = 0;
  state.selects.length = 0;
  state.updates.clear();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.revokeFirstPartyGrants.mockResolvedValue([]);
  mocks.endGrant.mockResolvedValue(null);
  mocks.writeSessionAudit.mockResolvedValue(undefined);
  mocks.feedEntriesOfTransaction.mockResolvedValue([]);
  mocks.liveFeedEntries.mockResolvedValue([]);
  mocks.lockWebSessionForWriteWithAssertion.mockResolvedValue({
    state: {
      sessionLive: true,
      accountActive: true,
      session: { id: 'browser-session-1', accountId: SUBJECT },
    },
    proofAccepted: true,
  });
  mocks.acceptClientAssertion.mockResolvedValue(true);
  mocks.revokeWorkflowGrant.mockResolvedValue(null);
  state.updates.set('browser_sessions', { rows: [{ id: 'browser-session-1' }] });
});

function fakeTx() {
  const execute = async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.statements.push({ kind: 'execute', table: 'execute', text: compiled.sql });
    return { rows: [], rowCount: 0 } as never;
  };
  const select = () => {
    let from = '';
    let where = '';
    const builder = {
      from(table: unknown) {
        from = String(getTableName(table as never));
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
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        state.statements.push({ kind: 'select', table: from, text: where });
        const rows = state.selects.find(entry => entry.match.test(where))?.rows ?? [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
  const update = (table: unknown) => {
    const name = String(getTableName(table as never));
    const builder = {
      set() {
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        state.statements.push({ kind: 'update', table: name, text: '' });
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
  return { tx: { execute, select, update } as unknown as UtsDb, execute };
}

const grantRevocations = [
  { id: 'root-grant', root: true, sessionAmr: ['pwd'] },
  { id: 'widget-grant', root: false, sessionAmr: ['pwd'] },
  { id: 'second-root', root: true, sessionAmr: ['pwd'] },
];

describe('session-end batch grant revocation', () => {
  it('revokes browser session grants in one call with the requested feed mode', async () => {
    mocks.revokeFirstPartyGrants.mockResolvedValue(grantRevocations);
    const { tx } = fakeTx();

    const ended = await endBrowserSessionsOf(tx, SUBJECT, 'session_ended', 'conservative');

    expect(ended).toBe(3);
    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledTimes(1);
    expect(mocks.endGrant).not.toHaveBeenCalled();
    expect(mocks.revokeFirstPartyGrants.mock.calls[0]?.[2]).toBe('session_ended');
    expect(mocks.revokeFirstPartyGrants.mock.calls[0]?.[3]).toBe('conservative');
    const matchSql = dialect.sqlToQuery(mocks.revokeFirstPartyGrants.mock.calls[0]?.[1] as SQL).sql;
    expect(matchSql).toContain('account_id');
    expect(matchSql).toContain('client_id');
    expect(state.statements.filter(statement => statement.kind === 'select')).toHaveLength(0);
  });

  it('revokes a web device in one call and audits only root grant IDs', async () => {
    mocks.revokeFirstPartyGrants.mockResolvedValue(grantRevocations);
    mocks.feedEntriesOfTransaction.mockResolvedValue([
      { kind: 'grant', id: 'root-grant' },
    ] as never);
    const { tx } = fakeTx();

    const result = await revokeWebDevice(tx, {
      environment: 'production',
      sid: 'root-grant',
      assertion: { jkt: 'jkt', jti: 'jti', expiresAt: new Date() },
      handleHash: new Uint8Array(32),
    } as never);

    expect(result).toEqual({
      outcome: 'ended',
      feedEntries: [{ kind: 'grant', id: 'root-grant' }],
    });
    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledTimes(1);
    expect(mocks.endGrant).not.toHaveBeenCalled();
    expect(mocks.revokeFirstPartyGrants.mock.calls[0]?.[2]).toBe('user_revoke');
    const matchSql = dialect.sqlToQuery(mocks.revokeFirstPartyGrants.mock.calls[0]?.[1] as SQL).sql;
    expect(matchSql).toContain('device_session_id');
    expect(matchSql).toContain('parent_grant_id');
    expect(mocks.writeSessionAudit).toHaveBeenCalledTimes(1);
    expect(mocks.writeSessionAudit.mock.calls[0]?.[1]?.attributes).toMatchObject({
      grantIds: ['root-grant', 'second-root'],
      reason: 'user_revoke',
    });
    expect(state.statements.some(s => s.kind === 'select' && s.table === 'refresh_grants')).toBe(
      false
    );
  });

  it('queries matching grant IDs for feed replay only when the transaction wrote none', async () => {
    mocks.revokeFirstPartyGrants.mockResolvedValue([]);
    state.selects.push({
      match: /device_session_id|parent_grant_id|"refresh_grants"\."id"/,
      rows: [{ id: 'root-grant' }, { id: 'widget-grant' }],
    });
    const { tx } = fakeTx();

    await revokeWebDevice(tx, {
      environment: 'production',
      sid: 'root-grant',
      assertion: { jkt: 'jkt', jti: 'jti', expiresAt: new Date() },
      handleHash: new Uint8Array(32),
    } as never);

    const grantSelects = state.statements.filter(
      statement => statement.kind === 'select' && statement.table === 'refresh_grants'
    );
    expect(grantSelects).toHaveLength(1);
    expect(mocks.liveFeedEntries).toHaveBeenCalledWith(expect.anything(), 'grant', [
      'root-grant',
      'widget-grant',
    ]);
  });
});
