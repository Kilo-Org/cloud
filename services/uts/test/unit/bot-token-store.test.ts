import {
  gatewayCiBotAccountId,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BotTokenInput,
  botTokenAccess,
  identityStoreBotTokens,
} from '../../src/bot-token/store';
import type * as DbClientModule from '../../src/db/client';
import type { OrgsDirectory } from '../../src/sso-authority/ports';

const dialect = new PgDialect();

const state = vi.hoisted(() => ({
  checkouts: 0,
  events: [] as string[],
  queries: [] as { sql: string; params: unknown[] }[],
  precheck: { account_status: 'active' as string | null, revoked: false, fenced: false },
}));

function selectChain() {
  const rows = Promise.resolve([] as unknown[]);
  const builder = {
    from: () => builder,
    where: () => builder,
    limit: () => rows,
    then: <Result>(
      onFulfilled?: (value: unknown[]) => Result,
      onRejected?: (reason: unknown) => unknown
    ) => rows.then(onFulfilled, onRejected),
  };
  return builder;
}

const tx = {
  execute: async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.queries.push(compiled);
    if (compiled.sql.includes('authority_holds')) return { rows: [state.precheck] };
    return { rows: [] };
  },
  select: () => selectChain(),
};

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    withIdentityStore: async (
      _connectionString: string,
      _context: unknown,
      work: (store: {
        transaction: <Result>(work: (tx: unknown) => PromiseLike<Result>) => Promise<Result>;
      }) => Promise<unknown>
    ) => {
      state.checkouts += 1;
      state.events.push('checkout');
      return await work({
        transaction: async <Result>(run: (tx: unknown) => PromiseLike<Result>) => await run(tx),
      });
    },
  };
});

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const context = { waitUntil: () => undefined };
const connectionString = 'postgres://unused';

const input: BotTokenInput = {
  environment: 'development',
  workload: 'bouncer-watch',
  accountId: 'bot-internal-bouncer-watch',
  orgId: ORG,
  scope: KILO_GATEWAY_INFERENCE_SCOPE,
  lifetimeSeconds: 3600,
};

const memberOrgs = (): OrgsDirectory => async () => ({
  outcome: 'ok',
  authority_version: 7,
  organizations: [{ id: ORG, name: 'Test org', role: 'member', ssoEnforcement: 'off' }],
});

beforeEach(() => {
  state.checkouts = 0;
  state.events.length = 0;
  state.queries.length = 0;
  state.precheck = { account_status: 'active', revoked: false, fenced: false };
});

describe('botTokenAccess', () => {
  it('checks out only after validation and org lookup', async () => {
    const orgs = vi.fn(async () => {
      state.events.push('orgs');
      return await memberOrgs()({ appUserId: input.accountId, appOrganizationId: ORG });
    });
    const access = botTokenAccess(connectionString, context, orgs);

    const result = await access(async store => {
      state.events.push('mint');
      return await store.mint(input);
    });

    expect(result.outcome).toBe('issued');
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(state.events).toEqual(['mint', 'orgs', 'checkout']);
    expect(state.checkouts).toBe(1);
  });

  it('opens no connection and makes no org lookup for invalid input', async () => {
    const orgs = vi.fn(memberOrgs());
    const access = botTokenAccess(connectionString, context, orgs);

    const invalid: Partial<BotTokenInput>[] = [
      { lifetimeSeconds: 59 },
      { lifetimeSeconds: 3601 },
      { lifetimeSeconds: 120.5 },
      { scope: 'Kilo-Gateway:inference' },
      { accountId: 'oauth/user-1' },
      { workload: 'Bouncer Watch' },
    ];
    for (const overrides of invalid) {
      await expect(access(store => store.mint({ ...input, ...overrides }))).rejects.toMatchObject({
        name: 'IdentityStoreError',
        failure: 'permanent',
        sqlState: '22023',
      });
    }

    expect(orgs).not.toHaveBeenCalled();
    expect(state.checkouts).toBe(0);
  });

  it('propagates an org lookup failure without opening a connection', async () => {
    const failure = new Error('orgs unavailable');
    const access = botTokenAccess(connectionString, context, async () => {
      throw failure;
    });

    await expect(access(store => store.mint(input))).rejects.toBe(failure);
    expect(state.checkouts).toBe(0);
  });

  it('skips orgs for a pinned CI bot and checks out after validation', async () => {
    const workload = 'ci-kilocode-docs-sync';
    const accountId = gatewayCiBotAccountId(workload);
    if (accountId === undefined) throw new Error('registered CI bot');
    const orgs = vi.fn(memberOrgs());
    const access = botTokenAccess(connectionString, context, orgs);
    const ciInput: BotTokenInput = {
      ...input,
      accountId,
      workload,
      orgId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      lifetimeSeconds: 600,
    };

    await expect(
      access(store => store.mint({ ...ciInput, lifetimeSeconds: 59 }))
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '22023',
    });
    expect(state.checkouts).toBe(0);

    const result = await access(store => store.mint(ciInput));
    expect(result.outcome).toBe('issued');
    expect(orgs).not.toHaveBeenCalled();
    expect(state.checkouts).toBe(1);
  });

  it('refuses unavailable membership as retryable in the transaction', async () => {
    const access = botTokenAccess(connectionString, context, async () => ({ outcome: 'retry' }));

    await expect(access(store => store.mint(input))).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(state.checkouts).toBe(1);
  });
});

describe('mint transaction queries', () => {
  it('uses the shared subject lock and one post-lock pre-check with one accounts reference', async () => {
    const access = botTokenAccess(connectionString, context, memberOrgs());

    await expect(access(store => store.mint(input))).resolves.toMatchObject({
      outcome: 'issued',
    });

    expect(state.queries).toHaveLength(3);
    const [lock, precheck, audit] = state.queries;
    expect(lock?.sql).toContain('pg_advisory_xact_lock_shared');
    expect(lock?.sql).not.toMatch(/pg_advisory_xact_lock\(/);
    expect(lock?.sql).not.toContain('authority_holds');
    expect(precheck?.sql).toContain('authority_holds');
    expect(precheck?.sql).toContain('subject_operations');
    expect(precheck?.sql).toContain('a.revoked_before');
    expect(precheck?.params).toContain('7');
    expect(precheck?.sql.match(/"accounts"/g)).toHaveLength(1);
    expect(audit?.sql).toContain('INSERT INTO');
  });

  it('filters subject tombstone revocation to revoking operations and newer unblocks', async () => {
    const access = botTokenAccess(connectionString, context, memberOrgs());

    await expect(access(store => store.mint(input))).resolves.toMatchObject({
      outcome: 'issued',
    });

    const precheck = state.queries[1];
    expect(precheck?.sql).toContain("t.reason = 'account_deleted'");
    expect(precheck?.sql).toContain(
      "t.operation in ('revoke', 'credential_reset_sync', 'workos_relink_sync')"
    );
    expect(precheck?.sql).toContain("u.operation = 'unblock'");
    expect(precheck?.sql).toContain('u.source_version > t.source_version');
  });

  it('omits the subject_operations fence when membership has no authorityVersion', async () => {
    const workload = 'ci-kilocode-docs-sync';
    const accountId = gatewayCiBotAccountId(workload);
    if (accountId === undefined) throw new Error('registered CI bot');
    const access = botTokenAccess(connectionString, context, vi.fn(memberOrgs()));

    await expect(
      access(store =>
        store.mint({
          ...input,
          accountId,
          workload,
          orgId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
        })
      )
    ).resolves.toMatchObject({ outcome: 'issued' });

    const precheck = state.queries[1];
    expect(precheck?.sql).toContain('authority_holds');
    expect(precheck?.sql).not.toContain('subject_operations');
    expect(precheck?.params).not.toContain('7');
  });

  it('folds the version fence when authorityVersion is 0', async () => {
    const orgs: OrgsDirectory = async () => ({
      outcome: 'ok',
      authority_version: 0,
      organizations: [{ id: ORG, name: 'Test org', role: 'member', ssoEnforcement: 'off' }],
    });
    const access = botTokenAccess(connectionString, context, orgs);

    await expect(access(store => store.mint(input))).resolves.toMatchObject({ outcome: 'issued' });

    const precheck = state.queries[1];
    expect(precheck?.sql).toContain('subject_operations');
    expect(precheck?.params).toContain('0');
  });

  it('refuses a fenced pre-check as retryable before reading account denial or writing audit', async () => {
    state.precheck = { account_status: 'disabled', revoked: true, fenced: true };
    const access = botTokenAccess(connectionString, context, memberOrgs());

    await expect(access(store => store.mint(input))).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(state.queries).toHaveLength(2);
    expect(state.queries[1]?.sql).toContain('authority_holds');
  });
});

describe('identityStoreBotTokens', () => {
  it('runs the mint inside the supplied transaction', async () => {
    let transactions = 0;
    const store = identityStoreBotTokens(
      {
        transaction: async <Result>(work: (tx: unknown) => PromiseLike<Result>) => {
          transactions += 1;
          return await work(tx);
        },
      } as never,
      memberOrgs()
    );

    expect((await store.mint(input)).outcome).toBe('issued');
    expect(transactions).toBe(1);
    expect(state.checkouts).toBe(0);
    expect(state.queries).toHaveLength(3);
  });
});
