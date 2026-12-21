import {
  KILO_MOBILE_CLIENT_ID,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_NONCE_LABEL,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AttestationService } from '../../src/attest/gate';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess } from '../../src/grants/store';
import { handleNativeSignInRequest, type NativeSignInDeps } from '../../src/signin/native/routes';
import type { SignInMethods } from '../../src/signin/flows';
import type { SignInMailer } from '../../src/signin/email/mailer';
import { PROVIDER_SPECS, type ProviderSpec } from '../../src/signin/providers/specs';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import type { SignInAccess, SignInStore } from '../../src/signin/store';
import { base64url, sha256 } from '../../src/token/credentials';

const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const DPOP_JKT = 'A'.repeat(43);
const CODE_CHALLENGE = 'B'.repeat(43);
const EMAIL = 'user@example.com';

type QueryRecord = { clientId: number; text: string };

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryRecord[] = [];
let events: string[] = [];
let nextClientId = 0;

function queryText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  return (arg as { text?: string }).text ?? '';
}

function resetPgState(): void {
  clients = [];
  queries = [];
  events = [];
  nextClientId = 0;
}

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

async function drain(promises: Promise<unknown>[]): Promise<void> {
  while (promises.length > 0) {
    const batch = promises.splice(0);
    await Promise.all(batch);
  }
}

function probeFor(identityStore: IdentityStore): (name: string) => Promise<unknown> {
  return name => identityStore.rows({ text: `SELECT '${name}'`, values: [] }, z.object({}));
}

/** Every store method first runs one query on the identity-store connection of its call. */
function probed<Store extends object>(
  store: Store,
  probe: (name: string) => Promise<unknown>
): Store {
  const wrapped: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(store)) {
    if (typeof fn !== 'function') continue;
    wrapped[name] = async (...args: unknown[]) => {
      await probe(name);
      return await (fn as (...input: unknown[]) => Promise<unknown>)(...args);
    };
  }
  return wrapped as Store;
}

function providerStore(impl: Partial<ProviderSignInStore>): ProviderSignInStore {
  const unexpected = (name: string) => async (): Promise<never> => {
    throw new Error(`unexpected ${name}`);
  };
  return {
    startFlow: impl.startFlow ?? unexpected('startFlow'),
    settleEmailStart: impl.settleEmailStart ?? unexpected('settleEmailStart'),
    readFlow: impl.readFlow ?? unexpected('readFlow'),
    reserveExchangeAttempt: impl.reserveExchangeAttempt ?? unexpected('reserveExchangeAttempt'),
    consumeFlow: impl.consumeFlow ?? unexpected('consumeFlow'),
    completeFlow: impl.completeFlow ?? unexpected('completeFlow'),
    localSignInOwner: impl.localSignInOwner ?? unexpected('localSignInOwner'),
    startEmail: impl.startEmail ?? unexpected('startEmail'),
    verifyEmailCode: impl.verifyEmailCode ?? unexpected('verifyEmailCode'),
    readRecoveryDeadline: impl.readRecoveryDeadline ?? unexpected('readRecoveryDeadline'),
    completeEmailLink: impl.completeEmailLink ?? unexpected('completeEmailLink'),
    finishResolvedEmail: impl.finishResolvedEmail ?? unexpected('finishResolvedEmail'),
    readEmailLink: impl.readEmailLink ?? unexpected('readEmailLink'),
    beginSignUp: impl.beginSignUp ?? unexpected('beginSignUp'),
    readSignUp: impl.readSignUp ?? unexpected('readSignUp'),
    consumeSignUp: impl.consumeSignUp ?? unexpected('consumeSignUp'),
    completeSignUp: impl.completeSignUp ?? unexpected('completeSignUp'),
  };
}

const config = {
  environment: 'development',
  endpoints: { issuer: 'https://example.test' },
} as unknown as UtsConfig;

const settings = {
  providers: {},
  sso: { status: 'off' },
  emailHashKey: { status: 'off' },
  mail: { status: 'off' },
} as unknown as SignInMethods['settings'];

const EMAIL_ON: SignInMethods['email'] = {
  status: 'on',
  hashKey: new Uint8Array(32),
  delivery: { kind: 'recording', mailer: async () => 'sent' },
};

const ATTESTATION: AttestationService = {
  kind: 'unattested_development',
  store: { access: async () => undefined },
} as unknown as AttestationService;

/** A request whose client address is unique per call, so the anonymous write limit stays clear. */
let caller = 0;

function jsonRequest(path: string, body: unknown, method = 'POST'): Request {
  caller += 1;
  const clientIp = `10.${(caller >> 16) & 0xff}.${(caller >> 8) & 0xff}.${caller & 0xff}`;
  return new Request(`${config.endpoints.issuer}${path}`, {
    method,
    body: method === 'GET' ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': clientIp },
  });
}

function tokenBody() {
  return {
    client_id: KILO_MOBILE_CLIENT_ID,
    redirect_uri: MOBILE_REDIRECT,
    code_challenge: CODE_CHALLENGE,
    dpop_jkt: DPOP_JKT,
    scope: ['kilo-api:profile.read'],
    method: 'email_otp',
    email: EMAIL,
    code: '123456',
  };
}

function sessionDeps(
  session: IdentityStoreSession,
  options: {
    resolve?: SignInMethods['resolve'];
    mailer?: SignInMailer;
    settings?: SignInMethods['settings'];
    store?: Partial<ProviderSignInStore>;
  }
) {
  const signInStore = {
    createEmailChallenge: async () => undefined,
    consumeEmailChallenge: async () => true,
  } as unknown as SignInStore;
  const store = providerStore({
    startEmail: async () => ({
      outcome: 'stored',
      id: '11111111-1111-4111-8111-111111111111',
      withCode: true,
      expiresAt: new Date(Date.now() + 600_000),
    }),
    settleEmailStart: async () => undefined,
    verifyEmailCode: async () => ({
      outcome: 'redeemed_email',
      turnstilePassed: false,
      bound: true,
      email: EMAIL,
      returnTo: '/signin/done',
    }),
    localSignInOwner: async () => undefined,
    finishResolvedEmail: async () => ({
      outcome: 'signed_in',
      returnTo: '/signin/done',
      signedIn: {
        sessionId: 'session-1',
        accountId: 'account-1',
        accountCreated: false,
        methodLinked: false,
        authTime: new Date(),
        amr: ['email_code'] as const,
      },
    }),
    ...(options.store ?? {}),
  });
  const grantsStore = {
    issueCode: async () => ({ outcome: 'issued', orgRole: null }),
  } as unknown as GrantStore;
  const withProbe = <Store extends object, Result>(
    target: Store,
    work: (store: Store) => Promise<Result>
  ): Promise<Result> =>
    session.access(identityStore => work(probed(target, probeFor(identityStore))));

  const signInAccess: SignInAccess = work => withProbe(signInStore, work);
  const providerAccess: SignInMethods['store'] = work => withProbe(store, work);
  const grantsAccess: GrantsAccess = work => withProbe(grantsStore, work);

  const deps: NativeSignInDeps = {
    config,
    grants: grantsAccess,
    scopes: scope => utsScopeEntry(scope),
    signIn: signInAccess,
    methods: {
      config,
      settings: options.settings ?? settings,
      store: providerAccess,
      email:
        options.mailer === undefined
          ? EMAIL_ON
          : {
              status: 'on',
              hashKey: new Uint8Array(32),
              delivery: { kind: 'recording', mailer: options.mailer },
            },
      ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
    },
    attestation: ATTESTATION,
    withStoreScope: work => session.scope(work),
    releaseStore: () => session.release(),
  };
  return { deps, grantsStore };
}

beforeEach(() => {
  resetPgState();
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
    events.push(`connect:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
    events.push(`end:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    queries.push({ clientId, text: queryText(arg) });
    events.push(`query:${clientId}`);
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('native sign-in identity-store connection reuse', () => {
  it('reuses one connection and releases it before mail delivery', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    let endedAtMailer: boolean | undefined;
    const { deps } = sessionDeps(session, {
      mailer: async () => {
        events.push('mailer');
        endedAtMailer = clients[0]?.ended;
        return 'sent';
      },
    });

    const request = jsonRequest(UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
      challenge_id: 'A'.repeat(43),
      challenge: 'B'.repeat(43),
    });
    const response = await handleNativeSignInRequest(request, UTS_NATIVE_EMAIL_START_PATH, deps);
    expect(response?.status).toBe(200);
    await drain(promises);

    expect(queries.map(query => ({ clientId: query.clientId, text: query.text }))).toEqual([
      { clientId: 1, text: "SELECT 'consumeEmailChallenge'" },
      { clientId: 1, text: "SELECT 'startEmail'" },
      { clientId: 2, text: "SELECT 'settleEmailStart'" },
    ]);
    expect(endedAtMailer).toBe(true);
    expect(events.indexOf('end:1')).toBeGreaterThan(-1);
    expect(events.indexOf('end:1')).toBeLessThan(events.indexOf('mailer'));
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('opens zero connections for a request refused before touching the store', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const { deps } = sessionDeps(session, {});

    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_EMAIL_START_PATH, {}, 'GET'),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    expect(response?.status).toBe(400);
    await drain(promises);
    expect(clients).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('releases the connection before the external resolver and reuses one around it', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    let endedAtResolve: boolean | undefined;
    const resolver: NonNullable<SignInMethods['resolve']> = async () => {
      events.push('resolve');
      endedAtResolve = clients.every(client => client.ended);
      return { outcome: 'ready', accountId: 'account-1' };
    };
    const { deps } = sessionDeps(session, { resolve: resolver });

    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_SIGNIN_TOKEN_PATH, tokenBody()),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      deps
    );
    expect(response?.status).toBe(200);
    await drain(promises);

    expect(queries.map(query => ({ clientId: query.clientId, text: query.text }))).toEqual([
      { clientId: 1, text: "SELECT 'verifyEmailCode'" },
      { clientId: 1, text: "SELECT 'localSignInOwner'" },
      { clientId: 2, text: "SELECT 'finishResolvedEmail'" },
      { clientId: 2, text: "SELECT 'issueCode'" },
    ]);
    expect(endedAtResolve).toBe(true);
    expect(events.indexOf('end:1')).toBeLessThan(events.indexOf('resolve'));
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('reuses one connection per OIDC segment and releases it before the resolver', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    const jwksUrl = 'https://example.test/jwks';
    const googleClientId = 'test-google-client';
    const challenge = 'B'.repeat(43);
    const nonce = base64url(await sha256(`${UTS_NATIVE_NONCE_LABEL}${challenge}`));
    const idToken = await new SignJWT({
      sub: 'subject-1',
      email: EMAIL,
      email_verified: true,
      nonce,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer('https://accounts.google.com')
      .setAudience(googleClientId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
    let endedAtJwks: boolean | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== jwksUrl) throw new Error(`unexpected fetch ${url}`);
      endedAtJwks = clients.every(client => client.ended);
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const googleSpec: Extract<ProviderSpec, { protocol: 'oidc' }> = {
      ...(PROVIDER_SPECS.google as Extract<ProviderSpec, { protocol: 'oidc' }>),
      endpoints: {
        issuers: ['https://accounts.google.com'],
        authorization: 'https://example.test/authorize',
        token: 'https://example.test/token',
        jwks: jwksUrl,
      },
    };
    const googleSettings = {
      ...settings,
      providers: {
        ...settings.providers,
        google: {
          status: 'on',
          provider: 'google',
          spec: googleSpec,
          credentials: { kind: 'secret', clientId: googleClientId, clientSecret: 'secret' },
        },
      },
    } as unknown as SignInMethods['settings'];
    let endedAtResolve: boolean | undefined;
    const resolver: NonNullable<SignInMethods['resolve']> = async () => {
      events.push('resolve');
      endedAtResolve = clients.every(client => client.ended);
      return { outcome: 'ready', accountId: 'account-1' };
    };
    const { deps } = sessionDeps(session, {
      resolve: resolver,
      settings: googleSettings,
      store: {
        readFlow: async () => ({}) as never,
        completeFlow: async () =>
          ({
            outcome: 'signed_in',
            returnTo: '/signin/done',
            signedIn: {
              sessionId: 'session-1',
              accountId: 'account-1',
              accountCreated: false,
              methodLinked: false,
              authTime: new Date(),
              amr: ['provider'],
            },
          }) as never,
      },
    });

    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_SIGNIN_TOKEN_PATH, {
        client_id: KILO_MOBILE_CLIENT_ID,
        redirect_uri: MOBILE_REDIRECT,
        code_challenge: CODE_CHALLENGE,
        dpop_jkt: DPOP_JKT,
        scope: ['kilo-api:profile.read'],
        method: 'google',
        id_token: idToken,
        challenge_id: 'A'.repeat(43),
        challenge,
      }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      deps
    );
    expect(response?.status).toBe(200);
    await drain(promises);

    expect(queries.map(query => ({ clientId: query.clientId, text: query.text }))).toEqual([
      { clientId: 1, text: "SELECT 'readFlow'" },
      { clientId: 2, text: "SELECT 'localSignInOwner'" },
      { clientId: 3, text: "SELECT 'completeFlow'" },
      { clientId: 3, text: "SELECT 'issueCode'" },
    ]);
    expect(endedAtJwks).toBe(true);
    expect(endedAtResolve).toBe(true);
    expect(events.indexOf('end:1')).toBeLessThan(events.indexOf('resolve'));
    expect(events.indexOf('end:2')).toBeLessThan(events.indexOf('resolve'));
    expect(clients.every(client => client.ended)).toBe(true);
  });
});
