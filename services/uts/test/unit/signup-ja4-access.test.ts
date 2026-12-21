import {
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_ENDPOINTS,
  firstPartyClient,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdentityStoreSession, IdentityStore, type WaitUntil } from '../../src/db/client';
import { readConfig, type Env, type UtsConfig } from '../../src/env';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInMethods } from '../../src/signin/flows';
import { signInHandoff } from '../../src/signin/handoff';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import { SESSION_COOKIE } from '../../src/signin/session';
import type { SignInAccess, SignInStore } from '../../src/signin/store';
import {
  signupJa4Access,
  signupJa4CookieName,
  signupJa4ForProof,
  signupJa4HashOfReturn,
} from '../../src/signin/signup/ja4';
import type * as Credentials from '../../src/token/credentials';
import { signInInput } from '../secrets-support';

const sha256Delay = vi.hoisted(() => ({ millis: 0 }));

vi.mock('../../src/token/credentials', async importOriginal => {
  const actual = await importOriginal<typeof Credentials>();
  return {
    ...actual,
    sha256: async (value: string) => {
      if (sha256Delay.millis > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, sha256Delay.millis));
      }
      return actual.sha256(value);
    },
  };
});

const CONNECTION_STRING = 'postgres://user@127.0.0.1:5432/db';
const TX_HASH = new Uint8Array(32).fill(1);
const BINDER_HASH = new Uint8Array(32).fill(2);

type RecordedQuery = { text: string; values: readonly unknown[]; arrayRowMode: boolean };

let queries: RecordedQuery[] = [];
let ends = 0;
let connects = 0;
let onQuery: ((query: RecordedQuery) => Promise<void> | void) | undefined;
let onConnect: (() => Promise<void> | void) | undefined;

function queryParts(arg: unknown, values?: readonly unknown[]): RecordedQuery {
  if (typeof arg === 'string') return { text: arg, values: values ?? [], arrayRowMode: false };
  const query = arg as { text?: string; values?: readonly unknown[]; rowMode?: string };
  return {
    text: query.text ?? '',
    values: query.values ?? values ?? [],
    arrayRowMode: query.rowMode === 'array',
  };
}

function collector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

beforeEach(() => {
  queries = [];
  ends = 0;
  connects = 0;
  onQuery = undefined;
  onConnect = undefined;
  sha256Delay.millis = 0;
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    connects += 1;
    if (onConnect !== undefined) await onConnect();
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    ends += 1;
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const query = queryParts(arg, values);
    queries.push(query);
    const text = query.text;
    const returning = text.toLowerCase().includes('returning');
    const command =
      text === 'COMMIT'
        ? 'COMMIT'
        : text.startsWith('BEGIN')
          ? 'BEGIN'
          : text.trimStart().startsWith('insert')
            ? 'INSERT'
            : 'UPDATE';
    const result = {
      command,
      rowCount: command === 'UPDATE' || command === 'INSERT' ? 1 : 0,
      rows: returning ? [query.arrayRowMode ? ['fake_ja4'] : { ja4: 'fake_ja4' }] : [],
      fields: [],
    };
    const hook = onQuery?.(query);
    return hook === undefined ? Promise.resolve(result) : hook.then(() => result);
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('IdentityStore transaction statement timeout', () => {
  it('keeps the default BEGIN batch unchanged and batches a custom statement timeout', async () => {
    const recorded: string[] = [];
    const client = {
      query: async (arg: unknown) => {
        const text = typeof arg === 'string' ? arg : (arg as { text: string }).text;
        recorded.push(text);
        return {
          rows: [],
          fields: [],
          rowCount: 0,
          command: text === 'COMMIT' ? 'COMMIT' : 'BEGIN',
        };
      },
    };
    const store = new IdentityStore(client as unknown as pg.Client);

    await store.transaction(async () => undefined);
    await store.transaction(async () => undefined, { statementTimeoutMillis: 250 });

    expect(recorded).toHaveLength(4);
    expect(recorded[0]).toBe(`BEGIN;
  SET LOCAL statement_timeout = '5s';
  SET LOCAL lock_timeout = '1s';
  SET LOCAL idle_in_transaction_session_timeout = '10s';
  SET LOCAL transaction_timeout = '10s'`);
    expect(recorded[1]).toBe('COMMIT');
    expect(recorded[2]).toContain("SET LOCAL statement_timeout = '250ms'");
    expect(recorded[2].startsWith('BEGIN;')).toBe(true);
    expect(recorded[3]).toBe('COMMIT');
    expect(recorded.filter(text => text.includes('SET LOCAL'))).toHaveLength(2);
  });

  it('batches a custom lock timeout into BEGIN and rejects invalid values', async () => {
    const recorded: string[] = [];
    const client = {
      query: async (arg: unknown) => {
        const text = typeof arg === 'string' ? arg : (arg as { text: string }).text;
        recorded.push(text);
        return {
          rows: [],
          fields: [],
          rowCount: 0,
          command: text === 'COMMIT' ? 'COMMIT' : 'BEGIN',
        };
      },
    };
    const store = new IdentityStore(client as unknown as pg.Client);

    for (const invalid of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      await expect(
        store.transaction(async () => undefined, { lockTimeoutMillis: invalid })
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(recorded).toEqual([]);

    await store.transaction(async () => undefined, { lockTimeoutMillis: 500 });
    await store.transaction(async () => undefined, { lockTimeoutMillis: 2_147_483_647 });
    expect(recorded).toHaveLength(4);
    expect(recorded[0]).toContain("SET LOCAL lock_timeout = '500ms'");
    expect(recorded[0].startsWith('BEGIN;')).toBe(true);
    expect(recorded[2]).toContain("SET LOCAL lock_timeout = '2147483647ms'");
    expect(recorded[3]).toBe('COMMIT');
  });

  it('rejects invalid statement timeouts before querying or making the store unusable', async () => {
    let queryCount = 0;
    const client = {
      query: async (arg: unknown) => {
        queryCount += 1;
        const text = typeof arg === 'string' ? arg : (arg as { text: string }).text;
        return {
          rows: [],
          fields: [],
          rowCount: 0,
          command: text === 'COMMIT' ? 'COMMIT' : 'BEGIN',
        };
      },
    };
    const store = new IdentityStore(client as unknown as pg.Client);

    for (const invalid of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2_147_483_648,
      Number.MAX_SAFE_INTEGER,
      1e21,
    ]) {
      await expect(
        store.transaction(async () => undefined, { statementTimeoutMillis: invalid })
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(queryCount).toBe(0);

    await expect(
      store.transaction(async () => 'ok', { statementTimeoutMillis: 2_147_483_647 })
    ).resolves.toBe('ok');
    await expect(
      store.transaction(async () => 'ok', { statementTimeoutMillis: 250 })
    ).resolves.toBe('ok');
    expect(queryCount).toBe(4);
  });
});

describe('signupJa4Access database round trips', () => {
  it.each(['register', 'bind', 'read'] as const)(
    '%s runs exactly three client queries with the statement timeout in BEGIN',
    async operation => {
      const { context, promises } = collector();
      const access = signupJa4Access(CONNECTION_STRING, context);

      if (operation === 'register') {
        await access.register(TX_HASH, 'fake_ja4');
      } else if (operation === 'bind') {
        expect(await access.bind(TX_HASH, BINDER_HASH)).toBe(true);
      } else {
        expect(await access.read(TX_HASH, BINDER_HASH)).toBe('fake_ja4');
      }
      await Promise.all(promises);

      expect(queries).toHaveLength(3);
      expect(queries[0].text).toContain("SET LOCAL statement_timeout = '250ms'");
      expect(queries[0].text.startsWith('BEGIN;')).toBe(true);
      expect(queries[1].text).toMatch(operation === 'register' ? /^\s*insert\b/i : /^\s*update\b/i);
      expect(queries[1].text).not.toContain('SET LOCAL');
      expect(queries[2].text).toBe('COMMIT');
      expect(ends).toBe(1);
    }
  );
});

describe('signupJa4Access socket deadlines', () => {
  it('aborts a hung connect at 200ms and releases its in-flight slot', async () => {
    vi.useFakeTimers();
    const { context, promises } = collector();
    onConnect = () => new Promise(() => undefined);
    const access = signupJa4Access(CONNECTION_STRING, context);

    const pending = access.register(TX_HASH, 'fake_ja4');
    const outcome = pending.then(
      () => null,
      (error: unknown) => error
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(199);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    await Promise.all(promises);
    expect(ends).toBe(1);

    onConnect = undefined;
    onQuery = undefined;
    await expect(access.register(TX_HASH, 'fake_ja4')).resolves.toBeUndefined();
    expect(ends).toBe(2);
  });

  it('aborts a hung statement at 300ms, ends the client, and releases its in-flight slot', async () => {
    vi.useFakeTimers();
    const { context, promises } = collector();
    const entered = Promise.withResolvers<void>();
    onQuery = query => {
      if (query.text.startsWith('BEGIN')) {
        entered.resolve();
        return new Promise(() => undefined);
      }
      return undefined;
    };
    const access = signupJa4Access(CONNECTION_STRING, context);

    const pending = access.register(TX_HASH, 'fake_ja4');
    const outcome = pending.then(
      () => null,
      (error: unknown) => error
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await entered.promise;
    await vi.advanceTimersByTimeAsync(299);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    await Promise.all(promises);
    expect(ends).toBe(1);

    onQuery = undefined;
    await expect(access.register(TX_HASH, 'fake_ja4')).resolves.toBeUndefined();
    expect(ends).toBe(2);
  });

  it('uses a session deadline for an access with no per-call override', async () => {
    vi.useFakeTimers();
    const { context, promises } = collector();
    const entered = Promise.withResolvers<void>();
    onQuery = query => {
      if (query.text.startsWith('BEGIN')) {
        entered.resolve();
        return new Promise(() => undefined);
      }
      return undefined;
    };
    const session = createIdentityStoreSession(CONNECTION_STRING, context, {
      operationDeadlineMillis: 30,
    });
    const pending = session.scope(() =>
      session.access(store => store.transaction(async () => 'never'))
    );
    const outcome = pending.then(
      () => null,
      (error: unknown) => error
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await entered.promise;
    await vi.advanceTimersByTimeAsync(29);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    await Promise.all(promises);
    expect(connects).toBe(1);
    expect(ends).toBe(1);
  });

  it('reuses one pg.Client connection between session read and JA4 bind on GET /authorize', async () => {
    const { context, promises } = collector();
    const config = readConfig({
      UTS_ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      PAT_LOOKUP_CONNECTIONS: '10',
      WEBAUTHN_RP_ID: 'app.kilo.ai',
      WEBAUTHN_ORIGINS: 'https://app.kilo.ai',
    } as unknown as Env);
    const settings = readSignInConfig(
      signInInput({
        SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
        SIGNIN_WORKOS_API_KEY: 'sk_test',
        SIGNIN_EMAIL_HASH_KEY: 'A'.repeat(43),
      }),
      config
    );
    const webClient = firstPartyClient(KILO_WEB_CLIENT_ID);
    if (webClient?.kind !== 'confidential_web') throw new Error('missing Web client');
    const callback = webClient.redirectUris.production[0];
    const session = createIdentityStoreSession(CONNECTION_STRING, context);
    const signIn: SignInAccess = work =>
      session.access(() => work({ readSession: async () => null } as unknown as SignInStore));
    const signupJa4 = signupJa4Access(CONNECTION_STRING, context, session);
    const methods: SignInMethods = {
      config,
      settings,
      store: work => work({} as ProviderSignInStore),
      signupJa4,
      email: { status: 'off' },
    };
    const deps: SignInDeps = {
      config,
      signIn,
      methods,
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };
    const returnTo = `${UTS_AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: KILO_WEB_CLIENT_ID,
      redirect_uri: callback,
      code_challenge_method: 'S256',
      state: 'A'.repeat(43),
      code_challenge: 'B'.repeat(43),
    }).toString()}`;
    const request = new Request(new URL(returnTo, config.endpoints.issuer), {
      headers: {
        Cookie: `${SESSION_COOKIE}=${'C'.repeat(43)}`,
        'CF-Connecting-IP': '203.0.113.77',
      },
    });
    const pending: PendingAuthorization = {
      client: { kind: 'confidential_web', clientId: KILO_WEB_CLIENT_ID, name: 'Kilo Web' },
      redirectUri: callback,
      orgHint: null,
      scopes: ['openid'],
      audiences: ['kilo-api'],
    };

    const result = await signInHandoff(deps, null)(request, pending);
    await Promise.all(promises);

    expect(result.status).toBe('interaction');
    expect(connects).toBe(1);
    expect(ends).toBe(1);
    expect(queries.filter(query => query.text.startsWith('BEGIN'))).toHaveLength(1);
    expect(queries.filter(query => query.text.startsWith('BEGIN'))[0]?.text).toContain(
      "SET LOCAL statement_timeout = '250ms'"
    );
  });

  it('leaves the outer signal budget after setup, connect, and operation deadlines', async () => {
    vi.useFakeTimers();
    const { context, promises } = collector();
    const config: Pick<UtsConfig, 'endpoints' | 'environment'> = {
      endpoints: UTS_ENDPOINTS.production,
      environment: 'production',
    };
    const webClient = firstPartyClient(KILO_WEB_CLIENT_ID);
    if (webClient?.kind !== 'confidential_web') throw new Error('missing Web client');
    const callback = webClient.redirectUris.production[0];
    const returnTo = `${UTS_AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: KILO_WEB_CLIENT_ID,
      redirect_uri: callback,
      code_challenge_method: 'S256',
      state: 'A'.repeat(43),
      code_challenge: 'B'.repeat(43),
    }).toString()}`;
    const hash = signupJa4HashOfReturn(config, returnTo);
    if (hash === null) throw new Error('return target does not identify a Web transaction');
    const cookieName = signupJa4CookieName(await hash);
    const binder = 'C'.repeat(43);

    // Hashing (~120ms) + connect (~190ms) + statement (~220ms) exceeds the old 500ms outer
    // budget while staying inside both inner deadlines (200ms connect, 300ms operation).
    sha256Delay.millis = 60;
    onConnect = () => new Promise<void>(resolve => setTimeout(resolve, 190));
    onQuery = query =>
      /^\s*update\b/i.test(query.text)
        ? new Promise<void>(resolve => setTimeout(resolve, 220))
        : undefined;
    const access = signupJa4Access(CONNECTION_STRING, context);
    const pending = signupJa4ForProof(access, config, returnTo, name =>
      name === cookieName ? binder : null
    );
    const unsettled = Symbol('unsettled');
    let value: string | undefined | typeof unsettled = unsettled;
    void pending.then(result => {
      value = result;
    });

    await vi.advanceTimersByTimeAsync(501);
    expect(value).toBe(unsettled);
    await vi.advanceTimersByTimeAsync(30);
    expect(value).toBe('fake_ja4');
    await Promise.all(promises);
    expect(ends).toBe(1);
  });
});
