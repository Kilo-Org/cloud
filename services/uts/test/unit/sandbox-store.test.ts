import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ClientModule from '../../src/db/client';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import {
  type SandboxGrantInput,
  identityStoreSandboxGrants,
  sandboxGrantAccess,
} from '../../src/sandbox/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';

const dbClient = vi.hoisted(() => ({ withIdentityStore: vi.fn() }));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof ClientModule>();
  return { ...actual, withIdentityStore: dbClient.withIdentityStore };
});

const ACCOUNT = 'subject-1';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT_ID = '0198a3f2-0000-7000-8000-000000000001';
const ENVIRONMENT = 'development' as const;

type Statement = { text: string; params: unknown[] };

function input(overrides: Partial<SandboxGrantInput> = {}): SandboxGrantInput {
  return {
    accountId: ACCOUNT,
    orgId: ORG,
    sessionId: 'session-1:0',
    authorizationId: 'auth-1',
    allocationId: 'alloc-1',
    scopes: ['kilo-api:profile.read'],
    ttlSeconds: 3600,
    requestedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function authorityPorts(authorityVersion?: number): AuthorityPorts {
  return {
    orgs: vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        {
          id: ORG,
          name: 'Target',
          role: 'member' as const,
          ssoEnforcement: 'off' as const,
        },
      ],
      ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
    })),
    sso: vi.fn(async () => ({ outcome: 'retry' as const })),
  };
}

function deniedAuthorityPorts(): AuthorityPorts {
  return {
    orgs: vi.fn(async () => ({ outcome: 'ok' as const, organizations: [] })),
    sso: vi.fn(async () => ({ outcome: 'retry' as const })),
  };
}

function scriptedTx(
  respond: (text: string, params: unknown[], index: number) => unknown[] = () => []
) {
  const dialect = new PgDialect();
  const statements: Statement[] = [];
  const counts = { selects: 0 };
  const tx = {
    execute: async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      const index = statements.length;
      statements.push({ text, params });
      return { rows: respond(text, params, index) };
    },
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: async () => {
            counts.selects++;
            return [];
          },
        }),
      }),
    }),
  } as unknown as UtsDb;
  return { tx, statements, counts, dialect };
}

function storeWith(tx: UtsDb, ports: AuthorityPorts = authorityPorts()) {
  const drizzle = vi.fn();
  const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(tx));
  const store = identityStoreSandboxGrants(
    { drizzle, transaction } as unknown as IdentityStore,
    ports,
    ENVIRONMENT
  );
  return { store, drizzle, transaction };
}

type BindingRow = {
  accountId: string;
  orgId: string | null;
  status?: string;
  expired?: boolean;
  allowedScopes?: readonly string[];
};

function mintStore(options: {
  binding: BindingRow | null;
  respond?: (text: string, params: unknown[], index: number) => unknown[];
  authorityVersion?: number;
  ports?: AuthorityPorts;
}) {
  const scripted = scriptedTx(options.respond);
  const bindingDb = {
    select: () => ({
      from: () => ({
        where: async () => {
          if (options.binding === null) return [];
          return [
            {
              status: 'active',
              expired: false,
              allowedScopes: ['kilo-api:profile.read'],
              ...options.binding,
            },
          ];
        },
      }),
    }),
  } as unknown as UtsDb;
  const drizzle = vi.fn((work: (db: UtsDb) => Promise<unknown>) => work(bindingDb));
  const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(scripted.tx));
  const store = identityStoreSandboxGrants(
    { drizzle, transaction } as unknown as IdentityStore,
    options.ports ?? authorityPorts(options.authorityVersion),
    ENVIRONMENT
  );
  return { store, ...scripted, drizzle, transaction };
}

function mintRow(overrides: Record<string, unknown> = {}) {
  return {
    id: GRANT_ID,
    account_id: ACCOUNT,
    allowed_scopes: ['kilo-api:profile.read'],
    org_id: ORG,
    status: 'active',
    expired: false,
    account_status: 'active',
    held: false,
    hold_saved_status: null,
    stale: false,
    reset_pending: false,
    issued_at: 1_800_000_000,
    expires_at: 1_800_003_600,
    ...overrides,
  };
}

function issueRow(overrides: Record<string, unknown> = {}) {
  return {
    precheck_outcome: 'ok',
    created_grant_id: null,
    created_expires_at: null,
    existing_grant_id: null,
    existing_expires_at: null,
    ...overrides,
  };
}

const invalidInput = { failure: 'permanent', sqlState: '22023' } as const;
const fenced = { failure: 'retryable', sqlState: '40001' } as const;
const auditRef = (id: string) => `sha256:${createHash('sha256').update(id).digest('hex')}`;

describe('sandbox grant store issue', () => {
  it('validates input before resolving authority or opening a transaction', async () => {
    const ports = authorityPorts();
    const { store, transaction } = storeWith(scriptedTx().tx, ports);

    for (const overrides of [
      { ttlSeconds: 0 },
      { ttlSeconds: 100_000 },
      { scopes: [] },
      { sessionId: 'missing-counter' },
      { authorizationId: '' },
    ]) {
      await expect(store.issue(input(overrides))).rejects.toMatchObject(invalidInput);
    }

    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('retains database refusal precedence before an authority denial', async () => {
    const ports = deniedAuthorityPorts();
    for (const [precheck, expected] of [
      ['session_conflict', { outcome: 'session_conflict' }],
      ['account_inactive', { outcome: 'account_inactive' }],
      ['subject_reset', { outcome: 'subject_reset' }],
    ] as const) {
      const { tx, statements } = scriptedTx((_text, _params, index) =>
        index === 1 ? [issueRow({ precheck_outcome: precheck })] : []
      );
      const { store, transaction } = storeWith(tx, ports);
      await expect(store.issue(input())).resolves.toEqual(expected);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(statements).toHaveLength(2);
      expect(statements[1]?.params).toContain('membership_denied');
    }
  });

  it('reports a membership denial from the combined statement when the precheck passes', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'membership_denied' })] : []
    );
    const { store } = storeWith(tx, deniedAuthorityPorts());

    await expect(store.issue(input())).resolves.toEqual({ outcome: 'membership_denied' });
    expect(statements).toHaveLength(2);
    expect(statements[1]?.params).toContain('membership_denied');
  });

  it('retries an unavailable authority only after higher-priority database refusals', async () => {
    const unavailable: AuthorityPorts = {
      orgs: vi.fn(async () => ({ outcome: 'retry' as const })),
      sso: vi.fn(async () => ({ outcome: 'retry' as const })),
    };
    const retired = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'session_conflict' })] : []
    );
    await expect(storeWith(retired.tx, unavailable).store.issue(input())).resolves.toEqual({
      outcome: 'session_conflict',
    });
    const fencedTx = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'fenced' })] : []
    );
    await expect(storeWith(fencedTx.tx, unavailable).store.issue(input())).rejects.toMatchObject(
      fenced
    );
    expect(fencedTx.statements[1]?.params).toContain('fenced');
  });

  it('binds the scope set as one array parameter and casts audit references to text', async () => {
    const scopes = ['kilo-api:profile.read', 'kilo-gateway:inference'];
    const binding = input({ scopes });
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [issueRow({ created_grant_id: 'grant-1', created_expires_at: 1_800_003_600 })]
        : []
    );
    await expect(storeWith(tx, authorityPorts(42)).store.issue(binding)).resolves.toEqual({
      outcome: 'issued',
      grantId: 'grant-1',
      expiresAt: 1_800_003_600,
    });

    const combined = statements[1];
    const arrayParams = combined?.params.filter(Array.isArray) ?? [];
    expect(arrayParams.length).toBeGreaterThanOrEqual(3);
    for (const value of arrayParams) expect(value).toEqual(scopes);
    expect(combined?.params).not.toContain('kilo-api:profile.read');
    expect(combined?.text).toContain('::uts.scope_set');
    expect(combined?.text).toContain('to_jsonb(');
    for (const value of [
      auditRef(binding.sessionId),
      auditRef(binding.authorizationId),
      auditRef(binding.allocationId),
    ]) {
      const index = combined?.params.indexOf(value) ?? -1;
      expect(index).toBeGreaterThanOrEqual(0);
      expect(combined?.text).toContain(`$${index + 1}::text`);
    }
  });

  it('acquires both locks before one combined precheck and write statement', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'fenced' })] : []
    );
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).rejects.toMatchObject(fenced);

    expect(statements).toHaveLength(2);
    const locks = statements[0];
    expect(locks?.text).toContain('pg_advisory_xact_lock');
    expect(locks?.text).toContain('uts.sandbox_session:');
    expect(locks?.text).toContain('uts.subject:');
    expect(locks?.text).toMatch(
      /pg_advisory_xact_lock\s*\(\s*hashtextextended\s*\(\s*'uts\.sandbox_session:'/
    );
    expect(locks?.text).toMatch(
      /pg_advisory_xact_lock_shared\s*\(\s*hashtextextended\s*\(\s*'uts\.subject:'/
    );
    expect(locks?.text).not.toMatch(
      /pg_advisory_xact_lock\s*\(\s*hashtextextended\s*\(\s*'uts\.subject:'/
    );
    expect(locks?.text).not.toContain('try_advisory');
    expect(locks?.text).not.toContain('uts.retired_sandbox_sessions');

    const text = statements[1]?.text ?? '';
    expect(text).toContain('uts.retired_sandbox_sessions');
    expect(text).toContain('uts.authority_holds');
    expect(text).toContain('uts.subject_operations');
    expect(text).toMatch(/source_version\s*>\s*\$\d+::bigint/);
    expect(text).toContain('uts.accounts');
    expect(text).toContain('LEFT JOIN');
    expect(text).toMatch(/INSERT INTO uts\.sandbox_grants/i);
    expect(text).toMatch(/ON CONFLICT \(sandbox_session_id\) DO NOTHING/i);
    expect(text).toMatch(/INSERT INTO uts\.audit_events/i);
    expect(text).toContain('NOT EXISTS (SELECT 1 FROM created)');
    expect(text).not.toMatch(/select\s+statement_timestamp/i);
    expect(text.indexOf("WHEN retired THEN 'session_conflict'")).toBeLessThan(
      text.indexOf("WHEN held OR stale THEN 'fenced'")
    );
    expect(text.indexOf("WHEN held OR stale THEN 'fenced'")).toBeLessThan(
      text.indexOf("WHEN account_status IS DISTINCT FROM 'active' THEN 'account_inactive'")
    );
    expect(
      text.indexOf("WHEN account_status IS DISTINCT FROM 'active' THEN 'account_inactive'")
    ).toBeLessThan(text.indexOf("WHEN subject_reset THEN 'subject_reset'"));
  });

  it('refuses a stale authority version even when the account row is absent', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'fenced' })] : []
    );
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).rejects.toMatchObject(fenced);
    expect(statements).toHaveLength(2);
    expect(statements[1]?.text).toContain('source_version');
  });

  it('omits the subject_operations fence when the authority carries no version', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'account_inactive' })] : []
    );
    const { store } = storeWith(tx, authorityPorts());

    await expect(store.issue(input())).resolves.toEqual({ outcome: 'account_inactive' });
    expect(statements).toHaveLength(2);
    expect(statements[1]?.text).toContain('uts.authority_holds');
    expect(statements[1]?.text).not.toContain('uts.subject_operations');
  });

  it('maps every combined precheck outcome and preserves refusal precedence', async () => {
    const cases = [
      ['session_conflict', { outcome: 'session_conflict' }],
      ['account_inactive', { outcome: 'account_inactive' }],
      ['subject_reset', { outcome: 'subject_reset' }],
    ] as const;
    for (const [precheck, expected] of cases) {
      const { tx } = scriptedTx((_text, _params, index) =>
        index === 1 ? [issueRow({ precheck_outcome: precheck })] : []
      );
      await expect(storeWith(tx, authorityPorts(42)).store.issue(input())).resolves.toEqual(
        expected
      );
    }
  });

  it('inlines statement_timestamp() in the combined insert and emits the audit row once', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [issueRow({ created_grant_id: 'grant-1', created_expires_at: 1_800_003_600 })]
        : []
    );
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).resolves.toEqual({
      outcome: 'issued',
      grantId: 'grant-1',
      expiresAt: 1_800_003_600,
    });
    expect(statements).toHaveLength(2);
    const combined = statements[1];
    expect(combined?.text).toContain("date_trunc('second', statement_timestamp())");
    expect(combined?.text).toContain('make_interval(secs =>');
    expect(combined?.text).toContain('uts.audit_events');
    expect(statements.some(statement => /select\s+statement_timestamp/i.test(statement.text))).toBe(
      false
    );
    expect(combined?.params).toContain(3600);
    expect(combined?.params).toContain('ai.kilo.uts.sandbox_grant.created');
  });

  it('reports an existing matching grant from the combined statement', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [issueRow({ existing_grant_id: 'grant-existing', existing_expires_at: 1_800_003_600 })]
        : []
    );
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).resolves.toEqual({
      outcome: 'existing',
      grantId: 'grant-existing',
      expiresAt: 1_800_003_600,
    });
    expect(statements).toHaveLength(2);
    expect(statements[1]?.text).toContain('uts.sandbox_grants');
  });
});

describe('sandbox grant store mint', () => {
  it('validates the scope before the binding read, authority lookup or transaction', async () => {
    const ports = authorityPorts();
    const { store, drizzle, transaction } = storeWith(scriptedTx().tx, ports);

    await expect(store.mint({ grantId: GRANT_ID, scope: 'Invalid Scope!' })).rejects.toMatchObject(
      invalidInput
    );

    expect(drizzle).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(ports.orgs).not.toHaveBeenCalled();
  });

  it('short-circuits terminal and out-of-scope grants before authority RPC or transaction', async () => {
    for (const [binding, expected] of [
      [{ status: 'ended' }, { outcome: 'grant_ended' }],
      [{ expired: true }, { outcome: 'grant_ended' }],
      [{ allowedScopes: ['kilo-gateway:inference'] }, { outcome: 'scope_not_granted' }],
    ] as const) {
      const ports = authorityPorts();
      const minted = mintStore({
        binding: { accountId: ACCOUNT, orgId: ORG, ...binding },
        ports,
      });
      await expect(
        minted.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
      ).resolves.toEqual(expected);
      expect(ports.orgs).not.toHaveBeenCalled();
      expect(minted.transaction).not.toHaveBeenCalled();
      expect(minted.statements).toHaveLength(0);
    }
  });

  it('locks the subject shared and reads the grant in one consolidated statement', async () => {
    const { store, statements } = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) => (index === 1 ? [mintRow()] : []),
    });

    await expect(
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toMatchObject({
      outcome: 'issued',
      grantId: GRANT_ID,
      accountId: ACCOUNT,
      orgId: ORG,
      issuedAt: 1_800_000_000,
      expiresAt: 1_800_003_600,
    });

    expect(statements).toHaveLength(3);
    const lock = statements[0];
    expect(lock?.text).toContain('pg_advisory_xact_lock_shared');
    expect(lock?.text).toContain('uts.subject:');
    expect(lock?.text).not.toMatch(/pg_advisory_xact_lock\s*\(/);
    expect(lock?.text).not.toContain('uts.sandbox_grants');

    const read = statements[1];
    expect(read?.text).toMatch(/WITH\s+locked\s+AS\s+MATERIALIZED/i);
    expect(read?.text).toContain('FOR SHARE');
    expect(read?.text).toContain('uts.accounts');
    expect(read?.text).toContain('uts.authority_holds');
    expect(read?.text).toContain('uts.subject_operations');
    expect(read?.text.match(/clock_timestamp\(\)/g)).toHaveLength(1);
  });

  it('omits the subject_operations fence when authority carries no version', async () => {
    const { store, statements } = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      respond: (_text, _params, index) => (index === 1 ? [mintRow()] : []),
    });

    await expect(
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(statements[1]?.text).toContain('uts.authority_holds');
    expect(statements[1]?.text).not.toContain('uts.subject_operations');
  });

  it('locks and locates the grant in one statement when the binding pre-read misses', async () => {
    const ports = authorityPorts();
    const { store, statements, transaction } = mintStore({
      binding: null,
      ports,
      respond: (_text, _params, index) => {
        if (index === 0) return [{ locked: true }];
        if (index === 1) return [mintRow({ org_id: null })];
        return [];
      },
    });

    await expect(
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toMatchObject({ outcome: 'issued', accountId: ACCOUNT, orgId: null });

    expect(ports.orgs).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(statements).toHaveLength(3);
    const lock = statements[0];
    expect(lock?.text).toContain('uts.sandbox_grants');
    expect(lock?.text).toContain('pg_advisory_xact_lock_shared');
    expect(lock?.text).toContain('uts.subject:');
    expect(lock?.text).not.toMatch(/pg_advisory_xact_lock\s*\(/);
    expect(statements[1]?.text).not.toContain('uts.subject_operations');
  });

  it('returns unknown_grant when the fallback lock finds no grant', async () => {
    const { store, statements } = mintStore({ binding: null, respond: () => [] });

    await expect(
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'unknown_grant' });
    expect(statements).toHaveLength(1);
  });

  it('checks database refusals before an authority denial on an org-bound mint', async () => {
    const inactive = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: deniedAuthorityPorts(),
      respond: (_text, _params, index) =>
        index === 1 ? [mintRow({ account_status: 'blocked', held: true, stale: true })] : [],
    });
    await expect(
      inactive.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'account_inactive' });
    expect(inactive.transaction).toHaveBeenCalledTimes(1);

    const unavailable: AuthorityPorts = {
      orgs: vi.fn(async () => ({ outcome: 'retry' as const })),
      sso: vi.fn(async () => ({ outcome: 'retry' as const })),
    };
    const inactiveUnavailable = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: unavailable,
      respond: (_text, _params, index) =>
        index === 1 ? [mintRow({ account_status: 'blocked' })] : [],
    });
    await expect(
      inactiveUnavailable.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'account_inactive' });

    const heldMint = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: deniedAuthorityPorts(),
      respond: (_text, _params, index) => (index === 1 ? [mintRow({ held: true })] : []),
    });
    await expect(
      heldMint.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toMatchObject(fenced);
    expect(heldMint.transaction).toHaveBeenCalledTimes(1);

    const denied = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: deniedAuthorityPorts(),
      respond: (_text, _params, index) => (index === 1 ? [mintRow()] : []),
    });
    await expect(
      denied.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'membership_denied' });
    expect(denied.transaction).toHaveBeenCalledTimes(1);
  });

  it('retries a prepared hold masking an active account instead of refusing it as inactive', async () => {
    const masked = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: deniedAuthorityPorts(),
      respond: (_text, _params, index) =>
        index === 1
          ? [mintRow({ account_status: 'blocked', held: true, hold_saved_status: 'active' })]
          : [],
    });
    await expect(
      masked.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toMatchObject(fenced);
    expect(masked.transaction).toHaveBeenCalledTimes(1);
    expect(masked.statements[1]?.text).toContain('saved_status');

    const blockedBeforeHold = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: deniedAuthorityPorts(),
      respond: (_text, _params, index) =>
        index === 1
          ? [mintRow({ account_status: 'blocked', held: true, hold_saved_status: 'blocked' })]
          : [],
    });
    await expect(
      blockedBeforeHold.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'account_inactive' });

    const missingAccount = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: deniedAuthorityPorts(),
      respond: (_text, _params, index) =>
        index === 1
          ? [mintRow({ account_status: null, held: true, hold_saved_status: 'active' })]
          : [],
    });
    await expect(
      missingAccount.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'account_inactive' });
  });

  it('preserves refusal precedence and retryable fencing errors', async () => {
    const inactive = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) =>
        index === 1 ? [mintRow({ account_status: 'blocked', held: true, stale: true })] : [],
    });
    await expect(
      inactive.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'account_inactive' });
    expect(inactive.statements).toHaveLength(2);

    const held = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) => (index === 1 ? [mintRow({ held: true })] : []),
    });
    await expect(
      held.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toMatchObject(fenced);
    expect(held.statements).toHaveLength(2);

    const stale = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) => (index === 1 ? [mintRow({ stale: true })] : []),
    });
    await expect(
      stale.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toMatchObject(fenced);
    expect(stale.statements).toHaveLength(2);
  });
});

describe('sandbox grant store end', () => {
  const endInput = {
    sessionId: 'session-1:0',
    authorizationId: 'auth-1',
    allocationId: 'alloc-1',
    environment: ENVIRONMENT,
  };

  it('locks the grant in a MATERIALIZED CTE and batches retirement in one statement', async () => {
    const { tx, statements, counts } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ grant_id: null, binding_mismatch: false }] : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(statements).toHaveLength(2);
    expect(counts.selects).toBe(0);
    expect(statements[0]?.text).toContain('pg_advisory_xact_lock');
    const combined = statements[1];
    expect(combined?.text).toMatch(/WITH\s+locked_grant\s+AS\s+MATERIALIZED/i);
    expect(combined?.text).toContain('FOR UPDATE');
    expect(combined?.text).toContain('uts.retired_sandbox_sessions');
    expect(combined?.text).toMatch(/LEFT JOIN\s+locked_grant/i);
    expect(combined?.text).toMatch(/INSERT INTO uts\.retired_sandbox_sessions/i);
    expect(combined?.text).toMatch(/INSERT INTO uts\.audit_events/i);
    expect(combined?.text).toContain('WHERE NOT binding_mismatch');
    expect(combined?.text).not.toMatch(/select\s+statement_timestamp/i);
  });

  it('returns null without feed reads when the retirement or grant binding mismatches', async () => {
    for (const row of [
      { grant_id: null, binding_mismatch: true },
      { grant_id: 'grant-1', binding_mismatch: true },
    ]) {
      const { tx, statements, counts } = scriptedTx((_text, _params, index) =>
        index === 1 ? [row] : []
      );
      await expect(storeWith(tx).store.end(endInput)).resolves.toBeNull();
      expect(statements).toHaveLength(2);
      expect(counts.selects).toBe(0);
      expect(statements[1]?.text).toContain('NOT binding_mismatch');
    }
  });

  it('ends an active grant in the combined statement, audits once, then reads the feed', async () => {
    const { tx, statements, counts } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ grant_id: 'grant-1', binding_mismatch: false }] : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(statements).toHaveLength(2);
    expect(counts.selects).toBe(1);
    const combined = statements[1];
    expect(combined?.text).toContain('statement_timestamp()');
    expect(combined?.text).toMatch(/UPDATE uts\.sandbox_grants/i);
    expect(combined?.text).toContain("status = 'ended'");
    expect(combined?.text).toMatch(/INSERT INTO uts\.audit_events/i);
    expect(combined?.params).toContain('ai.kilo.uts.grant.revoked');
    expect(statements.some(statement => /select\s+statement_timestamp/i.test(statement.text))).toBe(
      false
    );
  });

  it('does not read the feed when no grant exists', async () => {
    const { tx, counts } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ grant_id: null, binding_mismatch: false }] : []
    );
    const { store } = storeWith(tx);
    await expect(store.end(endInput)).resolves.toEqual([]);
    expect(counts.selects).toBe(0);
  });
});

describe('sandbox grant access connection phases', () => {
  beforeEach(() => {
    dbClient.withIdentityStore.mockReset();
  });

  function bindingDb(binding: BindingRow | null): UtsDb {
    return {
      select: () => ({
        from: () => ({
          where: async () =>
            binding === null
              ? []
              : [
                  {
                    status: 'active',
                    expired: false,
                    allowedScopes: ['kilo-api:profile.read'],
                    ...binding,
                  },
                ],
        }),
      }),
    } as unknown as UtsDb;
  }

  it('opens no connection for invalid issue requests but checks database precedence before denials', async () => {
    let opens = 0;
    const scripted = scriptedTx((_text, _params, index) =>
      index === 1 ? [issueRow({ precheck_outcome: 'membership_denied' })] : []
    );
    const fakeStore = {
      drizzle: vi.fn(),
      transaction: (work: (tx: UtsDb) => Promise<unknown>) => work(scripted.tx),
    } as unknown as IdentityStore;
    dbClient.withIdentityStore.mockImplementation(
      async (_connection, _context, work: (store: IdentityStore) => Promise<unknown>) => {
        opens++;
        return await work(fakeStore);
      }
    );
    const access = sandboxGrantAccess(
      'postgres://identity',
      { waitUntil: () => undefined },
      deniedAuthorityPorts(),
      ENVIRONMENT
    );

    await expect(access(store => store.issue(input({ ttlSeconds: 0 })))).rejects.toMatchObject(
      invalidInput
    );
    expect(opens).toBe(0);
    await expect(access(store => store.issue(input()))).resolves.toEqual({
      outcome: 'membership_denied',
    });
    expect(opens).toBe(1);
    expect(scripted.statements).toHaveLength(2);
  });

  it('closes the binding connection before org authority RPC and opens a second only when permitted', async () => {
    let open = 0;
    let opens = 0;
    let openDuringRpc = -1;
    const ports: AuthorityPorts = {
      orgs: vi.fn(async () => {
        openDuringRpc = open;
        return {
          outcome: 'ok' as const,
          organizations: [
            {
              id: ORG,
              name: 'Target',
              role: 'member' as const,
              ssoEnforcement: 'off' as const,
            },
          ],
        };
      }),
      sso: vi.fn(async () => ({ outcome: 'retry' as const })),
    };
    const scripted = scriptedTx((_text, _params, index) => (index === 1 ? [mintRow()] : []));
    const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(scripted.tx));
    const fakeStore = {
      drizzle: (work: (db: UtsDb) => Promise<unknown>) =>
        work(bindingDb({ accountId: ACCOUNT, orgId: ORG })),
      transaction,
    } as unknown as IdentityStore;
    dbClient.withIdentityStore.mockImplementation(
      async (_connection, _context, work: (store: IdentityStore) => Promise<unknown>) => {
        opens++;
        open++;
        try {
          return await work(fakeStore);
        } finally {
          open--;
        }
      }
    );
    const access = sandboxGrantAccess(
      'postgres://identity',
      { waitUntil: () => undefined },
      ports,
      ENVIRONMENT
    );

    await expect(
      access(store => store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' }))
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(openDuringRpc).toBe(0);
    expect(opens).toBe(2);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('closes the binding connection and reopens for the transaction when org authority denies the mint', async () => {
    let open = 0;
    let opens = 0;
    let openDuringRpc = -1;
    const ports: AuthorityPorts = {
      orgs: vi.fn(async () => {
        openDuringRpc = open;
        return { outcome: 'ok' as const, organizations: [] };
      }),
      sso: vi.fn(async () => ({ outcome: 'retry' as const })),
    };
    const scripted = scriptedTx((_text, _params, index) => (index === 1 ? [mintRow()] : []));
    const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(scripted.tx));
    const fakeStore = {
      drizzle: (work: (db: UtsDb) => Promise<unknown>) =>
        work(bindingDb({ accountId: ACCOUNT, orgId: ORG })),
      transaction,
    } as unknown as IdentityStore;
    dbClient.withIdentityStore.mockImplementation(
      async (_connection, _context, work: (store: IdentityStore) => Promise<unknown>) => {
        opens++;
        open++;
        try {
          return await work(fakeStore);
        } finally {
          open--;
        }
      }
    );
    const access = sandboxGrantAccess(
      'postgres://identity',
      { waitUntil: () => undefined },
      ports,
      ENVIRONMENT
    );

    await expect(
      access(store => store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' }))
    ).resolves.toEqual({ outcome: 'membership_denied' });
    expect(openDuringRpc).toBe(0);
    expect(opens).toBe(2);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('reuses one connection for personal and missed-binding mints without authority RPCs', async () => {
    for (const binding of [{ accountId: ACCOUNT, orgId: null }, null] as const) {
      let opens = 0;
      const ports = authorityPorts();
      const scripted = scriptedTx((_text, _params, index) => {
        if (binding === null && index === 0) return [{ locked: true }];
        return index === 1 ? [mintRow({ org_id: null })] : [];
      });
      const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(scripted.tx));
      const fakeStore = {
        drizzle: (work: (db: UtsDb) => Promise<unknown>) =>
          work(binding === null ? bindingDb(null) : bindingDb(binding)),
        transaction,
      } as unknown as IdentityStore;
      dbClient.withIdentityStore.mockImplementation(
        async (_connection, _context, work: (store: IdentityStore) => Promise<unknown>) => {
          opens++;
          return await work(fakeStore);
        }
      );
      const access = sandboxGrantAccess(
        'postgres://identity',
        { waitUntil: () => undefined },
        ports,
        ENVIRONMENT
      );

      await expect(
        access(store => store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' }))
      ).resolves.toMatchObject({ outcome: 'issued', orgId: null });
      expect(opens).toBe(1);
      expect(ports.orgs).not.toHaveBeenCalled();
      expect(transaction).toHaveBeenCalledTimes(1);
    }
  });
});
