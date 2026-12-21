import { UTS_AUTHORIZE_PATH, UTS_ENDPOINTS, utsScopeEntry } from '@kilocode/uts-contracts';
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
import type { AuthorizationHandoff } from '../../src/oauth/authorize';
import { handleOAuthRequest, type OAuthDeps, type SecretDeps } from '../../src/oauth/routes';
import type { SignInMethods } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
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

const CLIENT_ID = 'https://client.example.com/oauth/metadata.json';
const REDIRECT = 'https://client.example.com/callback';

type QueryRecord = { clientId: number; text: string };

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryRecord[] = [];
let nextClientId = 0;

function queryText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  return (arg as { text?: string }).text ?? '';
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

function authorizeRequest(method: 'GET' | 'POST' = 'GET'): Request {
  const url = new URL(`${config.endpoints.issuer}${UTS_AUTHORIZE_PATH}`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope: 'openid',
    state: 'state-1',
    code_challenge: 'A'.repeat(43),
    code_challenge_method: 'S256',
  }).toString();
  return new Request(url, { method });
}

const resolvedClient = {
  kind: 'client' as const,
  client: {
    clientId: CLIENT_ID,
    name: 'Client',
    redirectUris: [REDIRECT],
    authorizationCode: true,
    deviceGrant: false,
  },
};

function authorizeDeps(
  session: IdentityStoreSession,
  handoff: AuthorizationHandoff,
  clients: OAuthDeps['clients']
): OAuthDeps {
  const methods: SignInMethods = {
    config,
    settings: readSignInConfig(signInInput({}), config),
    store: async () => {
      throw new Error('unexpected sign-in method store call');
    },
    email: { status: 'off' },
  };
  const secret = {
    handoff,
    device: { status: 'off' },
    signIn: {
      config,
      signIn: async () => {
        throw new Error('unexpected sign-in store call');
      },
      methods,
    },
    attestation: { kind: 'refused', problems: [] },
  } as unknown as SecretDeps;
  return {
    config,
    withStoreScope: (work: () => Promise<Response>) => session.scope(work),
    releaseStore: () => session.release(),
    scopes: utsScopeEntry,
    clients,
    secretDeps: async () => secret,
  } as unknown as OAuthDeps;
}

beforeEach(() => {
  clients = [];
  queries = [];
  nextClientId = 0;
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
    arg: unknown
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    queries.push({ clientId, text: queryText(arg) });
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /authorize identity-store connection reuse', () => {
  it('shares one pg.Client across client resolution and the sign-in handoff', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const handoff: AuthorizationHandoff = async () => {
      await session.access(store => probe(store, 'handoff'));
      return { status: 'denied' };
    };
    const deps = authorizeDeps(session, handoff, async () => {
      await session.access(store => probe(store, 'clients'));
      return resolvedClient;
    });

    const response = await handleOAuthRequest(authorizeRequest(), UTS_AUTHORIZE_PATH, deps);
    expect(response).not.toBeNull();
    if (response === null) throw new Error('expected authorize response');
    expect(response.status).toBe(302);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.map(query => query.text)).toEqual(["SELECT 'clients'", "SELECT 'handoff'"]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });
});

describe('POST /authorize identity-store connection use', () => {
  it('does not reuse one pg.Client across client resolution and the sign-in handoff', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const handoff: AuthorizationHandoff = async () => {
      await session.access(store => probe(store, 'handoff-1'));
      await session.access(store => probe(store, 'handoff-2'));
      return { status: 'denied' };
    };
    const deps = authorizeDeps(session, handoff, async () => {
      await session.access(store => probe(store, 'clients'));
      return resolvedClient;
    });

    const response = await handleOAuthRequest(authorizeRequest('POST'), UTS_AUTHORIZE_PATH, deps);
    expect(response).not.toBeNull();
    if (response === null) throw new Error('expected authorize response');
    expect(response.status).toBe(302);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'clients'",
      "SELECT 'handoff-1'",
      "SELECT 'handoff-2'",
    ]);
    expect(queries.map(query => query.clientId)).toEqual([1, 2, 3]);
    await drain(promises);
    expect(clients).toEqual([
      { id: 1, ended: true },
      { id: 2, ended: true },
      { id: 3, ended: true },
    ]);
  });
});
