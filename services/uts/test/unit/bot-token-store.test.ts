import {
  gatewayCiBotAccountId,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BotTokenInput,
  botTokenAccess,
  identityStoreBotTokens,
} from '../../src/bot-token/store';
import type * as DbClientModule from '../../src/db/client';
import type { OrgsDirectory } from '../../src/sso-authority/ports';

const state = vi.hoisted(() => ({
  checkouts: 0,
  events: [] as string[],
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
  execute: async () => ({
    rows: [{ account_status: 'active', revoked: false, held: false }],
  }),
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
        transaction: async <Result>(run: (tx: unknown) => PromiseLike<Result>) =>
          await run(tx),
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
  });
});
