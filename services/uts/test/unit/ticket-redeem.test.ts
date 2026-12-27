import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type UtsDb } from '../../src/db/client';
import type { tickets } from '../../src/db/schema';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';

vi.mock('../../src/bff/session-audit', () => ({
  writeSessionAudit: vi.fn().mockResolvedValue(undefined),
}));

import { writeSessionAudit } from '../../src/bff/session-audit';
import { redeemTicket } from '../../src/tickets/redeem';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const GRANT_ID = '33333333-3333-4333-8333-333333333333';
const BROWSER_SESSION_ID = '44444444-4444-4444-8444-444444444444';
const HASH = Buffer.alloc(32, 1);

const dialect = new PgDialect();

beforeEach(() => {
  vi.clearAllMocks();
});

type LoggedStatement =
  | { kind: 'select' | 'update'; detail: string }
  | { kind: 'execute'; label: string; text: string; params: unknown[] };

function normalized(text: string) {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function statementLog(logs: LoggedStatement[]) {
  return logs.map(entry => (entry.kind === 'execute' ? entry.label : `${entry.kind}:tickets`));
}

type TicketRow = typeof tickets.$inferSelect;

function ticket(overrides: Partial<TicketRow> = {}): TicketRow {
  return {
    ticketHash: HASH,
    purpose: 'preview',
    audience: 'aud',
    accountId: ACCOUNT_ID,
    resource: null,
    createdAt: '2026-12-20T00:00:00.000Z',
    expiresAt: '2026-12-20T00:01:00.000Z',
    status: 'issued',
    consumedAt: null,
    grantId: GRANT_ID,
    clientId: 'kilo-cli',
    orgId: null,
    deniedAuditedAt: null,
    webSessionId: null,
    ...overrides,
  };
}

function fakeTx(
  options: {
    row?: TicketRow | null;
    unexpired?: boolean;
    lock?: boolean;
    sourceRows?: Record<string, unknown>[];
    sourceFault?: unknown;
  } = {}
) {
  const logs: LoggedStatement[] = [];
  const ticketRow = options.row === undefined ? ticket() : options.row;
  const unexpired = options.unexpired ?? true;
  const lock = options.lock ?? true;
  const sourceRows = options.sourceRows ?? [];

  const tx = {
    select() {
      const builder = {
        from() {
          return builder;
        },
        innerJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        for() {
          logs.push({ kind: 'select', detail: 'tickets' });
          return Promise.resolve(ticketRow === null ? [] : [{ ticket: ticketRow, unexpired }]);
        },
        then(
          onFulfilled?: (value: unknown[]) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          logs.push({ kind: 'select', detail: 'source' });
          return Promise.resolve(sourceRows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    update() {
      const builder = {
        set() {
          return builder;
        },
        where() {
          return builder;
        },
        returning() {
          logs.push({ kind: 'update', detail: 'tickets' });
          return Promise.resolve([{ status: 'consumed' }]);
        },
      };
      return builder;
    },
    execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      const text = normalized(compiled.sql);
      if (text.includes('pg_try_advisory_xact_lock_shared')) {
        logs.push({
          kind: 'execute',
          label: 'subject-lock',
          text: 'subject-lock',
          params: compiled.params,
        });
        return Promise.resolve({ rows: [{ locked: lock }], rowCount: 1 });
      }
      if (text.includes('from (select 1) as anchor')) {
        const label = text.includes('refresh_grants')
          ? 'source:refresh_grants'
          : 'source:browser_sessions';
        logs.push({ kind: 'execute', label, text, params: compiled.params });
        if (options.sourceFault !== undefined) throw options.sourceFault;
        return Promise.resolve({ rows: sourceRows, rowCount: sourceRows.length });
      }
      if (text.includes('refresh_grants')) {
        logs.push({
          kind: 'execute',
          label: 'source:refresh_grants',
          text,
          params: compiled.params,
        });
        return Promise.resolve({ rows: sourceRows, rowCount: sourceRows.length });
      }
      if (text.includes('browser_sessions')) {
        logs.push({
          kind: 'execute',
          label: 'source:browser_sessions',
          text,
          params: compiled.params,
        });
        return Promise.resolve({ rows: sourceRows, rowCount: sourceRows.length });
      }
      if (text.includes('authority_holds')) {
        logs.push({
          kind: 'execute',
          label: 'fence-probe',
          text,
          params: compiled.params,
        });
        return Promise.resolve({ rows: [{ fenced: false }], rowCount: 1 });
      }
      throw new Error(`unexpected statement: ${text}`);
    },
  } as unknown as UtsDb;

  return { tx, logs };
}

function memberAuthority(authorityVersion: number): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: {
      id: ORG_ID,
      name: 'Acme',
      role: 'member',
      ssoEnforcement: 'off',
    },
    sso: { kind: 'not_checked' },
    authorityVersion,
  };
}

async function expectRetryable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    name: 'IdentityStoreError',
    failure: 'retryable',
    sqlState: '40001',
  });
}

describe('redeemTicket authority fence and live-source lookup', () => {
  it('redeems with one subject lock and one combined fence/source statement', async () => {
    const { tx, logs } = fakeTx({
      row: ticket({ orgId: ORG_ID }),
      sourceRows: [
        {
          fenced: false,
          connection: 'conn_1',
          organization: 'org_1',
          activation: null,
          expires_at: 1234,
        },
      ],
    });

    await expect(
      redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, memberAuthority(7))
    ).resolves.toMatchObject({ outcome: 'redeemed', sourceExpiresAt: 1234 });

    expect(statementLog(logs)).toEqual([
      'select:tickets',
      'subject-lock',
      'source:refresh_grants',
      'update:tickets',
    ]);

    const source = logs[2];
    expect(source?.kind).toBe('execute');
    if (source?.kind !== 'execute') throw new Error('missing source statement');
    expect(source.params).toContain(ACCOUNT_ID);
    expect(source.params).toContain('7');
    expect(source.params).toContain(GRANT_ID);
    expect(source.text).toMatch(/from uts\.authority_holds/);
    expect(source.text).toMatch(/uts\.subject_operations/);
    expect(source.text).toContain('as fenced');
    expect(source.text).toContain('from (select 1) as anchor');
    expect(source.text).toContain('left join live on live.deadline > clock_timestamp()');
    expect(source.text).not.toContain('left join (');
    expect(source.text).not.toContain('live.id =');
    expect(source.text).toContain('refresh_grants');
    expect(source.text).toMatch(/parent_grant_id"? is null/);
    expect(source.text).toContain('accounts');
    expect(source.text).toMatch(/accounts.*status.*=.*'active'/);
    expect(source.text).toMatch(/"uts"\."refresh_grants"\."id" = \$\d+/);
    expect(source.text).toContain('for share of "refresh_grants"');
    expect(source.text).not.toMatch(/for share of[^)]*"accounts"/);
    expect(source.text).toContain('as deadline');
    const withStart = source.text.indexOf('with live as materialized (');
    const idPredicate = source.text.search(/"uts"\."refresh_grants"\."id" = \$\d+/);
    const lock = source.text.indexOf('for share of "refresh_grants"');
    const anchor = source.text.indexOf('from (select 1) as anchor');
    expect(withStart).toBeGreaterThanOrEqual(0);
    expect(idPredicate).toBeGreaterThan(withStart);
    expect(lock).toBeGreaterThan(idPredicate);
    expect(anchor).toBeGreaterThan(lock);
  });

  it('redeems a browser-session ticket through the combined browser lookup', async () => {
    const { tx, logs } = fakeTx({
      row: ticket({ grantId: null, webSessionId: BROWSER_SESSION_ID }),
      sourceRows: [
        {
          fenced: false,
          sso_connection_id: 'conn_1',
          sso_organization_id: 'org_1',
          expires_at: 4455,
        },
      ],
    });

    await expect(
      redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null)
    ).resolves.toMatchObject({ outcome: 'redeemed', sourceExpiresAt: 4455 });

    expect(statementLog(logs)).toEqual([
      'select:tickets',
      'subject-lock',
      'source:browser_sessions',
      'update:tickets',
    ]);
    const source = logs[2];
    if (source?.kind !== 'execute') throw new Error('missing source statement');
    expect(source.params).toContain(ACCOUNT_ID);
    expect(source.params).toContain(BROWSER_SESSION_ID);
    expect(source.text).toContain('as fenced');
    expect(source.text).toContain('from (select 1) as anchor');
    expect(source.text).toContain('left join live on live.deadline > clock_timestamp()');
    expect(source.text).not.toContain('left join (');
    expect(source.text).not.toContain('live.id =');
    expect(source.text).toMatch(/from uts\.revocations as r/i);
    expect(source.text).toMatch(/subject_cutoff\.revoked_before/i);
    expect(source.text).toMatch(/"uts"\."browser_sessions"\."id" = \$\d+::uuid/);
    expect(source.text).toContain('for share of "browser_sessions"');
    expect(source.text).not.toMatch(/for share of[^)]*"accounts"/);
    expect(source.text).toContain('as deadline');
    const withStart = source.text.indexOf('with live as materialized (');
    const idPredicate = source.text.search(/"uts"\."browser_sessions"\."id" = \$\d+::uuid/);
    const lock = source.text.indexOf('for share of "browser_sessions"');
    const anchor = source.text.indexOf('from (select 1) as anchor');
    expect(withStart).toBeGreaterThanOrEqual(0);
    expect(idPredicate).toBeGreaterThan(withStart);
    expect(lock).toBeGreaterThan(idPredicate);
    expect(anchor).toBeGreaterThan(lock);
  });

  it('throws retryable from the projected fence before inspecting source liveness', async () => {
    const rows: Record<string, unknown>[] = [
      {
        fenced: true,
        connection: 'conn_1',
        organization: 'org_1',
        activation: null,
        expires_at: 999,
        sso_connection_id: 'conn_1',
        sso_organization_id: 'org_1',
      },
      {
        fenced: true,
        connection: null,
        organization: null,
        activation: null,
        expires_at: null,
        sso_connection_id: null,
        sso_organization_id: null,
      },
    ];
    for (const sourceRow of rows) {
      for (const branch of ['grant', 'browser'] as const) {
        const { tx, logs } = fakeTx({
          row:
            branch === 'grant'
              ? ticket()
              : ticket({ grantId: null, webSessionId: BROWSER_SESSION_ID }),
          sourceRows: [sourceRow],
        });
        await expectRetryable(redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null));
        expect(logs.some(entry => entry.kind === 'update')).toBe(false);
        const source = logs.find(
          entry => entry.kind === 'execute' && entry.label.startsWith('source:')
        );
        if (source?.kind !== 'execute') throw new Error('missing source statement');
        expect(source.text).toContain('as fenced');
        expect(source.text).toContain('from (select 1) as anchor');
        expect(source.text).toContain('left join live on live.deadline > clock_timestamp()');
        expect(source.text).not.toContain('live.id =');
        expect(source.text).toContain(
          branch === 'grant' ? 'for share of "refresh_grants"' : 'for share of "browser_sessions"'
        );
      }
    }
  });

  it('returns unknown without consuming or auditing when the locked source is revoked', async () => {
    for (const branch of ['grant', 'browser'] as const) {
      const { tx, logs } = fakeTx({
        row:
          branch === 'grant'
            ? ticket()
            : ticket({ grantId: null, webSessionId: BROWSER_SESSION_ID }),
        sourceRows: [
          branch === 'grant'
            ? {
                fenced: false,
                connection: null,
                organization: null,
                activation: null,
                expires_at: null,
              }
            : {
                fenced: false,
                sso_connection_id: null,
                sso_organization_id: null,
                expires_at: null,
              },
        ],
      });

      await expect(
        redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null)
      ).resolves.toEqual({ outcome: 'unknown' });

      expect(statementLog(logs)).toEqual([
        'select:tickets',
        'subject-lock',
        branch === 'grant' ? 'source:refresh_grants' : 'source:browser_sessions',
      ]);
      expect(logs.some(entry => entry.kind === 'update')).toBe(false);
      expect(writeSessionAudit).not.toHaveBeenCalled();
    }
  });

  it('propagates retryable 55P03 lock timeout without consuming or auditing', async () => {
    for (const branch of ['grant', 'browser'] as const) {
      const { tx, logs } = fakeTx({
        row:
          branch === 'grant'
            ? ticket()
            : ticket({ grantId: null, webSessionId: BROWSER_SESSION_ID }),
        sourceFault: new IdentityStoreError('retryable', {
          sqlState: '55P03',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        }),
      });

      await expect(
        redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null)
      ).rejects.toMatchObject({
        name: 'IdentityStoreError',
        failure: 'retryable',
        sqlState: '55P03',
      });
      expect(logs.some(entry => entry.kind === 'update')).toBe(false);
      expect(writeSessionAudit).not.toHaveBeenCalled();
    }
  });

  it('refuses without reading source tables when the subject lock is contended', async () => {
    const { tx, logs } = fakeTx({ lock: false, sourceRows: [{ fenced: false, expires_at: 1 }] });

    await expectRetryable(redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null));

    expect(statementLog(logs)).toEqual(['select:tickets', 'subject-lock']);
  });

  it('throws retryable before locking when an org-bound ticket lacks authority', async () => {
    const { tx, logs } = fakeTx({
      row: ticket({ orgId: ORG_ID }),
      sourceRows: [{ fenced: false, connection: 'conn', organization: 'org', expires_at: 1 }],
    });

    await expectRetryable(redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null));

    expect(statementLog(logs)).toEqual(['select:tickets']);
  });

  it('exits non-redeemable tickets before the subject lock', async () => {
    const cases = [
      { label: 'unknown', row: null, unexpired: true, updates: 0 },
      { label: 'consumed', row: ticket({ status: 'consumed' }), unexpired: false, updates: 1 },
      { label: 'expired', row: ticket(), unexpired: false, updates: 0 },
      {
        label: 'audience mismatch',
        row: ticket({ audience: 'other' }),
        unexpired: true,
        updates: 1,
      },
    ] as const;

    for (const testCase of cases) {
      const { tx, logs } = fakeTx({ row: testCase.row, unexpired: testCase.unexpired });
      await expect(
        redeemTicket(tx, 'development', HASH, 'aud', 'preview', null, null)
      ).resolves.toEqual({ outcome: 'unknown' });
      expect(logs.filter(entry => entry.kind === 'execute')).toEqual([]);
      expect(logs.filter(entry => entry.kind === 'update')).toHaveLength(testCase.updates);
    }
  });
});
