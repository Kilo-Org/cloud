import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import {
  KILO_MOBILE_CLIENT_ID,
  UTS_ENDPOINTS,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_NONCE_LABEL,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AttestationSettings } from '../../src/attest/config';
import type { AttestationGateDeps, AttestationService } from '../../src/attest/gate';
import type { AttestationAccess, AttestationStore } from '../../src/attest/store';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess } from '../../src/grants/store';
import type { ScopeRegistry } from '../../src/scopes/policy';
import type { SignInDeps } from '../../src/signin/deps';
import type { NativeSignInDeps } from '../../src/signin/native/routes';
import { handleNativeSignInRequest } from '../../src/signin/native/routes';
import {
  signInWithPasskeyAssertion,
  type AuthenticationResponse,
} from '../../src/signin/passkey/assertion';
import {
  identityStoreProviderSignIn,
  providerSignInAccess,
  type ProviderSignInAccess,
  type ProviderSignInStore,
  type StartEmailInput,
  type StartEmailResult,
} from '../../src/signin/providers/store';
import type { SignInAccess, SignInStore } from '../../src/signin/store';
import {
  playIntegrityToken,
  rawToDerSignature,
  standInAppAttestCa,
} from '../../scripts/attest-standins';
import { readSignInConfig } from '../../src/signin/providers/config';
import { signInInput } from '../secrets-support';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const testScopes: ScopeRegistry = utsScopeEntry;

const EMAIL = 'user@example.com';
const PACKAGE = 'com.example.kilo';
const APP_ID = 'ABCDE12345.com.example.kilo';
const DIGEST = new Uint8Array(32).fill(0x5a);
const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const DPOP_JKT = 'A'.repeat(43);
const CODE_CHALLENGE = 'B'.repeat(43);
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const EMAIL_METHOD: NativeSignInDeps['methods']['email'] = {
  status: 'on',
  hashKey: new Uint8Array(32),
  delivery: { kind: 'recording', mailer: async () => 'sent' },
};

let clients: { id: number; ended: boolean }[] = [];
let queries: { clientId: number; text: string; values: readonly unknown[] }[] = [];
let nextClientId = 0;
let activeDuringHook: number[] = [];

function resetPgState(): void {
  clients = [];
  queries = [];
  nextClientId = 0;
  activeDuringHook = [];
}

function activeClients(): number {
  return clients.filter(client => !client.ended).length;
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

async function probe(store: IdentityStore): Promise<void> {
  await store.rows({ text: 'SELECT 1', values: [] }, z.object({}));
}

let caller = 0;

function jsonRequest(path: string, body: unknown): Request {
  caller += 1;
  const clientIp = `10.${(caller >> 16) & 0xff}.${(caller >> 8) & 0xff}.${caller & 0xff}`;
  return new Request(`${config.endpoints.issuer}${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': clientIp },
  });
}

async function call(deps: NativeSignInDeps, path: string, body: unknown): Promise<Response> {
  const response = await handleNativeSignInRequest(jsonRequest(path, body), path, deps);
  if (response === null) throw new Error(`no native handler for ${path}`);
  return response;
}

function providerStore(
  run: (label: string) => Promise<void>,
  implementation: Partial<ProviderSignInStore>
): ProviderSignInStore {
  const unexpected = (method: keyof ProviderSignInStore) => async (): Promise<never> => {
    throw new Error(`unexpected ${method}`);
  };
  return {
    startFlow: unexpected('startFlow'),
    readFlow: unexpected('readFlow'),
    reserveExchangeAttempt: unexpected('reserveExchangeAttempt'),
    consumeFlow: unexpected('consumeFlow'),
    completeFlow: unexpected('completeFlow'),
    localSignInOwner: unexpected('localSignInOwner'),
    localSignInOwnerAccount: unexpected('localSignInOwnerAccount'),
    settleEmailStart: async () => {
      await run('settleEmailStart');
    },
    startEmail: async () => {
      await run('startEmail');
      return {
        outcome: 'stored',
        id: ACCOUNT_ID,
        withCode: true,
        expiresAt: new Date(Date.now() + 600_000),
      } satisfies StartEmailResult;
    },
    verifyEmailCode: unexpected('verifyEmailCode'),
    readRecoveryDeadline: unexpected('readRecoveryDeadline'),
    completeEmailLink: unexpected('completeEmailLink'),
    finishResolvedEmail: unexpected('finishResolvedEmail'),
    readEmailLink: unexpected('readEmailLink'),
    beginSignUp: unexpected('beginSignUp'),
    readSignUp: unexpected('readSignUp'),
    consumeSignUp: unexpected('consumeSignUp'),
    completeSignUp: unexpected('completeSignUp'),
    ...implementation,
  };
}

function providerAccess(
  session: IdentityStoreSession,
  implementation: Partial<ProviderSignInStore>
): ProviderSignInAccess {
  return work =>
    work(
      providerStore(async () => {
        await session.access(async store => {
          await probe(store);
        });
      }, implementation)
    );
}

function signInAccess(implementation: Partial<SignInStore>): SignInAccess {
  return work => {
    const unexpected = (method: keyof SignInStore) => async (): Promise<never> => {
      throw new Error(`unexpected ${method}`);
    };
    const store = {
      createEmailChallenge: unexpected('createEmailChallenge'),
      consumeEmailChallenge: unexpected('consumeEmailChallenge'),
      countEmailStartAttestationAttempt: unexpected('countEmailStartAttestationAttempt'),
      ...implementation,
    } as unknown as SignInStore;
    return work(store);
  };
}

function grantsAccess(session: IdentityStoreSession): GrantsAccess {
  return work =>
    work({
      issueCode: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return { outcome: 'issued', orgRole: null };
      },
    } as unknown as GrantStore);
}

const settings = readSignInConfig(signInInput({}), config);

async function verifiedAttestation(): Promise<AttestationService> {
  const ca = await standInAppAttestCa();
  const attestationSettings: AttestationSettings = {
    appAttest: { appId: APP_ID, rootCertificate: ca.root, environments: ['production'] },
    play: {
      auth: {
        kind: 'service_account_key',
        key: { clientEmail: 'sa@example.com', privateKeyId: 'c'.repeat(40), privateKeyPem: '' },
      },
      endpoints: { tokenUri: 'http://127.0.0.1:9/token', apiBase: 'http://127.0.0.1:9/v1' },
      expectation: { packageName: PACKAGE, certificateDigests: [DIGEST] },
    },
    e2e: null,
  };
  const store: AttestationStore = {
    claim: async () => {
      throw new Error('unexpected claim');
    },
    settle: async () => {
      throw new Error('unexpected settle');
    },
    reservePlayDecode: async () => {
      throw new Error('unexpected reservePlayDecode');
    },
    exempt: async () => {
      throw new Error('unexpected exempt');
    },
    appAttestKey: async () => null,
    registerAppAttestKey: async () => 'registered',
    advanceAppAttestKey: async () => true,
    countEmailStartPlayDecode: async () => true,
  };
  const access: AttestationAccess = work => work(store);
  const gate: AttestationGateDeps = {
    environment: config.environment,
    settings: attestationSettings,
    decode: async () => {
      activeDuringHook.push(activeClients());
      return { status: 'invalid_token' };
    },
    store: access,
    inFlight: new Set(),
    now: Date.now,
  };
  return { kind: 'verified', gate };
}

beforeEach(() => {
  resetPgState();
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const text = typeof arg === 'string' ? arg : ((arg as { text?: string }).text ?? '');
    const queryValues =
      typeof arg === 'string'
        ? (values ?? [])
        : ((arg as { values?: readonly unknown[] }).values ?? values ?? []);
    queries.push({ clientId, text, values: queryValues });
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('native sign-in Postgres connection reuse', () => {
  it('shares one connection across consecutive email-start statements and releases it before external calls', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const live = new Set<string>();
    const pairOf = (input: { stateHash: Uint8Array; binderHash: Uint8Array }) =>
      `${Buffer.from(input.stateHash).toString('base64')}:${Buffer.from(input.binderHash).toString('base64')}`;
    const signIn = signInAccess({
      createEmailChallenge: async input => {
        await session.access(async store => {
          await probe(store);
        });
        live.add(pairOf(input));
      },
      consumeEmailChallenge: async input => {
        await session.access(async store => {
          await probe(store);
        });
        return live.delete(pairOf(input));
      },
      countEmailStartAttestationAttempt: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return { allowed: true };
      },
    });
    const methods = providerAccess(session, {});
    const deps: NativeSignInDeps = {
      config,
      grants: grantsAccess(session),
      scopes: testScopes,
      signIn,
      methods: {
        config,
        settings,
        store: methods,
        email: EMAIL_METHOD,
      },
      attestation: await verifiedAttestation(),
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };

    const challengeResponse = await call(deps, '/signin/native/challenge', {
      client_id: KILO_MOBILE_CLIENT_ID,
      method: 'email',
    });
    expect(challengeResponse.status).toBe(200);
    const challenge = (await challengeResponse.json()) as {
      challenge_id: string;
      challenge: string;
    };

    const clientCountBefore = clients.length;
    const queryCountBefore = queries.length;
    const started = await call(deps, UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
      challenge_id: challenge.challenge_id,
      challenge: challenge.challenge,
      attestation: { type: 'play_integrity', proof: playIntegrityToken() },
    });
    expect(started.status).toBeGreaterThanOrEqual(400);
    // consumeEmailChallenge and countEmailStartAttestationAttempt ran on one shared connection.
    const startQueries = queries.slice(queryCountBefore);
    expect(startQueries.length).toBeGreaterThanOrEqual(2);
    expect(new Set(startQueries.map(query => query.clientId)).size).toBe(1);
    expect(clients.length - clientCountBefore).toBeGreaterThanOrEqual(1);
    // No connection was held open across the Play Integrity decode.
    expect(activeDuringHook.length).toBeGreaterThan(0);
    expect(activeDuringHook.every(active => active === 0)).toBe(true);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('reuses the settlement connection for personal code issuance and forwards the prefetched method', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const owner = { id: ACCOUNT_ID, email: EMAIL, importedAt: null };
    const ownerCalls: unknown[] = [];
    const finishCalls: unknown[] = [];
    const activeAtFinish: number[] = [];
    const methods = providerAccess(session, {
      verifyEmailCode: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'redeemed_email',
          turnstilePassed: false,
          bound: true,
          email: EMAIL,
          returnTo: '/signin/done',
        };
      },
      localSignInOwnerAccount: async (provider, subject) => {
        ownerCalls.push([provider, subject]);
        await session.access(async store => {
          await probe(store);
        });
        return owner;
      },
      finishResolvedEmail: async input => {
        activeAtFinish.push(activeClients());
        finishCalls.push(input);
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: 'session-1',
            accountId: ACCOUNT_ID,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date('2026-02-02T00:00:00Z'),
            amr: ['email_code'] as const,
          },
        };
      },
    });
    const deps: NativeSignInDeps = {
      config,
      grants: grantsAccess(session),
      scopes: testScopes,
      signIn: signInAccess({}),
      methods: {
        config,
        settings,
        store: methods,
        email: EMAIL_METHOD,
      },
      attestation: {
        kind: 'unattested_development',
        store: (work => work({} as never)) as AttestationAccess,
      },
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };

    const response = await call(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      redirect_uri: MOBILE_REDIRECT,
      code_challenge: CODE_CHALLENGE,
      dpop_jkt: DPOP_JKT,
      scope: ['kilo-api:profile.read'],
      method: 'email_otp',
      email: EMAIL,
      code: '123456',
    });
    expect(response.status).toBe(200);
    expect(ownerCalls).toEqual([['email', EMAIL]]);
    expect(finishCalls).toHaveLength(1);
    const finishInput = finishCalls[0] as Record<string, unknown>;
    expect(finishInput).toMatchObject({
      expectedAccount: ACCOUNT_ID,
      prefetchedMethod: owner,
    });
    // No external lookup is known before finishResolvedEmail's stub runs, so the held connection is
    // reused there; the real store releases it only once it finds an SSO domain to check.
    expect(activeAtFinish).toEqual([1]);
    // verifyEmailCode, localSignInOwnerAccount, finishResolvedEmail and the personal code issuance
    // all shared one connection.
    const uniqueQueryClients = [...new Set(queries.map(query => query.clientId))];
    expect(uniqueQueryClients.length).toBe(1);
    expect(queries.at(-1)?.clientId).toBe(uniqueQueryClients[0]);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('defers Postgres checkout in startEmail until after the SSO domain check', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const activeDuringSso: number[] = [];
    const sso = vi.fn(async () => {
      activeDuringSso.push(activeClients());
      return {
        outcome: 'ok' as const,
        appOrganizationId: ACCOUNT_ID,
        orgName: 'Acme',
        workosOrganizationId: 'org_acme',
        workosConnectionIds: ['conn_acme'],
        workosConnectionId: 'conn_acme',
        verifiedDomains: ['example.com'],
        enforcement: 'required' as const,
      };
    });
    const access = providerSignInAccess('unused', context, sso, { freshSso: sso }, session);
    const input: StartEmailInput = {
      environment: 'development',
      email: EMAIL,
      emailHash: new Uint8Array(32).fill(1),
      sendLimitHash: new Uint8Array(32).fill(2),
      linkHash: new Uint8Array(32).fill(3),
      codeHash: new Uint8Array(32).fill(4),
      binderHash: new Uint8Array(32).fill(5),
      returnTo: '/signin/done',
      clientIp: '192.0.2.10',
      turnstilePassed: false,
    };

    const result = await session.scope(async () => {
      await session.access(async store => {
        await probe(store);
      });
      return await access(store => store.startEmail(input));
    });

    expect(result).toEqual({ outcome: 'sso_required' });
    expect(activeDuringSso).toEqual([0]);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('opens no Postgres connection in startEmail when the SSO domain check fails retryably', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const activeDuringSso: number[] = [];
    const sso = vi.fn(async () => {
      activeDuringSso.push(activeClients());
      return { outcome: 'retry' as const };
    });
    const access = providerSignInAccess('unused', context, sso, { freshSso: sso }, session);
    const input: StartEmailInput = {
      environment: 'development',
      email: EMAIL,
      emailHash: new Uint8Array(32).fill(1),
      sendLimitHash: new Uint8Array(32).fill(2),
      linkHash: new Uint8Array(32).fill(3),
      codeHash: new Uint8Array(32).fill(4),
      binderHash: new Uint8Array(32).fill(5),
      returnTo: '/signin/done',
      clientIp: '192.0.2.10',
      turnstilePassed: false,
    };

    const result = await session.scope(async () => {
      await session.access(async store => {
        await probe(store);
      });
      return await access(store => store.startEmail(input)).catch(error => error);
    });

    expect(result).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(activeDuringSso).toEqual([0]);
    expect(clients).toHaveLength(1);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the email-start connection before mail delivery and settles the start on a new one', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const activeDuringMail: number[] = [];
    const methods = providerAccess(session, {});
    const signIn = signInAccess({
      createEmailChallenge: async () => undefined,
      consumeEmailChallenge: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return true;
      },
    });
    const deps: NativeSignInDeps = {
      config,
      grants: grantsAccess(session),
      scopes: testScopes,
      signIn,
      methods: {
        config,
        settings,
        store: methods,
        email: {
          status: 'on',
          hashKey: new Uint8Array(32),
          delivery: {
            kind: 'recording',
            mailer: async () => {
              activeDuringMail.push(activeClients());
              return 'sent';
            },
          },
        },
      },
      attestation: {
        kind: 'unattested_development',
        store: (work => work({} as never)) as AttestationAccess,
      },
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };

    const challengeResponse = await call(deps, '/signin/native/challenge', {
      client_id: KILO_MOBILE_CLIENT_ID,
      method: 'email',
    });
    expect(challengeResponse.status).toBe(200);
    const challenge = (await challengeResponse.json()) as {
      challenge_id: string;
      challenge: string;
    };
    const started = await call(deps, UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
      challenge_id: challenge.challenge_id,
      challenge: challenge.challenge,
    });

    expect(started.status).toBe(200);
    expect(activeDuringMail).toEqual([0]);
    const queryClients = queries.map(query => query.clientId);
    expect(queryClients.length).toBeGreaterThanOrEqual(3);
    // consume/startEmail shared the first connection; the post-mail settlement opened the second.
    expect(queryClients[0]).toBe(queryClients[1]);
    expect(queryClients.at(-1)).not.toBe(queryClients[0]);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the held connection before the Web account resolver on a local miss', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const activeDuringResolve: number[] = [];
    const finishCalls: unknown[] = [];
    const resolve = vi.fn(async () => {
      activeDuringResolve.push(activeClients());
      return { outcome: 'ready' as const, accountId: ACCOUNT_ID };
    });
    const methods = providerAccess(session, {
      verifyEmailCode: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'redeemed_email',
          turnstilePassed: false,
          bound: true,
          email: EMAIL,
          returnTo: '/signin/done',
        };
      },
      localSignInOwnerAccount: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return undefined;
      },
      finishResolvedEmail: async input => {
        finishCalls.push(input);
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: 'session-1',
            accountId: ACCOUNT_ID,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date('2026-02-02T00:00:00Z'),
            amr: ['email_code'] as const,
          },
        };
      },
    });
    const deps: NativeSignInDeps = {
      config,
      grants: grantsAccess(session),
      scopes: testScopes,
      signIn: signInAccess({}),
      methods: {
        config,
        settings,
        store: methods,
        email: EMAIL_METHOD,
        resolve,
      },
      attestation: {
        kind: 'unattested_development',
        store: (work => work({} as never)) as AttestationAccess,
      },
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };

    const response = await call(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      redirect_uri: MOBILE_REDIRECT,
      code_challenge: CODE_CHALLENGE,
      dpop_jkt: DPOP_JKT,
      scope: ['kilo-api:profile.read'],
      method: 'email_otp',
      email: EMAIL,
      code: '123456',
    });

    expect(response.status).toBe(200);
    expect(activeDuringResolve).toEqual([0]);
    expect(finishCalls).toHaveLength(1);
    expect(finishCalls[0]).toMatchObject({ expectedAccount: ACCOUNT_ID });
    expect(finishCalls[0]).not.toHaveProperty('prefetchedMethod');
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the connection before an organization-bound grant issues its code', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const activeAtFinish: number[] = [];
    const activeBeforeGrant: number[] = [];
    const finishCalls: unknown[] = [];
    const grants: GrantsAccess = work =>
      work({
        issueCode: async () => {
          activeBeforeGrant.push(activeClients());
          await session.access(async store => {
            await probe(store);
          });
          return { outcome: 'issued', orgRole: 'member' };
        },
      } as unknown as GrantStore);
    const methods = providerAccess(session, {
      verifyEmailCode: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'redeemed_email',
          turnstilePassed: false,
          bound: true,
          email: EMAIL,
          returnTo: '/signin/done',
        };
      },
      localSignInOwnerAccount: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return { id: ACCOUNT_ID, email: EMAIL, importedAt: null };
      },
      finishResolvedEmail: async input => {
        activeAtFinish.push(activeClients());
        finishCalls.push(input);
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: 'session-1',
            accountId: ACCOUNT_ID,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date('2026-02-02T00:00:00Z'),
            amr: ['email_code'] as const,
          },
        };
      },
    });
    const deps: NativeSignInDeps = {
      config,
      grants,
      scopes: testScopes,
      signIn: signInAccess({}),
      methods: {
        config,
        settings,
        store: methods,
        email: EMAIL_METHOD,
      },
      attestation: {
        kind: 'unattested_development',
        store: (work => work({} as never)) as AttestationAccess,
      },
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };

    const response = await call(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      redirect_uri: MOBILE_REDIRECT,
      code_challenge: CODE_CHALLENGE,
      dpop_jkt: DPOP_JKT,
      scope: ['kilo-api:profile.read'],
      org: crypto.randomUUID(),
      method: 'email_otp',
      email: EMAIL,
      code: '123456',
    });

    expect(response.status).toBe(200);
    expect(activeAtFinish).toEqual([1]);
    expect(activeBeforeGrant).toEqual([0]);
    expect(finishCalls).toHaveLength(1);
    expect(finishCalls[0]).toMatchObject({
      expectedAccount: ACCOUNT_ID,
      prefetchedMethod: { id: ACCOUNT_ID, email: EMAIL, importedAt: null },
    });
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the connection before OIDC key verification and forwards the prefetched method once', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const publicJwk = {
      ...(await exportJWK(pair.publicKey)),
      kid: 'idp-key',
      alg: 'RS256',
      use: 'sig',
    };
    const issuer = 'http://127.0.0.1:9443';
    const jwks = `http://127.0.0.1:9443/jwks-${crypto.randomUUID()}`;
    const googleSettings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: 'test-google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'test-google-secret',
        SIGNIN_DEV_ENDPOINTS: JSON.stringify({
          oidc: {
            google: {
              issuers: [issuer],
              authorization: `${issuer}/authorize`,
              token: `${issuer}/token`,
              jwks,
            },
          },
        }),
      }),
      config
    );
    const challenge = 'C'.repeat(43);
    const challengeId = 'D'.repeat(43);
    const nonce = Buffer.from(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`${UTS_NATIVE_NONCE_LABEL}${challenge}`)
      )
    ).toString('base64url');
    const idToken = await new SignJWT({
      sub: 'google-subject',
      email: EMAIL,
      email_verified: true,
      nonce,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-key' })
      .setIssuer(issuer)
      .setAudience('test-google-client')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    const activeDuringJwks: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === jwks) {
        activeDuringJwks.push(activeClients());
        return Response.json({ keys: [publicJwk] });
      }
      throw new TypeError(`unexpected fetch ${url}`);
    });
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const owner = { id: ACCOUNT_ID, email: EMAIL, importedAt: null };
    const completeCalls: unknown[] = [];
    const methods = providerAccess(session, {
      readFlow: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return {
          intent: 'sign_in',
          returnTo: '/signin/done',
          connection: null,
          organization: null,
          appOrganizationId: null,
        };
      },
      localSignInOwnerAccount: async () => {
        await session.access(async store => {
          await probe(store);
        });
        return owner;
      },
      completeFlow: async input => {
        completeCalls.push(input);
        await session.access(async store => {
          await probe(store);
        });
        return {
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: 'session-1',
            accountId: ACCOUNT_ID,
            accountCreated: false,
            methodLinked: false,
            authTime: new Date('2026-02-02T00:00:00Z'),
            amr: ['oauth'] as const,
          },
        };
      },
    });
    const deps: NativeSignInDeps = {
      config,
      grants: grantsAccess(session),
      scopes: testScopes,
      signIn: signInAccess({}),
      methods: {
        config,
        settings: googleSettings,
        store: methods,
        email: EMAIL_METHOD,
      },
      attestation: {
        kind: 'unattested_development',
        store: (work => work({} as never)) as AttestationAccess,
      },
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    };

    const response = await call(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      redirect_uri: MOBILE_REDIRECT,
      code_challenge: CODE_CHALLENGE,
      dpop_jkt: DPOP_JKT,
      scope: ['kilo-api:profile.read'],
      method: 'google',
      id_token: idToken,
      challenge_id: challengeId,
      challenge,
    });

    expect(response.status).toBe(200);
    expect(activeDuringJwks).toEqual([0]);
    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0]).toMatchObject({
      expectedAccount: ACCOUNT_ID,
      prefetchedMethod: owner,
    });
    // readFlow used one connection, released around OIDC; the remainder shared the next one.
    const uniqueClients = [...new Set(queries.map(query => query.clientId))];
    expect(uniqueClients.length).toBe(2);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the connection before both Web lazy-import resolve calls in passkey sign-in', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const challengeValue = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      'base64url'
    );
    const assertion = await passkeyAssertionFor(challengeValue);
    const activeDuringResolve: number[] = [];
    const resolve = vi.fn(async (input: { phase?: string }) => {
      activeDuringResolve.push(activeClients());
      if (input.phase === 'verify') {
        return {
          outcome: 'credential' as const,
          accountId: ACCOUNT_ID,
          publicKey: Buffer.from(assertion.publicKey).toString('base64url'),
          userHandle: Buffer.from(assertion.userHandle).toString('base64url'),
          signCount: 0,
        };
      }
      return { outcome: 'ready' as const, accountId: ACCOUNT_ID };
    });
    let reads = 0;
    const store = {
      readAssertion: async () => {
        await session.access(async identity => {
          await probe(identity);
        });
        reads += 1;
        if (reads === 1) return { outcome: 'unknown_passkey' as const };
        return {
          outcome: 'ok' as const,
          passkeyId: 'passkey-1',
          accountId: ACCOUNT_ID,
          publicKey: assertion.publicKey,
          signCount: 0n,
          userHandle: assertion.userHandle,
          transports: [],
          backupEligible: true,
        };
      },
      completeSignIn: async () => {
        await session.access(async identity => {
          await probe(identity);
        });
        return {
          outcome: 'signed_in' as const,
          session: {
            sessionId: 'session-1',
            accountId: ACCOUNT_ID,
            authTime: new Date('2026-02-02T00:00:00Z'),
            amr: ['passkey'],
          },
        };
      },
    } as unknown as SignInStore;
    const deps = {
      config,
      signIn: signInAccess({}),
      methods: {
        config,
        settings,
        store: providerAccess(session, {}),
        email: EMAIL_METHOD,
        resolve,
      },
      releaseStore: () => session.release(),
    } as unknown as SignInDeps;

    const result = await session.scope(() =>
      signInWithPasskeyAssertion(
        assertion.body,
        { challenge: challengeValue, hash: new Uint8Array(32).fill(9) },
        deps,
        store,
        {
          userAgent: 'test browser',
          clientIp: '192.0.2.10',
          asn: null,
          country: null,
          city: null,
        },
        new Uint8Array(32).fill(7)
      )
    );

    expect(result.outcome).toBe('signed_in');
    expect(activeDuringResolve).toEqual([0, 0]);
    const uniqueClients = [...new Set(queries.map(query => query.clientId))];
    expect(uniqueClients.length).toBe(2);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('reads sign_in_methods once across the owner lookup and prefetched completeFlow', async () => {
    let methodQueries = 0;
    const owner = { id: ACCOUNT_ID, email: null, importedAt: null };
    const db = {
      select() {
        const query = {
          from() {
            return query;
          },
          innerJoin() {
            return query;
          },
          where() {
            methodQueries += 1;
            return Promise.resolve([owner]);
          },
        };
        return query;
      },
    };
    const tx = {
      update() {
        const query = {
          set() {
            return query;
          },
          where() {
            return query;
          },
          returning() {
            return Promise.resolve([]);
          },
        };
        return query;
      },
    };
    const store = {
      drizzle: async (work: (database: unknown) => Promise<unknown>) => await work(db),
      transaction: async (work: (database: unknown) => Promise<unknown>) => await work(tx),
    } as unknown as IdentityStore;
    const provider = identityStoreProviderSignIn(store, null);

    const found = await provider.localSignInOwnerAccount?.('email', EMAIL);
    expect(found).toEqual(owner);
    const result = await provider.completeFlow({
      environment: 'development',
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      provider: 'google',
      identity: {
        subject: EMAIL,
        email: null,
        emailProven: true,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
      sessionTokenHash: new Uint8Array(32).fill(3),
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
      expectedAccount: ACCOUNT_ID,
      prefetchedMethod: owner,
    });

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(methodQueries).toBe(1);
  });
});

const UP_UV = 0x05;

function coseKey(x: Uint8Array, y: Uint8Array): Uint8Array {
  return encode(
    new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ])
  );
}

async function passkeyAssertionFor(challenge: string): Promise<{
  publicKey: Uint8Array;
  userHandle: Uint8Array;
  body: AuthenticationResponse;
}> {
  const encoder = new TextEncoder();
  const userHandle = crypto.getRandomValues(new Uint8Array(32));
  const clientData = encoder.encode(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin: config.relyingParty.origins[0],
      crossOrigin: false,
    })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(config.relyingParty.rpId))),
    Buffer.from([UP_UV, 0, 0, 0, 1]),
  ]);
  const signed = Buffer.concat([
    authenticatorData,
    Buffer.from(await crypto.subtle.digest('SHA-256', clientData)),
  ]);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) throw new Error('expected an ECDSA key pair');
  const exported = await crypto.subtle.exportKey('raw', pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected binary key bytes');
  const raw = new Uint8Array(exported);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signed)
  );
  return {
    publicKey: coseKey(raw.subarray(1, 33), raw.subarray(33)),
    userHandle,
    body: {
      id: 'credential',
      rawId: 'credential',
      type: 'public-key',
      authenticatorAttachment: undefined,
      clientExtensionResults: {},
      response: {
        clientDataJSON: Buffer.from(clientData).toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: Buffer.from(rawToDerSignature(signature)).toString('base64url'),
        userHandle: Buffer.from(userHandle).toString('base64url'),
      },
    },
  };
}
