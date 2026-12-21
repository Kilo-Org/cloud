import { Buffer } from 'node:buffer';
import { createBotKeyString, createPatString, hashSecret, secretReference } from '@kilocode/verify';
import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStore, type IdentityStoreSession, type WaitUntil } from '../../src/db/client';
import type * as DbClientModule from '../../src/db/client';
import type { FeedEntry } from '../../src/revocation/entries';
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
import {
  LEAK_CHUNK_SIZE,
  type Leak,
  type LeakOutcome,
  identityStoreLeakRevocation,
} from '../../src/secret-scanning/store';

const dbSessionControl = vi.hoisted(() => ({
  create: null as null | (() => IdentityStoreSession),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    createIdentityStoreSession: (...args: Parameters<typeof actual.createIdentityStoreSession>) =>
      (dbSessionControl.create?.() ?? actual.createIdentityStoreSession(...args)) as ReturnType<
        typeof actual.createIdentityStoreSession
      >,
  };
});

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
  dbSessionControl.create = null;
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
  it('computes exactly one SHA-256 digest per alert', async () => {
    const pat = createPatString();
    const tokenHash = await hashSecret(pat);
    const { deps } = harness();
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const response = await handleGithubSecretScanning(
      await signedRequest(JSON.stringify([alert(pat)])),
      deps
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        token_hash: tokenHash,
        token_type: 'kilo_personal_access_token',
        label: 'true_positive',
      },
    ]);
    expect(digest).toHaveBeenCalledTimes(1);
  });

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
    expect(revoked[0]?.[0]?.reference).toBe(await secretReference(pat));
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

const NOW_MS = 1_800_000_000_000;

type FakeCredential = {
  kind: Leak['kind'];
  id: string;
  accountId: string;
  orgId: string | null;
  hash: string;
  status: 'active' | 'revoked' | 'flagged' | 'kept';
};

type FakeRevocation = {
  kind: Leak['kind'];
  id: string;
  revokedAt: number;
  expiresAt: number;
};

type FakeAudit = {
  eventId: string;
  type: string;
  accountId: string | null;
  event: string;
};

type FakeNotice = {
  id: string;
  accountId: string;
  auditEventId: string;
  details: string;
};

type FakeState = {
  pats: Map<string, FakeCredential>;
  bots: Map<string, FakeCredential>;
  revocations: Map<string, FakeRevocation>;
  audits: FakeAudit[];
  notices: FakeNotice[];
  txUpdatedRefused: boolean;
};

type FakeQuery = { text: string; values: readonly unknown[] };

function hashHex(byte: number): string {
  return byte.toString(16).padStart(2, '0').repeat(32);
}

function leakFor(kind: Leak['kind'], byte: number): Leak {
  return { kind, hash: new Uint8Array(32).fill(byte), reference: `ref-${byte}`, source: 'commit' };
}

function credential(
  kind: Leak['kind'],
  byte: number,
  overrides: Partial<FakeCredential> = {}
): FakeCredential {
  return {
    kind,
    id: `${kind}-${byte}`,
    accountId: `acct-${byte}`,
    orgId: kind === 'bot_key' ? `org-${byte}` : null,
    hash: hashHex(byte),
    status: 'active',
    ...overrides,
  };
}

function dbError(code: string, constraint?: string): Error {
  const error = Object.create(pg.DatabaseError.prototype) as Error & {
    code: string;
    constraint?: string;
  };
  error.name = 'error';
  error.message = 'simulated database refusal';
  error.code = code;
  if (constraint !== undefined) error.constraint = constraint;
  return error;
}

function bufferHashes(values: readonly unknown[]): string[] {
  const hashes: string[] = [];
  const visit = (value: unknown): void => {
    if (Buffer.isBuffer(value)) hashes.push(value.toString('hex'));
    else if (Array.isArray(value)) value.forEach(visit);
  };
  values.forEach(visit);
  return hashes;
}

function cloneState(state: FakeState): FakeState {
  return {
    pats: new Map([...state.pats].map(([hash, row]) => [hash, { ...row }])),
    bots: new Map([...state.bots].map(([hash, row]) => [hash, { ...row }])),
    revocations: new Map(state.revocations),
    audits: [...state.audits],
    notices: [...state.notices],
    txUpdatedRefused: state.txUpdatedRefused,
  };
}

function fakeIdentityDb(options: {
  accounts?: readonly string[];
  pats?: readonly FakeCredential[];
  bots?: readonly FakeCredential[];
  revocations?: readonly FakeRevocation[];
  deferredRefusalHash?: string;
  commitFailure?: { code: string; times: number };
}) {
  const accounts = new Set(options.accounts ?? []);
  const state: FakeState = {
    pats: new Map((options.pats ?? []).map(row => [row.hash, { ...row }])),
    bots: new Map((options.bots ?? []).map(row => [row.hash, { ...row }])),
    revocations: new Map(
      (options.revocations ?? []).map(row => [`${row.kind}\u0000${row.id}`, { ...row }])
    ),
    audits: [],
    notices: [],
    txUpdatedRefused: false,
  };
  const queries: FakeQuery[] = [];
  const stack: FakeState[] = [];
  let commitFailures = options.commitFailure?.times ?? 0;

  const restore = (snapshot: FakeState): void => {
    Object.assign(state, cloneState(snapshot));
  };

  const addRevocation = (kind: Leak['kind'], id: string) => {
    const key = `${kind}\u0000${id}`;
    if (state.revocations.has(key)) return null;
    const entry: FakeRevocation = { kind, id, revokedAt: NOW_MS, expiresAt: NOW_MS + 900_000 };
    state.revocations.set(key, entry);
    return {
      kind,
      id,
      revoked_before: null,
      revoked_at: entry.revokedAt,
      expires_at: entry.expiresAt,
    };
  };

  const handleUpdate = (text: string, values: readonly unknown[]): unknown[] => {
    const batched = values.some(Array.isArray);
    const kind = text.includes('"org_bot_keys"') ? 'bot_key' : 'pat';
    const credentials = kind === 'pat' ? state.pats : state.bots;
    const rows: unknown[] = [];
    for (const hash of bufferHashes(values)) {
      const row = credentials.get(hash);
      if (row === undefined) continue;
      const active = kind === 'pat' ? row.status === 'active' : row.status !== 'revoked';
      if (!active) continue;
      row.status = 'revoked';
      if (options.deferredRefusalHash === hash) state.txUpdatedRefused = true;
      rows.push(
        batched
          ? { id: row.id, account_id: row.accountId, org_id: row.orgId, hash }
          : { id: row.id, account_id: row.accountId, org_id: row.orgId }
      );
    }
    return rows;
  };

  const liveRevocations = (values: readonly unknown[]): unknown[] => {
    const params = values.flatMap(value => (Array.isArray(value) ? value : [value]));
    let kind: Leak['kind'] | undefined;
    for (const value of params) {
      if (value === 'pat' || value === 'bot_key') kind = value;
    }
    const requested = new Set(
      params.filter((value): value is string => typeof value === 'string' && value !== kind)
    );
    const rows: unknown[] = [];
    for (const entry of state.revocations.values()) {
      if (entry.kind !== kind) continue;
      if (requested.size > 0 && !requested.has(entry.id)) continue;
      if (entry.expiresAt <= NOW_MS) continue;
      rows.push({
        kind: entry.kind,
        id: entry.id,
        revoked_before: null,
        revoked_at: entry.revokedAt,
        expires_at: entry.expiresAt,
      });
    }
    return rows;
  };

  const handleSelect = (text: string, values: readonly unknown[]): unknown[] => {
    if (text.includes('"uts"."revocations"')) return liveRevocations(values);
    const batched = values.some(Array.isArray);
    const kind = text.includes('"org_bot_keys"') ? 'bot_key' : 'pat';
    const credentials = kind === 'pat' ? state.pats : state.bots;
    const rows: unknown[] = [];
    for (const hash of bufferHashes(values)) {
      const row = credentials.get(hash);
      if (row === undefined) continue;
      rows.push(batched ? { id: row.id, hash } : { id: row.id });
    }
    return rows;
  };

  const handleInsert = (text: string, values: readonly unknown[]): unknown[] => {
    if (text.includes('"uts"."revocations"')) {
      const rows: unknown[] = [];
      if (text.includes('unnest')) {
        const kinds = values[0] as string[];
        const ids = values[1] as string[];
        for (let index = 0; index < ids.length; index++) {
          const row = addRevocation(kinds[index] as Leak['kind'], ids[index]!);
          if (row !== null) rows.push(row);
        }
      } else {
        const strings = values.filter((value): value is string => typeof value === 'string');
        let kind: Leak['kind'] | undefined;
        for (const value of strings) {
          if (value === 'pat' || value === 'bot_key') kind = value;
        }
        const id = strings.find(value => value !== kind);
        if (kind !== undefined && id !== undefined) {
          const row = addRevocation(kind, id);
          if (row !== null) rows.push(row);
        }
      }
      return rows;
    }
    if (text.includes('"uts"."audit_events"')) {
      for (let index = 0; index + 3 < values.length; index += 4) {
        state.audits.push({
          eventId: values[index] as string,
          type: values[index + 1] as string,
          accountId: values[index + 2] as string | null,
          event: values[index + 3] as string,
        });
      }
      return [];
    }
    if (text.includes('"uts"."notices"')) {
      const rows: unknown[] = [];
      if (text.includes('unnest')) {
        const accountIds = values[0] as string[];
        const eventIds = values[1] as string[];
        const details = values[2] as string[];
        for (let index = 0; index < accountIds.length; index++) {
          const accountId = accountIds[index]!;
          if (!accounts.has(accountId)) continue;
          const id = crypto.randomUUID();
          state.notices.push({
            id,
            accountId,
            auditEventId: eventIds[index]!,
            details: details[index]!,
          });
          rows.push({ id, audit_event_id: eventIds[index]! });
        }
      } else {
        const accountId = values[0] as string;
        const eventId = values[1] as string;
        const details = values[2] as string;
        if (accounts.has(accountId)) {
          const id = crypto.randomUUID();
          state.notices.push({ id, accountId, auditEventId: eventId, details });
          rows.push({ id });
        }
      }
      return rows;
    }
    return [];
  };

  const handleQuery = (text: string, values: readonly unknown[]): unknown[] => {
    if (/^\s*begin\b/i.test(text)) {
      state.txUpdatedRefused = false;
      stack.length = 0;
      stack.push(cloneState(state));
      return [];
    }
    if (/^\s*commit\b/i.test(text)) {
      if (commitFailures > 0) {
        commitFailures -= 1;
        throw dbError(options.commitFailure?.code ?? '40001');
      }
      if (state.txUpdatedRefused && options.deferredRefusalHash !== undefined) {
        throw dbError('23514', 'personal_access_tokens_lifecycle_evidence');
      }
      stack.length = 0;
      state.txUpdatedRefused = false;
      return [];
    }
    if (/^\s*rollback\s+to\s+savepoint\b/i.test(text)) {
      if (stack.length > 0) restore(stack[stack.length - 1]!);
      return [];
    }
    if (/^\s*rollback\b/i.test(text)) {
      if (stack.length > 0) restore(stack[0]!);
      stack.length = 0;
      state.txUpdatedRefused = false;
      return [];
    }
    if (/^\s*savepoint\b/i.test(text)) {
      stack.push(cloneState(state));
      return [];
    }
    if (/^\s*release\s+savepoint\b/i.test(text)) {
      if (stack.length > 1) stack.pop();
      return [];
    }
    if (/^\s*set\s+constraints\b[\s\S]*\bimmediate\b/i.test(text)) {
      if (state.txUpdatedRefused && options.deferredRefusalHash !== undefined) {
        throw dbError('23514', 'personal_access_tokens_lifecycle_evidence');
      }
      return [];
    }
    if (/^\s*set\s+constraints\b/i.test(text)) return [];
    if (/^\s*update\b/i.test(text)) return handleUpdate(text, values);
    if (/^\s*select\b/i.test(text)) return handleSelect(text, values);
    if (/^\s*insert\b/i.test(text)) return handleInsert(text, values);
    return [];
  };

  const client = {
    async query(
      config: string | { text?: string; values?: readonly unknown[]; rowMode?: string },
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : (config.text ?? '');
      const values = params ?? (typeof config === 'string' ? [] : (config.values ?? []));
      const arrayMode = typeof config !== 'string' && config.rowMode === 'array';
      queries.push({ text, values });
      const result = handleQuery(text, values);
      // Drizzle asks pg for array rows and maps them positionally using its field metadata.
      const rows = arrayMode
        ? result.map(row => (Array.isArray(row) ? row : Object.values(row as object)))
        : result;
      const command = /^\s*insert\b/i.test(text)
        ? 'INSERT'
        : /^\s*update\b/i.test(text)
          ? 'UPDATE'
          : /^\s*begin\b/i.test(text)
            ? 'BEGIN'
            : /^\s*commit\b/i.test(text)
              ? 'COMMIT'
              : /^\s*rollback\b/i.test(text)
                ? 'ROLLBACK'
                : 'SELECT';
      return { rows, fields: [], command, rowCount: rows.length, oid: 0 };
    },
  };
  const store = new IdentityStore(client as unknown as pg.Client);
  const session: IdentityStoreSession = {
    scope: work => work(),
    access: work => work(store),
    track: work => work,
    release: () => undefined,
  };
  dbSessionControl.create = () => session;
  return { queries, state, store };
}

describe('identityStoreLeakRevocation batching', () => {
  const context: WaitUntil = { waitUntil: () => undefined };
  const revoke = (leaks: readonly Leak[]) =>
    identityStoreLeakRevocation('unused', context, 'development')(leaks);

  it('revokes a mixed chunk in a bounded number of statements and preserves duplicate rows', async () => {
    const db = fakeIdentityDb({
      accounts: ['acct-1'],
      pats: [
        credential('pat', 1, { id: 'pat-active', accountId: 'acct-1' }),
        credential('pat', 2, { id: 'pat-existing', accountId: 'acct-2', status: 'revoked' }),
      ],
      bots: [credential('bot_key', 3, { id: 'bot-active', accountId: 'acct-deleted' })],
      revocations: [
        {
          kind: 'pat',
          id: 'pat-existing',
          revokedAt: NOW_MS - 1_000,
          expiresAt: NOW_MS + 800_000,
        },
      ],
    });
    const outcomes = await revoke([
      leakFor('pat', 1),
      leakFor('pat', 2),
      leakFor('bot_key', 3),
      leakFor('pat', 1),
      leakFor('pat', 4),
      leakFor('bot_key', 3),
    ]);

    expect(outcomes.map(outcome => outcome.status)).toEqual([
      'revoked',
      'already_revoked',
      'revoked',
      'already_revoked',
      'not_found',
      'already_revoked',
    ]);
    expect(outcomes[0]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'pat', id: 'pat-active' }),
    ]);
    expect(outcomes[0]?.noticeId).not.toBeNull();
    expect(outcomes[1]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'pat', id: 'pat-existing' }),
    ]);
    expect(outcomes[2]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'bot_key', id: 'bot-active' }),
    ]);
    // A service-account bot key outlives its deleted creator: revoked without a notice.
    expect(outcomes[2]?.noticeId).toBeNull();
    // Duplicate hashes in the same chunk resolve to the live entry without a second notice.
    expect(outcomes[3]?.feedEntries).toEqual(outcomes[0]?.feedEntries);
    expect(outcomes[3]?.noticeId).toBeNull();
    expect(outcomes[5]?.feedEntries).toEqual(outcomes[2]?.feedEntries);
    expect(outcomes[5]?.noticeId).toBeNull();

    const work = db.queries.filter(query => !/^\s*(begin|commit|rollback)\b/i.test(query.text));
    expect(work.some(query => /savepoint|set constraints/i.test(query.text))).toBe(false);
    expect(work.filter(query => /^\s*update\b/i.test(query.text))).toHaveLength(2);
    expect(work.filter(query => /^\s*insert\b/i.test(query.text))).toHaveLength(3);
    expect(work.filter(query => /^\s*select\b/i.test(query.text))).toHaveLength(3);
    expect(work).toHaveLength(8);
  });

  it('falls back to per-leak savepoints when a multi-leak chunk is permanently refused at commit', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = fakeIdentityDb({
      accounts: ['acct-10', 'acct-11', 'acct-12'],
      pats: [
        credential('pat', 10, { id: 'good-before', accountId: 'acct-10' }),
        credential('pat', 11, { id: 'refused', accountId: 'acct-11' }),
        credential('pat', 12, { id: 'good-after', accountId: 'acct-12' }),
      ],
      deferredRefusalHash: hashHex(11),
    });

    const outcomes = await revoke([leakFor('pat', 10), leakFor('pat', 11), leakFor('pat', 12)]);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['revoked', 'failed', 'revoked']);
    expect(db.state.pats.get(hashHex(10))?.status).toBe('revoked');
    expect(db.state.pats.get(hashHex(11))?.status).toBe('active');
    expect(db.state.pats.get(hashHex(12))?.status).toBe('revoked');
    expect([...db.state.revocations.values()].map(row => row.id).sort()).toEqual([
      'good-after',
      'good-before',
    ]);
    expect(db.queries.filter(query => /^\s*begin\b/i.test(query.text))).toHaveLength(2);
    expect(db.queries.some(query => /savepoint/i.test(query.text))).toBe(true);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('uts.secret_scanning.leak_refused')
    );
  });

  it('does not fall back when a single-leak chunk is permanently refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = fakeIdentityDb({
      accounts: ['acct-13'],
      pats: [credential('pat', 13, { id: 'refused-single', accountId: 'acct-13' })],
      deferredRefusalHash: hashHex(13),
    });

    const outcomes = await revoke([leakFor('pat', 13)]);

    expect(outcomes).toEqual([{ status: 'failed', feedEntries: [], noticeId: null }]);
    expect(db.state.pats.get(hashHex(13))?.status).toBe('active');
    expect(db.queries.filter(query => /^\s*begin\b/i.test(query.text))).toHaveLength(1);
    expect(db.queries.some(query => /savepoint/i.test(query.text))).toBe(false);
  });

  it('fails fast without fallback across remaining chunks on a retryable failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pats = Array.from({ length: LEAK_CHUNK_SIZE + 1 }, (_, index) =>
      credential('pat', 20 + index, {
        id: `pat-${index}`,
        accountId: `acct-${index}`,
        hash: hashHex(20 + index),
      })
    );
    const db = fakeIdentityDb({
      accounts: pats.map(row => row.accountId),
      pats,
      commitFailure: { code: '40001', times: 1 },
    });

    const outcomes = await revoke(pats.map((_, index) => leakFor('pat', 20 + index)));

    expect(outcomes).toHaveLength(LEAK_CHUNK_SIZE + 1);
    expect(outcomes.every(outcome => outcome.status === 'failed')).toBe(true);
    expect(db.queries.filter(query => /^\s*begin\b/i.test(query.text))).toHaveLength(1);
    expect(db.queries.some(query => /savepoint|set constraints/i.test(query.text))).toBe(false);
  });
});
