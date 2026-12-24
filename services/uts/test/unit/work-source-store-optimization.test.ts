import { UTS_EXCHANGE_POLICY, type WorkGrantExchangeRule } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import type { AuthorityPorts, OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import { workSources } from '../../src/workflow-grants/work-source-store';
import { fakeDatabase, type Query } from '../fake-database-support';

/**
 * workSources exchange and derive keep their lock order and single-pass row reads: a child source
 * locks its prefetched parent before itself, authority fencing is batched per distinct subject,
 * and derive verifies the locked root row without re-entering liveSource under its exclusive lock.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const PARENT_ACCOUNT = '33333333-3333-4333-8333-333333333333';
const CHILD_GRANT_ID = '44444444-4444-4444-8444-444444444444';
const PARENT_GRANT_ID = '55555555-5555-4555-8555-555555555555';
const ROOT_GRANT_ID = '66666666-6666-4666-8666-666666666666';
const DERIVED_GRANT_ID = '77777777-7777-4777-8777-777777777777';

const reviewRule = UTS_EXCHANGE_POLICY['kilo-code-review-worker']?.find(
  entry =>
    entry.source === 'installation' && entry.targetScope === 'cloud-agent-next:review-session.start'
) as WorkGrantExchangeRule;

const mocks = vi.hoisted(() => ({
  withIdentityStore: vi.fn(),
  workSourceChain: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return { ...actual, withIdentityStore: mocks.withIdentityStore };
});

vi.mock('../../src/sso-authority/prefetch', () => ({
  liveHandleAuthorityTarget: vi.fn(),
  workSourceChain: mocks.workSourceChain,
}));

type StoreState = {
  store: IdentityStore;
  queries: Query[];
  transactions: number;
};

const state = vi.hoisted(() => ({}) as StoreState);

function orgPorts(version = 7): AuthorityPorts {
  const orgs = vi.fn<OrgsDirectory>(async () => ({
    outcome: 'ok' as const,
    organizations: [
      { id: ORG_ID, name: 'Acme', role: 'owner' as const, ssoEnforcement: 'off' as const },
    ],
    authority_version: version,
  }));
  const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' as const }));
  return { orgs, sso };
}

function installDatabase(respond: (query: Query, index: number) => unknown[] | undefined): {
  db: ReturnType<typeof fakeDatabase>['db'];
  queries: Query[];
} {
  const { db, queries } = fakeDatabase(respond);
  state.queries = queries;
  state.transactions = 0;
  state.store = {
    drizzle: async <Result>(work: (tx: UtsDb) => Promise<Result>) => work(db),
    transaction: async <Result>(work: (tx: UtsDb) => Promise<Result>) => {
      state.transactions++;
      return work(db);
    },
  } as unknown as IdentityStore;
  return { db, queries };
}

const isGrantLock = (query: Query) =>
  query.text.includes('from "uts"."workflow_grants" "grant_row"') &&
  query.text.includes('for share of "grant_row"');

const chainEntry = (grantId: string, accountId: string) => ({
  grantId,
  accountId,
  orgId: ORG_ID,
  ssoConnectionId: null,
  primaryEmail: null,
});

beforeEach(() => {
  mocks.withIdentityStore.mockReset();
  mocks.workSourceChain.mockReset();
  mocks.withIdentityStore.mockImplementation(
    async (
      _connection: string,
      _context: unknown,
      work: (store: IdentityStore) => Promise<unknown>
    ) => work(state.store)
  );
});

describe('work source exchange query consolidation', () => {
  it('locks the prefetched parent before the child and fences both subjects in one pass', async () => {
    const parentRow = [
      'root/example',
      ORG_ID,
      PARENT_ACCOUNT,
      '2026-01-01T00:00:00.000Z',
      'session',
      null,
      null,
      null,
    ];
    const childRow = [
      'installation/example',
      ORG_ID,
      CHILD_ACCOUNT,
      '2026-01-02T00:00:00.000Z',
      'session',
      PARENT_GRANT_ID,
      null,
      null,
    ];
    let grantLockReads = 0;
    const { queries } = installDatabase(query => {
      if (isGrantLock(query)) {
        grantLockReads++;
        return [grantLockReads === 1 ? parentRow : childRow];
      }
      if (query.text.includes('pg_try_advisory_xact_lock_shared')) return [{ locked: true }];
      if (query.text.toLowerCase().includes('as fenced')) return [{ fenced: false }];
      return undefined;
    });
    mocks.workSourceChain.mockResolvedValue([
      chainEntry(CHILD_GRANT_ID, CHILD_ACCOUNT),
      chainEntry(PARENT_GRANT_ID, PARENT_ACCOUNT),
    ]);

    const result = await workSources(
      'postgres://optimization',
      { waitUntil: () => undefined },
      orgPorts()
    ).exchange({
      environment: 'development',
      grantId: CHILD_GRANT_ID,
      actor: 'kilo-code-review-worker',
      rule: reviewRule,
      target: 'installation/example',
      resolvedSubject: null,
      linkValidated: false,
    });

    expect(result).toEqual({
      outcome: 'validate_link',
      parent_grant_id: PARENT_GRANT_ID,
      root: 'root/example',
      org_id: ORG_ID,
    });
    expect(queries).toHaveLength(4);
    expect(queries[0].text).not.toContain('"parent_source"');
    expect(queries[1].text).not.toContain('"parent_source"');
    expect(isGrantLock(queries[0])).toBe(true);
    expect(isGrantLock(queries[1])).toBe(true);
    expect(queries[0].params).toContain(PARENT_GRANT_ID);
    expect(queries[1].params).toContain(CHILD_GRANT_ID);
    expect(queries[2].text).toContain('pg_try_advisory_xact_lock_shared');
    expect(queries[2].text).toContain('unnest');
    const fenceProbes = queries.filter(query => query.text.includes('uts.authority_holds'));
    expect(fenceProbes).toHaveLength(1);
    expect(fenceProbes[0].text).toContain('uts.subject_operations');
    expect(queries.filter(isGrantLock)).toHaveLength(2);
    expect(
      queries.filter(
        query =>
          query.text.includes('from "uts"."workflow_grants" "grant_row"') &&
          !query.text.toLowerCase().includes('for share')
      )
    ).toEqual([]);
  });
});

describe('work source derive query consolidation', () => {
  it('checks authority after the exclusive lock and reads the root row once FOR UPDATE', async () => {
    const rootRow = [
      CHILD_ACCOUNT,
      'code-review',
      ORG_ID,
      'client-1',
      'code-review',
      'session',
      null,
      null,
    ];
    const { queries } = installDatabase(query => {
      if (query.text.includes('pg_advisory_xact_lock(')) return [];
      if (query.text.includes('pg_try_advisory_xact_lock_shared')) return [{ locked: true }];
      if (query.text.toLowerCase().includes('as fenced')) return [{ fenced: false }];
      if (
        query.text.includes('from "uts"."workflow_grants" "grant_row"') &&
        query.text.toLowerCase().includes('for update of "grant_row"')
      )
        return [rootRow];
      if (query.text.includes('"work_sources"."parent_grant_id"'))
        return [[DERIVED_GRANT_ID, 'active']];
      return undefined;
    });
    mocks.workSourceChain.mockResolvedValue([chainEntry(ROOT_GRANT_ID, CHILD_ACCOUNT)]);

    const result = await workSources(
      'postgres://optimization',
      { waitUntil: () => undefined },
      orgPorts(11)
    ).derive({
      environment: 'development',
      grantId: ROOT_GRANT_ID,
      actor: 'kilo-code-review-worker',
      rule: reviewRule,
      target: 'installation/derived',
    });

    expect(result).toBe(DERIVED_GRANT_ID);
    expect(queries).toHaveLength(4);
    expect(queries[0].text).toContain('pg_advisory_xact_lock(');
    expect(
      queries.filter(query => query.text.includes('pg_try_advisory_xact_lock_shared'))
    ).toEqual([]);
    expect(queries.filter(query => query.text.toLowerCase().includes('for share'))).toEqual([]);
    expect(queries[1].text).toContain('uts.authority_holds');
    expect(queries[1].text).toContain('uts.subject_operations');
    const rootLock = queries[2].text.toLowerCase();
    expect(rootLock).toContain('for update of "grant_row"');
    expect(rootLock).toContain('"uts"."accounts"');
    expect(rootLock).toContain('"uts"."revocations"');
    expect(rootLock).toContain('allowed_scopes');
    expect(rootLock).toContain('requesting_workload');
    expect(rootLock).toContain('status');
    expect(queries.filter(query => query.text.includes('uts.authority_holds'))).toHaveLength(1);
  });

  it('refuses child grants before opening a transaction', async () => {
    installDatabase(() => {
      throw new Error('no query expected for a child grant');
    });
    mocks.workSourceChain.mockResolvedValue([
      chainEntry(CHILD_GRANT_ID, CHILD_ACCOUNT),
      chainEntry(PARENT_GRANT_ID, PARENT_ACCOUNT),
    ]);
    const sources = workSources(
      'postgres://optimization',
      { waitUntil: () => undefined },
      orgPorts()
    );

    await expect(
      sources.derive({
        environment: 'development',
        grantId: CHILD_GRANT_ID,
        actor: 'kilo-code-review-worker',
        rule: reviewRule,
        target: 'installation/derived',
      })
    ).resolves.toBeNull();
    await expect(
      sources.findRoot({
        environment: 'development',
        grantId: CHILD_GRANT_ID,
        actor: 'kilo-code-review-worker',
        rule: reviewRule,
      })
    ).resolves.toBeNull();
    expect(state.transactions).toBe(0);
    expect(state.queries).toEqual([]);
  });
});
