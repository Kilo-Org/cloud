import { Buffer } from 'node:buffer';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { encode } from 'cbor2';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  KILO_MOBILE_CLIENT_ID,
  UTS_ENDPOINTS,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  UtsSignInResolveRequestSchema,
  UtsSignInResolveResponseSchema,
  utsScopeEntry,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import type { AttestationAccess } from '../../src/attest/store';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { GrantStore, GrantsAccess } from '../../src/grants/store';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInResolver } from '../../src/signin/lazy-import';
import type { SignInMethods } from '../../src/signin/flows';
import { handleNativeSignInRequest, type NativeSignInDeps } from '../../src/signin/native/routes';
import { handlePasskeyVerify } from '../../src/signin/passkey/ceremonies';
import { readSignInConfig } from '../../src/signin/providers/config';
import type {
  AssertionRead,
  SignInAccess,
  SignInResult,
  SignInStore,
  StoredPasskey,
} from '../../src/signin/store';
import { rawToDerSignature } from '../../scripts/attest-standins';
import { signInInput } from '../secrets-support';

/**
 * A bounded pg.Client pool fixture and a local HTTP resolver stub, injected with seeded faults,
 * prove that passkey lazy import never holds a database connection or operation deadline across
 * outbound Web calls, and that local passkey sign-in keeps its one-connection fast path.
 */

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const ORIGIN = new URL(config.endpoints.issuer).origin;
const encoder = new TextEncoder();

type ClientRecord = { id: number; ended: boolean; active: boolean };
type QueryRecord = { clientId: number; text: string; values: readonly unknown[] };
type StoreCall = { method: string; input: unknown[] };

let clients: ClientRecord[] = [];
let queries: QueryRecord[] = [];
let nextClientId = 0;
let poolLimit = Number.POSITIVE_INFINITY;
let activeClients = new Set<number>();
let connectWaiters: { id: number; resolve: () => void }[] = [];

function wakeConnectWaiter(): void {
  while (activeClients.size < poolLimit && connectWaiters.length > 0) {
    const waiter = connectWaiters.shift();
    if (waiter === undefined) return;
    const record = clients.find(client => client.id === waiter.id);
    if (record === undefined || record.ended) continue;
    activeClients.add(waiter.id);
    record.active = true;
    waiter.resolve();
  }
}

function resetPgState(): void {
  clients = [];
  queries = [];
  nextClientId = 0;
  poolLimit = Number.POSITIVE_INFINITY;
  activeClients = new Set();
  connectWaiters = [];
}

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<QueryRecord, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[] };
  return { text: query.text ?? '', values: query.values ?? values ?? [] };
}

beforeEach(() => {
  resetPgState();
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    const record: ClientRecord = { id, ended: false, active: false };
    clients.push(record);
    if (activeClients.size >= poolLimit) {
      await new Promise<void>(resolve => connectWaiters.push({ id, resolve }));
      return;
    }
    activeClients.add(id);
    record.active = true;
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    if (id === undefined) return;
    const record = clients.find(client => client.id === id);
    if (record === undefined || record.ended) return;
    record.ended = true;
    if (record.active) {
      record.active = false;
      activeClients.delete(id);
      wakeConnectWaiter();
      return;
    }
    connectWaiters = connectWaiters.filter(waiter => waiter.id !== id);
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const query = queryParts(arg, values);
    queries.push({ clientId, ...query });
    return {
      command: 'SELECT',
      rowCount: 0,
      rows: [],
      fields: [],
    };
  } as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openServers.splice(0).map(closeServer));
});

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function probe(store: IdentityStore, label: string): Promise<void> {
  await store.rows({ text: `SELECT '${label}'`, values: [] }, z.object({}));
}

function signInAccessFor(
  session: IdentityStoreSession,
  store: SignInStore,
  options: { connectDeadlineMillis?: number; operationDeadlineMillis?: number } = {}
): SignInAccess {
  return work =>
    session.access(async identityStore => {
      await probe(identityStore, 'signin');
      return await work(store);
    }, options);
}

function signInMethods(resolve?: SignInResolver): SignInMethods {
  return {
    config,
    settings: readSignInConfig(signInInput({}), config),
    store: async () => {
      throw new Error('unexpected sign-in method store call');
    },
    email: { status: 'off' },
    ...(resolve === undefined ? {} : { resolve }),
  };
}

function browserDeps(
  session: IdentityStoreSession,
  store: SignInStore,
  resolve?: SignInResolver,
  options: { connectDeadlineMillis?: number; operationDeadlineMillis?: number } = {}
): SignInDeps {
  return {
    config,
    signIn: signInAccessFor(session, store, options),
    methods: signInMethods(resolve),
    withStoreScope: work => session.scope(work),
    releaseStore: () => session.release(),
  };
}

const unexpectedAttestationStore: AttestationAccess = async () => {
  throw new Error('unexpected attestation store call');
};

function nativeDeps(
  session: IdentityStoreSession,
  store: SignInStore,
  resolve: SignInResolver,
  options: { connectDeadlineMillis?: number; operationDeadlineMillis?: number } = {}
): { deps: NativeSignInDeps; issued: unknown[] } {
  const issued: unknown[] = [];
  const grantStore = {
    issueCode: async (input: unknown) => {
      issued.push(input);
      return { outcome: 'issued' as const, orgRole: null };
    },
  } as unknown as GrantStore;
  const grants: GrantsAccess = work => work(grantStore);
  return {
    deps: {
      config,
      grants,
      scopes: scope => utsScopeEntry(scope),
      signIn: signInAccessFor(session, store, options),
      methods: signInMethods(resolve),
      attestation: {
        kind: 'unattested_development',
        store: unexpectedAttestationStore,
      },
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
    },
    issued,
  };
}

function recorded<Input extends unknown[], Output>(
  method: string,
  calls: StoreCall[],
  run: ((...input: Input) => Promise<Output>) | undefined
): (...input: Input) => Promise<Output> {
  return async (...input) => {
    calls.push({ method, input });
    if (run === undefined) throw new Error(`unexpected ${method} call`);
    return await run(...input);
  };
}

const signedInResult: Extract<SignInResult, { outcome: 'signed_in' }> = {
  outcome: 'signed_in',
  session: {
    sessionId: 'session-1',
    accountId: 'account-1',
    authTime: new Date('2026-01-01T00:00:00Z'),
    amr: ['passkey'],
  },
};

function makeStore(handlers: {
  readAssertion: SignInStore['readAssertion'];
  completeSignIn?: SignInStore['completeSignIn'];
  recordPasskeyFailure?: SignInStore['recordPasskeyFailure'];
}) {
  const calls: StoreCall[] = [];
  const completeSignIn = handlers.completeSignIn ?? (async () => signedInResult);
  const store = {
    readAssertion: recorded('readAssertion', calls, handlers.readAssertion),
    completeSignIn: recorded(
      'completeSignIn',
      calls,
      completeSignIn as SignInStore['completeSignIn']
    ),
    recordPasskeyFailure: recorded(
      'recordPasskeyFailure',
      calls,
      handlers.recordPasskeyFailure as SignInStore['recordPasskeyFailure'] | undefined
    ),
  } as unknown as SignInStore;
  return { store, calls };
}

function okAssertion(
  assertion: { publicKey: Uint8Array; userHandle: Uint8Array },
  overrides: Partial<StoredPasskey> = {}
): Extract<AssertionRead, { outcome: 'ok' }> {
  return {
    outcome: 'ok',
    passkeyId: 'passkey-1',
    accountId: 'account-1',
    publicKey: assertion.publicKey,
    signCount: 0n,
    userHandle: assertion.userHandle,
    transports: [],
    backupEligible: false,
    ...overrides,
  };
}

function lazyStore(
  assertion: { publicKey: Uint8Array; userHandle: Uint8Array },
  options: {
    reread?: (
      ok: Extract<AssertionRead, { outcome: 'ok' }>
    ) => AssertionRead | Promise<AssertionRead>;
    onComplete?: () => void;
  } = {}
) {
  let reads = 0;
  const ok = okAssertion(assertion);
  const result = makeStore({
    readAssertion: async () => {
      reads += 1;
      if (reads === 1) return { outcome: 'unknown_passkey' };
      return options.reread === undefined ? ok : await options.reread(ok);
    },
    completeSignIn: async () => {
      options.onComplete?.();
      return signedInResult;
    },
  });
  return result;
}

let browserCaller = 0;
let nativeCaller = 0;

function verifyRequest(body: unknown): Request {
  browserCaller += 1;
  return new Request(`${ORIGIN}/signin/passkey/verify`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      'CF-Connecting-IP': `10.203.${(browserCaller >> 8) & 0xff}.${browserCaller & 0xff}`,
    },
  });
}

function nativeTokenRequest(body: unknown): Request {
  nativeCaller += 1;
  return new Request(`${ORIGIN}${UTS_NATIVE_SIGNIN_TOKEN_PATH}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': `10.204.${(nativeCaller >> 8) & 0xff}.${nativeCaller & 0xff}`,
    },
  });
}

function nativeTokenBody(assertion: { response: unknown }) {
  return {
    client_id: KILO_MOBILE_CLIENT_ID,
    redirect_uri: 'com.kilocode.kiloapp:/oauth/callback',
    code_challenge: 'B'.repeat(43),
    dpop_jkt: 'A'.repeat(43),
    scope: ['kilo-api:profile.read'],
    method: 'passkey',
    response: assertion.response,
  };
}

type TestCredential = {
  id: Uint8Array;
  userHandle: Uint8Array;
  privateKey: CryptoKey;
  publicKey: Uint8Array;
};

async function testPasskeyCredential(): Promise<TestCredential> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) throw new Error('expected an ECDSA key pair');
  const exported = await crypto.subtle.exportKey('raw', pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected binary key bytes');
  const raw = new Uint8Array(exported);
  return {
    id: crypto.getRandomValues(new Uint8Array(32)),
    userHandle: crypto.getRandomValues(new Uint8Array(32)),
    privateKey: pair.privateKey,
    publicKey: encode(
      new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, raw.subarray(1, 33)],
        [-3, raw.subarray(33, 65)],
      ])
    ),
  };
}

async function testPasskeyAssertion(credential?: TestCredential) {
  const selected = credential ?? (await testPasskeyCredential());
  const origin = config.relyingParty.origins[0];
  if (origin === undefined) throw new Error('expected a relying-party origin');
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const clientData = encoder.encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(config.relyingParty.rpId))),
    // User present and verified, with a sign count of 1.
    Buffer.from([0x05, 0, 0, 0, 1]),
  ]);
  const signed = Buffer.concat([
    authenticatorData,
    Buffer.from(await crypto.subtle.digest('SHA-256', clientData)),
  ]);
  const id = Buffer.from(selected.id).toString('base64url');
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, selected.privateKey, signed)
  );
  const response = {
    id,
    rawId: id,
    type: 'public-key' as const,
    clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(clientData).toString('base64url'),
      authenticatorData: authenticatorData.toString('base64url'),
      signature: Buffer.from(rawToDerSignature(signature)).toString('base64url'),
      userHandle: Buffer.from(selected.userHandle).toString('base64url'),
    },
  };
  return {
    publicKey: selected.publicKey,
    userHandle: selected.userHandle,
    response,
    body: { ceremony: 'sign_in' as const, response },
  };
}

type PasskeyResolveRequest = Extract<UtsSignInResolveRequest, { provider: 'passkey' }>;

type StubRequest = {
  input: PasskeyResolveRequest;
  activeClientsAtArrival: number;
  endedClientsAtArrival: number;
};

type StubHandler = (
  input: PasskeyResolveRequest,
  req: IncomingMessage,
  res: ServerResponse
) => void | Promise<void>;

const openServers: Server[] = [];

function closeServer(server: Server): Promise<void> {
  const closable = server as Server & { closeAllConnections?: () => void };
  closable.closeAllConnections?.();
  return new Promise(resolve => server.close(() => resolve()));
}

function readRequestBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function startResolverStub(handler: StubHandler): Promise<{
  url: string;
  requests: StubRequest[];
}> {
  const requests: StubRequest[] = [];
  const server = createServer(async (req, res) => {
    res.on('error', () => undefined);
    try {
      if (req.method !== 'POST' || req.url !== '/resolve') {
        res.writeHead(404, { Connection: 'close' });
        res.end();
        return;
      }
      const parsed = UtsSignInResolveRequestSchema.parse(await readRequestBody(req));
      if (parsed.provider !== 'passkey') throw new Error('expected a passkey resolve request');
      requests.push({
        input: parsed,
        activeClientsAtArrival: activeClients.size,
        endedClientsAtArrival: clients.filter(client => client.ended).length,
      });
      await handler(parsed, req, res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', Connection: 'close' });
      }
      if (!res.writableEnded) res.end(JSON.stringify({ outcome: 'retry' }));
    }
  });
  openServers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('expected a TCP address'));
        return;
      }
      resolve({ url: `http://127.0.0.1:${address.port}`, requests });
    });
  });
}

function resolverOverStub(
  url: string,
  options: {
    timeoutMs?: number;
    signalFor?: (input: PasskeyResolveRequest) => AbortSignal | undefined;
  } = {}
): SignInResolver {
  return async input => {
    try {
      const signal =
        (input.provider === 'passkey' ? options.signalFor?.(input) : undefined) ??
        (options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs));
      const response = await fetch(`${url}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { outcome: 'retry' };
      }
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { outcome: 'retry' };
      }
      const parsed = UtsSignInResolveResponseSchema.safeParse(body);
      return parsed.success ? parsed.data : { outcome: 'retry' };
    } catch {
      return { outcome: 'retry' };
    }
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
  res.end(JSON.stringify(body));
}

function sendCredential(
  res: ServerResponse,
  assertion: { publicKey: Uint8Array; userHandle: Uint8Array },
  accountId = 'account-1'
): void {
  sendJson(res, 200, {
    outcome: 'credential',
    accountId,
    publicKey: Buffer.from(assertion.publicKey).toString('base64url'),
    userHandle: Buffer.from(assertion.userHandle).toString('base64url'),
    signCount: 0,
  });
}

function sendResolveSuccess(
  input: PasskeyResolveRequest,
  assertion: { publicKey: Uint8Array; userHandle: Uint8Array },
  res: ServerResponse
): void {
  if (input.phase === 'verify') {
    sendCredential(res, assertion);
    return;
  }
  sendJson(res, 200, { outcome: 'ready', accountId: 'account-1' });
}

type InjectedFault = 'http_429' | 'http_502' | 'timeout' | 'truncated' | 'crash';

const FAULT_SEED = 0x5eed_cafe;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function seededFaults(seed: number): InjectedFault[] {
  const faults: InjectedFault[] = ['http_429', 'http_502', 'timeout', 'truncated', 'crash'];
  const random = mulberry32(seed);
  for (let index = faults.length - 1; index > 0; index -= 1) {
    const swapWith = Math.floor(random() * (index + 1));
    const chosen = faults[swapWith];
    const current = faults[index];
    if (chosen !== undefined && current !== undefined) {
      faults[swapWith] = current;
      faults[index] = chosen;
    }
  }
  return faults;
}

function injectHttpFault(
  fault: InjectedFault,
  req: IncomingMessage,
  res: ServerResponse,
  timeoutAbort?: AbortController
): void {
  switch (fault) {
    case 'http_429':
      sendJson(res, 429, { error: 'rate_limited' });
      return;
    case 'http_502':
      sendJson(res, 502, { error: 'bad_gateway' });
      return;
    case 'timeout':
      // Never answer: abort the request after the stub records its arrival.
      timeoutAbort?.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      );
      return;
    case 'truncated':
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.write('{"outcome":"cred');
      res.end();
      return;
    case 'crash':
      req.socket.destroy();
      return;
  }
}

describe('passkey sign-in identity-store connection reuse', () => {
  it('reuses one pg.Client across local passkey readAssertion and completeSignIn', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const assertion = await testPasskeyAssertion();
    const { store, calls } = makeStore({
      readAssertion: async () => okAssertion(assertion),
    });
    const response = await handlePasskeyVerify(
      verifyRequest(assertion.body),
      browserDeps(session, store, undefined, { operationDeadlineMillis: 200 })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeSignIn']);
    expect(clients).toHaveLength(1);
    expect(queries).toHaveLength(2);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  it('reuses one pg.Client when local passkey verification records a failure', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const assertion = await testPasskeyAssertion();
    const other = await testPasskeyCredential();
    const { store, calls } = makeStore({
      readAssertion: async () => okAssertion(assertion, { publicKey: other.publicKey }),
      recordPasskeyFailure: async () => undefined,
    });
    const response = await handlePasskeyVerify(
      verifyRequest(assertion.body),
      browserDeps(session, store, undefined, { operationDeadlineMillis: 200 })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused' });
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'recordPasskeyFailure']);
    expect(clients).toHaveLength(1);
    expect(queries).toHaveLength(2);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  it('releases the connection during lazy-import resolution and opens a fresh post-settle lease', async () => {
    const assertion = await testPasskeyAssertion();
    const lazy = lazyStore(assertion);
    const stub = await startResolverStub((input, _req, res) =>
      sendResolveSuccess(input, assertion, res)
    );
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const response = await handlePasskeyVerify(
      verifyRequest(assertion.body),
      browserDeps(session, lazy.store, resolverOverStub(stub.url), {
        operationDeadlineMillis: 200,
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    expect(
      stub.requests.map(request => [request.input.phase, request.activeClientsAtArrival])
    ).toEqual([
      ['verify', 0],
      ['settle', 0],
    ]);
    expect(stub.requests.every(request => request.endedClientsAtArrival >= 1)).toBe(true);
    expect(lazy.calls.map(call => call.method)).toEqual([
      'readAssertion',
      'readAssertion',
      'completeSignIn',
    ]);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
    expect(queries).toHaveLength(2);
    expect(queries.map(query => query.clientId)).toEqual([1, 2]);
    await drain(promises);
  });

  const faultCases = seededFaults(FAULT_SEED).flatMap(fault =>
    (['verify', 'settle'] as const).map(phase => ({ phase, fault }))
  );

  it.each(faultCases)(
    'releases the connection while the $phase resolver injects $fault',
    async ({ phase, fault }) => {
      const assertion = await testPasskeyAssertion();
      const lazy = lazyStore(assertion);
      const timeoutAbort = fault === 'timeout' ? new AbortController() : undefined;
      const stub = await startResolverStub((input, req, res) => {
        if (input.phase === phase) {
          injectHttpFault(fault, req, res, timeoutAbort);
          return;
        }
        sendResolveSuccess(input, assertion, res);
      });
      const { context, promises } = waitUntilCollector();
      const session = createIdentityStoreSession('unused', context);
      const response = await handlePasskeyVerify(
        verifyRequest(assertion.body),
        browserDeps(
          session,
          lazy.store,
          resolverOverStub(stub.url, {
            signalFor: input =>
              timeoutAbort !== undefined && input.phase === phase ? timeoutAbort.signal : undefined,
          }),
          { operationDeadlineMillis: 300 }
        )
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(stub.requests.some(request => request.input.phase === phase)).toBe(true);
      expect(stub.requests.every(request => request.activeClientsAtArrival === 0)).toBe(true);
      expect(stub.requests.every(request => request.endedClientsAtArrival >= 1)).toBe(true);
      expect(lazy.calls.map(call => call.method)).toEqual(['readAssertion']);
      expect(clients).toHaveLength(1);
      expect(clients.every(client => client.ended)).toBe(true);
      await drain(promises);
    }
  );

  const refusalCases: [UtsSignInResolveResponse, number, Record<string, unknown>][] = [
    [{ outcome: 'missing' }, 400, { error: 'passkey_refused', unknown_credential: true }],
    [{ outcome: 'refused', reason: 'account_blocked' }, 400, { error: 'passkey_refused' }],
    [{ outcome: 'sso_required' }, 400, { error: 'passkey_refused' }],
  ];

  it.each(refusalCases)(
    'keeps resolver refusal answer %j without holding a connection',
    async (answer, status, body) => {
      const assertion = await testPasskeyAssertion();
      const lazy = lazyStore(assertion);
      const stub = await startResolverStub((input, _req, res) => {
        expect(input.phase).toBe('verify');
        sendJson(res, 200, answer);
      });
      const { context, promises } = waitUntilCollector();
      const session = createIdentityStoreSession('unused', context);
      const response = await handlePasskeyVerify(
        verifyRequest(assertion.body),
        browserDeps(session, lazy.store, resolverOverStub(stub.url), {
          operationDeadlineMillis: 300,
        })
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0]?.activeClientsAtArrival).toBe(0);
      expect(stub.requests[0]?.endedClientsAtArrival).toBeGreaterThanOrEqual(1);
      expect(lazy.calls.map(call => call.method)).toEqual(['readAssertion']);
      expect(clients).toHaveLength(1);
      expect(clients.every(client => client.ended)).toBe(true);
      await drain(promises);
    }
  );

  it('refuses a failed WebAuthn verification without holding a connection or settling', async () => {
    const assertion = await testPasskeyAssertion();
    const other = await testPasskeyCredential();
    const lazy = lazyStore(assertion);
    const stub = await startResolverStub((input, _req, res) => {
      expect(input.phase).toBe('verify');
      sendJson(res, 200, {
        outcome: 'credential',
        accountId: 'account-1',
        publicKey: Buffer.from(other.publicKey).toString('base64url'),
        userHandle: Buffer.from(assertion.userHandle).toString('base64url'),
        signCount: 0,
      });
    });
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const response = await handlePasskeyVerify(
      verifyRequest(assertion.body),
      browserDeps(session, lazy.store, resolverOverStub(stub.url), {
        operationDeadlineMillis: 300,
      })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused' });
    expect(stub.requests.map(request => request.input.phase)).toEqual(['verify']);
    expect(stub.requests[0]?.activeClientsAtArrival).toBe(0);
    expect(lazy.calls.map(call => call.method)).toEqual(['readAssertion']);
    expect(clients).toHaveLength(1);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  const rereadCases: {
    name: string;
    reread: (ok: Extract<AssertionRead, { outcome: 'ok' }>, other: TestCredential) => AssertionRead;
  }[] = [
    { name: 'missing credential', reread: () => ({ outcome: 'unknown_passkey' }) },
    {
      name: 'changed account',
      reread: ok => ({ ...ok, accountId: 'account-2' }),
    },
    {
      name: 'changed public key',
      reread: (ok, other) => ({ ...ok, publicKey: other.publicKey }),
    },
    {
      name: 'changed user handle',
      reread: (ok, other) => ({ ...ok, userHandle: other.userHandle }),
    },
    {
      name: 'non-monotonic sign count',
      reread: ok => ({ ...ok, signCount: 1n }),
    },
  ];

  it.each(rereadCases)(
    'refuses a post-settle $name on a fresh lease without completing sign-in',
    async ({ reread }) => {
      const assertion = await testPasskeyAssertion();
      const other = await testPasskeyCredential();
      const lazy = lazyStore(assertion, { reread: ok => reread(ok, other) });
      const stub = await startResolverStub((input, _req, res) =>
        sendResolveSuccess(input, assertion, res)
      );
      const { context, promises } = waitUntilCollector();
      const session = createIdentityStoreSession('unused', context);
      const response = await handlePasskeyVerify(
        verifyRequest(assertion.body),
        browserDeps(session, lazy.store, resolverOverStub(stub.url), {
          operationDeadlineMillis: 300,
        })
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'passkey_refused' });
      expect(
        stub.requests.map(request => [request.input.phase, request.activeClientsAtArrival])
      ).toEqual([
        ['verify', 0],
        ['settle', 0],
      ]);
      expect(lazy.calls.map(call => call.method)).toEqual(['readAssertion', 'readAssertion']);
      expect(clients).toHaveLength(2);
      expect(clients.every(client => client.ended)).toBe(true);
      expect(queries.map(query => query.clientId)).toEqual([1, 2]);
      await drain(promises);
    }
  );

  it('lets a re-entrant settle callback lease from a bounded one-connection pool', async () => {
    poolLimit = 1;
    const assertion = await testPasskeyAssertion();
    const lazy = lazyStore(assertion);
    // eslint-disable-next-line prefer-const -- assigned after the resolver stub closes over it
    let deps!: SignInDeps;
    const stub = await startResolverStub(async (input, _req, res) => {
      if (input.phase === 'verify') {
        sendCredential(res, assertion);
        return;
      }
      // A settle callback that itself needs a database lease must not deadlock behind the
      // outer passkey verification's connection.
      await deps.signIn(async () => undefined);
      sendJson(res, 200, { outcome: 'ready', accountId: 'account-1' });
    });
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    deps = browserDeps(session, lazy.store, resolverOverStub(stub.url), {
      connectDeadlineMillis: 40,
      operationDeadlineMillis: 500,
    });
    const response = await handlePasskeyVerify(verifyRequest(assertion.body), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    expect(
      stub.requests.map(request => [request.input.phase, request.activeClientsAtArrival])
    ).toEqual([
      ['verify', 0],
      ['settle', 0],
    ]);
    expect(lazy.calls.map(call => call.method)).toEqual([
      'readAssertion',
      'readAssertion',
      'completeSignIn',
    ]);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  it('keeps per-statement deadlines when sequential resolver HTTP exceeds one shared deadline', async () => {
    const httpDelayMs = 35;
    const operationDeadlineMillis = 50;
    const assertion = await testPasskeyAssertion();
    const completion = deferred<void>();
    let completed = false;
    const lazy = lazyStore(assertion, {
      onComplete: () => {
        if (completed) return;
        completed = true;
        completion.resolve();
      },
    });
    const stub = await startResolverStub(async (input, _req, res) => {
      await delay(httpDelayMs);
      sendResolveSuccess(input, assertion, res);
    });
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const response = await handlePasskeyVerify(
      verifyRequest(assertion.body),
      browserDeps(session, lazy.store, resolverOverStub(stub.url, { timeoutMs: 300 }), {
        connectDeadlineMillis: 100,
        operationDeadlineMillis,
      })
    );
    await completion.promise;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    expect(
      stub.requests.map(request => [request.input.phase, request.activeClientsAtArrival])
    ).toEqual([
      ['verify', 0],
      ['settle', 0],
    ]);
    expect(lazy.calls.map(call => call.method)).toEqual([
      'readAssertion',
      'readAssertion',
      'completeSignIn',
    ]);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  it('does not starve concurrent lazy-import sign-ins sharing a bounded pool', async () => {
    poolLimit = 1;
    const first = await testPasskeyAssertion();
    const second = await testPasskeyAssertion();
    const assertions = new Map([
      [first.response.rawId, first],
      [second.response.rawId, second],
    ]);
    const readCounts = new Map<string, number>();
    const calls: StoreCall[] = [];
    const store = {
      readAssertion: recorded('readAssertion', calls, (async ({
        credentialId,
      }: {
        credentialId: Uint8Array;
      }): Promise<AssertionRead> => {
        const key = Buffer.from(credentialId).toString('base64url');
        const assertion = assertions.get(key);
        if (assertion === undefined) return { outcome: 'unknown_passkey' };
        const count = (readCounts.get(key) ?? 0) + 1;
        readCounts.set(key, count);
        return count === 1 ? { outcome: 'unknown_passkey' } : okAssertion(assertion);
      }) as SignInStore['readAssertion']),
      completeSignIn: recorded(
        'completeSignIn',
        calls,
        (async () => signedInResult) as SignInStore['completeSignIn']
      ),
      recordPasskeyFailure: recorded('recordPasskeyFailure', calls, async () => undefined),
    } as unknown as SignInStore;

    type Gate = {
      verifyArrived: ReturnType<typeof deferred<void>>;
      release: ReturnType<typeof deferred<void>>;
    };
    const gates = new Map<string, Gate>([
      [first.response.rawId, { verifyArrived: deferred<void>(), release: deferred<void>() }],
      [second.response.rawId, { verifyArrived: deferred<void>(), release: deferred<void>() }],
    ]);
    const stub = await startResolverStub(async (input, _req, res) => {
      const assertion = assertions.get(input.subject);
      const gate = gates.get(input.subject);
      if (assertion === undefined || gate === undefined) throw new Error('unknown subject');
      if (input.phase === 'verify') {
        gate.verifyArrived.resolve();
        await gate.release.promise;
        sendCredential(res, assertion);
        return;
      }
      sendJson(res, 200, { outcome: 'ready', accountId: 'account-1' });
    });

    const { context, promises } = waitUntilCollector();
    const sessionA = createIdentityStoreSession('unused', context);
    const sessionB = createIdentityStoreSession('unused', context);
    const options = { connectDeadlineMillis: 100, operationDeadlineMillis: 500 };
    const depsA = browserDeps(sessionA, store, resolverOverStub(stub.url), options);
    const depsB = browserDeps(sessionB, store, resolverOverStub(stub.url), options);
    const gateA = gates.get(first.response.rawId);
    const gateB = gates.get(second.response.rawId);
    if (gateA === undefined || gateB === undefined) throw new Error('expected gates');

    const pendingA = handlePasskeyVerify(verifyRequest(first.body), depsA);
    await gateA.verifyArrived.promise;
    const pendingB = handlePasskeyVerify(verifyRequest(second.body), depsB);
    await Promise.race([gateB.verifyArrived.promise, pendingB.then(() => undefined)]);
    gateA.release.resolve();
    gateB.release.resolve();
    const [responseA, responseB] = await Promise.all([pendingA, pendingB]);
    expect([responseA.status, responseB.status]).toEqual([200, 200]);
    expect(stub.requests).toHaveLength(4);
    expect(stub.requests.every(request => request.activeClientsAtArrival === 0)).toBe(true);
    expect(calls.filter(call => call.method === 'readAssertion')).toHaveLength(4);
    expect(calls.filter(call => call.method === 'completeSignIn')).toHaveLength(2);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  it('releases the connection during native passkey lazy-import resolution', async () => {
    const assertion = await testPasskeyAssertion();
    const lazy = lazyStore(assertion);
    const stub = await startResolverStub((input, _req, res) =>
      sendResolveSuccess(input, assertion, res)
    );
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const { deps, issued } = nativeDeps(session, lazy.store, resolverOverStub(stub.url), {
      operationDeadlineMillis: 300,
    });
    const response = await handleNativeSignInRequest(
      nativeTokenRequest(nativeTokenBody(assertion)),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      deps
    );
    if (response === null) throw new Error('expected a native response');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      iss: config.endpoints.issuer,
      expires_in: 60,
    });
    expect(issued).toHaveLength(1);
    expect(
      stub.requests.map(request => [request.input.phase, request.activeClientsAtArrival])
    ).toEqual([
      ['verify', 0],
      ['settle', 0],
    ]);
    expect(lazy.calls.map(call => call.method)).toEqual([
      'readAssertion',
      'readAssertion',
      'completeSignIn',
    ]);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });

  it('keeps the native retryable refusal while releasing the connection on resolver 429', async () => {
    const assertion = await testPasskeyAssertion();
    const lazy = lazyStore(assertion);
    const stub = await startResolverStub((_input, req, res) =>
      injectHttpFault('http_429', req, res)
    );
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const { deps, issued } = nativeDeps(session, lazy.store, resolverOverStub(stub.url), {
      operationDeadlineMillis: 300,
    });
    const response = await handleNativeSignInRequest(
      nativeTokenRequest(nativeTokenBody(assertion)),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      deps
    );
    if (response === null) throw new Error('expected a native response');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(issued).toEqual([]);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.activeClientsAtArrival).toBe(0);
    expect(lazy.calls.map(call => call.method)).toEqual(['readAssertion']);
    expect(clients).toHaveLength(1);
    expect(clients.every(client => client.ended)).toBe(true);
    await drain(promises);
  });
});
