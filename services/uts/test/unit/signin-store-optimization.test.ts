import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { DeviceAuthorityPrefetchMissing } from '../../src/signin/device/exchange-store';
import type * as ExchangeStore from '../../src/signin/device/exchange-store';
import {
  identityStoreSignIn,
  signInAccess,
  type SignInInput,
  type SignInStore,
  type StepUpInput,
} from '../../src/signin/store';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import { AuthorityFixture } from '../db/sso-stub';

const exchangeDeviceCodeMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/signin/device/exchange-store', async importOriginal => {
  const actual = await importOriginal<typeof ExchangeStore>();
  return { ...actual, exchangeDeviceCode: exchangeDeviceCodeMock };
});

const ACCOUNT_ID = 'oauth/optimization-user';
const ORG_ID = '4a091774-1b6e-49c9-9e13-899dffac2452';
const DEVICE_CODE_ID = '7c1e7f1e-6a4e-4d4e-9c1e-000000000001';
const SESSION_TOKEN = new Uint8Array(32).fill(1);
const USER_CODE_HASH = new Uint8Array(32).fill(2);
const OTHER_HASH = new Uint8Array(32).fill(3);
const CONNECTION = 'conn_session';

type RecordedQuery = { text: string; values: readonly unknown[] };

function fakeDb(respond: (query: RecordedQuery) => unknown[] | undefined = () => undefined) {
  const queries: RecordedQuery[] = [];
  const client = {
    async query(
      config: { text: string; values?: readonly unknown[] } | string,
      values?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : config.text;
      const query: RecordedQuery = {
        text,
        values: values ?? (typeof config === 'string' ? [] : (config.values ?? [])),
      };
      queries.push(query);
      const rows = respond(query) ?? [];
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
  return { db, queries };
}

function dreamStore(
  options: {
    drizzle?: (work: (db: UtsDb) => PromiseLike<unknown>, call: number) => Promise<unknown>;
    transaction?: (work: (db: UtsDb) => PromiseLike<unknown>, call: number) => Promise<unknown>;
  } = {}
) {
  const calls = { drizzle: 0, transaction: 0 };
  const store = {
    drizzle: async (work: (db: UtsDb) => PromiseLike<unknown>) => {
      calls.drizzle++;
      return options.drizzle ? await options.drizzle(work, calls.drizzle) : null;
    },
    transaction: async (work: (db: UtsDb) => PromiseLike<unknown>) => {
      calls.transaction++;
      return options.transaction ? await options.transaction(work, calls.transaction) : [];
    },
  } as unknown as IdentityStore;
  return { store, calls };
}

function drizzleStore(respond: (query: RecordedQuery) => unknown[] | undefined = () => undefined) {
  const { db, queries } = fakeDb(respond);
  const { store, calls } = dreamStore({
    drizzle: async work => await work(db),
    transaction: async () => {
      throw new Error('transaction-sentinel');
    },
  });
  return { store, calls, queries };
}

async function ignoredStepUp(signIn: SignInStore, sessionTokenHash: Uint8Array): Promise<void> {
  try {
    await signIn.completeStepUp({ sessionTokenHash } as StepUpInput);
  } catch (error) {
    if (!(error instanceof Error && error.message === 'transaction-sentinel')) throw error;
  }
}

/** Resolves only after `parties` callers have reached the barrier, so a sequential caller deadlocks. */
function deferredBarrier(parties: number) {
  let reached = 0;
  let release!: () => void;
  const done = new Promise<void>(resolve => {
    release = resolve;
  });
  return {
    reach: async (): Promise<void> => {
      reached += 1;
      if (reached === parties) release();
      await done;
    },
  };
}

function ssoRecorder(outcome: 'not_found' | 'retry' = 'not_found') {
  const calls: unknown[] = [];
  const sso: SsoAuthority = async input => {
    calls.push(input);
    return outcome === 'retry' ? { outcome: 'retry' } : { outcome: 'not_found' };
  };
  return { calls, sso };
}

function fixturePorts() {
  const fixture = new AuthorityFixture().member(ACCOUNT_ID, ORG_ID);
  return { fixture };
}

afterEach(() => {
  vi.restoreAllMocks();
  exchangeDeviceCodeMock.mockReset();
});

describe('SignInStore optimization', () => {
  it('answers pending device-code exchanges without reading a binding or external authority', async () => {
    exchangeDeviceCodeMock.mockResolvedValueOnce({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    const { db } = fakeDb();
    const { store, calls } = dreamStore({
      drizzle: async work => await work(db),
      transaction: async work => await work(db),
    });
    const { calls: ssoCalls, sso } = ssoRecorder();
    const { fixture } = fixturePorts();
    let orgCalls = 0;
    const orgs: OrgsDirectory = async input => {
      orgCalls++;
      return await fixture.orgs(input);
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });
    const result = await signIn.exchangeDeviceCode({
      environment: 'development',
      deviceCodeHash: OTHER_HASH,
      clientId: 'kilo-cli',
      refreshTokenHash: OTHER_HASH,
      scopes: null,
      resources: null,
    });
    expect(result).toEqual({ outcome: 'authorization_pending', feedEntries: [] });
    expect(calls).toEqual({ drizzle: 0, transaction: 1 });
    expect(ssoCalls).toEqual([]);
    expect(orgCalls).toBe(0);
  });

  it('retries an approved organization device-code exchange without re-reading its binding', async () => {
    const issued = { outcome: 'issued' } as never;
    exchangeDeviceCodeMock
      .mockRejectedValueOnce(new DeviceAuthorityPrefetchMissing(ACCOUNT_ID, ORG_ID, false))
      .mockResolvedValueOnce(issued);
    const { db } = fakeDb();
    const { store, calls } = dreamStore({
      drizzle: async work => await work(db),
      transaction: async work => await work(db),
    });
    const { calls: ssoCalls, sso } = ssoRecorder();
    const { fixture } = fixturePorts();
    let orgCalls = 0;
    const orgs: OrgsDirectory = async input => {
      orgCalls++;
      return await fixture.orgs(input);
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });
    const result = await signIn.exchangeDeviceCode({
      environment: 'development',
      deviceCodeHash: OTHER_HASH,
      clientId: 'kilo-cli',
      refreshTokenHash: OTHER_HASH,
      scopes: null,
      resources: null,
    });
    expect(result).toBe(issued);
    expect(calls).toEqual({ drizzle: 0, transaction: 2 });
    expect(orgCalls).toBe(1);
    expect(ssoCalls).toEqual([]);
  });

  it('resolves a personal binding once after an approved exchange rolls back', async () => {
    const issued = { outcome: 'issued' } as never;
    exchangeDeviceCodeMock
      .mockRejectedValueOnce(new DeviceAuthorityPrefetchMissing(ACCOUNT_ID, null, false))
      .mockResolvedValueOnce(issued);
    const { db, queries } = fakeDb(query => {
      if (query.text.includes('from "uts"."device_codes"')) {
        return [[ACCOUNT_ID, null, ['gateway:models.read'], 'conn_personal', 'user@plain.example']];
      }
      return [];
    });
    const { store, calls } = dreamStore({
      drizzle: async work => await work(db),
      transaction: async work => await work(db),
    });
    const { calls: ssoCalls, sso } = ssoRecorder();
    const signIn = identityStoreSignIn(store, sso);
    const result = await signIn.exchangeDeviceCode({
      environment: 'development',
      deviceCodeHash: OTHER_HASH,
      clientId: 'kilo-cli',
      refreshTokenHash: OTHER_HASH,
      scopes: null,
      resources: null,
    });
    expect(result).toBe(issued);
    expect(calls).toEqual({ drizzle: 1, transaction: 2 });
    expect(queries).toHaveLength(1);
    expect(ssoCalls).toEqual([
      { kind: 'connection', workosConnectionId: 'conn_personal' },
      { kind: 'domain', domain: 'plain.example' },
    ]);
  });

  it('runs read-only and single-statement store methods without explicit transactions', async () => {
    const drizzleMethods: Array<[string, (store: SignInStore) => Promise<unknown>]> = [
      [
        'createEmailChallenge',
        store =>
          store.createEmailChallenge({
            stateHash: SESSION_TOKEN,
            binderHash: USER_CODE_HASH,
            returnTo: '/device',
          }),
      ],
      [
        'consumeEmailChallenge',
        store =>
          store.consumeEmailChallenge({ stateHash: SESSION_TOKEN, binderHash: USER_CODE_HASH }),
      ],
      [
        'readSecretCrudConfirmation',
        store =>
          store.readSecretCrudConfirmation({
            sessionTokenHash: SESSION_TOKEN,
            challengeHash: USER_CODE_HASH,
          }),
      ],
      [
        'readDeviceEntrySession',
        store => store.readDeviceEntrySession(SESSION_TOKEN, 'app.example.com'),
      ],
      ['cliOrgPreflight', store => store.cliOrgPreflight(SESSION_TOKEN, ORG_ID)],
      ['readSession', store => store.readSession(SESSION_TOKEN)],
    ];
    for (const [name, call] of drizzleMethods) {
      const { store, calls } = dreamStore({
        drizzle: async () => {
          throw new Error('drizzle-sentinel');
        },
        transaction: async () => {
          throw new Error('transaction-sentinel');
        },
      });
      const signIn = identityStoreSignIn(store, null);
      await expect(call(signIn), name).rejects.toThrow('drizzle-sentinel');
      expect(calls.transaction, name).toBe(0);
      expect(calls.drizzle, name).toBe(1);
    }

    const selectedStore = dreamStore({
      drizzle: async () => {
        throw new Error('drizzle-sentinel');
      },
      transaction: async () => {
        throw new Error('transaction-sentinel');
      },
    });
    await expect(
      identityStoreSignIn(selectedStore.store, null).readSession(SESSION_TOKEN, {
        organizationId: ORG_ID,
        requireSso: false,
      })
    ).rejects.toThrow('transaction-sentinel');
    expect(selectedStore.calls).toEqual({ drizzle: 0, transaction: 1 });
  });

  it('short-circuits read-only session methods when the session pre-read finds no active row', async () => {
    const methods: Array<[string, (store: SignInStore) => Promise<unknown>, unknown]> = [
      ['readSession', store => store.readSession(SESSION_TOKEN), null],
      [
        'cliOrgPreflight',
        store => store.cliOrgPreflight(SESSION_TOKEN, ORG_ID),
        { kind: 'anonymous' },
      ],
      [
        'readDeviceEntrySession',
        store => store.readDeviceEntrySession(SESSION_TOKEN, 'app.example.com'),
        null,
      ],
      [
        'readSecretCrudConfirmation',
        store =>
          store.readSecretCrudConfirmation({
            sessionTokenHash: SESSION_TOKEN,
            challengeHash: USER_CODE_HASH,
          }),
        { outcome: 'no_session' },
      ],
    ];
    for (const [name, call, expected] of methods) {
      const { calls, sso } = ssoRecorder();
      const { store, calls: storeCalls } = dreamStore();
      const signIn = identityStoreSignIn(store, sso);
      expect(await call(signIn), name).toEqual(expected);
      expect(storeCalls.drizzle, name).toBe(1);
      expect(storeCalls.transaction, name).toBe(0);
      expect(calls, name).toEqual([]);
    }
  });

  it('reads a device approval connection once and runs organization and session authority together', async () => {
    const { fixture } = fixturePorts();
    const { store, calls, queries } = drizzleStore(query => {
      if (query.text.includes('"device_codes"') && query.text.includes('"browser_sessions"')) {
        return [[ACCOUNT_ID, ORG_ID, CONNECTION]];
      }
      return [];
    });
    const bothStarted = deferredBarrier(2);
    const orgs: OrgsDirectory = async input => {
      await bothStarted.reach();
      return await fixture.orgs(input);
    };
    const ssoInputs: unknown[] = [];
    const sso: SsoAuthority = async input => {
      ssoInputs.push(input);
      await bothStarted.reach();
      return await fixture.sso(input);
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });
    await expect(
      signIn.decideDeviceCode({
        environment: 'development',
        sessionTokenHash: SESSION_TOKEN,
        userCodeHash: USER_CODE_HASH,
        clientIp: null,
        source: 'typed',
        approve: true,
        deviceCodeId: DEVICE_CODE_ID,
        thirdParty: { orgId: ORG_ID, consent: [], scopes: (() => null) as never },
      })
    ).rejects.toThrow('transaction-sentinel');
    expect(calls).toEqual({ drizzle: 1, transaction: 1 });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain('"sso_connection_id"');
    expect(ssoInputs).toEqual([{ kind: 'connection', workosConnectionId: CONNECTION }]);
  });

  it('chains device-code authority off its target in parallel with session SSO', async () => {
    const { fixture } = fixturePorts();
    const { store, calls, queries } = drizzleStore(query => {
      if (query.text.includes('"device_codes"') && query.text.includes('"browser_sessions"')) {
        return [[ACCOUNT_ID, ORG_ID, CONNECTION]];
      }
      if (query.text.includes('from "uts"."browser_sessions"')) {
        return [[ACCOUNT_ID, CONNECTION]];
      }
      return [];
    });
    const bothStarted = deferredBarrier(2);
    const orgs: OrgsDirectory = async input => {
      await bothStarted.reach();
      return await fixture.orgs(input);
    };
    const ssoInputs: unknown[] = [];
    const sso: SsoAuthority = async input => {
      ssoInputs.push(input);
      await bothStarted.reach();
      return await fixture.sso(input);
    };
    const signIn = identityStoreSignIn(store, sso, { freshOrgs: orgs });
    await expect(
      signIn.readDeviceCode({
        userCodeHash: USER_CODE_HASH,
        sessionTokenHash: SESSION_TOKEN,
        clientIp: null,
        rpId: 'app.example.com',
      })
    ).rejects.toThrow('transaction-sentinel');
    expect(calls).toEqual({ drizzle: 2, transaction: 1 });
    expect(queries).toHaveLength(2);
    expect(queries.some(query => query.text.includes('"sso_connection_id"'))).toBe(true);
    expect(ssoInputs).toEqual([{ kind: 'connection', workosConnectionId: CONNECTION }]);
  });

  it('memoizes request-scoped session SSO, bounded by 16 entries and a 5s TTL', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const target = { accountId: ACCOUNT_ID, connection: CONNECTION };
    const { store, calls } = dreamStore({
      drizzle: async () => target,
      transaction: async () => {
        throw new Error('transaction-sentinel');
      },
    });
    const { calls: ssoCalls, sso } = ssoRecorder();
    const signIn = identityStoreSignIn(store, sso, { sessionSsoMemo: true });
    await ignoredStepUp(signIn, SESSION_TOKEN);
    expect(ssoCalls).toHaveLength(1);
    expect(calls.drizzle).toBe(1);

    now += 4_999;
    await ignoredStepUp(signIn, SESSION_TOKEN);
    expect(ssoCalls).toHaveLength(1);
    expect(calls.drizzle).toBe(1);

    now += 2;
    await ignoredStepUp(signIn, SESSION_TOKEN);
    expect(ssoCalls).toHaveLength(2);
    expect(calls.drizzle).toBe(2);

    const freshStore = dreamStore({
      drizzle: async () => target,
      transaction: async () => {
        throw new Error('transaction-sentinel');
      },
    });
    const fresh = ssoRecorder();
    const evicting = identityStoreSignIn(freshStore.store, fresh.sso, { sessionSsoMemo: true });
    const tokens = Array.from({ length: 17 }, (_, index) => new Uint8Array(32).fill(index + 1));
    for (const token of tokens) await ignoredStepUp(evicting, token);
    expect(fresh.calls).toHaveLength(17);
    await ignoredStepUp(evicting, tokens[1]!);
    expect(fresh.calls).toHaveLength(17);
    await ignoredStepUp(evicting, tokens[0]!);
    expect(fresh.calls).toHaveLength(18);
    await ignoredStepUp(evicting, tokens[16]!);
    expect(fresh.calls).toHaveLength(18);
  });

  it('never memoizes unavailable session SSO answers and stays opt-in outside signInAccess', async () => {
    const target = { accountId: ACCOUNT_ID, connection: CONNECTION };
    const unavailable = ssoRecorder('retry');
    const store = dreamStore({
      drizzle: async () => target,
      transaction: async () => {
        throw new Error('transaction-sentinel');
      },
    });
    const memo = identityStoreSignIn(store.store, unavailable.sso, { sessionSsoMemo: true });
    await ignoredStepUp(memo, SESSION_TOKEN);
    await ignoredStepUp(memo, SESSION_TOKEN);
    expect(unavailable.calls).toHaveLength(2);

    const directStore = dreamStore({
      drizzle: async () => target,
      transaction: async () => {
        throw new Error('transaction-sentinel');
      },
    });
    const direct = ssoRecorder();
    const directSignIn = identityStoreSignIn(directStore.store, direct.sso);
    await ignoredStepUp(directSignIn, SESSION_TOKEN);
    await ignoredStepUp(directSignIn, SESSION_TOKEN);
    expect(direct.calls).toHaveLength(2);
    expect(directStore.calls.drizzle).toBe(2);
  });

  it('invalidates memoized session SSO on endSession and completeSignIn', async () => {
    const target = { accountId: ACCOUNT_ID, connection: CONNECTION };
    const { calls: ssoCalls, sso } = ssoRecorder();
    let drizzleCall = 0;
    let completingSignIn = false;
    const { store } = dreamStore({
      drizzle: async () => {
        drizzleCall++;
        return drizzleCall === 3 ? { id: ACCOUNT_ID, email: null } : target;
      },
      transaction: async work => {
        if (completingSignIn) {
          completingSignIn = false;
          return await work({ execute: async () => ({ rows: [] }) } as unknown as UtsDb);
        }
        throw new Error('transaction-sentinel');
      },
    });
    const signIn = identityStoreSignIn(store, sso, { sessionSsoMemo: true });
    await ignoredStepUp(signIn, SESSION_TOKEN);
    expect(ssoCalls).toHaveLength(1);
    await expect(signIn.endSession('development', SESSION_TOKEN)).rejects.toThrow(
      'transaction-sentinel'
    );
    await ignoredStepUp(signIn, SESSION_TOKEN);
    expect(ssoCalls).toHaveLength(2);

    completingSignIn = true;
    const signedIn = await signIn.completeSignIn({
      passkeyId: 'passkey-1',
      challengeHash: OTHER_HASH,
      previousCount: 0n,
      newCount: 1n,
      backedUp: false,
      environment: 'development',
      sessionTokenHash: SESSION_TOKEN,
      network: {
        userAgent: null,
        clientIp: null,
        asn: null,
        country: null,
        city: null,
      },
    } satisfies SignInInput);
    expect(signedIn).toEqual({ outcome: 'challenge_used' });
    await ignoredStepUp(signIn, SESSION_TOKEN);
    expect(ssoCalls).toHaveLength(3);
  });

  it('enables session SSO memoization by default in signInAccess', async () => {
    const queries: RecordedQuery[] = [];
    const clients: number[] = [];
    let nextClient = 0;
    vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
      (this as unknown as { connectionId: number }).connectionId = ++nextClient;
      clients.push(nextClient);
    });
    vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async () => undefined);
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
      this: pg.Client,
      config: unknown,
      values?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : ((config as { text?: string }).text ?? '');
      const recordedValues =
        typeof config === 'string'
          ? (values ?? [])
          : ((config as { values?: readonly unknown[] }).values ?? values ?? []);
      queries.push({ text, values: recordedValues });
      if (text === 'COMMIT' || text === 'ROLLBACK') {
        return { rows: [], fields: [], command: text, rowCount: 0, oid: 0 };
      }
      if (/^\s*BEGIN\b/i.test(text)) {
        return { rows: [], fields: [], command: 'BEGIN', rowCount: 0, oid: 0 };
      }
      if (
        text.includes('"browser_sessions"') &&
        text.includes('"sso_connection_id"') &&
        !text.includes('"auth_time"')
      ) {
        return {
          rows: [[ACCOUNT_ID, CONNECTION]],
          fields: [],
          command: 'SELECT',
          rowCount: 1,
          oid: 0,
        };
      }
      return { rows: [], fields: [], command: 'SELECT', rowCount: 0, oid: 0 };
    } as never);
    const { calls: ssoCalls, sso } = ssoRecorder();
    const waitUntil = { waitUntil: () => undefined };
    const access = signInAccess('unused', waitUntil, sso);
    await access(async store => {
      await ignoredStepUp(store, SESSION_TOKEN);
      await ignoredStepUp(store, SESSION_TOKEN);
    });
    expect(clients).toHaveLength(1);
    expect(ssoCalls).toHaveLength(1);
    expect(
      queries.filter(
        query =>
          query.text.includes('"browser_sessions"') &&
          query.text.includes('"sso_connection_id"') &&
          !query.text.includes('"auth_time"')
      )
    ).toHaveLength(1);
  });
});
