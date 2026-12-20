import {
  KILO_MOBILE_CLIENT_ID,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_TOKEN_PATH,
  utsScopeEntry,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AttestationSettings } from '../../src/attest/config';
import type { AttestationGateDeps, AttestationService } from '../../src/attest/gate';
import type {
  AttestationAccess,
  AttestationStore,
  ClaimInput,
  ClaimPlayResult,
  ClaimResult,
  SettleInput,
  SettleOutcome,
} from '../../src/attest/store';
import {
  createIdentityStoreSession,
  IdentityStoreError,
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess, Minted } from '../../src/grants/store';
import type { PlayDecodeResult } from '../../src/attest/play-integrity';
import { tokenRefusalWriter, type TokenRefusals } from '../../src/oauth/refusals';
import { handleToken, type DeviceGrantState, type TokenDeps } from '../../src/oauth/token-endpoint';
import type { FeedPublish } from '../../src/revocation/publish';
import type { ScopeRegistry } from '../../src/scopes/policy';
import { deviceCodeGrant } from '../../src/signin/device/grant';
import type {
  DeviceExchangeInput,
  DeviceExchangeResult,
  SignInAccess,
  SignInStore,
} from '../../src/signin/store';
import type { SignerAccess } from '../../src/token/mint';
import { firstPartyRefreshToken, randomCredential } from '../../src/token/credentials';
import { playIntegrityToken, playRequestHashOf, playVerdict } from '../../scripts/attest-standins';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const TOKEN_URL = `${config.endpoints.issuer}${UTS_TOKEN_PATH}`;
const THIRD_PARTY = 'https://client.example.com/oauth/metadata.json';
const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const MOBILE_SCOPE = 'notifications:badges.read';
const PACKAGE = 'com.example.kilo';
const DIGEST = new Uint8Array(32).fill(0x5a);
const ALLOWED_ACCOUNT = '11111111-2222-4333-8444-555555555555';
const VERIFIER = randomCredential();
const scopes: ScopeRegistry = utsScopeEntry;

type QueryHarness = {
  clientId: number;
  text: string;
  values: readonly unknown[];
};

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryHarness[] = [];
let events: string[] = [];
let nextClientId = 0;
let onQuery: ((query: QueryHarness) => Promise<void> | void) | undefined;
let nextIp = 1;

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<QueryHarness, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[] };
  return { text: query.text ?? '', values: query.values ?? values ?? [] };
}

function resetPgState(): void {
  clients = [];
  queries = [];
  events = [];
  nextClientId = 0;
  onQuery = undefined;
}

function clientIp(): string {
  const octet = 1 + (nextIp++ % 250);
  return [198, 51, 100, octet].join('.');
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

async function dpopProof(): Promise<string> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  return await new SignJWT({
    jti: crypto.randomUUID(),
    htm: 'POST',
    htu: TOKEN_URL,
    iat: Math.floor(Date.now() / 1000),
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk })
    .sign(privateKey);
}

function formRequest(
  fields: Record<string, string>,
  headers: Record<string, string> = {}
): Request {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return new Request(TOKEN_URL, {
    method: 'POST',
    body: body.toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'CF-Connecting-IP': clientIp(),
      ...headers,
    },
  });
}

function minted(overrides: Partial<Minted> = {}): Minted {
  return {
    subjectId: 'subject-of-the-grant',
    orgId: null,
    orgRole: null,
    authTime: new Date(Date.now() - 60_000),
    amr: ['passkey'],
    tokenIds: [crypto.randomUUID()],
    scopes: [MOBILE_SCOPE],
    ...overrides,
  };
}

function grantsAccessFor(
  session: IdentityStoreSession,
  handlers: Partial<GrantStore>
): GrantsAccess {
  const unexpected = (method: keyof GrantStore) => async (): Promise<never> => {
    throw new Error(`unexpected ${method}`);
  };
  const store: GrantStore = {
    issueCode: unexpected('issueCode'),
    exchangeCode: unexpected('exchangeCode'),
    refreshFirstParty: unexpected('refreshFirstParty'),
    refreshThirdParty: unexpected('refreshThirdParty'),
    revoke: unexpected('revoke'),
    introspect: unexpected('introspect'),
    exchangeDelegated: unexpected('exchangeDelegated'),
    exchangeHomeWidget: unexpected('exchangeHomeWidget'),
    consumeJti: unexpected('consumeJti'),
    ...handlers,
  };
  return work =>
    session.access(async identityStore => {
      await probe(identityStore, 'grant');
      return await work(store);
    });
}

type AttestationHandlers = {
  claim?: (input: ClaimInput) => ClaimResult;
  claimPlayAttestation?: (
    input: ClaimInput,
    clientIp?: string | null
  ) => ClaimPlayResult | Promise<ClaimPlayResult>;
  settle?: (input: SettleInput) => SettleOutcome;
  reservePlayDecode?: (accountId: string, clientIp?: string | null) => boolean | Promise<boolean>;
  exempt?: (input: { environment: UtsEnvironment; codeHash: Uint8Array }) => void | Promise<void>;
};

function attestationAccessFor(
  session: IdentityStoreSession,
  handlers: AttestationHandlers
): AttestationAccess {
  const access: AttestationAccess = work =>
    session.access(async identityStore => {
      const store: AttestationStore = {
        claim: async input => {
          await probe(identityStore, 'claim');
          if (handlers.claim === undefined) throw new Error('unexpected claim');
          return handlers.claim(input);
        },
        claimPlayAttestation: async (input, clientIp) => {
          await probe(identityStore, 'claimPlay');
          if (handlers.claimPlayAttestation === undefined) {
            throw new Error('unexpected claimPlayAttestation');
          }
          return await handlers.claimPlayAttestation(input, clientIp);
        },
        settle: async input => {
          await probe(identityStore, 'settle');
          if (handlers.settle === undefined) throw new Error('unexpected settle');
          return handlers.settle(input);
        },
        reservePlayDecode: async (accountId, clientIp) => {
          await probe(identityStore, 'reserve');
          if (handlers.reservePlayDecode === undefined) {
            throw new Error('unexpected reservePlayDecode');
          }
          return await handlers.reservePlayDecode(accountId, clientIp);
        },
        exempt: async input => {
          await probe(identityStore, 'exempt');
          if (handlers.exempt === undefined) throw new Error('unexpected exempt');
          await handlers.exempt(input);
        },
        appAttestKey: async () => {
          throw new Error('unexpected appAttestKey');
        },
        registerAppAttestKey: async () => {
          throw new Error('unexpected registerAppAttestKey');
        },
        advanceAppAttestKey: async () => {
          throw new Error('unexpected advanceAppAttestKey');
        },
        countEmailStartPlayDecode: async () => {
          throw new Error('unexpected countEmailStartPlayDecode');
        },
      };
      return await work(store);
    });
  access.release = () => session.release();
  return access;
}

function signInAccessFor(
  session: IdentityStoreSession,
  exchange: (input: DeviceExchangeInput) => DeviceExchangeResult | Promise<DeviceExchangeResult>
): SignInAccess {
  return work =>
    session.access(async identityStore => {
      const store = {
        exchangeDeviceCode: async (input: DeviceExchangeInput) => {
          await probe(identityStore, 'device');
          return await exchange(input);
        },
      } as unknown as SignInStore;
      return await work(store);
    });
}

function refusalsFor(
  session: IdentityStoreSession,
  waitUntil: WaitUntil,
  windows: Map<string, number>
): TokenRefusals {
  return {
    write: tokenRefusalWriter(session.access),
    background: work => waitUntil.waitUntil(session.track(work)),
    windows,
    now: Date.now,
  };
}

const fakeSign: SignerAccess = async (_grantId, claims) => {
  events.push('sign');
  return { status: 'signed', tokens: claims.map(() => 'token') };
};

function tokenDepsFor(options: {
  session: IdentityStoreSession;
  waitUntil: WaitUntil;
  grants: GrantsAccess;
  attestation?: AttestationService;
  device?: DeviceGrantState;
  publish?: FeedPublish;
  sign?: SignerAccess;
  windows?: Map<string, number>;
}): TokenDeps {
  const refusals = refusalsFor(options.session, options.waitUntil, options.windows ?? new Map());
  return {
    config,
    withStoreScope: work => options.session.scope(work),
    releaseStore: () => {
      events.push('releaseStore');
      options.session.release();
    },
    grants: options.grants,
    refusals,
    sign: options.sign ?? fakeSign,
    scopes,
    publish:
      options.publish ??
      (async entries => {
        events.push(`publish:${entries.length}`);
        return 'published';
      }),
    deviceCodeGrant: async () => options.device ?? { status: 'off' },
    webClient: async () => null,
    exchange: null,
    homeWidgetGrant: async () => {
      throw new Error('unexpected home-widget exchange');
    },
    attestation: async () => options.attestation ?? { kind: 'unavailable' },
  };
}

function deviceServiceFor(
  session: IdentityStoreSession,
  waitUntil: WaitUntil,
  windows: Map<string, number>,
  exchange: (input: DeviceExchangeInput) => DeviceExchangeResult | Promise<DeviceExchangeResult>
): DeviceGrantState {
  return {
    status: 'served',
    grant: deviceCodeGrant(
      {
        config,
        sign: fakeSign,
        scopes,
        publish: async () => 'published',
        refusals: refusalsFor(session, waitUntil, windows),
        releaseStore: () => session.release(),
      },
      signInAccessFor(session, exchange),
      async () => {
        throw new Error('unexpected third-party client lookup');
      }
    ),
  };
}

function thirdPartyCodeRequest(): Request {
  return formRequest({
    grant_type: 'authorization_code',
    code: randomCredential(),
    redirect_uri: 'https://client.example.com/callback',
    client_id: THIRD_PARTY,
    code_verifier: VERIFIER,
  });
}

async function thirdPartyRefreshRequest(): Promise<Request> {
  return formRequest({
    grant_type: UTS_GRANT_TYPES.refreshToken,
    refresh_token: randomCredential(),
    client_id: THIRD_PARTY,
  });
}

async function firstPartyRefreshRequest(token: string): Promise<Request> {
  return formRequest(
    {
      grant_type: UTS_GRANT_TYPES.refreshToken,
      refresh_token: token,
      client_id: 'kilo-cli',
    },
    { DPoP: await dpopProof() }
  );
}

async function deviceRequest(): Promise<Request> {
  return formRequest(
    {
      grant_type: UTS_GRANT_TYPES.deviceCode,
      device_code: randomCredential(),
      client_id: 'kilo-cli',
    },
    { DPoP: await dpopProof() }
  );
}

const decodeMustNotRun = async (): Promise<PlayDecodeResult> => {
  throw new Error('decode must not run');
};

async function mobileExchangeRequest(
  code: string,
  attestation: Record<string, string>
): Promise<Request> {
  return formRequest(
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: MOBILE_REDIRECT,
      client_id: KILO_MOBILE_CLIENT_ID,
      code_verifier: VERIFIER,
      ...attestation,
    },
    { DPoP: await dpopProof() }
  );
}

function attestationSettings(e2e: AttestationSettings['e2e'] = null): AttestationSettings {
  return {
    appAttest: {
      appId: 'ABCDE12345.com.example.kilo',
      rootCertificate: new Uint8Array(),
      environments: ['production'],
    },
    play: {
      auth: {
        kind: 'service_account_key',
        key: {
          clientEmail: 'sa@example.com',
          privateKeyId: 'c'.repeat(40),
          privateKeyPem: '',
        },
      },
      endpoints: { tokenUri: 'https://example.com/token', apiBase: 'https://example.com/v1' },
      expectation: { packageName: PACKAGE, certificateDigests: [DIGEST] },
    },
    e2e,
  };
}

function gateFor(
  store: AttestationAccess,
  decode: (token: string) => Promise<PlayDecodeResult>,
  e2e: AttestationSettings['e2e'] = null
): AttestationService {
  const gate: AttestationGateDeps = {
    environment: config.environment,
    settings: attestationSettings(e2e),
    decode,
    store,
    inFlight: new Set(),
    now: Date.now,
  };
  return { kind: 'verified', gate };
}

function issuingGrants(session: IdentityStoreSession): GrantsAccess {
  return grantsAccessFor(session, {
    exchangeCode: async () => ({
      outcome: 'issued',
      refreshExpiresAt: null,
      ...minted(),
    }),
  });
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
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const query = { clientId, ...queryParts(arg, values) };
    queries.push(query);
    events.push(`query:${clientId}`);
    const result = { command: 'SELECT', rowCount: 0, rows: [], fields: [] };
    const hook = onQuery?.(query);
    return hook === undefined ? Promise.resolve(result) : hook.then(() => result);
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /token identity-store connection reuse', () => {
  it('reuses one connection for a stored-grant refusal and its background audit without blocking the 400', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const insertStarted = Promise.withResolvers<void>();
    const insertGate = Promise.withResolvers<void>();
    onQuery = async query => {
      if (!query.text.toLowerCase().includes('audit_events')) return;
      insertStarted.resolve();
      await insertGate.promise;
    };
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      }),
    });

    const response = await handleToken(thirdPartyCodeRequest(), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });

    await insertStarted.promise;
    expect(queries.map(query => query.clientId)).toEqual([1, 1]);
    expect(queries[1]?.text.toLowerCase()).toContain('audit_events');
    expect(queries[1]?.values).toContain('ai.kilo.uts.token.denied');
    expect(clients).toEqual([{ id: 1, ended: false }]);

    insertGate.resolve();
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('reuses one connection for first-party and third-party refresh_token and device_code refusals', async () => {
    const scenarios = [
      {
        name: 'first-party refresh',
        grants: (session: IdentityStoreSession) =>
          grantsAccessFor(session, {
            refreshFirstParty: async () => ({ outcome: 'invalid_grant' }),
          }),
        request: () =>
          firstPartyRefreshRequest(firstPartyRefreshToken(crypto.randomUUID(), randomCredential())),
      },
      {
        name: 'third-party refresh',
        grants: (session: IdentityStoreSession) =>
          grantsAccessFor(session, {
            refreshThirdParty: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
          }),
        request: thirdPartyRefreshRequest,
      },
      {
        name: 'device_code',
        grants: (session: IdentityStoreSession) =>
          grantsAccessFor(session, {
            exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
          }),
        request: deviceRequest,
      },
    ];

    for (const scenario of scenarios) {
      resetPgState();
      const { context, promises } = waitUntilCollector();
      const session = createIdentityStoreSession('unused', context);
      const windows = new Map<string, number>();
      const grants = scenario.grants(session);
      const exchange = async (): Promise<DeviceExchangeResult> => ({
        outcome: 'invalid_grant',
        feedEntries: [],
      });
      const device =
        scenario.name === 'device_code'
          ? deviceServiceFor(session, context, windows, exchange)
          : undefined;
      const deps = tokenDepsFor({
        session,
        waitUntil: context,
        grants,
        device,
        windows,
      });

      const response = await handleToken(await scenario.request(), deps);
      expect(response.status, scenario.name).toBe(400);
      await drain(promises);
      expect(
        clients.map(client => client.id),
        scenario.name
      ).toEqual([1]);
      expect(
        queries.every(query => query.clientId === 1),
        scenario.name
      ).toBe(true);
      expect(
        queries.some(query => query.text.toLowerCase().includes('audit_events')),
        scenario.name
      ).toBe(true);
      expect(clients[0]?.ended, scenario.name).toBe(true);
    }
  });

  it('closes promptly when the refusal statement already audited the denial', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {
        refreshFirstParty: async () => ({ outcome: 'dpop_mismatch' }),
      }),
    });

    const response = await handleToken(
      await firstPartyRefreshRequest(
        firstPartyRefreshToken(crypto.randomUUID(), randomCredential())
      ),
      deps
    );
    expect(response.status).toBe(400);
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
    expect(queries.some(query => query.text.toLowerCase().includes('audit_events'))).toBe(false);
  });

  it('suppresses a repeat refusal audit and closes the connection delivered to the grant', async () => {
    const windows = new Map<string, number>();
    const run = async (): Promise<{ clients: typeof clients; queries: typeof queries }> => {
      resetPgState();
      const { context, promises } = waitUntilCollector();
      const session = createIdentityStoreSession('unused', context);
      const deps = tokenDepsFor({
        session,
        waitUntil: context,
        windows,
        grants: grantsAccessFor(session, {
          exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
        }),
      });
      const response = await handleToken(thirdPartyCodeRequest(), deps);
      expect(response.status).toBe(400);
      await drain(promises);
      return { clients: [...clients], queries: [...queries] };
    };

    const first = await run();
    expect(first.clients).toEqual([{ id: 1, ended: true }]);
    const firstAudited = first.queries.some(query =>
      query.text.toLowerCase().includes('audit_events')
    );
    expect(firstAudited).toBe(true);
    const second = await run();
    expect(second.clients).toEqual([{ id: 1, ended: true }]);
    const secondAudited = second.queries.some(query =>
      query.text.toLowerCase().includes('audit_events')
    );
    expect(secondAudited).toBe(false);
  });

  it('reuses one connection for exempt exchange and refusal audit in development', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const store = attestationAccessFor(session, { exempt: () => undefined });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      }),
      attestation: { kind: 'unattested_development', store },
    });
    const code = randomCredential();
    const response = await handleToken(await mobileExchangeRequest(code, {}), deps);
    expect(response.status).toBe(400);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'exempt'",
      "SELECT 'grant'",
      expect.stringContaining('audit_events'),
    ]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('reuses one connection for an already-attested claim, exchange and refusal audit', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const store = attestationAccessFor(session, {
      claim: () => ({ outcome: 'attested' }),
    });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      }),
      attestation: gateFor(store, decodeMustNotRun),
    });
    const code = randomCredential();
    const response = await handleToken(await mobileExchangeRequest(code, {}), deps);
    expect(response.status).toBe(400);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'claim'",
      "SELECT 'grant'",
      expect.stringContaining('audit_events'),
    ]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('reuses one connection for local-crypto e2e attestation claim, settle, exchange and refusal audit', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('publicKey' in keyPair)) throw new Error('expected CryptoKeyPair');
    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    if (!(spki instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
    const store = attestationAccessFor(session, {
      claim: () => ({ outcome: 'claimed', accountId: ALLOWED_ACCOUNT, storedKey: null }),
      settle: () => 'attested',
    });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      }),
      attestation: gateFor(store, decodeMustNotRun, {
        publicKeySpki: new Uint8Array(spki),
        allowedAccountIds: new Set([ALLOWED_ACCOUNT]),
      }),
    });
    const code = randomCredential();
    const challenge = await playRequestHashOf(code);
    const signature = Buffer.from(
      await crypto.subtle.sign('Ed25519', keyPair.privateKey, new TextEncoder().encode(challenge))
    ).toString('base64url');
    const attestation = { attestation_type: 'e2e_ed25519', attestation: signature };
    const response = await handleToken(await mobileExchangeRequest(code, attestation), deps);
    expect(response.status).toBe(400);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'claim'",
      "SELECT 'settle'",
      "SELECT 'grant'",
      expect.stringContaining('audit_events'),
    ]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the connection before the signer RPC on a successful attested exchange', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('publicKey' in keyPair)) throw new Error('expected CryptoKeyPair');
    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    if (!(spki instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
    const store = attestationAccessFor(session, {
      claim: () => ({ outcome: 'claimed', accountId: ALLOWED_ACCOUNT, storedKey: null }),
      settle: () => 'attested',
    });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: issuingGrants(session),
      attestation: gateFor(store, decodeMustNotRun, {
        publicKeySpki: new Uint8Array(spki),
        allowedAccountIds: new Set([ALLOWED_ACCOUNT]),
      }),
    });
    const code = randomCredential();
    const challenge = await playRequestHashOf(code);
    const signature = Buffer.from(
      await crypto.subtle.sign('Ed25519', keyPair.privateKey, new TextEncoder().encode(challenge))
    ).toString('base64url');
    const attestation = { attestation_type: 'e2e_ed25519', attestation: signature };
    const response = await handleToken(await mobileExchangeRequest(code, attestation), deps);
    expect(response.status).toBe(200);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    const endAt = events.indexOf('end:1');
    const signAt = events.indexOf('sign');
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(signAt).toBeGreaterThan(endAt);
    expect(events.indexOf('releaseStore')).toBeLessThan(signAt);
  });

  it('uses one statement for an exhausted Play Integrity claim without a compensating release', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const store = attestationAccessFor(session, {
      claimPlayAttestation: () => ({ outcome: 'budget_exhausted' }),
      settle: () => 'released',
    });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: issuingGrants(session),
      attestation: gateFor(store, decodeMustNotRun, null),
    });
    const code = randomCredential();
    const attestation = { attestation_type: 'play_integrity', attestation: playIntegrityToken() };
    const response = await handleToken(await mobileExchangeRequest(code, attestation), deps);
    expect(response.status).toBe(429);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual(["SELECT 'claimPlay'"]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('opens two connections across Play Integrity and releases the first before Google decode', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const code = randomCredential();
    const requestHash = await playRequestHashOf(code);
    const store = attestationAccessFor(session, {
      claimPlayAttestation: () => ({
        outcome: 'claimed',
        accountId: ALLOWED_ACCOUNT,
        storedKey: null,
      }),
      settle: () => 'attested',
    });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: issuingGrants(session),
      attestation: gateFor(
        store,
        async () => {
          events.push('decode');
          return {
            status: 'decoded',
            verdict: {
              ...playVerdict({
                requestHash,
                packageName: PACKAGE,
                certificateDigest: Buffer.from(DIGEST).toString('base64url'),
              }),
              requestDetails: {
                requestPackageName: PACKAGE,
                requestHash,
                timestampMillis: Date.now(),
              },
            },
          };
        },
        null
      ),
    });
    const attestation = { attestation_type: 'play_integrity', attestation: playIntegrityToken() };
    const response = await handleToken(await mobileExchangeRequest(code, attestation), deps);
    expect(response.status).toBe(200);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => query.clientId)).toEqual([1, 2, 2]);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'claimPlay'",
      "SELECT 'settle'",
      "SELECT 'grant'",
    ]);
    const firstEndAt = events.indexOf('end:1');
    const decodeAt = events.indexOf('decode');
    expect(firstEndAt).toBeGreaterThanOrEqual(0);
    expect(decodeAt).toBeGreaterThan(firstEndAt);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the connection before a non-empty feed publish', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const entry = {
      kind: 'grant' as const,
      id: crypto.randomUUID(),
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    let publishSawReleasedConnection = false;
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [entry] }),
      }),
      publish: async entries => {
        events.push(`publish:${entries.length}`);
        publishSawReleasedConnection = clients[0]?.ended === true;
        return 'published';
      },
    });

    const response = await handleToken(thirdPartyCodeRequest(), deps);
    expect(response.status).toBe(400);
    expect(publishSawReleasedConnection).toBe(true);
    const publishAt = events.indexOf('publish:1');
    expect(publishAt).toBeGreaterThan(events.indexOf('end:1'));
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('discards a failed claim connection without opening a compensating release transaction', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const failure = new IdentityStoreError('retryable', {
      sqlState: '08006',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const store = attestationAccessFor(session, {
      claimPlayAttestation: () => {
        throw failure;
      },
      settle: () => 'released',
    });
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: issuingGrants(session),
      attestation: gateFor(store, decodeMustNotRun, null),
    });
    const attestation = { attestation_type: 'play_integrity', attestation: playIntegrityToken() };
    const code = randomCredential();
    const response = await handleToken(await mobileExchangeRequest(code, attestation), deps);
    expect(response.status).toBe(503);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.map(query => query.clientId)).toEqual([1]);
    expect(queries.map(query => query.text)).toEqual(["SELECT 'claimPlay'"]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('discards an operation-deadline timeout so the next operation starts fresh', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context, {
      operationDeadlineMillis: 10,
    });
    onQuery = async query => {
      if (query.text.includes("'hang'")) await new Promise(() => undefined);
    };
    const timedOut = session.scope(() => session.access(store => probe(store, 'hang')));
    await expect(timedOut).rejects.toMatchObject({
      failure: 'retryable',
      systemCode: 'ETIMEDOUT',
    });
    await session.scope(() => session.access(store => probe(store, 'fresh')));
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => query.clientId)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('falls back to a dedicated connection for overlapping concurrent calls on a busy session', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    onQuery = async query => {
      if (query.text.includes("'first'")) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
    };
    await session.scope(async () => {
      const first = session.access(async store => {
        await probe(store, 'first');
        return 'first';
      });
      await firstEntered.promise;
      const second = await session.access(async store => {
        await probe(store, 'second');
        return 'second';
      });
      expect(second).toBe('second');
      releaseFirst.resolve();
      expect(await first).toBe('first');
    });
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => query.clientId)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('opens a dedicated connection per operation outside a POST /token store scope', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    await session.access(store => probe(store, 'one'));
    await session.access(store => probe(store, 'two'));
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => query.clientId)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('opens no connection for token requests refused before any database statement', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const deps = tokenDepsFor({
      session,
      waitUntil: context,
      grants: grantsAccessFor(session, {}),
    });

    const missingGrant = await handleToken(formRequest({ client_id: 'kilo-cli' }), deps);
    expect(missingGrant.status).toBe(400);

    const invalidProof = await handleToken(
      formRequest({
        grant_type: 'authorization_code',
        code: randomCredential(),
        redirect_uri: 'https://client.example.com/callback',
        client_id: 'kilo-cli',
        code_verifier: VERIFIER,
      }),
      deps
    );
    expect(invalidProof.status).toBe(400);

    const invalidScope = await handleToken(
      formRequest({
        grant_type: 'authorization_code',
        code: randomCredential(),
        redirect_uri: 'https://client.example.com/callback',
        client_id: 'kilo-cli',
        code_verifier: VERIFIER,
        scope: MOBILE_SCOPE,
      }),
      deps
    );
    expect(invalidScope.status).toBe(400);

    const unsupported = await handleToken(
      formRequest({ grant_type: 'client_credentials', client_id: 'kilo-cli' }),
      deps
    );
    expect(unsupported.status).toBe(400);

    await drain(promises);
    expect(clients).toEqual([]);
    expect(queries).toEqual([]);
  });
});
