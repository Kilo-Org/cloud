import { KILO_CLI_CLIENT_ID, KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { accounts, deviceSessions, dpopProofs, refreshGrants, tickets } from '../../src/db/schema';
import { noPersonalGrantSso } from '../../src/grants/personal-sso';
import { REFRESH_GRANT_LOCK_TIMEOUT_MS } from '../../src/grants/refresh-queries';
import type { AuthorityPorts, OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { issueGrantTicket, issueScopedGrantTicket } from '../../src/tickets/issue';
import {
  identityStoreTickets,
  type IssueScopeTicketInput,
  type IssueTicketInput,
} from '../../src/tickets/store';

/**
 * Deterministic isolated fault injection for grant ticket issuance: a recording local DB stub
 * injects row-lock contention, prepared authority holds, an exclusive subject lock, a stale
 * authority version, and a contested DPoP-mismatch lock upgrade. No network or live database is
 * involved.
 */

const dialect = new PgDialect();
const GRANT_ID = '00000000-0000-4000-8000-000000000011';
const DEVICE_SESSION_ID = '00000000-0000-4000-8000-000000000012';
const ACCOUNT_ID = 'oauth/test-ticket-issue';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN_HASH = Buffer.alloc(32, 1);
const JKT = Buffer.alloc(32, 7);
const OTHER_JKT = Buffer.alloc(32, 9);
const TICKET_EXPIRY = '2026-12-20T00:01:00.000Z';
const SCOPED_SCOPE = 'kilo-api:cloud-agent.sessions.read';

type GrantRow = typeof refreshGrants.$inferSelect;

type Lock = { mode: string; skipLocked: boolean; of: string | null };

type Statement =
  | {
      kind: 'select';
      keys: readonly string[];
      from: string;
      joins: string[];
      where: string;
      lock?: Lock;
    }
  | { kind: 'update'; table: string; where: string; set: unknown }
  | { kind: 'insert'; table: string }
  | { kind: 'execute'; text: string; params: readonly unknown[] };

type Probe = { savedStatus: string | null; hasHold: boolean; versionFenced: boolean };

type FakeOptions = {
  row?: 'present' | 'absent';
  presentedGrant?: 'present' | 'absent';
  grant?: Partial<GrantRow>;
  accountActive?: boolean;
  accountHeld?: boolean;
  sharedLock?: boolean;
  probe?: Partial<Probe>;
  upgradeContended?: boolean;
  denialClaimed?: boolean;
  proofReplay?: boolean;
};

function tableName(table: unknown): string {
  if (table === refreshGrants) return 'refresh_grants';
  if (
    table !== null &&
    typeof table === 'object' &&
    (table as Record<symbol, unknown>)[Symbol.for('drizzle:IsAlias')] === true &&
    (table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')] === 'refresh_grants'
  )
    return 'refresh_grants';
  if (table === deviceSessions) return 'device_sessions';
  if (table === accounts) return 'accounts';
  if (table === dpopProofs) return 'dpop_proofs';
  if (table === tickets) return 'tickets';
  return 'other';
}

function fakeDb(options: FakeOptions = {}) {
  const statements: Statement[] = [];
  const grant = {
    id: GRANT_ID,
    accountId: ACCOUNT_ID,
    deviceSessionId: DEVICE_SESSION_ID,
    clientId: KILO_CLI_CLIENT_ID,
    clientClass: 'desktop',
    tokenHash: TOKEN_HASH,
    dpopJkt: JKT,
    allowedScopes: ['gateway:models.read'],
    orgId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    idleExpiresAt: '2026-02-01T00:00:00.000Z',
    expiresAt: '2026-07-01T00:00:00.000Z',
    status: 'active',
    revokedAt: null,
    revokeReason: null,
    deniedAuditedAt: null,
    parentGrantId: null,
    auditEnvironment: null,
    widgetRevision: null,
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    selectedSsoActivation: null,
    ...options.grant,
  } as unknown as GrantRow;
  const probe: Probe = {
    savedStatus: options.probe?.savedStatus ?? null,
    hasHold: options.probe?.hasHold ?? false,
    versionFenced: options.probe?.versionFenced ?? false,
  };

  function rowsFor(keys: readonly string[]): unknown[] {
    if (keys.includes('keyMatches')) {
      if (options.presentedGrant === 'absent') return [];
      return [
        {
          accountId: grant.accountId,
          orgId: grant.orgId,
          keyMatches: true,
          ssoConnectionId: grant.selectedSsoConnection,
          primaryEmail: null,
        },
      ];
    }
    if (keys.includes('grant')) {
      if (options.row === 'absent') return [];
      return [
        {
          grant,
          accountActive: options.accountActive !== false,
          accountHeld: options.accountHeld === true,
        },
      ];
    }
    if (keys.length === 1 && keys[0] === 'id') {
      return options.upgradeContended === true ? [] : [{ id: GRANT_ID }];
    }
    return [];
  }

  function select(selection: Record<string, unknown>) {
    const keys = Object.keys(selection);
    let from = '';
    let where = '';
    const joins: string[] = [];
    const builder = {
      from(table: unknown) {
        from = tableName(table);
        return builder;
      },
      innerJoin(table: unknown, _condition: unknown) {
        joins.push(tableName(table));
        return builder;
      },
      where(condition: SQL) {
        where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      for(mode: string, lockOptions?: { skipLocked?: boolean; of?: unknown }) {
        const of = lockOptions?.of === undefined ? null : tableName(lockOptions.of);
        const lock: Lock = { mode, skipLocked: lockOptions?.skipLocked === true, of };
        statements.push({ kind: 'select', keys, from, joins, where, lock });
        return Promise.resolve(rowsFor(keys) as never[]);
      },
      then<Result1 = unknown[], Result2 = never>(
        onFulfilled?: ((value: unknown[]) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        statements.push({ kind: 'select', keys, from, joins, where });
        return Promise.resolve(rowsFor(keys)).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function update(table: unknown) {
    const name = tableName(table);
    let set: unknown;
    const afterWhere = {
      returning(_selection: unknown) {
        return Promise.resolve(options.denialClaimed === false ? [] : [{ id: GRANT_ID }]);
      },
      then<Result1 = void, Result2 = never>(
        onFulfilled?: ((value: void) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        return Promise.resolve().then(onFulfilled, onRejected);
      },
    };
    const builder = {
      set(values: unknown) {
        set = values;
        return builder;
      },
      where(condition: SQL) {
        statements.push({
          kind: 'update',
          table: name,
          where: dialect.sqlToQuery(condition).sql,
          set,
        });
        return afterWhere;
      },
    };
    return builder;
  }

  function insert(table: unknown) {
    const name = tableName(table);
    statements.push({ kind: 'insert', table: name });
    const builder = {
      values(_values: unknown) {
        return builder;
      },
      onConflictDoNothing(_target?: unknown) {
        return builder;
      },
      returning(_selection: unknown) {
        return Promise.resolve(
          options.proofReplay === true ? [] : [{ jti: 'proof-jti-0000000001' }]
        );
      },
    };
    return builder;
  }

  const tx = {
    select,
    update,
    insert,
    async execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      const text = compiled.sql;
      statements.push({ kind: 'execute', text, params: compiled.params });
      if (text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: options.sharedLock !== false }] };
      }
      if (text.includes('"savedStatus"')) {
        return { rows: [probe] };
      }
      if (/as\s+fenced/i.test(text)) {
        return { rows: [{ fenced: probe.hasHold || probe.versionFenced }] };
      }
      if (text.includes('audit_events')) return { rows: [] };
      if (text.includes('tickets')) return { rows: [{ expires_at: TICKET_EXPIRY }] };
      return { rows: [] };
    },
  };
  return { tx: tx as unknown as UtsDb, statements };
}

function proof(jkt: Uint8Array = JKT) {
  return { jkt, jti: 'proof-jti-0000000001', iat: 1_800_000_000 };
}

function input(overrides: Partial<IssueTicketInput> = {}): IssueTicketInput {
  return {
    environment: 'development',
    tokenHash: TOKEN_HASH,
    grantId: GRANT_ID,
    clientId: KILO_CLI_CLIENT_ID,
    proof: proof(),
    ticketHash: Buffer.alloc(32, 3),
    purpose: 'stream',
    audience: 'gateway',
    resource: null,
    ...overrides,
  };
}

function scopedInput(overrides: Partial<IssueScopeTicketInput> = {}): IssueScopeTicketInput {
  return {
    ...input({
      clientId: KILO_MOBILE_CLIENT_ID,
      audience: 'cloud-agent-stream',
      purpose: 'stream',
      resource: 'stream:session-1',
    }),
    scope: SCOPED_SCOPE,
    orgId: null,
    ...overrides,
  };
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

const selects = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'select' }> => statement.kind === 'select'
  );

const updates = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'update' }> => statement.kind === 'update'
  );

const inserts = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'insert' }> => statement.kind === 'insert'
  );

const executes = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'execute' }> =>
      statement.kind === 'execute'
  );

const proofConsumed = (statements: readonly Statement[]) =>
  inserts(statements).some(statement => statement.table === 'dpop_proofs');

const ticketWritten = (statements: readonly Statement[]) =>
  executes(statements).some(
    statement => statement.text.includes('"tickets"') && statement.text.includes('INSERT')
  );

const auditWritten = (statements: readonly Statement[]) =>
  executes(statements).some(
    statement => statement.text.includes('audit_events') && statement.text.includes('INSERT')
  );

describe('grant ticket issuance resilience', () => {
  it('locks the grant FOR SHARE OF refresh_grants before spending proof or minting', async () => {
    const { tx, statements } = fakeDb();
    await expect(issueGrantTicket(tx, input(), null, noPersonalGrantSso)).resolves.toEqual({
      outcome: 'issued',
      expiresAt: new Date(TICKET_EXPIRY),
    });

    const grantSelect = selects(statements).find(statement => statement.keys.includes('grant'));
    expect(grantSelect).toBeDefined();
    expect(grantSelect).toMatchObject({
      from: 'refresh_grants',
      joins: ['device_sessions', 'accounts'],
      lock: { mode: 'share', skipLocked: false, of: 'refresh_grants' },
    });
    expect(grantSelect?.where).toContain('parent_grant_id');
    const selectIndex = statements.indexOf(grantSelect!);
    const proofInsert = statements.findIndex(
      statement => statement.kind === 'insert' && statement.table === 'dpop_proofs'
    );
    const ticketInsert = statements.findIndex(
      statement =>
        statement.kind === 'execute' &&
        statement.text.includes('"tickets"') &&
        statement.text.includes('INSERT')
    );
    expect(proofInsert).toBeGreaterThan(selectIndex);
    expect(ticketInsert).toBeGreaterThan(proofInsert);
  });

  it.each([
    {
      label: 'issue',
      grant: {},
      run: (tx: UtsDb) => issueGrantTicket(tx, input(), null, noPersonalGrantSso),
    },
    {
      label: 'issueForScope',
      grant: { clientId: KILO_MOBILE_CLIENT_ID, allowedScopes: [SCOPED_SCOPE] },
      run: (tx: UtsDb) => issueScopedGrantTicket(tx, scopedInput(), null, noPersonalGrantSso),
    },
  ])(
    'returns temporarily_unavailable on $label during a prepared hold masking an active account',
    async ({ grant, run }) => {
      const { tx, statements } = fakeDb({ grant, accountActive: false, accountHeld: true });
      await expect(run(tx)).resolves.toEqual({ outcome: 'temporarily_unavailable' });
      expect(proofConsumed(statements)).toBe(false);
      expect(ticketWritten(statements)).toBe(false);
      expect(auditWritten(statements)).toBe(false);
    }
  );

  it('returns temporarily_unavailable when an in-flight exclusive subject lock refuses the shared lock', async () => {
    const { tx, statements } = fakeDb({ sharedLock: false });
    await expect(issueGrantTicket(tx, input(), null, noPersonalGrantSso)).resolves.toEqual({
      outcome: 'temporarily_unavailable',
    });

    expect(
      executes(statements).some(statement =>
        statement.text.includes('pg_try_advisory_xact_lock_shared')
      )
    ).toBe(true);
    expect(proofConsumed(statements)).toBe(false);
    expect(ticketWritten(statements)).toBe(false);
    expect(auditWritten(statements)).toBe(false);
  });

  it.each([
    {
      label: 'genuinely blocked account without a prepared hold',
      options: {
        accountActive: false,
        accountHeld: false,
        probe: { savedStatus: null, hasHold: false, versionFenced: false },
      },
    },
    {
      label: 'prepared hold that began on a blocked account',
      options: {
        accountActive: false,
        accountHeld: false,
        probe: { savedStatus: 'blocked', hasHold: true, versionFenced: false },
      },
    },
    {
      label: 'revoked or expired grant row',
      options: { row: 'absent' as const },
    },
  ])('keeps a $label terminal without spending proof', async ({ options }) => {
    const { tx, statements } = fakeDb(options);
    await expect(issueGrantTicket(tx, input(), null, noPersonalGrantSso)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    expect(proofConsumed(statements)).toBe(false);
    expect(ticketWritten(statements)).toBe(false);
  });

  it('audits a mismatched DPoP key during a masked hold using a non-blocking lock upgrade', async () => {
    const { tx, statements } = fakeDb({ accountActive: false, accountHeld: true });
    await expect(
      issueGrantTicket(tx, input({ proof: proof(OTHER_JKT) }), null, noPersonalGrantSso)
    ).resolves.toEqual({ outcome: 'dpop_mismatch' });

    const upgrade = selects(statements).find(statement => statement.lock?.mode === 'no key update');
    expect(upgrade).toBeDefined();
    expect(upgrade?.lock).toEqual({ mode: 'no key update', skipLocked: true, of: null });
    const grantUpdates = updates(statements).filter(
      statement => statement.table === 'refresh_grants'
    );
    expect(grantUpdates).toHaveLength(1);
    const upgradeIndex = statements.indexOf(upgrade!);
    const updateIndex = statements.indexOf(grantUpdates[0]!);
    const auditIndex = statements.findIndex(
      statement =>
        statement.kind === 'execute' &&
        statement.text.includes('audit_events') &&
        statement.text.includes('INSERT')
    );
    expect(upgradeIndex).toBeLessThan(updateIndex);
    expect(updateIndex).toBeLessThan(auditIndex);
    expect(proofConsumed(statements)).toBe(false);
    expect(ticketWritten(statements)).toBe(false);
  });

  it('still writes the DPoP denial audit when another shared holder contests the lock upgrade', async () => {
    const { tx, statements } = fakeDb({
      accountActive: false,
      accountHeld: true,
      upgradeContended: true,
    });
    await expect(
      issueGrantTicket(tx, input({ proof: proof(OTHER_JKT) }), null, noPersonalGrantSso)
    ).resolves.toEqual({ outcome: 'dpop_mismatch' });

    expect(updates(statements)).toEqual([]);
    expect(auditWritten(statements)).toBe(true);
    expect(proofConsumed(statements)).toBe(false);
    expect(ticketWritten(statements)).toBe(false);
  });

  it('throws retryable 40001 on a newer subject operation before spending proof or minting', async () => {
    const { tx, statements } = fakeDb({
      grant: { orgId: ORG_ID },
      probe: { savedStatus: null, hasHold: false, versionFenced: true },
    });
    await expect(
      issueGrantTicket(tx, input(), memberAuthority(7), noPersonalGrantSso)
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });

    const probe = executes(statements).find(statement =>
      statement.text.includes('subject_operations')
    );
    expect(probe).toBeDefined();
    expect(probe?.params).toContain('7');
    expect(proofConsumed(statements)).toBe(false);
    expect(ticketWritten(statements)).toBe(false);
    expect(auditWritten(statements)).toBe(false);
  });

  it('keeps the masked account predicate in presentedGrant and short-circuits dead grants before RPCs or a transaction', async () => {
    const { tx, statements } = fakeDb({ presentedGrant: 'absent' });
    const transaction = vi.fn();
    const store = {
      drizzle: async (work: (db: UtsDb) => PromiseLike<unknown>) => work(tx),
      transaction,
    } as unknown as IdentityStore;
    const ports = {
      orgs: vi.fn(),
      sso: vi.fn(),
    } as unknown as AuthorityPorts;
    const tickets = identityStoreTickets(store, ports);

    await expect(tickets.issue(input())).resolves.toEqual({ outcome: 'invalid_grant' });
    expect(transaction).not.toHaveBeenCalled();
    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();

    const presented = selects(statements).find(statement => statement.keys.includes('keyMatches'));
    const presentedWhere = (presented?.where ?? '').toLowerCase().replaceAll('"', '');
    expect(presentedWhere).toContain('authority_holds');
    expect(presentedWhere).toContain("saved_status = 'active'");
    expect(presentedWhere).toContain("accounts.status = 'active'");
  });

  it.each([
    {
      label: 'issue',
      grant: {},
      run: (store: IdentityStore) => identityStoreTickets(store, portsOfStub()).issue(input()),
    },
    {
      label: 'issueForScope',
      grant: { clientId: KILO_MOBILE_CLIENT_ID, allowedScopes: [SCOPED_SCOPE] },
      run: (store: IdentityStore) =>
        identityStoreTickets(store, portsOfStub()).issueForScope(scopedInput()),
    },
  ])('passes REFRESH_GRANT_LOCK_TIMEOUT_MS to the $label transaction', async ({ grant, run }) => {
    const presented = fakeDb({ presentedGrant: 'present' });
    const issue = fakeDb({ grant });
    const options: unknown[] = [];
    const store = {
      drizzle: async (work: (db: UtsDb) => PromiseLike<unknown>) => work(presented.tx),
      transaction: async (
        work: (tx: UtsDb) => PromiseLike<unknown>,
        transactionOptions?: unknown
      ) => {
        options.push(transactionOptions);
        return work(issue.tx);
      },
    } as unknown as IdentityStore;

    await expect(run(store)).resolves.toMatchObject({ outcome: 'issued' });
    expect(options).toEqual([{ lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS }]);
  });
});

function portsOfStub(): AuthorityPorts {
  return {
    orgs: async () => ({ outcome: 'retry' }),
    sso: async () => ({ outcome: 'retry' }),
  };
}
