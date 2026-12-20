import { Buffer } from 'node:buffer';
import { createBotKeyString, createPatString, hashSecret } from '@kilocode/verify';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as AuditWriteModule from '../../src/audit/write';
import type * as DbClientModule from '../../src/db/client';
import { IdentityStoreError } from '../../src/db/client';
import type * as RevocationStoreModule from '../../src/revocation/store';
import type { FeedEntry } from '../../src/revocation/entries';
import { orgBotKeys, personalAccessTokens } from '../../src/db/schema';
import {
  FAILURE_BACKOFF_MS,
  GITHUB_SECRET_SCANNING_KEYS_URL,
  KEYS_FETCH_TIMEOUT_MS,
  KEYS_TTL_MS,
  UNKNOWN_REFRESH_INTERVAL_MS,
  derToP1363,
  githubKeyCache,
  githubPublicKey,
  verifyGithubSignature,
} from '../../src/secret-scanning/github-keys';
import {
  ALERT_REQUESTS_PER_MINUTE,
  GITHUB_SECRET_SCANNING_PATH,
  MAX_ALERTS,
  MAX_ALERT_BODY_BYTES,
  MAX_IMMEDIATE_NOTICES,
  type SecretScanningDeps,
  handleGithubSecretScanning,
} from '../../src/secret-scanning/route';
import type { Leak, LeakOutcome } from '../../src/secret-scanning/store';

type StoreTestCredential = {
  kind: Leak['kind'];
  hash: string;
  id: string;
  accountId: string;
  orgId: string | null;
  status: 'active' | 'revoked';
};

type StoreTestSavepoint = {
  name: string;
  credentials: Map<string, StoreTestCredential>;
  revocations: Map<string, FeedEntry>;
  auditInputs: number;
};

const storeTest = vi.hoisted(() => ({
  credentials: new Map<string, StoreTestCredential>(),
  accounts: new Set<string>(),
  revocations: new Map<string, FeedEntry>(),
  statements: [] as { text: string; params: unknown[] }[],
  auditInputs: [] as unknown[],
  failures: [] as { pattern: string; failure: 'retryable' | 'permanent' | 'unexpected' }[],
  savepoints: [] as StoreTestSavepoint[],
  refusedKeys: new Set<string>(),
  reverseUpdateRows: false,
  transactionCalls: 0,
  sessionScopes: 0,
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    createIdentityStoreSession: () => ({
      async scope<Result>(work: () => Promise<Result>): Promise<Result> {
        storeTest.sessionScopes++;
        return await work();
      },
      async access<Result>(work: (store: unknown) => Promise<Result>): Promise<Result> {
        storeTest.transactionCalls++;
        return await work({
          transaction: async <Inner>(run: (tx: unknown) => Promise<Inner>) =>
            await run({
              execute: executeStoreStatement,
              update: fakeUpdate,
              select: fakeSelect,
            }),
        });
      },
      async track<Result>(work: Promise<Result>): Promise<Result> {
        return await work;
      },
      release: () => undefined,
    }),
  };
});

vi.mock('../../src/audit/write', async importOriginal => {
  const actual = await importOriginal<typeof AuditWriteModule>();
  return {
    ...actual,
    writeAuditEvent: async (_tx: unknown, input: unknown) => {
      storeTest.auditInputs.push(input);
      return crypto.randomUUID();
    },
    writeAuditEvents: async (_tx: unknown, inputs: readonly unknown[]) => {
      return inputs.map(input => {
        storeTest.auditInputs.push(input);
        return crypto.randomUUID();
      });
    },
  };
});

vi.mock('../../src/revocation/store', async importOriginal => {
  const actual = await importOriginal<typeof RevocationStoreModule>();
  return {
    ...actual,
    liveFeedEntries: async (
      _tx: unknown,
      kind: FeedEntry['kind'],
      idOrIds: string | readonly string[]
    ) => {
      const ids = typeof idOrIds === 'string' ? [idOrIds] : [...idOrIds];
      return ids
        .map(id => storeTest.revocations.get(`${kind}:${id}`))
        .filter((entry): entry is FeedEntry => entry !== undefined && entry.expiresAt > Date.now());
    },
  };
});

const dialect = new PgDialect();

function compiledStoreStatement(query: unknown) {
  const result = dialect.sqlToQuery(query as Parameters<typeof dialect.sqlToQuery>[0]);
  return { text: result.sql.replace(/\s+/g, ' ').trim(), params: [...result.params] };
}

function queryHashes(params: readonly unknown[]): string[] {
  return params.flatMap(param =>
    param instanceof Uint8Array ? [Buffer.from(param).toString('hex')] : []
  );
}

function cloneCredentialMap(
  source: ReadonlyMap<string, StoreTestCredential>
): Map<string, StoreTestCredential> {
  return new Map([...source].map(([key, value]) => [key, { ...value }]));
}

function cloneRevocationMap(source: ReadonlyMap<string, FeedEntry>): Map<string, FeedEntry> {
  return new Map([...source].map(([key, value]) => [key, { ...value }]));
}

function credentialKindForTable(table: unknown): Leak['kind'] {
  if (table === personalAccessTokens) return 'pat';
  if (table === orgBotKeys) return 'bot_key';
  throw new Error('unexpected table in store test fake');
}

function executeDrizzleUpdate(
  table: unknown,
  values: Record<string, unknown>,
  condition: unknown
): Promise<unknown[]> {
  const kind = credentialKindForTable(table);
  const hash = queryHashes(compiledStoreStatement(condition).params)[0];
  if (hash === undefined || values.status !== 'revoked') return Promise.resolve([]);
  const credential = storeTest.credentials.get(`${kind}:${hash}`);
  if (credential === undefined) return Promise.resolve([]);
  if (kind === 'pat' ? credential.status !== 'active' : credential.status === 'revoked') {
    return Promise.resolve([]);
  }
  credential.status = 'revoked';
  return Promise.resolve([
    { id: credential.id, accountId: credential.accountId, orgId: credential.orgId },
  ]);
}

function executeDrizzleSelect(table: unknown, condition: unknown): Promise<unknown[]> {
  const kind = credentialKindForTable(table);
  const hash = queryHashes(compiledStoreStatement(condition).params)[0];
  if (hash === undefined) return Promise.resolve([]);
  const credential = storeTest.credentials.get(`${kind}:${hash}`);
  return Promise.resolve(credential === undefined ? [] : [{ id: credential.id }]);
}

function fakeUpdate(table: unknown) {
  let values: Record<string, unknown> = {};
  let condition: unknown;
  const builder = {
    set(next: Record<string, unknown>) {
      values = next;
      return builder;
    },
    where(next: unknown) {
      condition = next;
      return builder;
    },
    returning(_selection: unknown) {
      return executeDrizzleUpdate(table, values, condition);
    },
  };
  return builder;
}

function fakeSelect(_selection: unknown) {
  return {
    from(table: unknown) {
      return {
        where(condition: unknown) {
          return executeDrizzleSelect(table, condition);
        },
      };
    },
  };
}

async function executeStoreStatement(query: unknown): Promise<{ rows: unknown[] }> {
  const { text, params } = compiledStoreStatement(query);
  storeTest.statements.push({ text, params });
  for (const failure of storeTest.failures) {
    if (!text.includes(failure.pattern)) continue;
    if (failure.failure === 'unexpected') throw new Error('unexpected store failure');
    throw new IdentityStoreError(failure.failure, {
      sqlState: failure.failure === 'permanent' ? '23514' : '40001',
      constraint: failure.failure === 'permanent' ? 'test_constraint' : undefined,
      table: undefined,
      systemCode: undefined,
    });
  }
  if (text.startsWith('SAVEPOINT ')) {
    storeTest.savepoints.push({
      name: text.slice('SAVEPOINT '.length).trim(),
      credentials: cloneCredentialMap(storeTest.credentials),
      revocations: cloneRevocationMap(storeTest.revocations),
      auditInputs: storeTest.auditInputs.length,
    });
    return { rows: [] };
  }
  if (text.startsWith('RELEASE SAVEPOINT ')) {
    const name = text.slice('RELEASE SAVEPOINT '.length).trim();
    const index = storeTest.savepoints.findLastIndex(savepoint => savepoint.name === name);
    if (index !== -1) storeTest.savepoints.length = index;
    return { rows: [] };
  }
  if (text.startsWith('ROLLBACK TO SAVEPOINT ')) {
    const name = text.slice('ROLLBACK TO SAVEPOINT '.length).trim();
    const index = storeTest.savepoints.findLastIndex(savepoint => savepoint.name === name);
    const savepoint = index === -1 ? undefined : storeTest.savepoints[index];
    if (savepoint !== undefined) {
      storeTest.credentials = cloneCredentialMap(savepoint.credentials);
      storeTest.revocations = cloneRevocationMap(savepoint.revocations);
      storeTest.auditInputs.length = savepoint.auditInputs;
      storeTest.savepoints.length = index + 1;
    }
    return { rows: [] };
  }
  if (text.startsWith('SET CONSTRAINTS')) {
    for (const [key, credential] of storeTest.credentials) {
      if (storeTest.refusedKeys.has(key) && credential.status === 'revoked') {
        throw new IdentityStoreError('permanent', {
          sqlState: '23514',
          constraint: 'test_constraint',
          table: undefined,
          systemCode: undefined,
        });
      }
    }
    return { rows: [] };
  }
  if (text.startsWith('update') && text.includes('personal_access_tokens')) {
    const rows: unknown[] = [];
    for (const hash of queryHashes(params)) {
      const credential = storeTest.credentials.get(`pat:${hash}`);
      if (credential?.status === 'active') {
        credential.status = 'revoked';
        rows.push({
          id: credential.id,
          account_id: credential.accountId,
          org_id: credential.orgId,
          hash,
        });
      }
    }
    return { rows: storeTest.reverseUpdateRows ? [...rows].reverse() : rows };
  }
  if (text.startsWith('update') && text.includes('org_bot_keys')) {
    const rows: unknown[] = [];
    for (const hash of queryHashes(params)) {
      const credential = storeTest.credentials.get(`bot_key:${hash}`);
      if (credential !== undefined && credential.status !== 'revoked') {
        credential.status = 'revoked';
        rows.push({
          id: credential.id,
          account_id: credential.accountId,
          org_id: credential.orgId,
          hash,
        });
      }
    }
    return { rows: storeTest.reverseUpdateRows ? [...rows].reverse() : rows };
  }
  if (text.startsWith('insert into') && text.includes('revocations')) {
    const rows: unknown[] = [];
    for (let index = 0; index + 1 < params.length; index += 2) {
      const kind = params[index] as Leak['kind'];
      const id = params[index + 1] as string;
      const key = `${kind}:${id}`;
      const existing = storeTest.revocations.get(key);
      if (existing !== undefined) continue;
      const entry: FeedEntry = {
        kind,
        id,
        revokedBefore: null,
        revokedAt: Date.now(),
        expiresAt: Date.now() + 900_000,
      };
      storeTest.revocations.set(key, entry);
      rows.push({
        kind,
        id,
        revoked_before: null,
        revoked_at: entry.revokedAt,
        expires_at: entry.expiresAt,
      });
    }
    return { rows };
  }
  if (text.startsWith('insert into') && text.includes('notices')) {
    const rows: unknown[] = [];
    for (let index = 0; index + 2 < params.length; index += 3) {
      const accountId = params[index] as string;
      const eventId = params[index + 1] as string;
      if (storeTest.accounts.has(accountId)) {
        rows.push({ id: crypto.randomUUID(), audit_event_id: eventId });
      }
    }
    return { rows };
  }
  if (text.startsWith('select') && text.includes('personal_access_tokens')) {
    return {
      rows: queryHashes(params).flatMap(hash => {
        const credential = storeTest.credentials.get(`pat:${hash}`);
        return credential === undefined ? [] : [{ id: credential.id, hash }];
      }),
    };
  }
  if (text.startsWith('select') && text.includes('org_bot_keys')) {
    return {
      rows: queryHashes(params).flatMap(hash => {
        const credential = storeTest.credentials.get(`bot_key:${hash}`);
        return credential === undefined ? [] : [{ id: credential.id, hash }];
      }),
    };
  }
  return { rows: [] };
}

function resetStoreTest(): void {
  storeTest.credentials.clear();
  storeTest.accounts.clear();
  storeTest.revocations.clear();
  storeTest.statements.length = 0;
  storeTest.auditInputs.length = 0;
  storeTest.failures.length = 0;
  storeTest.savepoints.length = 0;
  storeTest.refusedKeys.clear();
  storeTest.reverseUpdateRows = false;
  storeTest.transactionCalls = 0;
  storeTest.sessionScopes = 0;
}

function testHash(index: number): string {
  return index.toString(16).padStart(64, '0');
}

function storeCredential(
  kind: Leak['kind'],
  hash: string,
  options: { status?: 'active' | 'revoked'; accountExists?: boolean } = {}
): { id: string; accountId: string; orgId: string | null } {
  const id = crypto.randomUUID();
  const accountId = `oauth/test-${crypto.randomUUID()}`;
  const orgId = kind === 'bot_key' ? crypto.randomUUID() : null;
  storeTest.credentials.set(`${kind}:${hash}`, {
    kind,
    hash,
    id,
    accountId,
    orgId,
    status: options.status ?? 'active',
  });
  if (options.accountExists ?? true) storeTest.accounts.add(accountId);
  return { id, accountId, orgId };
}

function testLeak(kind: Leak['kind'], hash: string, reference: string, source = 'commit'): Leak {
  return { kind, hash: Buffer.from(hash, 'hex'), reference, source };
}

const KEY_ID = 'bcb53661c06b4728e59d897fb6165d5c9cda0fd9cdf9d09ead458168deb7518c';
const URL_HTTPS = `https://uts.example.test${GITHUB_SECRET_SCANNING_PATH}`;

let keyPair: CryptoKeyPair;
let otherPair: CryptoKeyPair;
let pem: string;

async function generate(): Promise<CryptoKeyPair> {
  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('publicKey' in generated)) throw new Error('expected ECDSA key pair');
  return generated;
}

async function toPem(key: CryptoKey): Promise<string> {
  const exported = await crypto.subtle.exportKey('spki', key);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected spki ArrayBuffer');
  const spki = new Uint8Array(exported);
  const body = btoa(String.fromCharCode(...spki)).replace(/(.{64})/g, '$1\n');
  return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----\n`;
}

/** One DER INTEGER of a 32-byte big-endian value, minimal and non-negative as GitHub sends it. */
function derInteger(bytes: Uint8Array): number[] {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const value = [...bytes.subarray(start)];
  if ((value[0] ?? 0) & 0x80) value.unshift(0);
  return [0x02, value.length, ...value];
}

/** GitHub's signature form: base64 DER `SEQUENCE { r, s }` of ECDSA P-256 SHA-256. */
async function githubSign(key: CryptoKey, body: string): Promise<string> {
  const raw = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new TextEncoder().encode(body)
    )
  );
  const content = [...derInteger(raw.subarray(0, 32)), ...derInteger(raw.subarray(32))];
  return btoa(String.fromCharCode(0x30, content.length, ...content));
}

beforeAll(async () => {
  keyPair = await generate();
  otherPair = await generate();
  pem = await toPem(keyPair.publicKey);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function keysResponse(entries: { key_identifier: string; key: string }[], etag?: string): Response {
  return Response.json(
    { public_keys: entries.map(entry => ({ ...entry, is_current: true })) },
    etag === undefined ? {} : { headers: { ETag: etag } }
  );
}

describe('the GitHub partner key set', () => {
  it('fetches the keys once with a User-Agent and serves them from the isolate cache', async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
      keysResponse([{ key_identifier: KEY_ID, key: pem }])
    );
    const cache = githubKeyCache();
    expect((await githubPublicKey(KEY_ID, cache, fetcher, 1_000)).status).toBe('key');
    expect((await githubPublicKey(KEY_ID, cache, fetcher, 2_000)).status).toBe('key');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(GITHUB_SECRET_SCANNING_KEYS_URL);
    expect(new Headers(init?.headers).get('user-agent')).toBe('kilo-uts');
    expect(init?.redirect).toBe('manual');
  });

  it('refreshes once for an unknown key identifier and finds a rotated key', async () => {
    const rotated = await toPem(otherPair.publicKey);
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(keysResponse([{ key_identifier: KEY_ID, key: pem }]))
      .mockResolvedValueOnce(
        keysResponse([
          { key_identifier: KEY_ID, key: pem },
          { key_identifier: 'rotated', key: rotated },
        ])
      );
    const cache = githubKeyCache();
    await githubPublicKey(KEY_ID, cache, fetcher, 0);
    // Inside the refresh interval an unknown identifier answers unknown without a fetch.
    const inside = UNKNOWN_REFRESH_INTERVAL_MS - 1;
    expect(await githubPublicKey('rotated', cache, fetcher, inside)).toEqual({ status: 'unknown' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const after = UNKNOWN_REFRESH_INTERVAL_MS;
    expect((await githubPublicKey('rotated', cache, fetcher, after)).status).toBe('key');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await githubPublicKey('forged', cache, fetcher, after + 1)).toEqual({
      status: 'unknown',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('backs off 503 (unavailable) and retries after FAILURE_BACKOFF_MS when an unknown-key refresh fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rotated = await toPem(otherPair.publicKey);
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(keysResponse([{ key_identifier: KEY_ID, key: pem }]))
      .mockRejectedValueOnce(new Error('github blip'))
      .mockResolvedValueOnce(
        keysResponse([
          { key_identifier: KEY_ID, key: pem },
          { key_identifier: 'rotated', key: rotated },
        ])
      );
    const cache = githubKeyCache();
    expect((await githubPublicKey(KEY_ID, cache, fetcher, 0)).status).toBe('key');

    // Rotation arrives once the unknown-refresh interval has elapsed, but GitHub errors out.
    const tFail = UNKNOWN_REFRESH_INTERVAL_MS;
    expect(await githubPublicKey('rotated', cache, fetcher, tFail)).toEqual({
      status: 'unavailable',
    });
    // Within FAILURE_BACKOFF_MS, retries must still answer unavailable (503), never unknown (401).
    expect(await githubPublicKey('rotated', cache, fetcher, tFail + 1_000)).toEqual({
      status: 'unavailable',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    // Once FAILURE_BACKOFF_MS elapses, the next request retries instead of waiting 10 minutes.
    expect(
      (await githubPublicKey('rotated', cache, fetcher, tFail + FAILURE_BACKOFF_MS)).status
    ).toBe('key');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('prevents concurrent cold requests from issuing multiple outbound GitHub key fetches', async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => await promise);
    const cache = githubKeyCache();

    const first = githubPublicKey(KEY_ID, cache, fetcher, 1_000);
    const second = await githubPublicKey('forged-concurrent', cache, fetcher, 1_001);
    expect(second).toEqual({ status: 'unavailable' });
    expect(fetcher).toHaveBeenCalledTimes(1);

    resolve(keysResponse([{ key_identifier: KEY_ID, key: pem }]));
    expect((await first).status).toBe('key');
  });

  it('revalidates a stale set with its ETag and keeps it on 304 Not Modified', async () => {
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(keysResponse([{ key_identifier: KEY_ID, key: pem }], '"v1"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const cache = githubKeyCache();
    await githubPublicKey(KEY_ID, cache, fetcher, 0);
    expect(new Headers(fetcher.mock.calls[0]?.[1].headers).get('if-none-match')).toBeNull();
    expect((await githubPublicKey(KEY_ID, cache, fetcher, KEYS_TTL_MS)).status).toBe('key');
    expect(new Headers(fetcher.mock.calls[1]?.[1].headers).get('if-none-match')).toBe('"v1"');
    // The 304 made the set fresh again: the next lookup fetches nothing.
    expect((await githubPublicKey(KEY_ID, cache, fetcher, KEYS_TTL_MS + 1)).status).toBe('key');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('holds off fetching after a failure, then fetches again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response('down', { status: 502 }))
      .mockResolvedValueOnce(keysResponse([{ key_identifier: KEY_ID, key: pem }]));
    const cache = githubKeyCache();
    expect(await githubPublicKey(KEY_ID, cache, fetcher, 0)).toEqual({ status: 'unavailable' });
    expect(await githubPublicKey(KEY_ID, cache, fetcher, FAILURE_BACKOFF_MS - 1)).toEqual({
      status: 'unavailable',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await githubPublicKey(KEY_ID, cache, fetcher, FAILURE_BACKOFF_MS)).status).toBe('key');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps no Promise in the isolate cache, so a stalled fetch never blocks another request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stalled = Promise.withResolvers<Response>();
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementationOnce((_url, init) => {
        init.signal?.addEventListener('abort', () => stalled.reject(init.signal?.reason));
        return stalled.promise;
      })
      .mockResolvedValueOnce(keysResponse([{ key_identifier: KEY_ID, key: pem }]));
    const cache = githubKeyCache();
    const first = githubPublicKey(KEY_ID, cache, fetcher, 0);
    expect(Object.values(cache).some(value => value instanceof Promise)).toBe(false);
    // While the first fetch's lease is live, a concurrent request returns unavailable instead of
    // fanning out a second fetch or awaiting the first request's Promise.
    expect(await githubPublicKey(KEY_ID, cache, fetcher, 1)).toEqual({ status: 'unavailable' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Once the fetch timeout lease expires, a later request makes its own fresh fetch rather than
    // blocking on the stalled request.
    expect((await githubPublicKey(KEY_ID, cache, fetcher, KEYS_FETCH_TIMEOUT_MS)).status).toBe(
      'key'
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    stalled.reject(new Error('dropped'));
    // The dropped fetch fails on its own without clobbering the fresher key set.
    expect((await first).status).toBe('unavailable');
    expect((await githubPublicKey(KEY_ID, cache, fetcher, KEYS_FETCH_TIMEOUT_MS + 1)).status).toBe(
      'key'
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not let a late-resolving older fetch overwrite a newer key set', async () => {
    const rotated = await toPem(otherPair.publicKey);
    const slowOld = Promise.withResolvers<Response>();
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(() => slowOld.promise)
      .mockResolvedValueOnce(
        keysResponse([
          { key_identifier: KEY_ID, key: pem },
          { key_identifier: 'rotated', key: rotated },
        ])
      );
    const cache = githubKeyCache();

    const first = githubPublicKey(KEY_ID, cache, fetcher, 0);
    // Lease expires and a newer request fetches the rotated key set.
    expect((await githubPublicKey('rotated', cache, fetcher, KEYS_FETCH_TIMEOUT_MS)).status).toBe(
      'key'
    );
    // The slow older fetch finally resolves with the stale key set; it must not clobber 'rotated'.
    slowOld.resolve(keysResponse([{ key_identifier: KEY_ID, key: pem }]));
    expect((await first).status).toBe('key');
    expect(
      (await githubPublicKey('rotated', cache, fetcher, KEYS_FETCH_TIMEOUT_MS + 1)).status
    ).toBe('key');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fails closed as unavailable when GitHub does not answer and nothing is cached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetcher = vi.fn(async () => new Response('nope', { status: 500 }));
    expect(await githubPublicKey(KEY_ID, githubKeyCache(), fetcher, 0)).toEqual({
      status: 'unavailable',
    });
  });

  it('verifies a GitHub DER signature over the raw bytes and refuses any other bytes or key', async () => {
    const body = '[{"source":"commit","token":"some_token","type":"some_type","url":""}]';
    const signature = await githubSign(keyPair.privateKey, body);
    const bytes = new TextEncoder().encode(body);
    expect(await verifyGithubSignature(keyPair.publicKey, signature, bytes)).toBe(true);
    expect(
      await verifyGithubSignature(
        keyPair.publicKey,
        signature,
        new TextEncoder().encode(`${body} `)
      )
    ).toBe(false);
    expect(await verifyGithubSignature(otherPair.publicKey, signature, bytes)).toBe(false);
    expect(await verifyGithubSignature(keyPair.publicKey, 'not base64!', bytes)).toBe(false);
    expect(derToP1363(new Uint8Array([0x30, 0x02, 0x02, 0x00]))).toBeNull();
  });
});

type Harness = {
  deps: SecretScanningDeps;
  revoked: Leak[][];
  published: FeedEntry[][];
  delivered: string[];
  background: Promise<unknown>[];
};

function feedEntry(kind: 'pat' | 'bot_key', id: string): FeedEntry {
  return { kind, id, revokedBefore: null, revokedAt: Date.now(), expiresAt: Date.now() + 900_000 };
}

function harness(
  options: {
    outcome?: (leak: Leak) => LeakOutcome;
    revoke?: () => Promise<LeakOutcome[]>;
    publish?: 'published' | 'unpublished';
    key?: 'known' | 'unknown' | 'unavailable';
    deliver?: (noticeId: string) => Promise<void>;
  } = {}
): Harness {
  const revoked: Leak[][] = [];
  const published: FeedEntry[][] = [];
  const delivered: string[] = [];
  const background: Promise<unknown>[] = [];
  const outcome =
    options.outcome ??
    ((leak: Leak): LeakOutcome => ({
      status: 'revoked',
      feedEntries: [feedEntry(leak.kind, crypto.randomUUID())],
      noticeId: crypto.randomUUID(),
    }));
  return {
    revoked,
    published,
    delivered,
    background,
    deps: {
      deliverNotice:
        options.deliver ??
        (async noticeId => {
          delivered.push(noticeId);
        }),
      context: { waitUntil: promise => background.push(promise) },
      environment: 'production',
      publicKey: async identifier => {
        if (options.key === 'unavailable') return { status: 'unavailable' };
        if (options.key === 'unknown' || identifier !== KEY_ID) return { status: 'unknown' };
        return { status: 'key', key: keyPair.publicKey };
      },
      store: {
        revoke: async leaks => {
          revoked.push([...leaks]);
          return options.revoke ? await options.revoke() : leaks.map(outcome);
        },
        publish: async entries => {
          published.push([...entries]);
          return options.publish ?? 'published';
        },
      },
      windows: new Map(),
    },
  };
}

type Alert = { token: string; type: string; url: string; source: string };

function alert(token: string, type = 'kilo_personal_access_token'): Alert {
  return {
    token,
    type,
    url: 'https://github.com/octocat/Hello-World/blob/main/foo.txt',
    source: 'content',
  };
}

async function signedRequest(
  body: string,
  options: {
    url?: string;
    signer?: CryptoKey;
    keyId?: string | null;
    signature?: string | null;
  } = {}
): Promise<Request> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const keyId = options.keyId === undefined ? KEY_ID : options.keyId;
  const signature =
    options.signature === undefined
      ? await githubSign(options.signer ?? keyPair.privateKey, body)
      : options.signature;
  if (keyId !== null) headers.set('Github-Public-Key-Identifier', keyId);
  if (signature !== null) headers.set('Github-Public-Key-Signature', signature);
  return new Request(options.url ?? URL_HTTPS, { method: 'POST', headers, body });
}

/** A valid-format credential with one checksum character changed: offline-invalid. */
function breakChecksum(token: string): string {
  const last = token.at(-1) === 'A' ? 'B' : 'A';
  return `${token.slice(0, -1)}${last}`;
}

describe('POST /webhooks/github/secret-scanning', () => {
  it('revokes leaked PATs and bot keys, publishes their feed entries, and labels them true_positive', async () => {
    const pat = createPatString();
    const bot = createBotKeyString();
    const { deps, revoked, published, delivered, background } = harness();
    const body = JSON.stringify([alert(pat), alert(bot, 'kilo_org_bot_key')]);
    const response = await handleGithubSecretScanning(await signedRequest(body), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual([
      {
        token_hash: await hashSecret(pat),
        token_type: 'kilo_personal_access_token',
        label: 'true_positive',
      },
      { token_hash: await hashSecret(bot), token_type: 'kilo_org_bot_key', label: 'true_positive' },
    ]);
    expect(revoked).toHaveLength(1);
    expect(revoked[0]?.map(leak => leak.kind)).toEqual(['pat', 'bot_key']);
    expect(Buffer.from(revoked[0]?.[0]?.hash ?? []).toString('hex')).toBe(await hashSecret(pat));
    expect(revoked[0]?.[0]?.source).toBe('content');
    expect(published).toHaveLength(1);
    expect(published[0]?.map(entry => entry.kind)).toEqual(['pat', 'bot_key']);
    // Each owner's credential_leaked notice goes out after the answer.
    await Promise.all(background);
    expect(delivered).toHaveLength(2);
  });

  it('delivers at most MAX_IMMEDIATE_NOTICES notices inline and leaves the rest to the cron', async () => {
    const { deps, delivered, background } = harness();
    const count = MAX_IMMEDIATE_NOTICES + 5;
    const body = JSON.stringify(Array.from({ length: count }, () => alert(createPatString())));
    const response = await handleGithubSecretScanning(await signedRequest(body), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveLength(count);
    await Promise.all(background);
    expect(delivered).toHaveLength(MAX_IMMEDIATE_NOTICES);
  });

  it('answers 503 with Retry-After when reading the request body fails transiently', async () => {
    const { deps } = harness();
    const brokenBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('stream interrupted'));
      },
    });
    const request = new Request(URL_HTTPS, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Github-Public-Key-Identifier': KEY_ID,
        'Github-Public-Key-Signature': 'AAAA',
      },
      body: brokenBody,
      duplex: 'half',
    } as RequestInit);
    const response = await handleGithubSecretScanning(request, deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
  });

  it('answers 200 when the notice delivery fails after the revocation', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deliver = vi.fn(async () => {
      throw new Error('mail down');
    });
    const { deps, background } = harness({ deliver });
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(createPatString())])),
      deps
    );
    expect(response.status).toBe(200);
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.secret_scanning.notice_failed"')
    );
  });

  it('labels an already revoked credential true_positive and republishes its live entry', async () => {
    const entry = feedEntry('pat', crypto.randomUUID());
    const { deps, published, delivered, background } = harness({
      outcome: () => ({ status: 'already_revoked', feedEntries: [entry], noticeId: null }),
    });
    const pat = createPatString();
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(pat)])),
      deps
    );
    expect(await response.json()).toEqual([
      expect.objectContaining({ token_hash: await hashSecret(pat), label: 'true_positive' }),
    ]);
    expect(published).toEqual([[entry]]);
    await Promise.all(background);
    // A repeat alert notifies nobody twice.
    expect(delivered).toEqual([]);
  });

  it('labels a valid-format credential with no stored hash false_positive', async () => {
    const { deps } = harness({
      outcome: () => ({ status: 'not_found', feedEntries: [], noticeId: null }),
    });
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(createBotKeyString())])),
      deps
    );
    expect(await response.json()).toEqual([expect.objectContaining({ label: 'false_positive' })]);
  });

  it('labels a bad checksum or foreign value false_positive without any identity-store work', async () => {
    const broken = breakChecksum(createPatString());
    const { deps, revoked, published } = harness();
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(broken), alert('kilo_pat_short')])),
      deps
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        token_hash: await hashSecret(broken),
        token_type: 'kilo_personal_access_token',
        label: 'false_positive',
      },
      {
        token_hash: await hashSecret('kilo_pat_short'),
        token_type: 'kilo_personal_access_token',
        label: 'false_positive',
      },
    ]);
    expect(revoked).toEqual([]);
    expect(published).toEqual([]);
  });

  it('refuses a bad signature with 401 before it parses or looks anything up', async () => {
    const { deps, revoked } = harness();
    const forged = await signedRequest('not json at all', { signer: otherPair.privateKey });
    expect((await handleGithubSecretScanning(forged, deps)).status).toBe(401);
    const tampered = await signedRequest(JSON.stringify([alert(createPatString())]), {
      signature: await githubSign(keyPair.privateKey, '[]'),
    });
    expect((await handleGithubSecretScanning(tampered, deps)).status).toBe(401);
    expect(revoked).toEqual([]);
  });

  it('refuses missing signature headers and unknown key identifiers with 401', async () => {
    const { deps, revoked } = harness();
    const body = JSON.stringify([alert(createPatString())]);
    for (const request of [
      await signedRequest(body, { keyId: null }),
      await signedRequest(body, { signature: null }),
      await signedRequest(body, { keyId: 'unknown-key' }),
    ]) {
      expect((await handleGithubSecretScanning(request, deps)).status).toBe(401);
    }
    expect(revoked).toEqual([]);
  });

  it('answers 503 while the GitHub key set is unavailable', async () => {
    const { deps } = harness({ key: 'unavailable' });
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(createPatString())])),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
  });

  it('refuses an oversized body with 413', async () => {
    const { deps, revoked } = harness();
    const body = JSON.stringify([
      { ...alert(createPatString()), url: 'x'.repeat(MAX_ALERT_BODY_BYTES) },
    ]);
    expect((await handleGithubSecretScanning(await signedRequest(body), deps)).status).toBe(413);
    expect(revoked).toEqual([]);
  });

  it('refuses plain HTTP outside local development', async () => {
    const { deps } = harness();
    const body = JSON.stringify([alert(createPatString())]);
    const request = await signedRequest(body, {
      url: `http://uts.example.test${GITHUB_SECRET_SCANNING_PATH}`,
    });
    expect((await handleGithubSecretScanning(request, deps)).status).toBe(400);
    const local = await signedRequest(body, {
      url: `http://127.0.0.1:8787${GITHUB_SECRET_SCANNING_PATH}`,
    });
    expect(
      (await handleGithubSecretScanning(local, { ...deps, environment: 'development' })).status
    ).toBe(200);
  });

  it('rate limits one network per isolate', async () => {
    const { deps } = harness();
    const body = '[]';
    for (let i = 0; i < ALERT_REQUESTS_PER_MINUTE; i++) {
      await handleGithubSecretScanning(await signedRequest(body), deps);
    }
    const response = await handleGithubSecretScanning(await signedRequest(body), deps);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).not.toBeNull();
  });

  it('answers 503 so GitHub retries when the feed fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const body = JSON.stringify([alert(createPatString())]);
    const unpublished = harness({ publish: 'unpublished' });
    expect(
      (await handleGithubSecretScanning(await signedRequest(body), unpublished.deps)).status
    ).toBe(503);
    expect(unpublished.background).toEqual([]);
  });

  it('publishes and notifies the leaks that committed, then answers 503 for the failed ones', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const entry = feedEntry('pat', crypto.randomUUID());
    const noticeId = crypto.randomUUID();
    const { deps, published, delivered, background } = harness({
      revoke: async () => [
        { status: 'revoked', feedEntries: [entry], noticeId },
        { status: 'failed', feedEntries: [], noticeId: null },
      ],
    });
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(createPatString()), alert(createBotKeyString())])),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
    expect(published).toEqual([[entry]]);
    await Promise.all(background);
    expect(delivered).toEqual([noticeId]);
  });

  it('accepts a large batch up to its alert limit and refuses one alert more', async () => {
    const alerts = Array.from({ length: MAX_ALERTS }, (_, i) => alert(`kilo_pat_not_real_${i}`));
    const body = JSON.stringify(alerts);
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(64 * 1024);
    const { deps } = harness();
    const response = await handleGithubSecretScanning(await signedRequest(body), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveLength(MAX_ALERTS);
    const over = JSON.stringify([...alerts, alert('kilo_pat_one_more')]);
    expect(
      (await handleGithubSecretScanning(await signedRequest(over), harness().deps)).status
    ).toBe(400);
  });

  it('never writes a raw credential to a log, a store call or the answer', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) =>
      lines.push(args.map(String).join(' '))
    );
    vi.spyOn(console, 'error').mockImplementation((...args) =>
      lines.push(args.map(String).join(' '))
    );
    const pat = createPatString();
    const bot = createBotKeyString();
    const broken = breakChecksum(createPatString());
    const { deps, revoked, published } = harness();
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(pat), alert(bot), alert(broken)])),
      deps
    );
    const answer = await response.text();
    const seen = [answer, ...lines, JSON.stringify(revoked), JSON.stringify(published)].join('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const token of [pat, bot, broken]) {
      expect(seen).not.toContain(token);
      // Nor the body without its prefix, which would still be the secret.
      expect(seen).not.toContain(token.slice(9));
    }
  });
});

describe('the identity-store leak revocation batcher', () => {
  it('executes a bounded number of SQL statements per full chunk', async () => {
    const { identityStoreLeakRevocation, LEAK_CHUNK_SIZE } =
      await import('../../src/secret-scanning/store');
    const run = async (count: number) => {
      resetStoreTest();
      const leaks: Leak[] = [];
      for (let index = 0; index < count; index++) {
        const hash = testHash(index);
        storeCredential('pat', hash);
        leaks.push(testLeak('pat', hash, `ref-${index}`));
      }
      const outcomes = await identityStoreLeakRevocation(
        'unused',
        { waitUntil: () => undefined },
        'development'
      )(leaks);
      return {
        outcomes,
        statements: storeTest.statements.length,
        texts: storeTest.statements.map(statement => statement.text),
      };
    };

    const single = await run(1);
    const fullChunk = await run(LEAK_CHUNK_SIZE);
    expect(single.outcomes.map(outcome => outcome.status)).toEqual(['revoked']);
    expect(fullChunk.outcomes.map(outcome => outcome.status)).toEqual(
      Array.from({ length: LEAK_CHUNK_SIZE }, () => 'revoked')
    );
    expect(fullChunk.statements).toBe(single.statements);
    expect(fullChunk.statements).toBeLessThanOrEqual(8);
    expect(fullChunk.texts.filter(text => text.startsWith('select'))).toEqual([]);
    expect(
      fullChunk.texts.filter(text => /^update .*personal_access_tokens/i.test(text))
    ).toHaveLength(1);
    expect(fullChunk.texts.some(text => /^update .*org_bot_keys/i.test(text))).toBe(false);
    expect(fullChunk.texts.filter(text => text === 'SAVEPOINT secret_scanning_chunk')).toHaveLength(
      1
    );
    expect(
      fullChunk.texts.filter(text => text === 'RELEASE SAVEPOINT secret_scanning_chunk')
    ).toHaveLength(1);
    expect(fullChunk.texts.some(text => text.startsWith('ROLLBACK TO SAVEPOINT'))).toBe(false);
  });

  it('preserves order, duplicate, already-revoked, not-found and orphan outcomes in a mixed batch', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const activeHash = testHash(1);
    const active = storeCredential('pat', activeHash);
    const botHash = testHash(2);
    const bot = storeCredential('bot_key', botHash, { accountExists: false });
    const alreadyHash = testHash(3);
    const already = storeCredential('pat', alreadyHash, { status: 'revoked' });
    storeTest.revocations.set(`pat:${already.id}`, {
      kind: 'pat',
      id: already.id,
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 900_000,
    });
    const activeLeak = testLeak('pat', activeHash, 'ref-active', 'content');
    const leaks: Leak[] = [
      activeLeak,
      testLeak('bot_key', botHash, 'ref-bot'),
      testLeak('pat', alreadyHash, 'ref-already'),
      testLeak('pat', testHash(4), 'ref-missing'),
      { ...activeLeak, source: 'commit' },
    ];

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )(leaks);

    expect(outcomes.map(outcome => outcome.status)).toEqual([
      'revoked',
      'revoked',
      'already_revoked',
      'not_found',
      'already_revoked',
    ]);
    expect(outcomes[0]?.noticeId).not.toBeNull();
    expect(outcomes[0]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'pat', id: active.id }),
    ]);
    expect(outcomes[4]?.feedEntries).toEqual(outcomes[0]?.feedEntries);
    expect(outcomes[4]?.noticeId).toBeNull();
    expect(outcomes[1]).toEqual({
      status: 'revoked',
      feedEntries: [expect.objectContaining({ kind: 'bot_key', id: bot.id })],
      noticeId: null,
    });
    expect(outcomes[2]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'pat', id: already.id }),
    ]);
    expect(outcomes[2]?.noticeId).toBeNull();
    expect(outcomes[3]).toEqual({ status: 'not_found', feedEntries: [], noticeId: null });
    expect(storeTest.auditInputs).toHaveLength(2);
    expect(storeTest.auditInputs[0]).toMatchObject({
      attributes: {
        patId: active.id,
        patRef: 'ref-active',
        source: 'content',
        reason: 'github_secret_scanning',
      },
    });

    const texts = storeTest.statements.map(statement => statement.text);
    expect(texts.filter(text => /^update .*personal_access_tokens/i.test(text))).toHaveLength(1);
    expect(texts.filter(text => /^update .*org_bot_keys/i.test(text))).toHaveLength(1);
    expect(
      texts.filter(text => text.startsWith('insert into') && text.includes('revocations'))
    ).toHaveLength(1);
    expect(
      texts.filter(text => text.startsWith('insert into') && text.includes('notices'))
    ).toHaveLength(1);
    expect(texts.filter(text => text.startsWith('SET CONSTRAINTS'))).toHaveLength(2);
    expect(texts.filter(text => text.startsWith('select'))).toHaveLength(1);
    expect(texts).toContain('SAVEPOINT secret_scanning_chunk');
    expect(texts).toContain('RELEASE SAVEPOINT secret_scanning_chunk');
    expect(texts.some(text => text.startsWith('ROLLBACK TO SAVEPOINT'))).toBe(false);

    const patUpdate = storeTest.statements.find(statement =>
      /^update .*personal_access_tokens/i.test(statement.text)
    );
    // The duplicate active leak is encoded once in the bulk update.
    expect(queryHashes(patUpdate?.params ?? [])).toHaveLength(3);
  });

  it('keeps revocation, audit and notice order in input order despite RETURNING order', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const botHash = testHash(11);
    const bot = storeCredential('bot_key', botHash);
    const patHash1 = testHash(12);
    const pat1 = storeCredential('pat', patHash1);
    const patHash2 = testHash(13);
    const pat2 = storeCredential('pat', patHash2);
    // Postgres does not guarantee RETURNING row order; keep the input order anyway.
    storeTest.reverseUpdateRows = true;

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )([
      testLeak('bot_key', botHash, 'ref-bot'),
      testLeak('pat', patHash1, 'ref-pat-1'),
      testLeak('pat', patHash2, 'ref-pat-2'),
    ]);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['revoked', 'revoked', 'revoked']);
    expect(outcomes.map(outcome => outcome.feedEntries[0]?.id)).toEqual([bot.id, pat1.id, pat2.id]);
    expect(storeTest.auditInputs).toHaveLength(3);
    expect(
      storeTest.auditInputs.map(input => (input as { attributes: unknown }).attributes)
    ).toEqual([
      {
        botKeyId: bot.id,
        botKeyRef: 'ref-bot',
        org: bot.orgId,
        reason: 'github_secret_scanning',
        source: 'commit',
      },
      {
        patId: pat1.id,
        patRef: 'ref-pat-1',
        reason: 'github_secret_scanning',
        source: 'commit',
      },
      {
        patId: pat2.id,
        patRef: 'ref-pat-2',
        reason: 'github_secret_scanning',
        source: 'commit',
      },
    ]);

    const revocationStatement = storeTest.statements.find(
      statement =>
        statement.text.startsWith('insert into') && statement.text.includes('revocations')
    );
    expect(revocationStatement?.params.filter((_, index) => index % 2 === 1)).toEqual([
      bot.id,
      pat1.id,
      pat2.id,
    ]);
    const noticeStatement = storeTest.statements.find(
      statement => statement.text.startsWith('insert into') && statement.text.includes('notices')
    );
    const noticeParams = noticeStatement?.params ?? [];
    expect(noticeParams.filter((_, index) => index % 3 === 0)).toEqual([
      bot.accountId,
      pat1.accountId,
      pat2.accountId,
    ]);
    expect(
      noticeParams
        .filter((_, index) => index % 3 === 2)
        .map(value => JSON.parse(String(value)) as unknown)
    ).toEqual([
      { credential: 'bot_key', botKeyId: bot.id, org: bot.orgId },
      { credential: 'pat', patId: pat1.id },
      { credential: 'pat', patId: pat2.id },
    ]);
  });

  it('falls back to isolated per-leak savepoints when the batch is refused', async () => {
    resetStoreTest();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const refusedHash = testHash(21);
    storeCredential('pat', refusedHash);
    storeTest.refusedKeys.add(`pat:${refusedHash}`);
    const goodPatHash = testHash(22);
    const goodPat = storeCredential('pat', goodPatHash);
    const goodBotHash = testHash(23);
    const goodBot = storeCredential('bot_key', goodBotHash);
    const alreadyHash = testHash(24);
    const already = storeCredential('pat', alreadyHash, { status: 'revoked' });
    storeTest.revocations.set(`pat:${already.id}`, {
      kind: 'pat',
      id: already.id,
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 900_000,
    });

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )([
      testLeak('pat', refusedHash, 'ref-refused'),
      testLeak('pat', goodPatHash, 'ref-good-pat'),
      testLeak('bot_key', goodBotHash, 'ref-good-bot'),
      testLeak('pat', alreadyHash, 'ref-already'),
    ]);

    expect(outcomes).toEqual([
      { status: 'failed', feedEntries: [], noticeId: null },
      {
        status: 'revoked',
        feedEntries: [expect.objectContaining({ kind: 'pat', id: goodPat.id })],
        noticeId: expect.any(String),
      },
      {
        status: 'revoked',
        feedEntries: [expect.objectContaining({ kind: 'bot_key', id: goodBot.id })],
        noticeId: expect.any(String),
      },
      {
        status: 'already_revoked',
        feedEntries: [expect.objectContaining({ kind: 'pat', id: already.id })],
        noticeId: null,
      },
    ]);
    expect(storeTest.transactionCalls).toBe(1);
    expect(storeTest.auditInputs).toHaveLength(2);
    expect(storeTest.credentials.get(`pat:${refusedHash}`)?.status).toBe('active');
    expect(storeTest.credentials.get(`pat:${goodPatHash}`)?.status).toBe('revoked');
    expect(storeTest.credentials.get(`bot_key:${goodBotHash}`)?.status).toBe('revoked');
    expect(storeTest.revocations.has(`pat:${goodPat.id}`)).toBe(true);
    expect(storeTest.revocations.has(`bot_key:${goodBot.id}`)).toBe(true);
    expect(storeTest.revocations.has(`pat:${already.id}`)).toBe(true);

    const texts = storeTest.statements.map(statement => statement.text);
    expect(
      texts.filter(text => text === 'ROLLBACK TO SAVEPOINT secret_scanning_chunk')
    ).toHaveLength(1);
    expect(texts.filter(text => text === 'RELEASE SAVEPOINT secret_scanning_chunk')).toHaveLength(
      1
    );
    expect(texts.filter(text => text === 'SAVEPOINT secret_scanning_leak')).toHaveLength(4);
    expect(
      texts.filter(text => text === 'ROLLBACK TO SAVEPOINT secret_scanning_leak')
    ).toHaveLength(1);
    expect(texts.filter(text => text === 'RELEASE SAVEPOINT secret_scanning_leak')).toHaveLength(4);
    expect(texts.filter(text => text.startsWith('SET CONSTRAINTS'))).toHaveLength(8);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.secret_scanning.chunk_refused"')
    );
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.secret_scanning.leak_refused"')
    );
  });

  it('revokes at most LEAK_CHUNK_SIZE leaks per transaction', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation, LEAK_CHUNK_SIZE } =
      await import('../../src/secret-scanning/store');
    expect(LEAK_CHUNK_SIZE).toBe(20);
    const leaks: Leak[] = [];
    for (let index = 0; index < 21; index++) {
      const hash = testHash(index);
      storeCredential('pat', hash);
      leaks.push(testLeak('pat', hash, `ref-${index}`));
    }

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )(leaks);

    expect(outcomes).toHaveLength(21);
    expect(outcomes.every(outcome => outcome.status === 'revoked')).toBe(true);
    expect(storeTest.transactionCalls).toBe(2);
  });

  it('opens no identity-store session when given no leaks', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )([]);

    expect(outcomes).toEqual([]);
    expect(storeTest.sessionScopes).toBe(0);
    expect(storeTest.transactionCalls).toBe(0);
  });

  it('revokes a bot-key-only chunk without touching personal access tokens', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const hash = testHash(31);
    const bot = storeCredential('bot_key', hash);

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )([testLeak('bot_key', hash, 'ref-bot')]);

    expect(outcomes).toEqual([
      {
        status: 'revoked',
        feedEntries: [expect.objectContaining({ kind: 'bot_key', id: bot.id })],
        noticeId: expect.any(String),
      },
    ]);
    const texts = storeTest.statements.map(statement => statement.text);
    expect(texts.filter(text => /^update .*org_bot_keys/i.test(text))).toHaveLength(1);
    expect(texts.some(text => /^update .*personal_access_tokens/i.test(text))).toBe(false);
    expect(texts.filter(text => text.startsWith('select'))).toEqual([]);
  });

  it('skips revocation writes when every reviewed credential was already revoked or absent', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const alreadyHash = testHash(32);
    const already = storeCredential('pat', alreadyHash, { status: 'revoked' });
    storeTest.revocations.set(`pat:${already.id}`, {
      kind: 'pat',
      id: already.id,
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 900_000,
    });

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )([testLeak('pat', alreadyHash, 'ref-already'), testLeak('pat', testHash(33), 'ref-missing')]);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['already_revoked', 'not_found']);
    expect(outcomes[0]?.noticeId).toBeNull();
    expect(storeTest.auditInputs).toEqual([]);
    const texts = storeTest.statements.map(statement => statement.text);
    expect(
      texts.filter(
        text =>
          text.startsWith('insert into') &&
          (text.includes('revocations') || text.includes('notices'))
      )
    ).toEqual([]);
    expect(texts.filter(text => text.startsWith('SET CONSTRAINTS'))).toEqual([]);
  });

  it('leaves feed entries empty when the revocation row was not returned', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const hash = testHash(34);
    const pat = storeCredential('pat', hash);
    // ON CONFLICT DO NOTHING returns no row for an existing revocation.
    storeTest.revocations.set(`pat:${pat.id}`, {
      kind: 'pat',
      id: pat.id,
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 900_000,
    });

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )([testLeak('pat', hash, 'ref-pat')]);

    expect(outcomes).toEqual([
      { status: 'revoked', feedEntries: [], noticeId: expect.any(String) },
    ]);
  });

  it('rethrows an error that is not an identity-store error', async () => {
    resetStoreTest();
    const { identityStoreLeakRevocation } = await import('../../src/secret-scanning/store');
    const hash = testHash(35);
    storeCredential('pat', hash);
    storeTest.failures.push({ pattern: 'personal_access_tokens', failure: 'unexpected' });

    await expect(
      identityStoreLeakRevocation(
        'unused',
        { waitUntil: () => undefined },
        'development'
      )([testLeak('pat', hash, 'ref-pat')])
    ).rejects.toThrow('unexpected store failure');
  });

  it('stops processing remaining chunks after a retryable chunk failure', async () => {
    resetStoreTest();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { identityStoreLeakRevocation, LEAK_CHUNK_SIZE } =
      await import('../../src/secret-scanning/store');
    const leaks: Leak[] = [];
    for (let index = 0; index < LEAK_CHUNK_SIZE + 5; index++) {
      const hash = testHash(index);
      storeCredential('pat', hash);
      leaks.push(testLeak('pat', hash, `ref-${index}`));
    }
    storeTest.failures.push({ pattern: 'personal_access_tokens', failure: 'retryable' });

    const outcomes = await identityStoreLeakRevocation(
      'unused',
      { waitUntil: () => undefined },
      'development'
    )(leaks);

    expect(outcomes).toHaveLength(leaks.length);
    expect(outcomes.every(outcome => outcome.status === 'failed')).toBe(true);
    expect(storeTest.transactionCalls).toBe(1);
  });
});
