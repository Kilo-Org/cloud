import {
  TokenResponseSchema,
  UTS_ACR_AAL2,
  UTS_ENDPOINTS,
  UTS_OPENID_SCOPE,
  utsScopeEntry,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess, Minted } from '../../src/grants/store';
import type { SignableIdTokenClaims, SignableIdTokenInputClaims } from '../../src/keys/claims';
import type { AuthorizationHandoff } from '../../src/oauth/authorize';
import { handleOAuthRequest, type OAuthDeps, type SecretDeps } from '../../src/oauth/routes';
import { completeMint, type MintObservation, type TokenDeps } from '../../src/oauth/token-endpoint';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { SignInMethods } from '../../src/signin/flows';
import type { SignInAccess } from '../../src/signin/store';
import type { ThirdPartyClients } from '../../src/third-party/clients';
import type {
  IdTokenSignerAccess,
  SignWithIdTokenAccess,
  SignerAccess,
} from '../../src/token/mint';
import { signInInput } from '../secrets-support';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const REDIRECT = 'https://client.example.com/callback';
const VERIFIER_CHALLENGE = 'A'.repeat(43);

function oidcMinted(): Minted {
  return {
    subjectId: 'oauth/oidc-user',
    orgId: null,
    orgRole: null,
    authTime: new Date(Date.now() - 60_000),
    amr: ['passkey'],
    tokenIds: [crypto.randomUUID(), crypto.randomUUID()],
    scopes: ['uts:openid', 'kilo-gateway:inference'],
    oidc: { nonce: 'nonce-1', email: { address: 'ada@example.com', verified: true } },
  };
}

type QueryHarness = {
  clientId: number;
  text: string;
  values: readonly unknown[];
};

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryHarness[] = [];
let nextClientId = 0;

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<QueryHarness, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[] };
  return { text: query.text ?? '', values: query.values ?? values ?? [] };
}

function resetPgState(): void {
  clients = [];
  queries = [];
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

async function probe(store: IdentityStore, label: string): Promise<void> {
  await store.rows({ text: `SELECT '${label}'`, values: [] }, z.object({}));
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
    queries.push({ clientId, ...queryParts(arg, values) });
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OIDC authorization_code mint signing RPC', () => {
  it('signs the access tokens and ID token in one signWithIdToken call without sign or signIdToken', async () => {
    const calls: string[] = [];
    const observations: MintObservation[] = [];
    const sign: SignerAccess = vi.fn(async () => {
      calls.push('sign');
      return { status: 'signed' as const, tokens: ['access-1', 'access-2'] };
    });
    const signIdToken: IdTokenSignerAccess = vi.fn(async () => {
      calls.push('signIdToken');
      return { status: 'signed' as const, token: 'id-token-fallback' };
    });
    const signWithIdToken: SignWithIdTokenAccess = vi.fn(
      async (
        _grantId: string,
        _claims: readonly UtsAccessTokenClaims[],
        idClaims: SignableIdTokenInputClaims
      ) => {
        calls.push('signWithIdToken');
        expect(idClaims).not.toHaveProperty('at_hash');
        expect(idClaims).toMatchObject({
          iss: config.endpoints.issuer,
          sub: 'oauth/oidc-user',
          aud: CLIENT_ID,
          amr: ['mfa', 'pop', 'user'],
          acr: UTS_ACR_AAL2,
          nonce: 'nonce-1',
          email: 'ada@example.com',
          email_verified: true,
        });
        return { status: 'signed' as const, tokens: ['access-1', 'access-2'], idToken: 'id-token' };
      }
    );
    const deps: Pick<
      TokenDeps,
      'config' | 'sign' | 'signIdToken' | 'signWithIdToken' | 'scopes' | 'recordMintCompletion'
    > & { releaseStore: () => void } = {
      config,
      sign,
      signIdToken,
      signWithIdToken,
      scopes: utsScopeEntry,
      releaseStore: () => calls.push('releaseStore'),
      recordMintCompletion: async observation => {
        observations.push(observation);
      },
    };
    const grantId = crypto.randomUUID();
    const response = await completeMint(
      deps,
      { kind: 'third_party', clientId: CLIENT_ID },
      grantId,
      oidcMinted(),
      null,
      'authorization_code'
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.id_token).toBe('id-token');
    expect(body.issued_tokens.map(token => token.scope)).toEqual([
      UTS_OPENID_SCOPE,
      'kilo-gateway:inference',
    ]);
    expect(signWithIdToken).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
    expect(signIdToken).not.toHaveBeenCalled();
    expect(calls).toEqual(['releaseStore', 'signWithIdToken']);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      status: 'prepared',
      flow: 'authorization_code',
      refreshKey: grantId,
    });
  });

  it('falls back to sign plus signIdToken when signWithIdToken is not supplied', async () => {
    const calls: string[] = [];
    let seenIdClaims: unknown;
    const sign: SignerAccess = vi.fn(async () => {
      calls.push('sign');
      return { status: 'signed' as const, tokens: ['access-1', 'access-2'] };
    });
    const signIdToken: IdTokenSignerAccess = vi.fn(
      async (_grantId: string, claims: SignableIdTokenClaims) => {
        calls.push('signIdToken');
        seenIdClaims = claims;
        return { status: 'signed' as const, token: 'id-token-fallback' };
      }
    );
    const response = await completeMint(
      {
        config,
        sign,
        signIdToken,
        scopes: utsScopeEntry,
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      crypto.randomUUID(),
      oidcMinted(),
      null,
      'authorization_code'
    );
    expect(response.status).toBe(200);
    expect(TokenResponseSchema.parse(await response.json()).id_token).toBe('id-token-fallback');
    expect(calls).toEqual(['sign', 'signIdToken']);
    expect(seenIdClaims).toMatchObject({
      aud: CLIENT_ID,
      at_hash: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
  });

  it('reports an unavailable combined signer as a retryable error without a prepared observation', async () => {
    const observations: MintObservation[] = [];
    const sign: SignerAccess = vi.fn(async () => {
      throw new Error('sign must not run');
    });
    const signIdToken: IdTokenSignerAccess = vi.fn(async () => {
      throw new Error('signIdToken must not run');
    });
    const signWithIdToken: SignWithIdTokenAccess = vi.fn(async () => ({
      status: 'unavailable' as const,
    }));
    const response = await completeMint(
      {
        config,
        sign,
        signIdToken,
        signWithIdToken,
        scopes: utsScopeEntry,
        recordMintCompletion: async observation => {
          observations.push(observation);
        },
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      crypto.randomUUID(),
      oidcMinted(),
      null,
      'authorization_code'
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(signWithIdToken).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
    expect(signIdToken).not.toHaveBeenCalled();
    expect(observations).toEqual([
      expect.objectContaining({ status: 'not_prepared', flow: 'authorization_code' }),
    ]);
  });
});

function authorizeDeps(session: IdentityStoreSession, onScope: () => void): OAuthDeps {
  const settings = readSignInConfig(signInInput({}), config);
  const methods: SignInMethods = {
    config,
    settings,
    store: async () => {
      throw new Error('unexpected sign-in method store call');
    },
    email: { status: 'off' },
  };
  const unexpectedSignIn: SignInAccess = async () => {
    throw new Error('unexpected sign-in store call');
  };
  const grants: GrantsAccess = work =>
    session.access(async store => {
      await probe(store, 'code');
      const grantStore = {
        issueCode: async () => ({ outcome: 'issued' as const, orgRole: null }),
      } as unknown as GrantStore;
      return await work(grantStore);
    });
  const clientsAccess: ThirdPartyClients = async clientId => {
    await session.access(async store => {
      await probe(store, 'client');
    });
    return {
      kind: 'client',
      client: {
        clientId,
        name: 'Authorize reuse client',
        redirectUris: [REDIRECT],
        authorizationCode: true,
        deviceGrant: false,
      },
    };
  };
  const handoff: AuthorizationHandoff = async () => {
    await session.access(async store => {
      await probe(store, 'handoff');
    });
    return {
      status: 'approved',
      approval: {
        clientKind: 'third_party',
        consentId: crypto.randomUUID(),
        accountId: 'oauth/authorize-user',
        browserSessionId: null,
        authTime: new Date(Date.now() - 30_000),
        amr: ['passkey'],
        orgId: null,
      },
    };
  };
  const signIn = { config, signIn: unexpectedSignIn, methods };
  const secret: SecretDeps = {
    handoff,
    device: { status: 'off' },
    signIn,
    attestation: { kind: 'unattested_development' },
  } as unknown as SecretDeps;
  return {
    config,
    grants,
    clients: clientsAccess,
    scopes: utsScopeEntry,
    withStoreScope: async (work: () => Promise<unknown>) => {
      onScope();
      return await session.scope(work);
    },
    secretDeps: async () => secret,
    signInStore: unexpectedSignIn,
    web: { keys: async () => ({ status: 'unconfigured' }) },
    ...secret,
  } as unknown as OAuthDeps;
}

function authorizeRequest(withClient: boolean): Request {
  const url = new URL(`${config.endpoints.issuer}/authorize`);
  if (withClient) {
    url.searchParams.set('client_id', CLIENT_ID);
    url.searchParams.set('redirect_uri', REDIRECT);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid');
    url.searchParams.set('code_challenge', VERIFIER_CHALLENGE);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', 'state-1');
  }
  return new Request(url);
}

describe('/authorize identity-store connection reuse', () => {
  it('reuses one connection across client lookup, hand-off and code issuance', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    let scopes = 0;
    const response = await handleOAuthRequest(
      authorizeRequest(true),
      '/authorize',
      authorizeDeps(session, () => {
        scopes++;
      })
    );
    expect(response).not.toBeNull();
    if (response === null) throw new Error('expected an authorize redirect');
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('Location') ?? '').searchParams.get('code')).not.toBeNull();
    await drain(promises);
    expect(scopes).toBe(1);
    expect(clients).toEqual([{ id: 1, ended: true }]);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'client'",
      "SELECT 'handoff'",
      "SELECT 'code'",
    ]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
  });

  it('opens no connection on an early validation failure', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    let scopes = 0;
    const response = await handleOAuthRequest(
      authorizeRequest(false),
      '/authorize',
      authorizeDeps(session, () => {
        scopes++;
      })
    );
    expect(response).not.toBeNull();
    if (response === null) throw new Error('expected an authorize error response');
    expect(response.status).toBe(400);
    await drain(promises);
    expect(scopes).toBe(1);
    expect(clients).toEqual([]);
    expect(queries).toEqual([]);
  });
});
