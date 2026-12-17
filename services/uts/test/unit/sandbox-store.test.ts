import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { sandboxGrantBinding } from '../../src/sso-authority/prefetch';
import { type SandboxGrantInput, identityStoreSandboxGrants } from '../../src/sandbox/store';

vi.mock('../../src/sso-authority/prefetch', () => ({ sandboxGrantBinding: vi.fn() }));

const bindingMock = vi.mocked(sandboxGrantBinding);
const ACCOUNT = 'user-sandbox-1';
const OTHER_ACCOUNT = 'user-sandbox-2';
const GRANT = '0198a3f2-0000-7000-8000-000000000001';
const ORG = '0198a3f2-0000-7000-8000-000000000002';
const SCOPE = 'kilo-api:profile.read';

type RecordedQuery = { kind: 'execute' | 'select' | 'insert'; text: string };
type MintGrantRow = {
  id: string;
  account_id: string;
  org_id: string | null;
  status: string;
  account_status: string | null;
  scope_granted: boolean;
  fenced: boolean;
  expired: boolean;
  issued_at: number;
  expires_at: number;
  reset_pending: boolean;
};

type TxOptions = {
  mintRows?: MintGrantRow[];
  selects?: unknown[][];
  inserts?: unknown[][];
};

function renderSql(query: unknown): string {
  if (typeof query === 'string') return query;
  if (query === null || typeof query !== 'object') return String(query);
  const record = query as { queryChunks?: unknown[]; value?: unknown; name?: unknown };
  if (Array.isArray(record.queryChunks) && record.queryChunks.length > 0)
    return record.queryChunks.map(renderSql).join('');
  if (Array.isArray(record.value)) return record.value.map(String).join('');
  if (typeof record.value === 'string' || typeof record.value === 'number')
    return String(record.value);
  if (typeof record.name === 'string') return record.name;
  return '?';
}

function executeRows(text: string, options: TxOptions): unknown[] {
  if (text.includes('WITH locked AS MATERIALIZED')) return options.mintRows ?? [];
  if (text.includes('pg_try_advisory_xact_lock_shared')) return [{ locked: true }];
  if (text.includes('uts.authority_holds')) return [{ fenced: false }];
  if (text.includes('statement_timestamp')) return [{ started: '2026-01-01T00:00:00.000Z' }];
  return [];
}

function fakeStore(options: TxOptions = {}) {
  const events: RecordedQuery[] = [];
  const selects = [...(options.selects ?? [])];
  const inserts = [...(options.inserts ?? [])];

  const thenable = (resolveResult: () => unknown[]) => {
    const builder: Record<string, unknown> = {};
    for (const method of [
      'from',
      'where',
      'orderBy',
      'limit',
      'for',
      'as',
      'values',
      'onConflictDoNothing',
      'returning',
    ]) {
      builder[method] = () => builder;
    }
    builder.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve().then(resolveResult).then(resolve, reject);
    return builder;
  };

  const tx = {
    execute: vi.fn(async (query: unknown) => {
      const text = renderSql(query);
      events.push({ kind: 'execute', text });
      return { rows: executeRows(text, options) };
    }),
    select: vi.fn((fields: unknown) => {
      const result = selects.shift() ?? [];
      return thenable(() => {
        const keys = Object.keys((fields ?? {}) as Record<string, unknown>)
          .sort()
          .join(',');
        events.push({ kind: 'select', text: `select:${keys}` });
        return result;
      });
    }),
    insert: vi.fn((_table: unknown) => {
      const result = inserts.shift() ?? [];
      return thenable(() => {
        events.push({ kind: 'insert', text: 'insert' });
        return result;
      });
    }),
  };

  const drizzle = vi.fn(async <Result>(work: (db: never) => PromiseLike<Result>) =>
    work({} as never)
  );
  const transaction = vi.fn(async <Result>(work: (db: never) => PromiseLike<Result>) =>
    work(tx as never)
  );
  const store = { drizzle, transaction } as unknown as IdentityStore;
  return { store, tx, drizzle, events };
}

function mintRow(overrides: Partial<MintGrantRow> = {}): MintGrantRow {
  return {
    id: GRANT,
    account_id: ACCOUNT,
    org_id: null,
    status: 'active',
    account_status: 'active',
    scope_granted: true,
    fenced: false,
    expired: false,
    issued_at: 1_800_000_000,
    expires_at: 1_800_000_300,
    reset_pending: false,
    ...overrides,
  };
}

function orgPorts(
  options: {
    membership?: 'member' | 'absent';
    role?: 'owner' | 'admin' | 'member' | 'billing_manager';
    ssoEnforcement?: 'off' | 'optional' | 'required';
  } = {}
): AuthorityPorts {
  const membership = options.membership ?? 'member';
  const organization = {
    id: ORG,
    name: 'Test Org',
    role: options.role ?? 'member',
    ssoEnforcement: options.ssoEnforcement ?? 'off',
  };
  return {
    orgs: async () => ({
      outcome: 'ok',
      organizations: membership === 'member' ? [organization] : [],
    }),
    sso: async () => ({
      outcome: 'ok',
      appOrganizationId: ORG,
      orgName: 'Test Org',
      workosOrganizationId: 'org_test',
      workosConnectionIds: ['conn_test'],
      workosConnectionId: 'conn_test',
      verifiedDomains: ['example.test'],
      enforcement: options.ssoEnforcement ?? 'off',
    }),
  };
}

const noPorts: AuthorityPorts = {
  orgs: async () => ({ outcome: 'not_found' }),
  sso: async () => ({ outcome: 'not_found' }),
};

beforeEach(() => {
  bindingMock.mockReset();
});

describe('sandbox store subject locks', () => {
  it('takes the shared subject lock in issue without taking the exclusive subject lock', async () => {
    const harness = fakeStore({
      selects: [[], [{ status: 'active', reset: false }]],
      inserts: [[{ grantId: GRANT, expiresAt: 1_800_003_600 }]],
    });
    const grantInput: SandboxGrantInput = {
      accountId: ACCOUNT,
      orgId: null,
      sessionId: 'session-1:0',
      authorizationId: 'auth-1',
      allocationId: 'alloc-1',
      scopes: [SCOPE],
      ttlSeconds: 3600,
      requestedAt: new Date(),
    };
    const result = await identityStoreSandboxGrants(harness.store, noPorts, 'development').issue(
      grantInput
    );
    expect(result).toEqual({
      outcome: 'issued',
      grantId: GRANT,
      expiresAt: 1_800_003_600,
    });

    const sessionLock = harness.events.findIndex(
      event => event.text.includes('uts.sandbox_session:') && event.text.includes('advisory')
    );
    const subjectLock = harness.events.findIndex(
      event => event.text.includes('uts.subject:') && event.text.includes('advisory')
    );
    const accountRead = harness.events.findIndex(
      event => event.kind === 'select' && event.text.includes('status')
    );
    const fenceRead = harness.events.findIndex(event => event.text.includes('uts.authority_holds'));
    expect(sessionLock).toBeGreaterThanOrEqual(0);
    expect(subjectLock).toBeGreaterThan(sessionLock);
    expect(subjectLock).toBeLessThan(fenceRead);
    expect(subjectLock).toBeLessThan(accountRead);
    expect(harness.events[sessionLock]?.text).toMatch(/pg_advisory_xact_lock\(/);
    expect(harness.events[subjectLock]?.text).toMatch(/pg_advisory_xact_lock_shared\(/);
    expect(
      harness.events.some(
        event =>
          event.text.includes('uts.subject:') && event.text.includes('pg_advisory_xact_lock(')
      )
    ).toBe(false);
  });

  it('takes the shared subject lock in mint before one consolidated indexed grant read', async () => {
    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: null });
    const harness = fakeStore({ mintRows: [mintRow()] });
    const result = await identityStoreSandboxGrants(harness.store, noPorts, 'development').mint({
      grantId: GRANT,
      scope: SCOPE,
    });
    expect(result).toMatchObject({
      outcome: 'issued',
      grantId: GRANT,
      accountId: ACCOUNT,
      orgId: null,
      issuedAt: 1_800_000_000,
      expiresAt: 1_800_000_300,
    });

    expect(harness.events.map(event => event.kind)).toEqual(['execute', 'execute', 'execute']);
    const lock = harness.events[0]?.text ?? '';
    const consolidated = harness.events[1]?.text ?? '';
    expect(lock).toMatch(/pg_advisory_xact_lock_shared\(/);
    expect(lock).toContain('uts.subject:');
    expect(lock).not.toMatch(/pg_advisory_xact_lock\(/);
    expect(harness.events[2]?.text).toContain('INSERT INTO');

    expect(consolidated).toContain('WITH locked AS MATERIALIZED');
    expect(consolidated).toContain('sampled AS MATERIALIZED');
    expect(consolidated).toMatch(/FOR SHARE OF g/i);
    expect(consolidated).toMatch(/JOIN uts\.accounts/i);
    expect(consolidated).toContain('uts.authority_holds');
    expect(consolidated).toContain('uts.subject_operations');
    expect(consolidated.match(/clock_timestamp\(\)/gi)).toHaveLength(1);
  });

  it('validates the mint scope before any database or authority read', async () => {
    const harness = fakeStore({ mintRows: [mintRow()] });
    const ports = {
      orgs: vi.fn(async () => ({ outcome: 'not_found' as const })),
      sso: vi.fn(async () => ({ outcome: 'not_found' as const })),
    };
    await expect(
      identityStoreSandboxGrants(harness.store, ports, 'development').mint({
        grantId: GRANT,
        scope: 'invalid scope',
      })
    ).rejects.toMatchObject({ sqlState: '22023' });
    expect(bindingMock).not.toHaveBeenCalled();
    expect(harness.drizzle).not.toHaveBeenCalled();
    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
  });
});

describe('sandbox store mint lookup and decisions', () => {
  it('reuses binding.accountId for the shared lock without re-reading the grant owner', async () => {
    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: null });
    const harness = fakeStore({ mintRows: [mintRow()] });
    await identityStoreSandboxGrants(harness.store, noPorts, 'development').mint({
      grantId: GRANT,
      scope: SCOPE,
    });
    expect(harness.events.some(event => event.kind === 'select')).toBe(false);
    expect(harness.events[0]?.text).toContain(ACCOUNT);
    expect(harness.tx.select).not.toHaveBeenCalled();
  });

  it('falls back to one owner lookup when the pre-read misses and exits unknown grants without locking', async () => {
    bindingMock.mockResolvedValue(null);
    const unknown = fakeStore({ selects: [[]], mintRows: [mintRow()] });
    await expect(
      identityStoreSandboxGrants(unknown.store, noPorts, 'development').mint({
        grantId: GRANT,
        scope: SCOPE,
      })
    ).resolves.toEqual({ outcome: 'unknown_grant' });
    expect(unknown.tx.select).toHaveBeenCalledTimes(1);
    expect(unknown.tx.execute).not.toHaveBeenCalled();

    const found = fakeStore({ selects: [[{ accountId: ACCOUNT }]], mintRows: [mintRow()] });
    await expect(
      identityStoreSandboxGrants(found.store, noPorts, 'development').mint({
        grantId: GRANT,
        scope: SCOPE,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    expect(found.tx.select).toHaveBeenCalledTimes(1);
    expect(found.events.map(event => event.kind)).toEqual([
      'select',
      'execute',
      'execute',
      'execute',
    ]);
    expect(found.events[1]?.text).toMatch(/pg_advisory_xact_lock_shared\(/);
  });

  it('refuses retryably when the locked row owner or organization diverges from the binding', async () => {
    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: null });
    const ownerDiverged = fakeStore({ mintRows: [mintRow({ account_id: OTHER_ACCOUNT })] });
    await expect(
      identityStoreSandboxGrants(ownerDiverged.store, noPorts, 'development').mint({
        grantId: GRANT,
        scope: SCOPE,
      })
    ).rejects.toMatchObject({ sqlState: '40001' });

    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: ORG });
    const orgDiverged = fakeStore({ mintRows: [mintRow({ org_id: OTHER_ACCOUNT })] });
    await expect(
      identityStoreSandboxGrants(orgDiverged.store, orgPorts(), 'development').mint({
        grantId: GRANT,
        scope: SCOPE,
      })
    ).rejects.toMatchObject({ sqlState: '40001' });
  });

  it('preserves denial outcomes and precedence', async () => {
    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: null });
    const cases: Array<[Partial<MintGrantRow>, string]> = [
      [{ status: 'ended', expired: true, scope_granted: false }, 'grant_ended'],
      [{ expired: true, scope_granted: false, account_status: 'blocked' }, 'grant_ended'],
      [
        { scope_granted: false, account_status: 'blocked', reset_pending: true },
        'scope_not_granted',
      ],
      [{ account_status: 'blocked', reset_pending: true }, 'account_inactive'],
      [{ reset_pending: true, expires_at: 1_800_000_000 }, 'reset_pending'],
      [{ expires_at: 1_800_000_000 }, 'grant_ended'],
    ];
    for (const [overrides, outcome] of cases) {
      const harness = fakeStore({ mintRows: [mintRow(overrides)] });
      await expect(
        identityStoreSandboxGrants(harness.store, noPorts, 'development').mint({
          grantId: GRANT,
          scope: SCOPE,
        })
      ).resolves.toEqual({ outcome });
    }

    const unknown = fakeStore({ mintRows: [] });
    await expect(
      identityStoreSandboxGrants(unknown.store, noPorts, 'development').mint({
        grantId: GRANT,
        scope: SCOPE,
      })
    ).resolves.toEqual({ outcome: 'unknown_grant' });
  });

  it('refuses retryably on an authority fence and keeps membership and SSO denials', async () => {
    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: null });
    const fenced = fakeStore({ mintRows: [mintRow({ fenced: true })] });
    await expect(
      identityStoreSandboxGrants(fenced.store, noPorts, 'development').mint({
        grantId: GRANT,
        scope: SCOPE,
      })
    ).rejects.toMatchObject({ sqlState: '40001' });

    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: ORG });
    const notMember = fakeStore({ mintRows: [mintRow({ org_id: ORG })] });
    await expect(
      identityStoreSandboxGrants(
        notMember.store,
        orgPorts({ membership: 'absent' }),
        'development'
      ).mint({ grantId: GRANT, scope: SCOPE })
    ).resolves.toEqual({ outcome: 'membership_denied' });

    const sso = fakeStore({ mintRows: [mintRow({ org_id: ORG })] });
    await expect(
      identityStoreSandboxGrants(
        sso.store,
        orgPorts({ ssoEnforcement: 'required' }),
        'development'
      ).mint({ grantId: GRANT, scope: SCOPE })
    ).resolves.toEqual({ outcome: 'sso_required' });

    const roleDenied = fakeStore({ mintRows: [mintRow({ org_id: ORG })] });
    await expect(
      identityStoreSandboxGrants(
        roleDenied.store,
        orgPorts({ role: 'billing_manager' }),
        'development'
      ).mint({ grantId: GRANT, scope: 'ai-attribution:identity.read' })
    ).resolves.toEqual({ outcome: 'scope_not_granted' });
  });

  it('passes the authority version into the consolidated fence lookup', async () => {
    bindingMock.mockResolvedValue({ accountId: ACCOUNT, orgId: ORG });
    const harness = fakeStore({ mintRows: [mintRow({ org_id: ORG })] });
    const withVersion: AuthorityPorts = {
      orgs: async () => ({
        outcome: 'ok',
        organizations: [{ id: ORG, name: 'Test Org', role: 'member', ssoEnforcement: 'off' }],
        authority_version: 42,
      }),
      sso: async () => ({ outcome: 'not_found' }),
    };
    await identityStoreSandboxGrants(harness.store, withVersion, 'development').mint({
      grantId: GRANT,
      scope: SCOPE,
    });
    const consolidated = harness.events.find(event =>
      event.text.includes('WITH locked AS MATERIALIZED')
    );
    expect(consolidated?.text).toContain('42');
    expect(consolidated?.text).toContain('uts.subject_operations');
  });
});
