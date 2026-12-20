import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import type * as DeviceExchangeStoreModule from '../../src/signin/device/exchange-store';
import { DeviceAuthorityPrefetchMissing } from '../../src/signin/device/exchange-store';
import { identityStoreSignIn } from '../../src/signin/store';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

const spies = vi.hoisted(() => ({
  exchangeDeviceCode: vi.fn(),
}));

vi.mock('../../src/signin/device/exchange-store', async importOriginal => {
  const actual = await importOriginal<typeof DeviceExchangeStoreModule>();
  return { ...actual, exchangeDeviceCode: spies.exchangeDeviceCode };
});

beforeEach(() => {
  spies.exchangeDeviceCode.mockReset();
});

const ACCOUNT = 'acct_1';
const CONNECTION = 'conn_1';
const ORG = '11111111-1111-4111-8111-111111111111';
const HASH = new Uint8Array(32).fill(7);

type QueryKind = 'sessionTarget' | 'deviceTarget' | 'other';

type FakeOptions = {
  query?: (kind: QueryKind) => unknown[] | Promise<unknown[]>;
  transaction?: (
    work: (database: unknown) => Promise<unknown>,
    database: unknown
  ) => unknown | Promise<unknown>;
};

function fakeStore(options: FakeOptions = {}) {
  const counts = { sessionTarget: 0, deviceTarget: 0, other: 0, drizzle: 0, transactions: 0 };
  const db = {
    select(fields?: Record<string, unknown>) {
      const builder = {
        from() {
          return builder;
        },
        innerJoin() {
          return builder;
        },
        leftJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        orderBy() {
          return builder;
        },
        limit() {
          return builder;
        },
        for() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          const kind: QueryKind =
            fields !== undefined && 'connection' in fields
              ? 'sessionTarget'
              : fields !== undefined && 'orgId' in fields
                ? 'deviceTarget'
                : 'other';
          counts[kind]++;
          return Promise.resolve()
            .then(() => options.query?.(kind) ?? [])
            .then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async execute() {
      counts.other++;
      return { rows: [], rowCount: 1 };
    },
  };
  const store = {
    drizzle: async (work: (database: unknown) => Promise<unknown>) => {
      counts.drizzle++;
      return await work(db);
    },
    transaction: async (work: (database: unknown) => Promise<unknown>) => {
      counts.transactions++;
      return options.transaction === undefined
        ? await work(db)
        : await options.transaction(work, db);
    },
  } as unknown as IdentityStore;
  return { store, counts };
}

function okResponse(connection = CONNECTION) {
  return {
    outcome: 'ok' as const,
    appOrganizationId: ORG,
    orgName: 'Org',
    workosOrganizationId: 'workos_org_1',
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: [],
    enforcement: 'off' as const,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = async (): Promise<void> => {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
};

describe('SignInStore query and transaction elimination', () => {
  it('does not pre-read deviceFamilyBinding for a pending device-code poll', async () => {
    const result = { outcome: 'authorization_pending', feedEntries: [] };
    const { store, counts } = fakeStore({ transaction: () => result });
    const signIn = identityStoreSignIn(store, null);

    await expect(signIn.exchangeDeviceCode({} as never)).resolves.toBe(result);
    expect(counts.transactions).toBe(1);
    expect(counts.drizzle).toBe(0);
  });

  it('resolves organization and connection SSO authority in parallel on retry without deviceFamilyBinding', async () => {
    let attempts = 0;
    const dispatches: unknown[][] = [];
    spies.exchangeDeviceCode.mockImplementation(async (...args: unknown[]) => {
      dispatches.push(args);
      return { outcome: 'issued' };
    });
    const { store, counts } = fakeStore({
      transaction: async work => {
        attempts++;
        if (attempts === 1)
          throw new DeviceAuthorityPrefetchMissing(ACCOUNT, ORG, false, CONNECTION);
        return await work({});
      },
    });
    const orgsDeferred = deferred<unknown>();
    let orgCalls = 0;
    const orgs: OrgsDirectory = async () => {
      orgCalls++;
      return (await orgsDeferred.promise) as Awaited<ReturnType<OrgsDirectory>>;
    };
    const connectionDeferred = deferred<unknown>();
    const ssoInputs: Parameters<SsoAuthority>[0][] = [];
    let connectionCalls = 0;
    const sso: SsoAuthority = async input => {
      ssoInputs.push(input);
      if (input.kind === 'connection') {
        connectionCalls++;
        return (await connectionDeferred.promise) as Awaited<ReturnType<SsoAuthority>>;
      }
      return { outcome: 'not_found' };
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });

    const pending = signIn.exchangeDeviceCode({} as never);
    await flush();
    expect(orgCalls).toBe(1);
    expect(connectionCalls).toBe(1);
    expect(counts.drizzle).toBe(0);
    orgsDeferred.resolve({
      outcome: 'ok',
      organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'optional' }],
    });
    connectionDeferred.resolve(okResponse(CONNECTION));
    await expect(pending).resolves.toEqual({ outcome: 'issued' });
    expect(attempts).toBe(2);
    expect(counts.transactions).toBe(2);
    expect(ssoInputs).toEqual([{ kind: 'connection', workosConnectionId: CONNECTION }]);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.[2]).toEqual({
      kind: 'member',
      organization: { id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'optional' },
      sso: { kind: 'not_checked' },
    });
    expect(dispatches[0]?.[4]).toEqual({
      kind: 'ok',
      appOrganizationId: ORG,
      orgName: 'Org',
      workosOrganizationId: 'workos_org_1',
      workosConnectionIds: [CONNECTION],
      workosConnectionId: CONNECTION,
      verifiedDomains: [],
      enforcement: 'off',
    });
  });

  it('resolves organization authority on retry without deviceFamilyBinding', async () => {
    let attempts = 0;
    const { store, counts } = fakeStore({
      transaction: () => {
        attempts++;
        if (attempts === 1) throw new DeviceAuthorityPrefetchMissing(ACCOUNT, ORG, false);
        return { outcome: 'issued' };
      },
    });
    let orgCalls = 0;
    const orgs: OrgsDirectory = async () => {
      orgCalls++;
      return {
        outcome: 'ok',
        organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' }],
      };
    };
    const sso: SsoAuthority = async () => ({ outcome: 'not_found' });
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });

    await expect(signIn.exchangeDeviceCode({} as never)).resolves.toEqual({ outcome: 'issued' });
    expect(attempts).toBe(2);
    expect(orgCalls).toBe(1);
    expect(counts.drizzle).toBe(0);
    expect(counts.transactions).toBe(2);
  });

  it('runs read-only and single-statement paths through drizzle without transactions', async () => {
    const { store, counts } = fakeStore();
    const signIn = identityStoreSignIn(store, null);

    const check = async (run: () => Promise<unknown>) => {
      counts.drizzle = 0;
      counts.transactions = 0;
      await run();
      expect(counts.transactions).toBe(0);
      expect(counts.drizzle).toBe(1);
    };

    await check(() => signIn.readSession(HASH));
    await check(() => signIn.cliOrgPreflight(HASH, ORG));
    await check(() =>
      signIn.createEmailChallenge({
        stateHash: new Uint8Array(32).fill(1),
        binderHash: new Uint8Array(32).fill(2),
        returnTo: 'https://app.example.com',
      })
    );
    await check(() =>
      signIn.consumeEmailChallenge({
        stateHash: new Uint8Array(32).fill(1),
        binderHash: new Uint8Array(32).fill(2),
      })
    );
    await check(() =>
      signIn.readSecretCrudConfirmation({
        sessionTokenHash: HASH,
        challengeHash: new Uint8Array(32).fill(3),
      })
    );
    await check(() => signIn.readDeviceEntrySession(HASH, 'app.example.com'));
  });

  it('keeps the transaction for readSession with a selected organization', async () => {
    const { store, counts } = fakeStore();
    const signIn = identityStoreSignIn(store, null);

    await signIn.readSession(HASH, { organizationId: ORG, requireSso: false });
    expect(counts.transactions).toBe(1);
    expect(counts.drizzle).toBe(0);
  });
});

describe('SignInStore device-code authority coalescing', () => {
  it('runs decideDeviceCode authorityFor concurrently with connection SSO', async () => {
    const orgsResult = deferred<unknown>();
    const { store, counts } = fakeStore({
      query: kind =>
        kind === 'sessionTarget'
          ? [{ accountId: ACCOUNT, connection: CONNECTION }]
          : kind === 'deviceTarget'
            ? [{ accountId: ACCOUNT, orgId: ORG }]
            : [],
      transaction: () => 'approved',
    });
    let orgCalls = 0;
    const orgs: OrgsDirectory = async () => {
      orgCalls++;
      return (await orgsResult.promise) as Awaited<ReturnType<OrgsDirectory>>;
    };
    let connectionCalls = 0;
    const sso: SsoAuthority = async input => {
      if (input.kind === 'connection') {
        connectionCalls++;
        return okResponse(input.workosConnectionId);
      }
      return { outcome: 'not_found' };
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });

    const decision = signIn.decideDeviceCode({
      userCodeHash: new Uint8Array(32).fill(1),
      sessionTokenHash: HASH,
      clientIp: null,
      environment: 'development',
      source: 'typed',
      approve: true,
      deviceCodeId: 'device-code-1',
    });
    await flush();
    expect(orgCalls).toBe(1);
    expect(connectionCalls).toBe(1);
    orgsResult.resolve({
      outcome: 'ok',
      organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' }],
    });
    await expect(decision).resolves.toBe('approved');
    expect(counts.sessionTarget).toBe(1);
    expect(counts.deviceTarget).toBe(1);
    expect(counts.transactions).toBe(1);
  });

  it('skips the device-code target and authority reads on approval without an active session', async () => {
    const { store, counts } = fakeStore({
      query: kind =>
        kind === 'sessionTarget'
          ? []
          : kind === 'deviceTarget'
            ? [{ accountId: ACCOUNT, orgId: ORG }]
            : [],
      transaction: () => 'approved',
    });
    let orgCalls = 0;
    const orgs: OrgsDirectory = async () => {
      orgCalls++;
      return { outcome: 'ok', organizations: [] };
    };
    const sso: SsoAuthority = async () => okResponse();
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });

    await expect(
      signIn.decideDeviceCode({
        userCodeHash: new Uint8Array(32).fill(1),
        sessionTokenHash: HASH,
        clientIp: null,
        environment: 'development',
        source: 'typed',
        approve: true,
        deviceCodeId: 'device-code-1',
      })
    ).resolves.toBe('approved');
    expect(counts.sessionTarget).toBe(1);
    expect(counts.deviceTarget).toBe(0);
    expect(orgCalls).toBe(0);
    expect(counts.transactions).toBe(1);
  });

  it('runs readDeviceCode authorityFor concurrently with connection SSO', async () => {
    const orgsResult = deferred<unknown>();
    const { store, counts } = fakeStore({
      query: kind =>
        kind === 'sessionTarget'
          ? [{ accountId: ACCOUNT, connection: CONNECTION }]
          : kind === 'deviceTarget'
            ? [{ accountId: ACCOUNT, orgId: ORG }]
            : [],
      transaction: () => ({ outcome: 'no_session' }),
    });
    let orgCalls = 0;
    const orgs: OrgsDirectory = async () => {
      orgCalls++;
      return (await orgsResult.promise) as Awaited<ReturnType<OrgsDirectory>>;
    };
    let connectionCalls = 0;
    const connectionResult = deferred<ReturnType<typeof okResponse>>();
    const sso: SsoAuthority = async input => {
      if (input.kind === 'connection') {
        connectionCalls++;
        return await connectionResult.promise;
      }
      return { outcome: 'not_found' };
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });

    const read = signIn.readDeviceCode({
      userCodeHash: new Uint8Array(32).fill(1),
      sessionTokenHash: HASH,
      clientIp: null,
      rpId: 'app.example.com',
    });
    await flush();
    expect(connectionCalls).toBe(1);
    expect(orgCalls).toBe(1);
    orgsResult.resolve({
      outcome: 'ok',
      organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' }],
    });
    connectionResult.resolve(okResponse());
    await expect(read).resolves.toEqual({ outcome: 'no_session' });
    expect(counts.sessionTarget).toBe(1);
    expect(counts.deviceTarget).toBe(1);
    expect(counts.transactions).toBe(1);
  });
});
