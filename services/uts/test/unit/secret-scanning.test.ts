import { Buffer } from 'node:buffer';
import { createBotKeyString, createPatString, hashSecret, secretReference } from '@kilocode/verify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FeedEntry } from '../../src/revocation/entries';
import {
  FAILURE_BACKOFF_MS,
  GITHUB_SECRET_SCANNING_KEYS_URL,
  KEYS_FETCH_TIMEOUT_MS,
  KEYS_MAX_STALE_MS,
  KEYS_TTL_MS,
  MAX_KEY_IDENTIFIER_LENGTH,
  MAX_SIGNATURE_LENGTH,
  UNKNOWN_REFRESH_INTERVAL_MS,
  type KeyLookup,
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

  it('rejects non-minimal and negative DER INTEGER encodings', () => {
    const der = (...r: number[]) => {
      const s = [0x02, 0x01, 0x01];
      return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
    };
    const derWithS = (...s: number[]) => {
      const r = [0x02, 0x01, 0x01];
      return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
    };

    // Redundant leading zeros before a non-negative value or zero.
    for (const r of [
      [0x02, 0x02, 0x00, 0x00],
      [0x02, 0x02, 0x00, 0x01],
      [0x02, 0x02, 0x00, 0x7f],
      [0x02, 0x03, 0x00, 0x00, 0x80],
    ]) {
      expect(derToP1363(der(...r))).toBeNull();
      expect(derToP1363(derWithS(...r))).toBeNull();
    }

    // Negative two's-complement INTEGERs (sign bit set on the first content byte).
    for (const value of [
      [0x02, 0x01, 0x80],
      [0x02, 0x01, 0xff],
    ]) {
      expect(derToP1363(der(...value))).toBeNull();
      expect(derToP1363(derWithS(...value))).toBeNull();
    }
  });

  it('round-trips minimal non-negative DER INTEGER boundary encodings', () => {
    const encode = (bytes: number[]) => {
      const r = [0x02, bytes.length, ...bytes];
      const s = [0x02, 0x01, 0x00];
      return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
    };

    expect(derToP1363(encode([0x00]))).toEqual(new Uint8Array(64));
    expect(derToP1363(encode([0x7f]))?.[31]).toBe(0x7f);

    const p1363 = new Uint8Array(64);
    p1363[30] = 0x00;
    p1363[31] = 0x80;
    expect(derToP1363(encode([0x00, 0x80]))).toEqual(p1363);

    const highBit = new Uint8Array(32).fill(0xab);
    const expected = new Uint8Array(64);
    expected.set(highBit, 0);
    expect(derToP1363(encode([0x00, ...highBit]))).toEqual(expected);
  });

  it('accepts a 256-character key identifier from GitHub keys and rejects 257', async () => {
    const maxId = 'k'.repeat(256);
    const fetcher = vi.fn(async () => keysResponse([{ key_identifier: maxId, key: pem }]));
    expect((await githubPublicKey(maxId, githubKeyCache(), fetcher, 0)).status).toBe('key');

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const overId = 'k'.repeat(257);
    const overFetcher = vi.fn(async () => keysResponse([{ key_identifier: overId, key: pem }]));
    expect(await githubPublicKey(overId, githubKeyCache(), overFetcher, 0)).toEqual({
      status: 'unavailable',
    });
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

  it('pre-validates the GitHub headers at the shared key-identifier and signature bounds', async () => {
    expect(MAX_KEY_IDENTIFIER_LENGTH).toBe(256);
    expect(MAX_SIGNATURE_LENGTH).toBe(256);
    const body = JSON.stringify([alert(createPatString())]);
    const maxId = 'k'.repeat(MAX_KEY_IDENTIFIER_LENGTH);
    const oversizedSignature = 'A'.repeat(MAX_SIGNATURE_LENGTH + 1);
    expect(
      await verifyGithubSignature(keyPair.publicKey, oversizedSignature, new Uint8Array())
    ).toBe(false);
    const { deps } = harness();
    const publicKey = vi.fn(async (identifier: string): Promise<KeyLookup> => {
      if (identifier !== maxId) return { status: 'unknown' };
      return { status: 'key', key: keyPair.publicKey };
    });
    deps.publicKey = publicKey;
    expect(
      (await handleGithubSecretScanning(await signedRequest(body, { keyId: maxId }), deps)).status
    ).toBe(200);
    expect(publicKey).toHaveBeenCalledWith(maxId);

    publicKey.mockClear();
    for (const request of [
      await signedRequest(body, { keyId: 'k'.repeat(MAX_KEY_IDENTIFIER_LENGTH + 1) }),
      await signedRequest(body, { signature: oversizedSignature }),
    ]) {
      expect((await handleGithubSecretScanning(request, deps)).status).toBe(401);
    }
    expect(publicKey).not.toHaveBeenCalled();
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

  it('refuses stale cached GitHub keys past KEYS_MAX_STALE_MS when refreshes keep failing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cache = githubKeyCache();
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ public_keys: [{ key_identifier: KEY_ID, key: pem }] }),
          { status: 200, headers: { etag: '"v1"' } }
        );
      }
      return new Response('unavailable', { status: 503 });
    };
    const t0 = 1_700_000_000_000;
    expect((await githubPublicKey(KEY_ID, cache, fetcher, t0)).status).toBe('key');
    // Within KEYS_MAX_STALE_MS after TTL expiry, stale cache still bridges transient outages.
    expect((await githubPublicKey(KEY_ID, cache, fetcher, t0 + KEYS_TTL_MS + 1_000)).status).toBe(
      'key'
    );
    // Past KEYS_MAX_STALE_MS, stale keys are no longer trusted when refresh fails.
    expect(
      (await githubPublicKey(KEY_ID, cache, fetcher, t0 + KEYS_MAX_STALE_MS + FAILURE_BACKOFF_MS))
        .status
    ).toBe('unavailable');
  });
});
