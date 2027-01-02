import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenResponseSchema,
  UTS_ENDPOINTS,
  UTS_ID_TOKEN_JWT_TYPE,
  UTS_OPENID_SCOPE,
  tokenKid,
  utsScopeEntry,
  type UtsAccessTokenClaims,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { IdentityStore, IdentityStoreSession, WaitUntil } from '../../src/db/client';
import { createIdentityStoreSession } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess, Minted } from '../../src/grants/store';
import type { SignableIdTokenBaseClaims } from '../../src/keys/claims';
import type { AuthorizationHandoff } from '../../src/oauth/authorize';
import type { OAuthDeps, SecretDeps } from '../../src/oauth/routes';
import { s256Challenge } from '../../src/oauth/pkce';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInMethods } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
import { signInInput } from '../secrets-support';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  WorkerEntrypoint: class {},
}));

const { completeMint } = await import('../../src/oauth/token-endpoint');
const { handleOAuthRequest } = await import('../../src/oauth/routes');

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const CONNECTION_STRING = 'postgres://user@127.0.0.1:5432/db';
const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const VERIFIER = 'verifier-of-at-least-43-unreserved-characters-for-pkce';

type QueryHarness = { clientId: number; text: string; values: readonly unknown[] };

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryHarness[] = [];
let nextClientId = 0;

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<QueryHarness, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[] };
  return { text: query.text ?? '', values: query.values ?? values ?? [] };
}

beforeEach(() => {
  clients = [];
  queries = [];
  nextClientId = 0;
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { harnessClientId: number }).harnessClientId = id;
    clients.push({ id, ended: false });
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { harnessClientId?: number }).harnessClientId;
    const record = clients.find(client => client.id === id);
    if (record !== undefined) record.ended = true;
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { harnessClientId?: number }).harnessClientId ?? 0;
    const query = queryParts(arg, values);
    queries.push({ clientId, ...query });
    return Promise.resolve({
      command: 'SELECT',
      rowCount: 0,
      rows: [],
      fields: [],
    });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

async function probe(store: IdentityStore, label: string): Promise<void> {
  await store.rows({ text: `SELECT '${label}'`, values: [] }, z.object({}));
}

function depsFor(
  session: IdentityStoreSession,
  grants: GrantsAccess,
  handoff: AuthorizationHandoff
): OAuthDeps {
  const signInMethods: SignInMethods = {
    config,
    settings: readSignInConfig(signInInput({}), config),
    store: async () => {
      throw new Error('unexpected sign-in method store call');
    },
    email: { status: 'off' },
  };
  const signIn: SignInDeps = {
    config,
    signIn: async () => {
      throw new Error('unexpected sign-in store call');
    },
    methods: signInMethods,
    withStoreScope: work => session.scope(work),
    releaseStore: () => session.release(),
  };
  const secretDeps: SecretDeps = {
    handoff,
    device: { status: 'off' },
    signIn,
    attestation: { kind: 'unattested_development' } as SecretDeps['attestation'],
  };
  return {
    config,
    ports: {} as OAuthDeps['ports'],
    grants,
    refusals: {
      write: async () => undefined,
      background: () => undefined,
      windows: new Map(),
      now: Date.now,
    },
    sign: async () => ({ status: 'misconfigured' }),
    signIdToken: async () => ({ status: 'misconfigured' }),
    signWithIdToken: async () => ({ status: 'misconfigured' }),
    signerKeys: {} as OAuthDeps['signerKeys'],
    scopes: utsScopeEntry,
    publish: async () => 'published',
    tickets: {} as OAuthDeps['tickets'],
    web: { config, keys: async () => ({ status: 'unconfigured' }) } as OAuthDeps['web'],
    clients: async () => {
      throw new Error('unexpected client lookup');
    },
    thirdParty: (() => Promise.reject(new Error('unexpected third-party store call'))) as never,
    exchange: null,
    secretDeps: async () => secretDeps,
    signInStore: signIn.signIn,
    withStoreScope: work => session.scope(work),
    releaseStore: () => session.release(),
  };
}

describe('/authorize identity-store connection reuse', () => {
  it('reuses one connection across the hand-off and issueCode store phases', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession(CONNECTION_STRING, context);
    const grants: GrantsAccess = work =>
      session.access(async identityStore => {
        await probe(identityStore, 'grants');
        const store = {
          issueCode: async () => ({ outcome: 'issued', orgRole: null }),
        } as unknown as GrantStore;
        return await work(store);
      });
    const handoff: AuthorizationHandoff = async () => {
      await session.access(async identityStore => {
        await probe(identityStore, 'handoff');
      });
      return {
        status: 'approved',
        approval: {
          clientKind: 'first_party',
          accountId: 'oauth/user',
          browserSessionId: null,
          authTime: new Date(),
          amr: ['passkey'],
          orgId: null,
        },
      };
    };
    const deps = depsFor(session, grants, handoff);
    const url = new URL(`${config.endpoints.issuer}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'kilo-cli',
      redirect_uri: 'http://127.0.0.1:4100/callback',
      code_challenge: await s256Challenge(VERIFIER),
      code_challenge_method: 'S256',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      state: 'state-1',
      dpop_jkt: Buffer.alloc(32, 1).toString('base64url'),
    }).toString();
    const response = await handleOAuthRequest(new Request(url), '/authorize', deps);
    expect(response?.status).toBe(302);
    expect(response?.headers.get('Location')).toContain('code=');
    await Promise.all(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual(["SELECT 'handoff'", "SELECT 'grants'"]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('keeps a POST /authorize outside the reuse scope across its outbound calls', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession(CONNECTION_STRING, context);
    const grants: GrantsAccess = work =>
      session.access(async identityStore => {
        await probe(identityStore, 'grants');
        const store = {
          issueCode: async () => ({ outcome: 'issued', orgRole: null }),
        } as unknown as GrantStore;
        return await work(store);
      });
    let heldDuringOutbound = -1;
    const handoff: AuthorizationHandoff = async request => {
      expect(request.method).toBe('POST');
      await session.access(async identityStore => {
        await probe(identityStore, 'handoff');
      });
      // Simulates the outbound STS/Web calls a POST consent form makes (org membership,
      // service-account creation, SSO starts): no identity-store connection is held open.
      heldDuringOutbound = clients.filter(client => !client.ended).length;
      return {
        status: 'approved',
        approval: {
          clientKind: 'first_party',
          accountId: 'oauth/user',
          browserSessionId: null,
          authTime: new Date(),
          amr: ['passkey'],
          orgId: null,
        },
      };
    };
    const deps = depsFor(session, grants, handoff);
    const url = new URL(`${config.endpoints.issuer}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'kilo-cli',
      redirect_uri: 'http://127.0.0.1:4100/callback',
      code_challenge: await s256Challenge(VERIFIER),
      code_challenge_method: 'S256',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      state: 'state-1',
      dpop_jkt: Buffer.alloc(32, 1).toString('base64url'),
    }).toString();
    const response = await handleOAuthRequest(
      new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ confirmation: 'posted-form' }).toString(),
      }),
      '/authorize',
      deps
    );
    expect(response?.status).toBe(302);
    expect(response?.headers.get('Location')).toContain('code=');
    await Promise.all(promises);
    expect(heldDuringOutbound).toBe(0);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => query.text)).toEqual(["SELECT 'handoff'", "SELECT 'grants'"]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  const signerKid = tokenKid(0, 'A'.repeat(43));

  function thirdPartyDeps(
    session: IdentityStoreSession,
    grants: GrantsAccess,
    handoff: AuthorizationHandoff,
    signerKeys: OAuthDeps['signerKeys']
  ): OAuthDeps {
    return {
      ...depsFor(session, grants, handoff),
      clients: async () => {
        await session.access(async identityStore => {
          await probe(identityStore, 'client');
        });
        return {
          kind: 'client',
          client: {
            clientId: CLIENT_ID,
            name: 'Test OIDC client',
            redirectUris: ['http://127.0.0.1:4100/callback'],
            authorizationCode: true,
            deviceGrant: false,
          },
        };
      },
      signerKeys,
    };
  }

  async function idTokenHintUrl(hint: string): Promise<Request> {
    const url = new URL(`${config.endpoints.issuer}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: 'http://127.0.0.1:4100/callback',
      code_challenge: await s256Challenge(VERIFIER),
      code_challenge_method: 'S256',
      scope: 'openid',
      state: 'state-1',
      prompt: 'none',
      id_token_hint: hint,
    }).toString();
    return new Request(url);
  }

  it('releases the store connection before a gated signer-key lookup that finds the key', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession(CONNECTION_STRING, context);
    const grants: GrantsAccess = work =>
      session.access(async identityStore => {
        await probe(identityStore, 'grants');
        const store = {
          issueCode: async () => ({ outcome: 'issued', orgRole: null }),
        } as unknown as GrantStore;
        return await work(store);
      });
    const handoff: AuthorizationHandoff = async () => {
      await session.access(async identityStore => {
        await probe(identityStore, 'handoff');
      });
      return {
        status: 'approved',
        approval: {
          clientKind: 'third_party',
          consentId: 'consent-1',
          accountId: 'oauth/user',
          browserSessionId: null,
          authTime: new Date(),
          amr: ['passkey'],
          orgId: null,
        },
      };
    };
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const publicJwk: UtsPublicJwk = {
      ...(await exportJWK(publicKey)),
      alg: 'EdDSA',
      kid: signerKid,
      use: 'sig',
    } as UtsPublicJwk;
    const hint = await new SignJWT({
      iss: config.endpoints.issuer,
      aud: CLIENT_ID,
      sub: 'oauth/user',
    })
      .setProtectedHeader({
        alg: 'EdDSA',
        typ: UTS_ID_TOKEN_JWT_TYPE,
        kid: signerKid,
      })
      .sign(privateKey);
    let openLookup!: () => void;
    const lookupGate = new Promise<void>(resolve => {
      openLookup = resolve;
    });
    let markLookupStarted!: () => void;
    const lookupStarted = new Promise<void>(resolve => {
      markLookupStarted = resolve;
    });
    const deps = thirdPartyDeps(session, grants, handoff, async kid => {
      expect(kid).toBe(signerKid);
      markLookupStarted();
      await lookupGate;
      return { status: 'found', key: publicJwk };
    });
    const pending = handleOAuthRequest(await idTokenHintUrl(hint), '/authorize', deps);
    await lookupStarted;
    const activeWhileStalled = clients.filter(client => !client.ended).length;
    openLookup();
    const response = await pending;
    expect(activeWhileStalled).toBe(0);
    expect(response?.status).toBe(302);
    expect(response?.headers.get('Location')).toContain('code=');
    await Promise.all(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
    expect(queries.map(query => ({ id: query.clientId, text: query.text }))).toEqual([
      { id: 1, text: "SELECT 'client'" },
      { id: 2, text: "SELECT 'handoff'" },
      { id: 2, text: "SELECT 'grants'" },
    ]);
  });

  it('releases the store connection before a gated signer-key lookup that is unavailable', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession(CONNECTION_STRING, context);
    const grants: GrantsAccess = work =>
      session.access(async identityStore => {
        await probe(identityStore, 'grants');
        const store = {
          issueCode: async () => ({ outcome: 'issued', orgRole: null }),
        } as unknown as GrantStore;
        return await work(store);
      });
    const handoff: AuthorizationHandoff = async () => {
      throw new Error('unexpected handoff during unavailable hint verification');
    };
    const encodedHeader = Buffer.from(
      JSON.stringify({
        alg: 'EdDSA',
        typ: UTS_ID_TOKEN_JWT_TYPE,
        kid: signerKid,
      })
    ).toString('base64url');
    const encodedPayload = Buffer.from(JSON.stringify({ iss: config.endpoints.issuer })).toString(
      'base64url'
    );
    const hint = `${encodedHeader}.${encodedPayload}.signature`;
    let openLookup!: () => void;
    const lookupGate = new Promise<void>(resolve => {
      openLookup = resolve;
    });
    let markLookupStarted!: () => void;
    const lookupStarted = new Promise<void>(resolve => {
      markLookupStarted = resolve;
    });
    const deps = thirdPartyDeps(session, grants, handoff, async kid => {
      expect(kid).toBe(signerKid);
      markLookupStarted();
      await lookupGate;
      return { status: 'unavailable' };
    });
    const pending = handleOAuthRequest(await idTokenHintUrl(hint), '/authorize', deps);
    await lookupStarted;
    const activeWhileStalled = clients.filter(client => !client.ended).length;
    openLookup();
    const response = await pending;
    expect(activeWhileStalled).toBe(0);
    expect(response?.status).toBe(503);
    await Promise.all(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(clients.every(client => client.ended)).toBe(true);
    expect(queries.map(query => ({ id: query.clientId, text: query.text }))).toEqual([
      { id: 1, text: "SELECT 'client'" },
    ]);
  });
});

describe('OIDC completeMint signing RPC', () => {
  const client = { kind: 'third_party' as const, clientId: CLIENT_ID };
  const grantId = crypto.randomUUID();
  const minted: Minted = {
    subjectId: 'user-test',
    orgId: null,
    orgRole: null,
    authTime: new Date(Date.now() - 60_000),
    amr: ['passkey'],
    tokenIds: [crypto.randomUUID()],
    scopes: [UTS_OPENID_SCOPE],
    oidc: { nonce: 'n-0S6_WzA2Mj', email: null },
  };

  function mintDeps(events: string[], combined: boolean) {
    const sign = async (_grantId: string, claims: readonly UtsAccessTokenClaims[]) => {
      events.push('sign');
      return { status: 'signed' as const, tokens: claims.map(() => 'access-token') };
    };
    const signIdToken = async () => {
      events.push('signIdToken');
      return { status: 'signed' as const, token: 'id-token' };
    };
    return {
      config,
      scopes: utsScopeEntry,
      releaseStore: () => events.push('releaseStore'),
      sign,
      signIdToken,
      ...(combined
        ? {
            signWithIdToken: async (
              _grantId: string,
              claims: readonly UtsAccessTokenClaims[],
              idClaims: SignableIdTokenBaseClaims
            ) => {
              events.push('signWithIdToken');
              expect(claims).toHaveLength(1);
              expect(idClaims).not.toHaveProperty('at_hash');
              expect(idClaims).toMatchObject({
                iss: config.endpoints.issuer,
                aud: CLIENT_ID,
                sid: grantId,
                nonce: 'n-0S6_WzA2Mj',
              });
              return { status: 'signed' as const, tokens: ['access-token'], idToken: 'id-token' };
            },
          }
        : {}),
    };
  }

  it('signs the access token and ID token in one combined signer call', async () => {
    const events: string[] = [];
    const response = await completeMint(
      mintDeps(events, true),
      client,
      grantId,
      minted,
      null,
      'authorization_code'
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.access_token).toBe('access-token');
    expect(body.id_token).toBe('id-token');
    expect(events).toEqual(['releaseStore', 'signWithIdToken']);
  });

  it('falls back to separate sign and signIdToken calls when the combined signer is omitted', async () => {
    const events: string[] = [];
    const response = await completeMint(
      mintDeps(events, false),
      client,
      grantId,
      minted,
      null,
      'authorization_code'
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.access_token).toBe('access-token');
    expect(body.id_token).toBe('id-token');
    expect(events).toEqual(['releaseStore', 'sign', 'signIdToken']);
  });

  it('falls back when the combined signer RPC is unavailable', async () => {
    const events: string[] = [];
    const response = await completeMint(
      {
        ...mintDeps(events, true),
        signWithIdToken: async () => {
          events.push('signWithIdToken');
          return { status: 'unavailable' as const };
        },
      },
      client,
      grantId,
      minted,
      null,
      'authorization_code'
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.access_token).toBe('access-token');
    expect(body.id_token).toBe('id-token');
    expect(events).toEqual(['releaseStore', 'signWithIdToken', 'sign', 'signIdToken']);
  });

  it('does not fall back when the combined signer refuses the claims', async () => {
    const events: string[] = [];
    const response = await completeMint(
      {
        ...mintDeps(events, true),
        signWithIdToken: async () => {
          events.push('signWithIdToken');
          return { status: 'misconfigured' as const, reason: 'invalid_claims' };
        },
      },
      client,
      grantId,
      minted,
      null,
      'authorization_code'
    );
    expect(response.status).toBe(500);
    expect(events).toEqual(['releaseStore', 'signWithIdToken']);
  });
});
