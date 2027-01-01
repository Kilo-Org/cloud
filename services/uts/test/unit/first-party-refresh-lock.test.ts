import {
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_CLI_CLIENT_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { deviceSessions, dpopProofs, refreshGrants } from '../../src/db/schema';
import { refreshFirstParty } from '../../src/grants/first-party-refresh';
import {
  REFRESH_GRANT_LOCK_TIMEOUT_MS,
  type RefreshInvalidScopeReason,
} from '../../src/grants/refresh-queries';
import { identityStoreGrants, type FirstPartyRefreshInput } from '../../src/grants/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';

/**
 * The emitted row locks and opportunistic-write guards of `refreshFirstParty`: a bounded shared
 * read lets concurrent refreshes and introspections proceed in parallel, while the optional
 * metadata writes upgrade with a non-blocking `FOR NO KEY UPDATE SKIP LOCKED` so they never
 * deadlock on the shared lock and skip instead of blocking or failing when contended.
 */

const dialect = new PgDialect();
const GRANT_ID = '00000000-0000-4000-8000-000000000001';
const DEVICE_SESSION_ID = '00000000-0000-4000-8000-000000000002';
const ACCOUNT_ID = 'account-1';
const JKT = Buffer.alloc(32, 7);
const OTHER_JKT = Buffer.alloc(32, 9);

type Lock = { mode: string; skipLocked: boolean };

type Statement =
  | { kind: 'execute'; text: string; params: unknown[] }
  | { kind: 'select'; text: string; keys: readonly string[]; lock?: Lock }
  | { kind: 'update'; table: string }
  | { kind: 'insert'; table: string };

function tableName(table: unknown): string {
  if (table === refreshGrants) return 'refresh_grants';
  if (table === deviceSessions) return 'device_sessions';
  if (table === dpopProofs) return 'dpop_proofs';
  return 'other';
}

/** Minimal Drizzle query-builder double recording the statements `refreshFirstParty` emits. */
function fakeDb(
  options: {
    due?: boolean;
    contended?: boolean;
    accountActive?: boolean;
    hold?: 'active' | 'other' | null;
    versionFenced?: boolean;
    scopes?: readonly string[];
    clientId?: string;
  } = {}
) {
  const statements: Statement[] = [];
  const grantRow = {
    id: GRANT_ID,
    accountId: ACCOUNT_ID,
    deviceSessionId: DEVICE_SESSION_ID,
    clientId: options.clientId ?? KILO_CLI_CLIENT_ID,
    clientClass: 'desktop',
    parentId: null,
    idleExpiresAt: '2026-02-01T00:00:00.000Z',
    jkt: JKT,
    scopes: options.scopes ? [...options.scopes] : [KILO_API_PROFILE_READ_SCOPE],
    orgId: null,
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    selectedSsoActivation: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-02-01T00:00:00.000Z',
    deadline: '2026-02-01T00:00:00.000Z',
    revision: null,
    authTime: '2026-01-01T00:00:00.000Z',
    amr: ['passkey'],
    ssoOrganizationId: null,
    grantLive: true,
    accountActive: options.accountActive !== false,
    accountHeld: false,
    due: options.due === true,
  };

  function select(selection: Record<string, unknown>) {
    const keys = Object.keys(selection);
    let where = '';
    const builder = {
      from(_table: unknown) {
        return builder;
      },
      innerJoin(_table: unknown, _condition: unknown) {
        return builder;
      },
      where(condition: SQL) {
        where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      limit(count: number) {
        statements.push({
          kind: 'select',
          keys,
          text: `select ${keys.join(', ')} from ... where ${where} limit ${count}`,
        });
        return Promise.resolve([] as unknown[]);
      },
      for(mode: string, lockOptions?: { skipLocked?: boolean }) {
        const skipLocked = lockOptions?.skipLocked === true;
        const lock: Lock = { mode, skipLocked };
        const clause =
          mode === 'no key update'
            ? `FOR NO KEY UPDATE${skipLocked ? ' SKIP LOCKED' : ''}`
            : `FOR ${mode.toUpperCase()}`;
        statements.push({
          kind: 'select',
          keys,
          lock,
          text: `select ${keys.join(', ')} from ... where ${where} ${clause}`,
        });
        const rows = keys.includes('grantLive')
          ? [grantRow]
          : mode === 'no key update' && keys.length === 1 && keys[0] === 'id'
            ? options.contended === true
              ? []
              : [{ id: GRANT_ID }]
            : [];
        return Promise.resolve(rows as unknown[]);
      },
      then<Result1 = unknown[], Result2 = never>(
        onFulfilled?: ((value: unknown[]) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        return Promise.resolve([] as unknown[]).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function update(table: unknown) {
    const name = tableName(table);
    const afterWhere = {
      then<Result1 = void, Result2 = never>(
        onFulfilled?: ((value: void) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        return Promise.resolve().then(onFulfilled, onRejected);
      },
      returning(_selection: unknown) {
        return Promise.resolve([{ id: GRANT_ID }]);
      },
    };
    const builder = {
      set(_values: unknown) {
        return builder;
      },
      where(_condition: SQL) {
        statements.push({ kind: 'update', table: name });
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
        return Promise.resolve([{ jti: 'proof-jti' }]);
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
      statements.push({ kind: 'execute', text: compiled.sql, params: compiled.params });
      if (compiled.sql.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: true }] };
      }
      if (compiled.sql.includes('"savedStatus"')) {
        return {
          rows: [
            {
              savedStatus: options.hold === 'active' ? 'active' : null,
              hasHold: options.hold !== undefined && options.hold !== null,
              versionFenced: options.versionFenced === true,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
  return { tx: tx as unknown as UtsDb, statements };
}

function input(
  proofJkt: Uint8Array = JKT,
  overrides: Partial<FirstPartyRefreshInput> = {}
): FirstPartyRefreshInput {
  return {
    environment: 'development',
    tokenHash: Buffer.alloc(32, 3),
    grantId: GRANT_ID,
    clientId: KILO_CLI_CLIENT_ID,
    proof: { jkt: proofJkt, jti: 'proof-jti-0000000001', iat: 1_800_000_000 },
    scopes: null,
    resources: null,
    ...overrides,
  };
}

function orgAuthority(authorityVersion: number): OrgAuthorityAnswer {
  return {
    kind: 'member',
    authorityVersion,
    organization: {
      id: 'org-1',
      name: 'Org One',
      role: 'member',
      ssoEnforcement: 'optional',
    },
    sso: { kind: 'not_checked' },
  } as unknown as OrgAuthorityAnswer;
}

const selects = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'select' }> => statement.kind === 'select'
  );

const updates = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'update' }> => statement.kind === 'update'
  );

const executes = (statements: readonly Statement[]) =>
  statements.filter(
    (statement): statement is Extract<Statement, { kind: 'execute' }> =>
      statement.kind === 'execute'
  );

const exclusiveLockSelects = (statements: readonly Statement[]) =>
  selects(statements).filter(statement => statement.lock?.mode === 'no key update');

const hasAuditWrite = (statements: readonly Statement[]) =>
  executes(statements).some(statement => statement.text.includes('"audit_events"'));

describe('first-party refresh row locks', () => {
  it('reads the grant FOR SHARE under the bounded lock and leaves a non-due refresh update-free', async () => {
    const { tx, statements } = fakeDb();
    await expect(refreshFirstParty(tx, input(), null)).resolves.toMatchObject({
      outcome: 'issued',
    });

    const grantRead = selects(statements).find(statement => statement.lock !== undefined);
    expect(grantRead?.lock).toEqual({ mode: 'share', skipLocked: false });
    expect(grantRead?.text).toMatch(/FOR SHARE\b/);

    expect(
      executes(statements).filter(statement => statement.text.includes('lock_timeout'))
    ).toEqual([]);

    expect(exclusiveLockSelects(statements)).toEqual([]);
    expect(updates(statements)).toEqual([]);
  });

  it('lets concurrent refreshes hold the grant FOR SHARE without an exclusive lock', async () => {
    const { tx, statements } = fakeDb();
    const [first, second] = await Promise.all([
      refreshFirstParty(tx, input(), null),
      refreshFirstParty(tx, input(), null),
    ]);
    expect(first).toMatchObject({ outcome: 'issued' });
    expect(second).toMatchObject({ outcome: 'issued' });
    const sharedReads = selects(statements).filter(statement => statement.lock?.mode === 'share');
    expect(sharedReads).toHaveLength(2);
    expect(exclusiveLockSelects(statements)).toEqual([]);
    expect(updates(statements)).toEqual([]);
  });

  it('upgrades with FOR NO KEY UPDATE SKIP LOCKED and touches both tables in one writable CTE', async () => {
    const { tx, statements } = fakeDb({ due: true });
    await expect(refreshFirstParty(tx, input(), null)).resolves.toMatchObject({
      outcome: 'issued',
    });

    expect(exclusiveLockSelects(statements)).toEqual([]);
    expect(updates(statements)).toEqual([]);
    const touchStatements = executes(statements).filter(statement =>
      statement.text.includes('FOR NO KEY UPDATE SKIP LOCKED')
    );
    expect(touchStatements).toHaveLength(1);
    const [touch] = touchStatements;
    expect(touch?.text).toMatch(/WITH\s+locked\s+AS\s+MATERIALIZED/i);
    expect(touch?.text).toMatch(/FOR\s+NO\s+KEY\s+UPDATE\s+SKIP\s+LOCKED/i);
    expect(touch?.text).toMatch(/UPDATE\s+uts\.refresh_grants/i);
    expect(touch?.text).toMatch(/UPDATE\s+uts\.device_sessions/i);
    expect(touch?.text).toMatch(/IN\s*\(\s*SELECT\s+id\s+FROM\s+locked\s*\)/i);
    expect(touch?.text).toMatch(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+locked\s*\)/i);
  });

  it('gates both due metadata updates on the non-blocking lock upgrade', async () => {
    const { tx, statements } = fakeDb({ due: true, contended: true });
    await expect(refreshFirstParty(tx, input(), null)).resolves.toMatchObject({
      outcome: 'issued',
    });

    expect(exclusiveLockSelects(statements)).toEqual([]);
    expect(updates(statements)).toEqual([]);
    const [touch] = executes(statements).filter(statement =>
      statement.text.includes('FOR NO KEY UPDATE SKIP LOCKED')
    );
    expect(touch?.text).toMatch(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+locked\s*\)/i);
    expect(hasAuditWrite(statements)).toBe(true);
  });

  it('combines the post-lock hold and authority-version fence in one SQL query', async () => {
    const { tx, statements } = fakeDb({ versionFenced: true });
    await expect(
      refreshFirstParty(tx, input(JKT, { requestedOrgId: 'org-1' }), orgAuthority(7))
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });

    const fenceProbes = executes(statements).filter(statement =>
      /uts\.authority_holds|"savedStatus"/i.test(statement.text)
    );
    expect(fenceProbes).toHaveLength(1);
    expect(fenceProbes[0]?.text).toMatch(/uts\.authority_holds/i);
    expect(fenceProbes[0]?.text).toMatch(/uts\.subject_operations/i);
    expect(fenceProbes[0]?.text).toMatch(/source_version/i);
  });

  it('keeps prepared hold precedence over a superseded authority version', async () => {
    const active = fakeDb({ hold: 'active', versionFenced: true });
    await expect(
      refreshFirstParty(active.tx, input(JKT, { requestedOrgId: 'org-1' }), orgAuthority(7))
    ).resolves.toEqual({ outcome: 'temporarily_unavailable' });

    const other = fakeDb({ hold: 'other', versionFenced: true });
    await expect(
      refreshFirstParty(other.tx, input(JKT, { requestedOrgId: 'org-1' }), orgAuthority(7))
    ).resolves.toEqual({ outcome: 'invalid_grant' });
  });

  it('keeps an inactive account terminal before a superseded authority version', async () => {
    const { tx } = fakeDb({ accountActive: false, versionFenced: true });
    await expect(
      refreshFirstParty(tx, input(JKT, { requestedOrgId: 'org-1' }), orgAuthority(7))
    ).resolves.toEqual({ outcome: 'invalid_grant' });
  });

  it('claims the throttled denied audit after an uncontended lock upgrade on DPoP mismatch', async () => {
    const { tx, statements } = fakeDb();
    await expect(refreshFirstParty(tx, input(OTHER_JKT), null)).resolves.toEqual({
      outcome: 'dpop_mismatch',
    });

    const upgrades = exclusiveLockSelects(statements);
    expect(upgrades).toHaveLength(1);
    const [upgrade] = upgrades;
    expect(upgrade?.lock).toEqual({ mode: 'no key update', skipLocked: true });
    const metadataUpdates = updates(statements);
    expect(metadataUpdates.map(update => update.table)).toEqual(['refresh_grants']);
    expect(statements.indexOf(upgrade!)).toBeLessThan(statements.indexOf(metadataUpdates[0]!));
    const auditIndex = statements.findIndex(
      statement => statement.kind === 'execute' && statement.text.includes('"audit_events"')
    );
    expect(auditIndex).toBeGreaterThan(statements.indexOf(metadataUpdates[0]!));
    expect(hasAuditWrite(statements)).toBe(true);
    expect(statements.some(statement => statement.kind === 'insert')).toBe(false);
  });

  it('batches the bounded lock timeout into the refresh and introspection transactions', async () => {
    const options: unknown[] = [];
    const store = {
      drizzle: async (work: (db: UtsDb) => PromiseLike<unknown>) => work(fakeDb().tx),
      transaction: async (
        work: (tx: UtsDb) => PromiseLike<unknown>,
        transactionOptions: unknown
      ) => {
        options.push(transactionOptions);
        return work(fakeDb().tx);
      },
    } as unknown as IdentityStore;
    const grants = identityStoreGrants(store, {} as never);

    await expect(grants.refreshFirstParty(input())).resolves.toMatchObject({ outcome: 'issued' });
    await expect(
      grants.introspect({
        tokenHash: Buffer.alloc(32, 3),
        clientId: KILO_CLI_CLIENT_ID,
        proof: input().proof,
      })
    ).resolves.toMatchObject({ outcome: 'active' });
    expect(options).toEqual([
      { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS },
      { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS },
    ]);
  });

  it('writes the denied audit on a contended DPoP mismatch while skipping the throttle claim', async () => {
    const { tx, statements } = fakeDb({ contended: true });
    await expect(refreshFirstParty(tx, input(OTHER_JKT), null)).resolves.toEqual({
      outcome: 'dpop_mismatch',
    });

    const upgrades = exclusiveLockSelects(statements);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]?.lock).toEqual({ mode: 'no key update', skipLocked: true });
    expect(updates(statements)).toEqual([]);
    expect(hasAuditWrite(statements)).toBe(true);
    expect(statements.some(statement => statement.kind === 'insert')).toBe(false);
  });
});

describe('first-party refresh invalid-scope observer forwarding', () => {
  it('forwards selectTokenScopes refusal reasons on the normal refresh path', async () => {
    const refresh = async (scopes: string[] | null) => {
      const reasons: RefreshInvalidScopeReason[] = [];
      const { tx } = fakeDb();
      const result = await refreshFirstParty(
        tx,
        input(JKT, { scopes, onInvalidScope: reason => reasons.push(reason) }),
        null
      );
      return { result, reasons };
    };

    await expect(refresh([KILO_GATEWAY_INFERENCE_SCOPE])).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['scope_not_granted'],
    });
    await expect(
      refresh([KILO_API_PROFILE_READ_SCOPE, KILO_API_PROFILE_READ_SCOPE])
    ).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['scope_duplicate'],
    });
    await expect(refresh([])).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['scope_empty'],
    });

    const reasons: RefreshInvalidScopeReason[] = [];
    const { tx } = fakeDb();
    await expect(
      refreshFirstParty(
        tx,
        input(JKT, { scopes: null, onInvalidScope: reason => reasons.push(reason) }),
        null
      )
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(reasons).toEqual([]);
  });

  it('forwards CLI silent-org refusal reasons and selectTokenScopes reasons', async () => {
    const silentRefresh = async (grantScopes: readonly string[], scopes: string[] | null) => {
      const reasons: RefreshInvalidScopeReason[] = [];
      const { tx } = fakeDb({ scopes: grantScopes });
      const result = await refreshFirstParty(
        tx,
        input(JKT, {
          requestedOrgId: 'org-1',
          scopes,
          onInvalidScope: reason => reasons.push(reason),
        }),
        orgAuthority(1)
      );
      return { result, reasons };
    };

    await expect(silentRefresh([KILO_API_PROFILE_READ_SCOPE], null)).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['silent_org_grant_missing_prereq'],
    });

    const cliPrereqScopes = [KILO_API_PROFILE_READ_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE];
    await expect(silentRefresh(cliPrereqScopes, null)).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['silent_org_scope_required'],
    });
    await expect(silentRefresh(cliPrereqScopes, ['unlisted:scope'])).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['silent_org_scope_not_allowed'],
    });
    await expect(
      silentRefresh(cliPrereqScopes, [SESSION_SYNC_GRANTS_EXCHANGE_SCOPE])
    ).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['silent_org_scope_not_granted'],
    });
    await expect(
      silentRefresh(cliPrereqScopes, [KILO_API_PROFILE_READ_SCOPE, KILO_API_PROFILE_READ_SCOPE])
    ).resolves.toEqual({
      result: { outcome: 'invalid_scope' },
      reasons: ['scope_duplicate'],
    });
  });

  it('forwards mobile silent-org selectTokenScopes refusal reasons', async () => {
    const reasons: RefreshInvalidScopeReason[] = [];
    const { tx } = fakeDb({
      clientId: KILO_MOBILE_CLIENT_ID,
      scopes: [KILO_API_PROFILE_READ_SCOPE, KILO_API_UTS_SCOPES.cloudAgentSessionsRead],
    });
    const selectedScope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
    const result = await refreshFirstParty(
      tx,
      input(JKT, {
        clientId: KILO_MOBILE_CLIENT_ID,
        requestedOrgId: 'org-1',
        scopes: [selectedScope, selectedScope],
        onInvalidScope: reason => reasons.push(reason),
      }),
      orgAuthority(1)
    );
    expect(result).toEqual({ outcome: 'invalid_scope' });
    expect(reasons).toEqual(['scope_duplicate']);
  });
});
