import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import {
  type SandboxGrantInput,
  identityStoreSandboxGrants,
  sandboxGrantAccess,
} from '../../src/sandbox/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';

const ACCOUNT = 'subject-1';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT_ID = '0198a3f2-0000-7000-8000-000000000001';
const ENVIRONMENT = 'development' as const;
type SessionStub = {
  scope: <Result>(work: () => Promise<Result>) => Promise<Result>;
  access: <Result>(work: (store: IdentityStore) => Promise<Result>) => Promise<Result>;
  release: () => void;
};
const sessionControl = vi.hoisted(() => ({ current: null as SessionStub | null }));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return {
    ...actual,
    createIdentityStoreSession: vi.fn(() => {
      if (sessionControl.current === null) throw new Error('session stub is not set');
      return sessionControl.current;
    }),
  };
});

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

function authorityPortsFor(
  options: {
    member?: boolean;
    role?: 'owner' | 'admin' | 'member';
    ssoEnforcement?: 'off' | 'optional' | 'required';
    unavailable?: boolean;
    authorityVersion?: number;
  } = {}
): AuthorityPorts {
  const {
    member = true,
    role = 'member',
    ssoEnforcement = 'off',
    unavailable = false,
    authorityVersion,
  } = options;
  return {
    orgs: vi.fn(async () =>
      unavailable
        ? { outcome: 'retry' as const }
        : {
            outcome: 'ok' as const,
            organizations: member ? [{ id: ORG, name: 'Target', role, ssoEnforcement }] : [],
            ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
          }
    ),
    sso: vi.fn(async () => ({
      outcome: 'ok' as const,
      appOrganizationId: ORG,
      orgName: 'Target',
      workosOrganizationId: 'org_01HXYZ',
      workosConnectionIds: ['conn_abc123'],
      workosConnectionId: 'conn_abc123',
      verifiedDomains: ['example.test'],
      enforcement: ssoEnforcement,
    })),
  };
}

function scriptedTx(
  respond: (text: string, params: unknown[], index: number) => unknown[] = () => []
) {
  const dialect = new PgDialect();
  const statements: Statement[] = [];
  const tx = {
    execute: async (query: { queryChunks: unknown[] }) => {
      const { sql, params } = dialect.sqlToQuery(query as never);
      const index = statements.length;
      statements.push({ text: sql, params });
      return { rows: respond(sql, params, index) };
    },
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: async () => [],
        }),
      }),
    }),
  } as unknown as UtsDb;
  return { tx, statements, dialect };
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

function mintStore(options: {
  binding: {
    accountId: string;
    orgId: string | null;
    status?: 'active' | 'ended';
    expired?: boolean;
    allowedScopes?: string[];
  } | null;
  respond?: (text: string, params: unknown[], index: number) => unknown[];
  authorityVersion?: number;
  ports?: AuthorityPorts;
}) {
  const scripted = scriptedTx(options.respond);
  const bindingDb = {
    select: () => ({
      from: () => ({
        where: async () =>
          options.binding === null
            ? []
            : [
                {
                  status: 'active',
                  expired: false,
                  allowedScopes: ['kilo-api:profile.read'],
                  ...options.binding,
                },
              ],
      }),
    }),
  } as unknown as UtsDb;
  const drizzle = vi.fn((work: (db: UtsDb) => Promise<unknown>) => work(bindingDb));
  const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(scripted.tx));
  const ports = options.ports ?? authorityPorts(options.authorityVersion);
  const store = identityStoreSandboxGrants(
    { drizzle, transaction } as unknown as IdentityStore,
    ports,
    ENVIRONMENT
  );
  return { store, ...scripted, drizzle, transaction, ports };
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
    stale: false,
    reset_pending: false,
    outcome: 'issued',
    issued_at: 1_800_000_000,
    expires_at: 1_800_003_600,
    ...overrides,
  };
}

const invalidInput = { failure: 'permanent', sqlState: '22023' } as const;
const fenced = { failure: 'retryable', sqlState: '40001' } as const;

describe('sandbox grant store issue', () => {
  it('validates input before resolving authority or opening a transaction', async () => {
    const ports = authorityPorts();
    const { store, transaction } = storeWith(scriptedTx().tx, ports);

    for (const overrides of [
      { ttlSeconds: 0 },
      { ttlSeconds: 100_000 },
      { scopes: [] },
      { sessionId: 'missing-counter' },
      { sessionId: 'session-1\n:0' },
      { sessionId: 'session-1:01' },
      { authorizationId: '' },
      { authorizationId: '𐀀'.repeat(257) },
    ]) {
      await expect(store.issue(input(overrides))).rejects.toMatchObject(invalidInput);
    }

    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('accepts resource ids of 256 Unicode code points, including non-BMP characters', async () => {
    const issued = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'issued', grant_id: 'grant-1', expires_at: 1_800_003_600 }] : []
    );
    const id = '𐀀'.repeat(256);
    await expect(
      storeWith(issued.tx, authorityPorts(42)).store.issue(
        input({ authorizationId: id, allocationId: id })
      )
    ).resolves.toEqual({ outcome: 'issued', grantId: 'grant-1', expiresAt: 1_800_003_600 });
  });

  it('rejects unsafe-integer session generations before authority resolution and accepts the max safe integer', async () => {
    const ports = authorityPorts();
    const { store, transaction } = storeWith(scriptedTx().tx, ports);

    for (const generation of ['9007199254740992', '9007199254740993', '999999999999999999999999']) {
      await expect(
        store.issue(input({ sessionId: `session-1:${generation}` }))
      ).rejects.toMatchObject(invalidInput);
    }

    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();

    const issued = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'issued', grant_id: 'grant-1', expires_at: 1_800_003_600 }] : []
    );
    await expect(
      storeWith(issued.tx, authorityPorts(42)).store.issue(
        input({ sessionId: `session-1:${Number.MAX_SAFE_INTEGER}` })
      )
    ).resolves.toEqual({ outcome: 'issued', grantId: 'grant-1', expiresAt: 1_800_003_600 });
  });

  it('fails unavailable org authority before opening a transaction', async () => {
    const ports = authorityPorts();
    ports.orgs = vi.fn(async () => ({ outcome: 'retry' as const }));
    const { store, transaction } = storeWith(scriptedTx().tx, ports);

    await expect(store.issue(input())).rejects.toMatchObject(fenced);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('acquires both locks before one batched pre-check, insert, audit and lookup', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'fenced', grant_id: null, expires_at: null }] : []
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

    const combined = statements[1];
    expect(combined?.text).toMatch(/WITH\s+precheck\s+AS\s+MATERIALIZED/i);
    expect(combined?.text).toContain('uts.retired_sandbox_sessions');
    expect(combined?.text).toContain('uts.authority_holds');
    expect(combined?.text).toContain('uts.subject_operations');
    expect(combined?.text).toMatch(/source_version\s*>\s*\$\d+::bigint/);
    expect(combined?.text).toContain('uts.accounts');
    expect(combined?.text).toContain('INSERT INTO uts.sandbox_grants');
    expect(combined?.text).toContain('INSERT INTO uts.audit_events');
    expect(combined?.text).toContain("date_trunc('second', statement_timestamp())");
    expect(combined?.text).toContain('make_interval(secs =>');
    expect(combined?.text).toContain('ON CONFLICT (sandbox_session_id) DO NOTHING');
    expect(combined?.text).toContain('g.allowed_scopes =');
    expect(combined?.text).toMatch(/AND g\.org_id IS NOT DISTINCT FROM\s+\$\d+::uuid/);
  });

  it('preserves refusal precedence in the batched decision', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'session_conflict', grant_id: null, expires_at: null }] : []
    );

    await expect(storeWith(tx, authorityPorts(42)).store.issue(input())).resolves.toEqual({
      outcome: 'session_conflict',
    });
    const decision = statements[1]?.text ?? '';
    expect(decision.indexOf("THEN 'session_conflict'")).toBeLessThan(
      decision.indexOf("WHEN held OR stale THEN 'fenced'")
    );
    expect(decision.indexOf("WHEN held OR stale THEN 'fenced'")).toBeLessThan(
      decision.indexOf("THEN 'account_inactive'")
    );
    expect(decision.indexOf("THEN 'account_inactive'")).toBeLessThan(
      decision.indexOf("THEN 'subject_reset'")
    );
  });

  it('omits the subject_operations fence when the authority carries no version', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'account_inactive', grant_id: null, expires_at: null }] : []
    );
    const { store } = storeWith(tx, authorityPorts());

    await expect(store.issue(input())).resolves.toEqual({ outcome: 'account_inactive' });
    expect(statements[1]?.text).toContain('uts.authority_holds');
    expect(statements[1]?.text).not.toContain('uts.subject_operations');
  });

  it('rejects an unrecognized SQL outcome instead of returning it', async () => {
    const { tx } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'unexpected_outcome', grant_id: null, expires_at: null }] : []
    );

    await expect(storeWith(tx, authorityPorts(42)).store.issue(input())).rejects.toThrow(
      'Sandbox issue returned an unexpected outcome'
    );
  });

  it('enforces the same organization authority policy for issue and mint', async () => {
    const cases = [
      {
        ports: () => authorityPortsFor(),
        orgId: ORG,
        scope: 'kilo-api:profile.read',
        expected: 'allowed',
      },
      {
        ports: () => authorityPortsFor({ member: false }),
        orgId: ORG,
        scope: 'kilo-api:profile.read',
        expected: 'membership_denied',
      },
      {
        ports: () => authorityPortsFor({ ssoEnforcement: 'required' }),
        orgId: ORG,
        scope: 'kilo-api:profile.read',
        expected: 'sso_required',
      },
      {
        ports: () => authorityPortsFor({ role: 'admin' }),
        orgId: ORG,
        scope: 'ai-attribution:identity.read',
        expected: 'scope_denied',
      },
      {
        ports: () => authorityPortsFor(),
        orgId: null,
        scope: 'ai-attribution:identity.read',
        expected: 'scope_denied',
      },
    ];
    for (const { ports, orgId, scope, expected } of cases) {
      const issue = scriptedTx((_text, _params, index) =>
        index === 1 ? [{ outcome: 'issued', grant_id: 'grant-1', expires_at: 1_800_003_600 }] : []
      );
      await storeWith(issue.tx, ports()).store.issue(input({ orgId, scopes: [scope] }));
      expect(issue.statements[1]?.params).toContain(expected);

      const mint = mintStore({
        binding: { accountId: ACCOUNT, orgId, allowedScopes: [scope] },
        ports: ports(),
        authorityVersion: 42,
        respond: (_text, _params, index) => (index === 1 ? [mintRow({ org_id: orgId })] : []),
      });
      await mint.store.mint({ grantId: GRANT_ID, scope });
      expect(mint.statements[1]?.params).toContain(expected);
    }

    const issueUnavailable = scriptedTx();
    await expect(
      storeWith(issueUnavailable.tx, authorityPortsFor({ unavailable: true })).store.issue(input())
    ).rejects.toMatchObject(fenced);
    expect(issueUnavailable.statements).toEqual([]);

    const mintUnavailable = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      ports: authorityPortsFor({ unavailable: true }),
      authorityVersion: 42,
      respond: (_text, _params, index) => (index === 1 ? [mintRow({ outcome: 'fenced' })] : []),
    });
    await expect(
      mintUnavailable.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toMatchObject(fenced);
    expect(mintUnavailable.statements[1]?.params).toContain('fenced');
  });

  it('maps issued and existing batches to their grant id and expiry', async () => {
    const issued = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'issued', grant_id: 'grant-1', expires_at: 1_800_003_600 }] : []
    );
    await expect(storeWith(issued.tx, authorityPorts(42)).store.issue(input())).resolves.toEqual({
      outcome: 'issued',
      grantId: 'grant-1',
      expiresAt: 1_800_003_600,
    });
    expect(issued.statements).toHaveLength(2);
    expect(
      issued.statements[1]?.params.some(
        param => typeof param === 'string' && param.includes('ai.kilo.uts.sandbox_grant.created')
      )
    ).toBe(true);

    const existing = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'existing', grant_id: 'grant-2', expires_at: 1_800_000_060 }] : []
    );
    await expect(storeWith(existing.tx).store.issue(input())).resolves.toEqual({
      outcome: 'existing',
      grantId: 'grant-2',
      expiresAt: 1_800_000_060,
    });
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

  it('short-circuits terminal and out-of-scope grants before authority or DB work', async () => {
    const ended = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG, status: 'ended' },
    });
    await expect(
      ended.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'grant_ended' });
    expect(ended.drizzle).toHaveBeenCalledTimes(1);
    expect(ended.transaction).not.toHaveBeenCalled();
    expect(ended.ports.orgs).not.toHaveBeenCalled();

    const expired = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG, expired: true },
    });
    await expect(
      expired.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'grant_ended' });
    expect(expired.transaction).not.toHaveBeenCalled();
    expect(expired.ports.orgs).not.toHaveBeenCalled();

    const outOfScope = mintStore({
      binding: {
        accountId: ACCOUNT,
        orgId: ORG,
        allowedScopes: ['kilo-gateway:inference'],
      },
    });
    await expect(
      outOfScope.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'scope_not_granted' });
    expect(outOfScope.transaction).not.toHaveBeenCalled();
    expect(outOfScope.ports.orgs).not.toHaveBeenCalled();
  });

  it('locks the subject shared and folds decision and audit into one guarded statement', async () => {
    const { store, statements } = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) => (index === 1 ? [mintRow()] : []),
    });

    const result = await store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' });
    expect(result).toMatchObject({
      outcome: 'issued',
      grantId: GRANT_ID,
      accountId: ACCOUNT,
      orgId: ORG,
      issuedAt: 1_800_000_000,
      expiresAt: 1_800_003_600,
    });

    expect(statements).toHaveLength(2);
    const lock = statements[0];
    expect(lock?.text).toContain('pg_advisory_xact_lock_shared');
    expect(lock?.text).toContain('uts.subject:');
    expect(lock?.text).not.toMatch(/pg_advisory_xact_lock\s*\(/);
    expect(lock?.text).not.toContain('uts.sandbox_grants');

    const combined = statements[1];
    expect(combined?.text).toMatch(/WITH\s+locked\s+AS\s+MATERIALIZED/i);
    expect(combined?.text).toContain('FOR SHARE');
    expect(combined?.text).toContain('uts.accounts');
    expect(combined?.text).toContain('uts.authority_holds');
    expect(combined?.text).toContain('uts.subject_operations');
    expect(combined?.text.match(/clock_timestamp\(\)/g)).toHaveLength(1);
    expect(combined?.text).toMatch(/decision\s+AS\s+MATERIALIZED/i);
    expect(combined?.text).toContain('INSERT INTO uts.audit_events');
    expect(combined?.text).toMatch(/FROM decision\s+WHERE decision\.outcome = 'issued'/);
    expect(combined?.text).toContain('decision.account_id');
    expect(combined?.text).not.toContain('jsonb_strip_nulls');
    expect(combined?.text).toContain("WHEN decision.org_id IS NULL THEN '{}'::jsonb");
    expect(combined?.text).toContain("jsonb_build_object('org', decision.org_id::text)");

    const eventJson = combined?.params.find(
      param =>
        typeof param === 'string' && param.includes('"type":"ai.kilo.uts.sandbox_token.issued"')
    );
    expect(typeof eventJson).toBe('string');
    const parsed = JSON.parse(String(eventJson));
    expect(parsed).toMatchObject({
      id: expect.any(String),
      type: 'ai.kilo.uts.sandbox_token.issued',
      data: {
        classUid: 6003,
        activityId: 1,
        outcome: 'success',
        actor: { kind: 'workload', id: 'cloud-agent-next' },
        attributes: {
          grantType: 'sandbox_grant',
          tokenRefs: [result.outcome === 'issued' ? result.tokenId : ''],
          scopes: ['kilo-api:profile.read'],
          audiences: ['kilo-api'],
        },
      },
    });
    expect(parsed.data.attributes).not.toHaveProperty('org');
    expect(parsed.data.attributes).not.toHaveProperty('grantId');
    expect(parsed.data.attributes).not.toHaveProperty('expiresAt');
  });

  it('denies a role-limited scope on an org-less grant', async () => {
    const scope = 'ai-attribution:identity.read';
    const { store, statements } = mintStore({
      binding: { accountId: ACCOUNT, orgId: null, allowedScopes: [scope] },
      respond: (_text, _params, index) => (index === 1 ? [mintRow({ org_id: null })] : []),
    });

    await store.mint({ grantId: GRANT_ID, scope });

    expect(statements[1]?.params).toContain('scope_denied');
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
    const { store, statements } = mintStore({
      binding: null,
      respond: (_text, _params, index) => {
        if (index === 0) return [{ locked: true }];
        if (index === 1) return [mintRow({ org_id: null })];
        return [];
      },
    });

    await expect(
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toMatchObject({ outcome: 'issued', accountId: ACCOUNT, orgId: null });

    expect(statements).toHaveLength(2);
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

  it('rejects an unrecognized SQL outcome instead of returning it', async () => {
    const unknown = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      respond: (_text, _params, index) =>
        index === 1 ? [mintRow({ outcome: 'unexpected_outcome' })] : [],
    });

    await expect(
      unknown.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toThrow('Sandbox mint returned an unexpected outcome');
  });

  it('preserves refusal precedence in the SQL decision and maps retryable fencing', async () => {
    const inactive = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) =>
        index === 1 ? [mintRow({ outcome: 'account_inactive' })] : [],
    });
    await expect(
      inactive.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'account_inactive' });
    expect(inactive.statements).toHaveLength(2);

    const decisionSql = inactive.statements[1]?.text ?? '';
    const ordered = [
      "WHEN status IS DISTINCT FROM 'active' OR expired THEN 'grant_ended'",
      "WHEN NOT scope_granted THEN 'scope_not_granted'",
      "WHEN account_status IS DISTINCT FROM 'active' THEN 'account_inactive'",
      "THEN 'fenced'",
      "THEN 'membership_denied'",
      "THEN 'sso_required'",
      "= 'scope_denied' THEN 'scope_not_granted'",
      "WHEN reset_pending THEN 'reset_pending'",
      "WHEN expires_at <= issued_at THEN 'grant_ended'",
      "= 'allowed' THEN 'issued'",
      "ELSE 'fenced'",
    ];
    for (const marker of ordered) expect(decisionSql).toContain(marker);
    for (let index = 1; index < ordered.length; index += 1) {
      expect(decisionSql.indexOf(ordered[index - 1]!)).toBeLessThan(
        decisionSql.indexOf(ordered[index]!)
      );
    }

    const held = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) => (index === 1 ? [mintRow({ outcome: 'fenced' })] : []),
    });
    await expect(
      held.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).rejects.toMatchObject(fenced);
    expect(held.statements).toHaveLength(2);

    const pending = mintStore({
      binding: { accountId: ACCOUNT, orgId: ORG },
      authorityVersion: 42,
      respond: (_text, _params, index) =>
        index === 1 ? [mintRow({ outcome: 'reset_pending' })] : [],
    });
    await expect(
      pending.store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    ).resolves.toEqual({ outcome: 'reset_pending' });
    expect(pending.statements).toHaveLength(2);
  });
});

describe('sandbox grant access connection lifecycle', () => {
  function sessionStub(inner: IdentityStore, events: string[]): SessionStub {
    return {
      async scope<Result>(work: () => Promise<Result>): Promise<Result> {
        return await work();
      },
      async access<Result>(work: (store: IdentityStore) => Promise<Result>): Promise<Result> {
        return await work(inner);
      },
      release: () => {
        events.push('release');
      },
    };
  }

  function bindingDb(orgId: string | null): UtsDb {
    return {
      select: () => ({
        from: () => ({
          where: async () => [
            {
              accountId: ACCOUNT,
              orgId,
              status: 'active',
              expired: false,
              allowedScopes: ['kilo-api:profile.read'],
            },
          ],
        }),
      }),
    } as unknown as UtsDb;
  }

  it('releases before org authority RPCs on issue and org-bound mint', async () => {
    const issueEvents: string[] = [];
    const issuePorts = authorityPorts(42);
    const issueOrgs = issuePorts.orgs;
    const tracedIssueOrgs: AuthorityPorts['orgs'] = async request => {
      issueEvents.push('orgs');
      return await issueOrgs(request);
    };
    issuePorts.orgs = tracedIssueOrgs;
    const issueTx = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ outcome: 'issued', grant_id: 'grant-1', expires_at: 1_800_003_600 }] : []
    ).tx;
    const issueInner = {
      drizzle: async () => [],
      transaction: async (work: (tx: UtsDb) => Promise<unknown>) => {
        issueEvents.push('transaction');
        return work(issueTx);
      },
    } as unknown as IdentityStore;
    sessionControl.current = sessionStub(issueInner, issueEvents);

    const issueAccess = sandboxGrantAccess(
      'postgres://unused',
      { waitUntil: () => undefined },
      issuePorts,
      ENVIRONMENT
    );
    await issueAccess(store => store.issue(input()));
    expect(issueEvents).toEqual(['release', 'orgs', 'transaction']);

    const mintEvents: string[] = [];
    const mintPorts = authorityPorts(42);
    const mintOrgs = mintPorts.orgs;
    const tracedMintOrgs: AuthorityPorts['orgs'] = async request => {
      mintEvents.push('orgs');
      return await mintOrgs(request);
    };
    mintPorts.orgs = tracedMintOrgs;
    const mintTx = scriptedTx((_text, _params, index) => (index === 1 ? [mintRow()] : [])).tx;
    const mintInner = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => {
        mintEvents.push('drizzle');
        return work(bindingDb(ORG));
      },
      transaction: async (work: (tx: UtsDb) => Promise<unknown>) => {
        mintEvents.push('transaction');
        return work(mintTx);
      },
    } as unknown as IdentityStore;
    sessionControl.current = sessionStub(mintInner, mintEvents);

    const mintAccess = sandboxGrantAccess(
      'postgres://unused',
      { waitUntil: () => undefined },
      mintPorts,
      ENVIRONMENT
    );
    await mintAccess(store => store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' }));
    expect(mintEvents).toEqual(['drizzle', 'release', 'orgs', 'transaction']);
  });

  it('keeps the single connection for personal and fallback mints', async () => {
    const personalEvents: string[] = [];
    const personalPorts = authorityPorts(42);
    const personalOrgs = personalPorts.orgs;
    const tracedPersonalOrgs: AuthorityPorts['orgs'] = async request => {
      personalEvents.push('orgs');
      return await personalOrgs(request);
    };
    personalPorts.orgs = tracedPersonalOrgs;
    const personalTx = scriptedTx((_text, _params, index) =>
      index === 1 ? [mintRow({ org_id: null })] : []
    ).tx;
    const personalInner = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => {
        personalEvents.push('drizzle');
        return work(bindingDb(null));
      },
      transaction: async (work: (tx: UtsDb) => Promise<unknown>) => {
        personalEvents.push('transaction');
        return work(personalTx);
      },
    } as unknown as IdentityStore;
    sessionControl.current = sessionStub(personalInner, personalEvents);

    const personalAccess = sandboxGrantAccess(
      'postgres://unused',
      { waitUntil: () => undefined },
      personalPorts,
      ENVIRONMENT
    );
    await personalAccess(store =>
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    );
    expect(personalEvents).toEqual(['drizzle', 'transaction']);

    const fallbackEvents: string[] = [];
    const fallbackTx = scriptedTx((_text, _params, index) => {
      if (index === 0) return [{ locked: true }];
      if (index === 1) return [mintRow({ org_id: null })];
      return [];
    }).tx;
    const fallbackInner = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => {
        fallbackEvents.push('drizzle');
        return work({ select: () => ({ from: () => ({ where: async () => [] }) }) } as never);
      },
      transaction: async (work: (tx: UtsDb) => Promise<unknown>) => {
        fallbackEvents.push('transaction');
        return work(fallbackTx);
      },
    } as unknown as IdentityStore;
    sessionControl.current = sessionStub(fallbackInner, fallbackEvents);

    const fallbackAccess = sandboxGrantAccess(
      'postgres://unused',
      { waitUntil: () => undefined },
      authorityPorts(42),
      ENVIRONMENT
    );
    await fallbackAccess(store =>
      store.mint({ grantId: GRANT_ID, scope: 'kilo-api:profile.read' })
    );
    expect(fallbackEvents).toEqual(['drizzle', 'transaction']);
  });
});

describe('sandbox grant store end', () => {
  const endInput = {
    sessionId: 'session-1:0',
    authorizationId: 'auth-1',
    allocationId: 'alloc-1',
    environment: ENVIRONMENT,
  };

  it('locks the grant and batches retirement, update and audit into one statement', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ mismatch: false, grant_id: null }] : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(statements).toHaveLength(2);
    expect(statements[0]?.text).toContain('pg_advisory_xact_lock');
    const combined = statements[1];
    expect(combined?.text).toMatch(/WITH\s+locked_grant\s+AS\s+MATERIALIZED/i);
    expect(combined?.text).toContain('FOR UPDATE');
    expect(combined?.text).toContain('uts.retired_sandbox_sessions');
    expect(combined?.text).toMatch(/LEFT JOIN\s+locked_grant/i);
    expect(combined?.text).toContain('INSERT INTO uts.retired_sandbox_sessions');
    expect(combined?.text).toContain('UPDATE uts.sandbox_grants');
    expect(combined?.text).toContain("SET status = 'ended', ended_at = statement_timestamp()");
    expect(combined?.text).toContain('INSERT INTO uts.audit_events');
    expect(combined?.text).not.toContain('jsonb_strip_nulls');
    expect(combined?.text).toContain('ended.account_id');
    expect(combined?.text).toContain("jsonb_build_object('grantId', ended.id::text)");
    expect(combined?.text).toContain("WHEN ended.org_id IS NULL THEN '{}'::jsonb");
    expect(combined?.text).toContain("jsonb_build_object('org', ended.org_id::text)");
    expect(combined?.text).toContain('WHERE NOT retired AND NOT mismatch');
  });

  it('builds the revoked audit event without stripping the envelope and with the ended binding', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ mismatch: false, grant_id: null }] : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    const combined = statements[1];
    expect(combined?.text).toContain('ended.account_id');
    expect(combined?.text).toContain('jsonb_set(');
    expect(combined?.text).toMatch(/#>\s*'\{data,attributes\}'/);
    expect(combined?.text).not.toContain('jsonb_strip_nulls');
    const eventJson = combined?.params.find(
      param => typeof param === 'string' && param.includes('ai.kilo.uts.grant.revoked')
    );
    expect(typeof eventJson).toBe('string');
    expect(JSON.parse(String(eventJson))).toMatchObject({
      id: expect.any(String),
      type: 'ai.kilo.uts.grant.revoked',
      data: {
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        actor: { kind: 'system', id: 'uts' },
        attributes: { reason: 'sandbox_ended' },
      },
    });
  });

  it('returns null without feed reads when a grant binding mismatches', async () => {
    for (const outcome of [
      { mismatch: true, grant_id: null },
      { mismatch: true, grant_id: 'grant-1' },
    ]) {
      const { tx, statements } = scriptedTx((_text, _params, index) =>
        index === 1 ? [outcome] : []
      );
      await expect(storeWith(tx).store.end(endInput)).resolves.toBeNull();
      expect(statements).toHaveLength(2);
    }
  });

  it('reads live feed entries only after a grant row exists', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1 ? [{ mismatch: false, grant_id: 'grant-1' }] : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(statements).toHaveLength(2);
    expect(
      statements[1]?.params.some(
        param => typeof param === 'string' && param.includes('ai.kilo.uts.grant.revoked')
      )
    ).toBe(true);
  });
});
