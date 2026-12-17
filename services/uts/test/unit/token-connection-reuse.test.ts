import {
  UTS_ATTESTATION_PARAMS,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  type UtsScopeEntry,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AttestationSettings } from '../../src/attest/config';
import { type AttestationGateDeps, attestCodeExchange } from '../../src/attest/gate';
import type { AttestationAccess, AttestationStore } from '../../src/attest/store';
import { type WaitUntil, withIdentityStore, withIdentityStoreScope } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess } from '../../src/grants/store';
import { handleToken, type TokenDeps } from '../../src/oauth/token-endpoint';
import { paramsOf } from '../../src/oauth/params';
import type { TokenRefusals } from '../../src/oauth/refusals';
import type { ScopeRegistry } from '../../src/scopes/policy';
import type { SignInAccess, SignInStore } from '../../src/signin/store';
import { deviceCodeGrant } from '../../src/signin/device/grant';
import { randomCredential } from '../../src/token/credentials';
import type { ThirdPartyClients } from '../../src/third-party/clients';

type FakePgClient = {
  id: number;
  connectionString: string;
  connected: boolean;
  ended: boolean;
  queries: string[];
  handlers: Map<string, Array<() => void>>;
  emit(event: string): void;
  on(event: string, listener: () => void): FakePgClient;
  connect(): Promise<void>;
  query(query: unknown): Promise<{ command: string; rows: unknown[]; rowCount: number }>;
  end(): Promise<void>;
};

const pgState = vi.hoisted(() => ({
  clients: [] as FakePgClient[],
  nextId: 1,
  connectHook: null as null | ((client: FakePgClient) => Promise<void>),
  queryHook: null as null | ((client: FakePgClient, query: unknown) => Promise<void>),
}));

vi.mock('pg', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  class FakeClient implements FakePgClient {
    id: number;
    connectionString: string;
    connected = false;
    ended = false;
    queries: string[] = [];
    handlers = new Map<string, Array<() => void>>();

    constructor(config: { connectionString?: string }) {
      this.id = pgState.nextId;
      pgState.nextId += 1;
      this.connectionString = config.connectionString ?? '';
      pgState.clients.push(this);
    }

    on(event: string, listener: () => void): this {
      const listeners = this.handlers.get(event) ?? [];
      listeners.push(listener);
      this.handlers.set(event, listeners);
      return this;
    }

    emit(event: string): void {
      for (const listener of this.handlers.get(event) ?? []) listener();
    }

    async connect(): Promise<void> {
      this.connected = true;
      if (pgState.connectHook !== null) await pgState.connectHook(this);
    }

    async query(query: unknown): Promise<{ command: string; rows: unknown[]; rowCount: number }> {
      const text =
        typeof query === 'string' ? query : String((query as { text?: string }).text ?? '');
      this.queries.push(text);
      if (pgState.queryHook !== null) await pgState.queryHook(this, query);
      if (/^\s*BEGIN\b/i.test(text)) return { command: 'BEGIN', rows: [], rowCount: 0 };
      if (/^\s*COMMIT\b/i.test(text)) return { command: 'COMMIT', rows: [], rowCount: 0 };
      if (/^\s*ROLLBACK\b/i.test(text)) return { command: 'ROLLBACK', rows: [], rowCount: 0 };
      return { command: 'SELECT', rows: [], rowCount: 0 };
    }

    async end(): Promise<void> {
      if (this.ended) return;
      this.ended = true;
      this.emit('end');
    }
  }
  const actualDefault = (actual.default ?? actual) as Record<string, unknown>;
  return { ...actual, default: { ...actualDefault, Client: FakeClient }, Client: FakeClient };
});

const CONNECTION = 'postgres://db.example.com/uts';
const THIRD_PARTY = 'https://client.example.com/oauth/client.json';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const fixtureScope: UtsScopeEntry = {
  audience: 'gateway',
  maxLifetimeSeconds: 600,
  allowedClients: ['third_party'],
  subjects: { kind: 'any_user' },
  thirdPartySafe: true,
  stepUp: false,
  patEligible: false,
  privileged: false,
  requiresSession: false,
  requiresOrgClaim: false,
  delegable: false,
  issuance: 'grant',
  delegatesTo: [],
  consentText: 'Use the gateway fixture',
};

const scopes: ScopeRegistry = scope => (scope === 'gateway:models.read' ? fixtureScope : null);

function makeContext() {
  const pending: Promise<unknown>[] = [];
  const ctx: WaitUntil = {
    waitUntil(promise) {
      pending.push(promise);
    },
  };
  return { ctx, pending };
}

async function flush(pending: Promise<unknown>[]): Promise<void> {
  while (pending.length > 0) {
    await Promise.allSettled(pending.splice(0));
  }
}

function formPost(fields: Record<string, string>, ip: string): Request {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return new Request(`${config.endpoints.issuer}/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'CF-Connecting-IP': ip,
    },
    body: body.toString(),
  });
}

function grantsThroughDb(
  connectionString: string,
  ctx: WaitUntil,
  handlers: {
    exchangeCode?: (input: unknown) => Promise<unknown>;
    refreshThirdParty?: (input: unknown) => Promise<unknown>;
  }
): GrantsAccess {
  return work =>
    withIdentityStore(connectionString, ctx, async store => {
      await store.rows({ text: 'SELECT 1', values: [] }, z.unknown());
      return work({
        exchangeCode: async (input: unknown) => {
          if (handlers.exchangeCode === undefined) throw new Error('unexpected exchangeCode');
          return handlers.exchangeCode(input);
        },
        refreshThirdParty: async (input: unknown) => {
          if (handlers.refreshThirdParty === undefined) {
            throw new Error('unexpected refreshThirdParty');
          }
          return handlers.refreshThirdParty(input);
        },
      } as unknown as GrantStore);
    });
}

function signInThroughDb(connectionString: string, ctx: WaitUntil, result: unknown): SignInAccess {
  return work =>
    withIdentityStore(connectionString, ctx, async store => {
      await store.rows({ text: 'SELECT 1', values: [] }, z.unknown());
      return work({ exchangeDeviceCode: async () => result } as unknown as SignInStore);
    });
}

function makeTokenDeps(
  connectionString: string,
  ctx: WaitUntil,
  overrides: {
    grants: GrantsAccess;
    refusals?: TokenRefusals;
    sign?: TokenDeps['sign'];
    publish?: TokenDeps['publish'];
    deviceCodeGrant?: TokenDeps['deviceCodeGrant'];
  }
): TokenDeps {
  return {
    config,
    grants: overrides.grants,
    refusals: overrides.refusals ?? {
      async write() {
        await withIdentityStore(connectionString, ctx, store =>
          store.transaction(async () => undefined)
        );
      },
      background(work) {
        ctx.waitUntil(work);
      },
      windows: new Map(),
      now: Date.now,
    },
    sign: overrides.sign ?? (async () => ({ status: 'unavailable' })),
    scopes,
    publish: overrides.publish ?? (async () => 'published'),
    deviceCodeGrant: overrides.deviceCodeGrant ?? (async () => ({ status: 'off' })),
    webClient: async () => null,
    exchange: null,
    homeWidgetGrant: async () => {
      throw new Error('unexpected home-widget grant');
    },
    attestation: async () => ({ kind: 'unavailable' }),
  };
}

const issuedMint = {
  outcome: 'issued',
  subjectId: 'subject-1',
  orgId: null,
  orgRole: null,
  authTime: new Date(Date.now() - 60_000),
  amr: ['passkey'],
  tokenIds: [crypto.randomUUID()],
  scopes: ['gateway:models.read'],
  refreshExpiresAt: new Date(Date.now() + 60_000),
  feedEntries: [],
};

beforeEach(() => {
  pgState.clients = [];
  pgState.nextId = 1;
  pgState.connectHook = null;
  pgState.queryHook = null;
});

describe('POST /token connection reuse', () => {
  it('reuses one connection for a refused authorization_code and its background audit', async () => {
    const { ctx, pending } = makeContext();
    const auditGate = Promise.withResolvers<void>();
    const deps = makeTokenDeps(CONNECTION, ctx, {
      grants: grantsThroughDb(CONNECTION, ctx, {
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      }),
      refusals: {
        async write() {
          await withIdentityStore(CONNECTION, ctx, async store => {
            await auditGate.promise;
            await store.transaction(async () => undefined);
          });
        },
        background(work) {
          pending.push(work);
        },
        windows: new Map(),
        now: Date.now,
      },
    });
    const response = await handleToken(
      formPost(
        {
          grant_type: UTS_GRANT_TYPES.authorizationCode,
          code: randomCredential(),
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: 'a'.repeat(43),
        },
        '198.51.100.1'
      ),
      deps
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(pgState.clients).toHaveLength(1);
    // The background audit claimed the idle client synchronously, so scope exit defers its end.
    expect(pgState.clients[0].ended).toBe(false);
    auditGate.resolve();
    await flush(pending);
    expect(pgState.clients).toHaveLength(1);
    expect(pgState.clients[0].ended).toBe(true);
  });

  it('reuses one connection for a refused refresh_token', async () => {
    const { ctx, pending } = makeContext();
    const deps = makeTokenDeps(CONNECTION, ctx, {
      grants: grantsThroughDb(CONNECTION, ctx, {
        refreshThirdParty: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      }),
    });
    const response = await handleToken(
      formPost(
        {
          grant_type: UTS_GRANT_TYPES.refreshToken,
          refresh_token: randomCredential(),
          client_id: THIRD_PARTY,
        },
        '198.51.100.2'
      ),
      deps
    );
    expect(response.status).toBe(400);
    await flush(pending);
    expect(pgState.clients).toHaveLength(1);
    expect(pgState.clients[0].ended).toBe(true);
  });

  it('reuses one connection for a refused device_code and resolves the client outside the scope', async () => {
    const { ctx, pending } = makeContext();
    const deps = makeTokenDeps(CONNECTION, ctx, {
      grants: async () => {
        throw new Error('unexpected grants call');
      },
    });
    const signIn = signInThroughDb(CONNECTION, ctx, { outcome: 'invalid_grant', feedEntries: [] });
    const clients = (async () => {
      expect(pgState.clients).toHaveLength(0);
      return { kind: 'client', client: { clientId: THIRD_PARTY, deviceGrant: true } };
    }) as unknown as ThirdPartyClients;
    const grant = deviceCodeGrant(deps, signIn, clients);
    const request = formPost(
      {
        grant_type: UTS_GRANT_TYPES.deviceCode,
        device_code: randomCredential(),
        client_id: THIRD_PARTY,
      },
      '198.51.100.3'
    );
    const params = new URLSearchParams();
    params.set('device_code', randomCredential());
    params.set('client_id', THIRD_PARTY);
    const response = await grant(request, paramsOf(params));
    expect(response.status).toBe(400);
    await flush(pending);
    expect(pgState.clients).toHaveLength(1);
    expect(pgState.clients[0].ended).toBe(true);
  });

  it('releases the connection before signing a successful authorization_code mint', async () => {
    const { ctx, pending } = makeContext();
    let endedAtSign: boolean[] = [];
    const deps = makeTokenDeps(CONNECTION, ctx, {
      grants: grantsThroughDb(CONNECTION, ctx, {
        exchangeCode: async () => issuedMint,
      }),
      sign: async (_grantId, claims) => {
        endedAtSign = pgState.clients.map(client => client.ended);
        return { status: 'signed', tokens: claims.map((_, index) => `token-${index}`) };
      },
    });
    const response = await handleToken(
      formPost(
        {
          grant_type: UTS_GRANT_TYPES.authorizationCode,
          code: randomCredential(),
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: 'a'.repeat(43),
        },
        '198.51.100.4'
      ),
      deps
    );
    expect(response.status).toBe(200);
    await flush(pending);
    expect(pgState.clients).toHaveLength(1);
    expect(endedAtSign).toEqual([true]);
    expect(pgState.clients[0].ended).toBe(true);
  });

  it('releases the connection before the Play Integrity decode and opens a fresh one to settle', async () => {
    const { ctx, pending } = makeContext();
    const endedAtDecode: boolean[][] = [];
    const storeAccess: AttestationAccess = work =>
      withIdentityStore(CONNECTION, ctx, async store => {
        await store.rows({ text: 'SELECT 1', values: [] }, z.unknown());
        return work({
          async claim() {
            return { outcome: 'claimed', accountId: 'account-1', storedKey: null };
          },
          async reservePlayDecode() {
            return true;
          },
          async settle() {
            return 'attested';
          },
        } as unknown as AttestationStore);
      });
    const gate: AttestationGateDeps = {
      environment: config.environment,
      settings: {} as AttestationSettings,
      decode: async () => {
        endedAtDecode.push(pgState.clients.map(client => client.ended));
        return { status: 'invalid_token' };
      },
      store: storeAccess,
      inFlight: new Set(),
      now: Date.now,
    };
    const integrityToken = 'aaaaaaaaaaaaaaaaaaaabbbbb.ccccc.ddddd.eeeee.fffff';
    const params = paramsOf(
      new URLSearchParams({
        [UTS_ATTESTATION_PARAMS.type]: 'play_integrity',
        [UTS_ATTESTATION_PARAMS.proof]: integrityToken,
      })
    );
    const outcome = await withIdentityStoreScope(() =>
      attestCodeExchange(
        params,
        {
          code: 'code',
          codeHash: new Uint8Array(32),
          clientId: 'kilo-mobile',
          redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
          codeChallenge: 'a'.repeat(43),
          dpopJkt: new Uint8Array(32),
        },
        gate
      )
    );
    expect(outcome).toEqual({ status: 'exchange' });
    await flush(pending);
    expect(endedAtDecode).toEqual([[true]]);
    expect(pgState.clients).toHaveLength(2);
    expect(pgState.clients.every(client => client.ended)).toBe(true);
  });
});

describe('identity store scope', () => {
  it('discards the connection on error and opens a fresh one next call', async () => {
    const { ctx } = makeContext();
    await withIdentityStoreScope(async () => {
      await expect(
        withIdentityStore(CONNECTION, ctx, async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');
      expect(pgState.clients).toHaveLength(1);
      expect(pgState.clients[0].ended).toBe(true);
      await withIdentityStore(CONNECTION, ctx, async () => undefined);
      expect(pgState.clients).toHaveLength(2);
    });
    expect(pgState.clients.every(client => client.ended)).toBe(true);
  });

  it('discards the connection on operation deadline expiry', async () => {
    const { ctx } = makeContext();
    await withIdentityStoreScope(async () => {
      await expect(
        withIdentityStore(CONNECTION, ctx, () => new Promise(() => undefined), {
          operationDeadlineMillis: 5,
        })
      ).rejects.toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
      expect(pgState.clients[0].ended).toBe(true);
      await withIdentityStore(CONNECTION, ctx, async () => undefined);
      expect(pgState.clients).toHaveLength(2);
    });
  });

  it('uses a dedicated client for a concurrent call in the same scope, then reuses the idle one', async () => {
    const { ctx } = makeContext();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    await withIdentityStoreScope(async () => {
      const first = withIdentityStore(CONNECTION, ctx, async () => {
        firstStarted.resolve();
        await releaseFirst.promise;
      });
      await firstStarted.promise;
      await withIdentityStore(CONNECTION, ctx, async () => undefined);
      expect(pgState.clients).toHaveLength(2);
      expect(pgState.clients[1].ended).toBe(true);
      releaseFirst.resolve();
      await first;
      await withIdentityStore(CONNECTION, ctx, async () => undefined);
      expect(pgState.clients).toHaveLength(2);
      expect(pgState.clients[0].ended).toBe(false);
    });
    expect(pgState.clients.every(client => client.ended)).toBe(true);
  });

  it('opens and closes one connection per call outside a scope', async () => {
    const { ctx } = makeContext();
    await withIdentityStore(CONNECTION, ctx, async () => undefined);
    await withIdentityStore(CONNECTION, ctx, async () => undefined);
    expect(pgState.clients).toHaveLength(2);
    expect(pgState.clients.every(client => client.ended)).toBe(true);
  });
});
