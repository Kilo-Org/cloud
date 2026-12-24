import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { JWKS_PATH } from '@kilocode/sts-contracts';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { CompactSign, compactVerify, exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JWKS_SNAPSHOT_CACHE_MS,
  TOKEN_KEY_SET_DEADLINE_MS,
  TOKEN_SIGNER_SHARDS,
} from '../../src/constants';
import { getTokenKeySetStub, getTokenSignerStub } from '../../src/dos/stubs';
import {
  JWKS_SNAPSHOT_PREFIX,
  SNAPSHOT_KEY_PREFIX,
  TokenKeySetDO,
} from '../../src/dos/TokenKeySetDO';
import { EnvVarsSchema, readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import {
  JWKS_SNAPSHOT_LIFETIME_MS,
  JWKS_SNAPSHOT_PATH,
  JWKS_SNAPSHOT_TYPE,
  parseJwksSnapshotPins,
  signJwksSnapshot,
  verifyJwksSnapshot,
  type JwksSnapshotPayload,
} from '../../src/jwks-snapshot';
import type { TokenJwk } from '../../src/tokens/key-ring';
import { stubOfflineNetwork } from './manager';
import { resetTokenKeySetObject, resetTokenSignerObject } from './reset';
import { config, env } from './test-env';

const keySet = () => getTokenKeySetStub(env, config);
const KEY_VERSION = 'snapshot-v1';

/** A well-formed kid no ring holds: each test's list differs, so no isolate copy answers it. */
function unusedKid(): string {
  return bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Deterministic base64url kid for isolated fault-injection slots (fixed LCG seed). */
function seededKid(slot: number): string {
  const bytes = new Uint8Array(32);
  let state = (0x9e3779b9 ^ Math.imul(slot + 1, 0x85ebca6b)) >>> 0;
  for (let index = 0; index < bytes.length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytesToBase64url(bytes);
}

/** A deterministic compact JWS the local key-set stub returns for successful snapshots. */
const STUB_SNAPSHOT_JWS = 'eyJhbGciOiJFZERTQSJ9.eyJrZXlfdmVyc2lvbiI6InN0dWIifQ.c2lnbmF0dXJl';

/**
 * A local key-set stub namespace: the injected delays, failures and RPC counts stay inside the
 * test isolate and exercise the HTTP handler's coalescing without touching a Durable Object.
 */
function keySetStub(
  signSnapshot: (
    version: unknown,
    revokedKids: readonly string[],
    capability?: string
  ) => Promise<{ jws: string | null; cacheUntil?: number }>
): Partial<Env> {
  const namespace = new Proxy(env.STS_TOKEN_KEY_SET_DO, {
    get(target, property): unknown {
      if (property === 'getByName') return () => ({ signSnapshot });
      return Reflect.get(target, property);
    },
  });
  return { STS_TOKEN_KEY_SET_DO: namespace };
}

function snapshotSuccess(): { jws: string; cacheUntil: number } {
  return { jws: STUB_SNAPSHOT_JWS, cacheUntil: Date.now() + JWKS_SNAPSHOT_CACHE_MS };
}

let signing: { pkcs8: string; privateKey: CryptoKey; publicKey: CryptoKey; x: string };

beforeEach(async () => {
  stubOfflineNetwork();
  for (let shard = 0; shard < TOKEN_SIGNER_SHARDS; shard += 1) {
    await resetTokenSignerObject(getTokenSignerStub(env, config, shard));
  }
  await resetTokenKeySetObject(keySet());
  // Synthetic ephemeral key: the fixtures carry no signing secret.
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  signing = {
    pkcs8: await exportPKCS8(pair.privateKey),
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    x: (await exportJWK(pair.publicKey)).x ?? '',
  };
  await storeKey(KEY_VERSION, signing.pkcs8);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await runInDurableObject(keySet(), (_instance, state) => state.storage.deleteAlarm());
});

async function storeKey(version: string, pkcs8: string): Promise<void> {
  await runInDurableObject(keySet(), (_instance, state) =>
    state.storage.put(`${SNAPSHOT_KEY_PREFIX}${version}`, pkcs8)
  );
}

/** Turn the route on for this test's key version. */
async function snapshot(overrides: Partial<Env> = {}): Promise<Response> {
  return await handleRequest(
    new Request(`${config.issuer}${JWKS_SNAPSHOT_PATH}`),
    {
      ...env,
      JWKS_SNAPSHOT_KEY_VERSION: KEY_VERSION,
      ...overrides,
    },
    createExecutionContext()
  );
}

async function payloadOf(jws: string): Promise<{
  header: Record<string, unknown>;
  payload: JwksSnapshotPayload;
}> {
  const { payload, protectedHeader } = await compactVerify(jws, signing.publicKey);
  return {
    header: protectedHeader,
    payload: JSON.parse(new TextDecoder().decode(payload)) as JwksSnapshotPayload,
  };
}

async function authoritative(revokedKids = ''): Promise<TokenJwk[]> {
  const response = await handleRequest(
    new Request(`${config.issuer}${JWKS_PATH}`),
    { ...env, TOKEN_SIGNING_KIDS_REVOKED: revokedKids },
    createExecutionContext()
  );
  expect(response.status).toBe(200);
  return (await response.json<{ keys: TokenJwk[] }>()).keys;
}

describe('signed key-set snapshot', () => {
  it('serves the authoritative key set as a verifiable compact JWS', async () => {
    const revoked = unusedKid();
    const response = await snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/jose');
    expect(response.headers.get('cache-control')).toBe('no-store');

    const jws = await response.text();
    expect(jws.split('.')).toHaveLength(3);
    const { header, payload } = await payloadOf(jws);
    expect(header).toEqual({ alg: 'EdDSA', typ: 'sts-jwks-snapshot+jws', kid: KEY_VERSION });
    expect(payload.issuer).toBe(config.issuer);
    expect(payload.key_version).toBe(KEY_VERSION);
    expect(Number.isSafeInteger(payload.issued_at)).toBe(true);
    expect(Number.isSafeInteger(payload.expires_at)).toBe(true);
    expect(payload.issued_at).toBeGreaterThan(0);
    expect(payload.expires_at).toBeGreaterThan(payload.issued_at);
    expect(payload.expires_at).toBe(payload.issued_at + JWKS_SNAPSHOT_LIFETIME_MS);
    expect(payload.jwks.keys.length).toBeGreaterThan(0);
    for (const key of payload.jwks.keys) {
      expect(key).toMatchObject({ kty: 'AKP', alg: 'ML-DSA-87', use: 'sig' });
      expect(key).not.toHaveProperty('d');
    }

    // Exactly the document the ordinary route serves, key for key.
    expect(payload.jwks.keys).toEqual(await authoritative(revoked));
  });

  it('serves HEAD for the signed snapshot with GET headers and no body', async () => {
    const get = await snapshot();
    const head = await handleRequest(
      new Request(`${config.issuer}${JWKS_SNAPSHOT_PATH}`, { method: 'HEAD' }),
      { ...env, JWKS_SNAPSHOT_KEY_VERSION: KEY_VERSION },
      createExecutionContext()
    );
    expect(get.status).toBe(200);
    expect(head.status).toBe(get.status);
    expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'));
    expect(head.headers.get('cache-control')).toBe(get.headers.get('cache-control'));
    expect(await head.text()).toBe('');
  });

  it('fixes issued_at before it reads the key set', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now++);
    const read = TokenKeySetDO.prototype.read;
    let readStartedAt = 0;
    vi.spyOn(TokenKeySetDO.prototype, 'read').mockImplementation(async function (
      this: TokenKeySetDO,
      revokedKids: readonly string[]
    ) {
      if (readStartedAt === 0) readStartedAt = Date.now();
      return await read.call(this, revokedKids);
    });

    const response = await snapshot({ TOKEN_SIGNING_KIDS_REVOKED: unusedKid() });
    expect(response.status).toBe(200);
    const { payload } = await payloadOf(await response.text());
    expect(readStartedAt).toBeGreaterThan(1_800_000_000_000);
    expect(payload.issued_at).toBeLessThan(readStartedAt);
    expect(payload.issued_at).toBeGreaterThanOrEqual(1_800_000_000_000);
    expect(payload.expires_at).toBe(payload.issued_at + JWKS_SNAPSHOT_LIFETIME_MS);
  });

  it('accepts a dotted signing key version', async () => {
    await storeKey('2026.11.v1', signing.pkcs8);
    const response = await snapshot({ JWKS_SNAPSHOT_KEY_VERSION: '2026.11.v1' });
    expect(response.status).toBe(200);
    const { header, payload } = await payloadOf(await response.text());
    expect(header.kid).toBe('2026.11.v1');
    expect(payload.key_version).toBe('2026.11.v1');
  });

  it('refuses a non-string RPC version even when its string form names a stored key', async () => {
    await storeKey('42', signing.pkcs8);
    await expect(keySet().signSnapshot(42, [])).resolves.toEqual({ jws: null });
    const response = await snapshot({ JWKS_SNAPSHOT_KEY_VERSION: '42' });
    expect(response.status).toBe(200);
    expect((await payloadOf(await response.text())).header.kid).toBe('42');
  });

  it('answers 404 while the route is off', async () => {
    for (const version of ['', undefined]) {
      const response = await snapshot({ JWKS_SNAPSHOT_KEY_VERSION: version });
      expect(response.status).toBe(404);
    }
  });

  it('answers 503 when the key-set object cannot sign', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(TokenKeySetDO.prototype, 'signSnapshot').mockRejectedValue(
      new TypeError('No such method')
    );
    const response = await snapshot({ TOKEN_SIGNING_KIDS_REVOKED: unusedKid() });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('persists a pinned bootstrap key and signs with it after the secret is gone', async () => {
    const name = `${SNAPSHOT_KEY_PREFIX}${KEY_VERSION}`;
    const bootstrap = {
      ...env,
      JWKS_SNAPSHOT_KEY_VERSION: KEY_VERSION,
      JWKS_SNAPSHOT_PUBLIC_KEY: signing.x,
      JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
    };
    const revoked = [unusedKid()];
    const persisted = await runInDurableObject(keySet(), async (_instance, state) => {
      await state.storage.delete(name);
      const bootstrapped = new TokenKeySetDO(state, bootstrap);
      const { jws } = await bootstrapped.signSnapshot(KEY_VERSION, revoked);
      expect(jws).not.toBeNull();
      return await state.storage.get<string>(name);
    });
    expect(persisted).toBe(signing.pkcs8);
    // Only memory goes: a cold object signs from the key it stored, with no secret in its env.
    await runInDurableObject(keySet(), (_instance, state) => state.abort('cold start')).catch(
      () => undefined
    );
    const cold = await runInDurableObject(keySet(), (_instance, state) =>
      new TokenKeySetDO(state, {
        ...bootstrap,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: undefined,
      }).signSnapshot(KEY_VERSION, revoked)
    );
    expect(cold.jws).not.toBeNull();
    expect((await payloadOf(cold.jws ?? '')).payload.key_version).toBe(KEY_VERSION);
  });

  it('reuses a fresh signature for the same version and revocations only', async () => {
    const current = await authoritative(unusedKid());
    const sign = vi.spyOn(TokenKeySetDO.prototype, 'signSnapshot');
    const first = await (await snapshot()).text();
    expect(await (await snapshot()).text()).toBe(first);
    expect(sign).toHaveBeenCalledTimes(1);
    const revoked = current[0].kid;
    const changed = await snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked });
    const { payload } = await payloadOf(await changed.text());
    expect(payload.jwks.keys.map(key => key.kid)).not.toContain(revoked);
  });

  it('answers 503 when the enabled route has no signing key', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await snapshot({ JWKS_SNAPSHOT_KEY_VERSION: 'unprovisioned' });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 503 for a signing key that is not an Ed25519 PKCS#8 key and logs neither value nor error', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wrongAlgorithm = await exportPKCS8(
      (await generateKeyPair('ES256', { extractable: true })).privateKey
    );
    for (const [index, invalid] of ['not a pkcs8 key', wrongAlgorithm].entries()) {
      const version = `invalid-${index}`;
      await storeKey(version, invalid);
      const response = await snapshot({ JWKS_SNAPSHOT_KEY_VERSION: version });
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const logged = JSON.stringify(warnings.mock.calls);
      expect(logged).not.toContain(invalid);
      expect(logged).not.toContain('BEGIN PRIVATE KEY');
    }
  });

  it('leaves an emergency-removed kid out of the signed set', async () => {
    // A fresh list warms the keys under the current rings without filtering any real key.
    const current = await authoritative(unusedKid());
    expect(current.length).toBeGreaterThan(1);
    const revoked = current[0].kid;

    const response = await snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked });
    expect(response.status).toBe(200);
    const { payload } = await payloadOf(await response.text());
    expect(payload.jwks.keys.map(key => key.kid)).not.toContain(revoked);
    expect(payload.jwks.keys.map(key => key.kid)).toEqual(current.slice(1).map(key => key.kid));
  });

  it('coalesces concurrent signSnapshot builds into one key-set read', async () => {
    const revoked = [unusedKid()];
    await runInDurableObject(keySet(), async instance => {
      const originalRead = TokenKeySetDO.prototype.read;
      let reads = 0;
      const gate = Promise.withResolvers<void>();
      vi.spyOn(TokenKeySetDO.prototype, 'read').mockImplementation(async function (
        this: TokenKeySetDO,
        revokedKids: readonly string[]
      ) {
        reads += 1;
        await gate.promise;
        return await originalRead.call(this, revokedKids);
      });
      const burst = Promise.all([
        instance.signSnapshot(KEY_VERSION, revoked),
        instance.signSnapshot(KEY_VERSION, revoked),
        instance.signSnapshot(KEY_VERSION, revoked),
      ]);
      // Wait until the shared build reaches its key-set read, then release it: every caller has
      // joined by then, and a build per caller would show up as more reads after the release.
      await vi.waitFor(() => {
        expect(reads).toBe(1);
      });
      gate.resolve();
      const results = await burst;
      expect(reads).toBe(1);
      expect(results[0].jws).not.toBeNull();
      expect(results[1].jws).toBe(results[0].jws);
      expect(results[2].jws).toBe(results[0].jws);
    });
  });

  it('coalesces a concurrent snapshot burst into one key-set build', async () => {
    const revoked = unusedKid();
    const read = vi.spyOn(TokenKeySetDO.prototype, 'read');
    const responses = await Promise.all([
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
    ]);
    const bodies = await Promise.all(responses.map(response => response.text()));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(new Set(bodies).size).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent HTTP misses into one signSnapshot RPC', async () => {
    const revoked = unusedKid();
    const sign = vi.spyOn(TokenKeySetDO.prototype, 'signSnapshot');
    const responses = await Promise.all([
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
    ]);
    const bodies = await Promise.all(responses.map(response => response.text()));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(new Set(bodies).size).toBe(1);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('falls through to its own RPC when the coalesced owner fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = unusedKid();
    const original = TokenKeySetDO.prototype.signSnapshot;
    let calls = 0;
    vi.spyOn(TokenKeySetDO.prototype, 'signSnapshot').mockImplementation(async function (
      this: TokenKeySetDO,
      ...args: Parameters<typeof original>
    ) {
      calls += 1;
      if (calls === 1) throw new TypeError('owner down');
      return await original.apply(this, args);
    });
    const [owner, follower] = await Promise.all([
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
      snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked }),
    ]);
    expect(owner.status).toBe(503);
    expect(follower.status).toBe(200);
    expect(calls).toBe(2);
  });

  it('falls through to its own RPC when the coalesced owner stalls past the wait cap', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = unusedKid();
    const original = TokenKeySetDO.prototype.signSnapshot;
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    vi.spyOn(TokenKeySetDO.prototype, 'signSnapshot').mockImplementation(async function (
      this: TokenKeySetDO,
      ...args: Parameters<typeof original>
    ) {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return { jws: null };
      }
      return await original.apply(this, args);
    });
    const owner = snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked });
    const followerResponse = await snapshot({ TOKEN_SIGNING_KIDS_REVOKED: revoked });
    expect(followerResponse.status).toBe(200);
    expect(calls).toBe(2);
    gate.resolve();
    expect((await owner).status).toBe(503);
    expect(calls).toBe(2);
  });

  it('limits a concurrent cold burst to one takeover when the owner is delayed past the poll window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = seededKid(1);
    const ownerStarted = Promise.withResolvers<void>();
    let calls = 0;
    const signSnapshot = async (): Promise<{ jws: string | null; cacheUntil?: number }> => {
      calls += 1;
      if (calls === 1) {
        ownerStarted.resolve();
        await new Promise<void>(resolve => setTimeout(resolve, 500));
      }
      return snapshotSuccess();
    };
    vi.useFakeTimers();
    try {
      const overrides = { TOKEN_SIGNING_KIDS_REVOKED: revoked, ...keySetStub(signSnapshot) };
      const burst = Array.from({ length: 5 }, () => snapshot(overrides));
      await ownerStarted.promise;
      // 465 ms is the full follower poll window; the first follower takes over and succeeds.
      await vi.advanceTimersByTimeAsync(465);
      expect((await burst[1]).status).toBe(200);
      // The owner answers at 500 ms, still within its deadline.
      await vi.advanceTimersByTimeAsync(35);
      const responses = await Promise.all(burst);
      const bodies = await Promise.all(responses.map(response => response.text()));
      const statuses = responses.map(response => response.status);
      expect(statuses[0]).toBe(200);
      expect(statuses.every(status => status === 200 || status === 503)).toBe(true);
      expect(statuses.filter(status => status === 200).length).toBeGreaterThanOrEqual(2);
      for (const [index, response] of responses.entries()) {
        const body = bodies[index] ?? '';
        if (response.status === 503) {
          expect(response.headers.get('retry-after')).not.toBeNull();
          expect(JSON.parse(body)).toEqual({ error: 'temporarily_unavailable' });
        } else {
          expect(body).toBe(STUB_SNAPSHOT_JWS);
        }
      }
      expect(calls).toBe(2);
      // The takeover populated the isolate snapshot cache; recovery needs no further RPC.
      const recovered = await snapshot(overrides);
      expect(recovered.status).toBe(200);
      expect(await recovered.text()).toBe(STUB_SNAPSHOT_JWS);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits a concurrent cold burst to one takeover when the owner hits the RPC deadline', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = seededKid(2);
    const ownerStarted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const signSnapshot = async (): Promise<{ jws: string | null; cacheUntil?: number }> => {
      calls += 1;
      if (calls === 1) {
        ownerStarted.resolve();
        await gate.promise;
        return { jws: null };
      }
      return snapshotSuccess();
    };
    vi.useFakeTimers();
    try {
      const overrides = { TOKEN_SIGNING_KIDS_REVOKED: revoked, ...keySetStub(signSnapshot) };
      const burst = Array.from({ length: 5 }, () => snapshot(overrides));
      await ownerStarted.promise;
      // The first follower takes over at the end of the 465 ms poll window and fills the cache.
      await vi.advanceTimersByTimeAsync(465);
      expect((await burst[1]).status).toBe(200);
      // Advancing to the owner's deadline leaves the stalled owner unavailable.
      await vi.advanceTimersByTimeAsync(TOKEN_KEY_SET_DEADLINE_MS - 465);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      const responses = await Promise.all(burst);
      const bodies = await Promise.all(responses.map(response => response.text()));
      const statuses = responses.map(response => response.status);
      expect(statuses[0]).toBe(503);
      expect(statuses.every(status => status === 200 || status === 503)).toBe(true);
      expect(statuses.some(status => status === 200)).toBe(true);
      expect(calls).toBe(2);
      for (const [index, response] of responses.entries()) {
        const body = bodies[index] ?? '';
        if (response.status === 503) {
          expect(JSON.parse(body)).toEqual({ error: 'temporarily_unavailable' });
        } else {
          expect(body).toBe(STUB_SNAPSHOT_JWS);
        }
      }
      // The fault has cleared and the in-flight marker is gone; recovery serves and caches cleanly.
      const beforeRecovery = calls;
      const recovered = await snapshot(overrides);
      expect(recovered.status).toBe(200);
      expect(await recovered.text()).toBe(STUB_SNAPSHOT_JWS);
      expect(calls - beforeRecovery).toBeLessThanOrEqual(1);
      const callsAfterRecovery = calls;
      const cached = await snapshot(overrides);
      expect(cached.status).toBe(200);
      expect(await cached.text()).toBe(STUB_SNAPSHOT_JWS);
      expect(calls).toBe(callsAfterRecovery);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces a transient owner failure burst into one successful takeover', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = seededKid(3);
    const ownerStarted = Promise.withResolvers<void>();
    const releaseOwner = Promise.withResolvers<void>();
    let calls = 0;
    const signSnapshot = async (): Promise<{ jws: string | null; cacheUntil?: number }> => {
      calls += 1;
      if (calls === 1) {
        ownerStarted.resolve();
        await releaseOwner.promise;
        return { jws: null };
      }
      return snapshotSuccess();
    };
    vi.useFakeTimers();
    try {
      const overrides = { TOKEN_SIGNING_KIDS_REVOKED: revoked, ...keySetStub(signSnapshot) };
      const burst = Array.from({ length: 5 }, () => snapshot(overrides));
      await ownerStarted.promise;
      releaseOwner.resolve();
      expect((await burst[0]).status).toBe(503);
      await vi.advanceTimersByTimeAsync(15);
      expect((await burst[1]).status).toBe(200);
      await vi.advanceTimersByTimeAsync(450);
      const responses = await Promise.all(burst);
      const bodies = await Promise.all(responses.map(response => response.text()));
      expect(responses.map(response => response.status)).toEqual([503, 200, 200, 200, 200]);
      expect(JSON.parse(bodies[0] ?? '')).toEqual({ error: 'temporarily_unavailable' });
      for (const body of bodies.slice(1)) expect(body).toBe(STUB_SNAPSHOT_JWS);
      expect(calls).toBe(2);
      const recovered = await snapshot(overrides);
      expect(recovered.status).toBe(200);
      expect(await recovered.text()).toBe(STUB_SNAPSHOT_JWS);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a persistently failing burst at two RPCs and recovers after the fault clears', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = seededKid(4);
    const ownerStarted = Promise.withResolvers<void>();
    const takeoverStarted = Promise.withResolvers<void>();
    const releaseOwner = Promise.withResolvers<void>();
    const releaseTakeover = Promise.withResolvers<void>();
    let calls = 0;
    const signSnapshot = async (): Promise<{ jws: string | null; cacheUntil?: number }> => {
      calls += 1;
      if (calls === 1) {
        ownerStarted.resolve();
        await releaseOwner.promise;
        throw new TypeError('owner down');
      }
      if (calls === 2) {
        takeoverStarted.resolve();
        await releaseTakeover.promise;
        return { jws: null };
      }
      return snapshotSuccess();
    };
    vi.useFakeTimers();
    try {
      const overrides = { TOKEN_SIGNING_KIDS_REVOKED: revoked, ...keySetStub(signSnapshot) };
      const burst = Array.from({ length: 5 }, () => snapshot(overrides));
      const statuses: Array<number | undefined> = Array.from(
        { length: burst.length },
        () => undefined
      );
      burst.forEach((response, index) => {
        void response.then(result => {
          statuses[index] = result.status;
        });
      });
      await ownerStarted.promise;
      releaseOwner.resolve();
      expect((await burst[0]).status).toBe(503);
      await vi.advanceTimersByTimeAsync(15);
      await takeoverStarted.promise;
      // The takeover stalls through the followers' remaining poll window while its marker stays
      // active: no follower may replace it or issue a third RPC.
      await vi.advanceTimersByTimeAsync(450);
      await vi.advanceTimersByTimeAsync(0);
      const callsAtWindowEnd = calls;
      const unavailableAtWindowEnd = statuses.filter(status => status === 503).length;
      const pendingAtWindowEnd = statuses.filter(status => status === undefined).length;

      releaseTakeover.resolve();
      const responses = await Promise.all(burst);
      const bodies = await Promise.all(responses.map(response => response.text()));
      expect(callsAtWindowEnd).toBe(2);
      expect(unavailableAtWindowEnd).toBe(4);
      expect(pendingAtWindowEnd).toBe(1);
      expect(responses.map(response => response.status)).toEqual([503, 503, 503, 503, 503]);
      for (const body of bodies) {
        expect(JSON.parse(body)).toEqual({ error: 'temporarily_unavailable' });
      }
      expect(calls).toBe(2);

      // The takeover failed too; once the stub stops failing, the next request repopulates the cache.
      const recovered = await snapshot(overrides);
      expect(recovered.status).toBe(200);
      expect(await recovered.text()).toBe(STUB_SNAPSHOT_JWS);
      expect(calls).toBe(3);
      const cached = await snapshot(overrides);
      expect(cached.status).toBe(200);
      expect(await cached.text()).toBe(STUB_SNAPSHOT_JWS);
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists the signed snapshot for a cold start and forgets it on invalidate', async () => {
    const revoked = [unusedKid()];
    const first = await keySet().signSnapshot(KEY_VERSION, revoked);
    expect(first.jws).not.toBeNull();
    const stored = await runInDurableObject(keySet(), (_instance, state) =>
      state.storage.kv.get(`${JWKS_SNAPSHOT_PREFIX}current`)
    );
    expect(stored).toMatchObject({
      issuer: config.issuer,
      keyVersion: KEY_VERSION,
      excludedKids: revoked.join(','),
      jws: first.jws,
    });
    await runInDurableObject(keySet(), (_instance, state) => state.abort('cold start')).catch(
      () => undefined
    );
    const read = vi.spyOn(TokenKeySetDO.prototype, 'read');
    const cold = await runInDurableObject(keySet(), (_instance, state) =>
      new TokenKeySetDO(state, env).signSnapshot(KEY_VERSION, revoked)
    );
    expect(cold.jws).toBe(first.jws);
    expect(read).not.toHaveBeenCalled();
    // Mixed-version emergency revocation: when the DO config adds a newly revoked kid while an
    // older edge isolate still passes the old caller list, the persisted snapshot must NOT be
    // reused — it must re-sign with that real kid removed while keeping the other keys.
    const firstKids = (await payloadOf(first.jws!)).payload.jwks.keys.map(key => key.kid);
    const [revokedKid, ...remainingKids] = firstKids;
    expect(revokedKid).toBeDefined();
    expect(remainingKids.length).toBeGreaterThan(0);
    const afterConfigRevocation = await runInDurableObject(keySet(), (_instance, state) =>
      new TokenKeySetDO(state, {
        ...env,
        TOKEN_SIGNING_KIDS_REVOKED: revokedKid,
      }).signSnapshot(KEY_VERSION, revoked)
    );
    expect(afterConfigRevocation.jws).not.toBeNull();
    const afterKids = (await payloadOf(afterConfigRevocation.jws!)).payload.jwks.keys.map(
      key => key.kid
    );
    expect(afterKids).not.toContain(revokedKid);
    expect(afterKids).toEqual(remainingKids);
    expect(read).toHaveBeenCalled();
    await runInDurableObject(keySet(), async (_instance, state) => {
      const instance = new TokenKeySetDO(state, env);
      await instance.invalidate(0);
      expect(state.storage.kv.get(`${JWKS_SNAPSHOT_PREFIX}current`)).toBeUndefined();
      const after = await instance.signSnapshot(KEY_VERSION, revoked);
      expect(after.jws).not.toBeNull();
    });
  });

  it('signs and verifies an ML-DSA-87 snapshot and supports dual EdDSA + ML-DSA-87 pin rotation', async () => {
    const pqPair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const pqPrivateJwk = await exportJWK(pqPair.privateKey);
    const pqPub =
      'pub' in pqPrivateJwk && typeof pqPrivateJwk.pub === 'string' ? pqPrivateJwk.pub : '';
    expect(pqPub.length).toBe(3456);

    const dualPinHeader = `${signing.x},${pqPub}`;
    const pins = parseJwksSnapshotPins(dualPinHeader);
    expect(pins).not.toBeNull();
    expect(pins).toHaveLength(2);

    // Seed a fresh ML-DSA-87 snapshot key version via bootstrap secret + dual pin.
    const pqVersion = 'snapshot-mldsa87-v2';
    const revoked = [unusedKid()];
    const pqSigned = await runInDurableObject(keySet(), async (_instance, state) => {
      const bootstrapped = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: pqVersion,
        JWKS_SNAPSHOT_PUBLIC_KEY: dualPinHeader,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: JSON.stringify(pqPrivateJwk),
      });
      return await bootstrapped.signSnapshot(pqVersion, revoked);
    });
    expect(pqSigned.jws).not.toBeNull();
    const verifiedPq = await verifyJwksSnapshot(pqSigned.jws ?? '', pins!, {
      issuer: config.issuer,
    });
    expect(verifiedPq.ok).toBe(true);
    if (verifiedPq.ok) {
      expect(verifiedPq.alg).toBe('ML-DSA-87');
      expect(verifiedPq.payload.key_version).toBe(pqVersion);
    }

    // The same dual-pin set still verifies an EdDSA snapshot during expand-and-contract rollout.
    const edResponse = await snapshot({
      JWKS_SNAPSHOT_KEY_VERSION: KEY_VERSION,
      TOKEN_SIGNING_KIDS_REVOKED: unusedKid(),
    });
    expect(edResponse.status).toBe(200);
    const verifiedEd = await verifyJwksSnapshot(await edResponse.text(), pins!, {
      issuer: config.issuer,
    });
    expect(verifiedEd.ok).toBe(true);
    if (verifiedEd.ok) {
      expect(verifiedEd.alg).toBe('EdDSA');
      expect(verifiedEd.payload.key_version).toBe(KEY_VERSION);
    }

    // Negative lifetime (expires_at <= issued_at) is rejected even when expires_at > now.
    const futureNow = Date.now();
    const badLifetimeJws = await new CompactSign(
      new TextEncoder().encode(
        JSON.stringify({
          issuer: config.issuer,
          key_version: 'snapshot-bad-lifetime',
          issued_at: futureNow + 30_000,
          expires_at: futureNow + 20_000,
          jwks: { keys: [] },
        })
      )
    )
      .setProtectedHeader({
        alg: 'ML-DSA-87',
        typ: JWKS_SNAPSHOT_TYPE,
        kid: 'snapshot-bad-lifetime',
      })
      .sign(pqPair.privateKey);
    const badLifetime = await verifyJwksSnapshot(badLifetimeJws, pins!, {
      issuer: config.issuer,
      nowMs: futureNow,
    });
    expect(badLifetime.ok).toBe(false);

    // RFC 9964 seed-only ML-DSA-87 AKP JWK (priv=43 chars + pub=3,456 chars = ~3,549 bytes) fits
    // under Cloudflare's 5,120-byte Worker binding limit, and dual ML-DSA-87 pins split across
    // JWKS_SNAPSHOT_PUBLIC_KEY + JWKS_SNAPSHOT_PUBLIC_KEY_NEXT keep each var under 5,120 bytes.
    const pqJwkJson = JSON.stringify(pqPrivateJwk);
    expect(pqJwkJson.length).toBeLessThan(5120);
    const pqPairNext = await generateKeyPair('ML-DSA-87', { extractable: true });
    const pqPrivateJwkNext = await exportJWK(pqPairNext.privateKey);
    const pqPubNext =
      'pub' in pqPrivateJwkNext && typeof pqPrivateJwkNext.pub === 'string'
        ? pqPrivateJwkNext.pub
        : '';
    expect(pqPub.length).toBeLessThan(5120);
    expect(pqPubNext.length).toBeLessThan(5120);
    const dualPqPins = parseJwksSnapshotPins(pqPub, pqPubNext);
    expect(dualPqPins).toHaveLength(2);
    const pqNextVersion = 'snapshot-pq-next-v3';
    const pqNextSigned = await runInDurableObject(keySet(), async (_instance, state) => {
      const bootstrapped = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: pqNextVersion,
        JWKS_SNAPSHOT_PUBLIC_KEY: pqPub,
        JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: pqPubNext,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: JSON.stringify(pqPrivateJwkNext),
      });
      return await bootstrapped.signSnapshot(pqNextVersion, [unusedKid()]);
    });
    expect(pqNextSigned.jws).not.toBeNull();
    const verifiedNext = await verifyJwksSnapshot(pqNextSigned.jws ?? '', dualPqPins!, {
      issuer: config.issuer,
    });
    expect(verifiedNext.ok).toBe(true);

    // Empty comma segments and duplicate pins are rejected by parseJwksSnapshotPins.
    expect(parseJwksSnapshotPins(`${signing.x},`)).toBeNull();
    expect(parseJwksSnapshotPins(`,${signing.x}`)).toBeNull();
    expect(parseJwksSnapshotPins(`${signing.x},,${pqPub}`)).toBeNull();
    expect(parseJwksSnapshotPins(`${signing.x},${signing.x}`)).toBeNull();
    expect(parseJwksSnapshotPins(pqPub, pqPub)).toBeNull();

    // EnvVarsSchema validates JWKS_SNAPSHOT_PUBLIC_KEY and JWKS_SNAPSHOT_PUBLIC_KEY_NEXT together.
    expect(
      EnvVarsSchema.safeParse({
        ...env,
        JWKS_SNAPSHOT_PUBLIC_KEY: pqPub,
        JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: pqPub,
      }).success
    ).toBe(false);
    expect(
      EnvVarsSchema.safeParse({
        ...env,
        JWKS_SNAPSHOT_PUBLIC_KEY: `${signing.x},${pqPub}`,
        JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: pqPubNext,
      }).success
    ).toBe(false);
  });

  it('enforces expiry, clock skew, zero-lifetime, and max-lifetime boundaries exactly', async () => {
    const version = 'snapshot-temporal';
    const pins = parseJwksSnapshotPins(signing.x);
    expect(pins).not.toBeNull();
    const signTemporal = async (issuedAt: number, expiresAt: number): Promise<string> =>
      await new CompactSign(
        new TextEncoder().encode(
          JSON.stringify({
            issuer: config.issuer,
            key_version: version,
            issued_at: issuedAt,
            expires_at: expiresAt,
            jwks: { keys: [] },
          })
        )
      )
        .setProtectedHeader({ alg: 'EdDSA', typ: JWKS_SNAPSHOT_TYPE, kid: version })
        .sign(signing.privateKey);
    const check = async (
      issuedAt: number,
      expiresAt: number,
      expectedOptions: { nowMs: number; clockSkewMs?: number }
    ): Promise<boolean> =>
      (
        await verifyJwksSnapshot(await signTemporal(issuedAt, expiresAt), pins!, {
          issuer: config.issuer,
          ...expectedOptions,
        })
      ).ok;

    const now = 1_800_000_000_000;

    // Expiry: expires_at <= nowMs rejects.
    expect(await check(now - 1_000, now, { nowMs: now })).toBe(false);
    expect(await check(now - 1_000, now + 1, { nowMs: now })).toBe(true);

    // Clock skew: default 60_000 ms included, +1 rejected.
    expect(await check(now + 60_000, now + 61_000, { nowMs: now })).toBe(true);
    expect(await check(now + 60_001, now + 61_001, { nowMs: now })).toBe(false);

    // Explicit clock skew, including 0 and a custom positive value.
    expect(await check(now, now + 1_000, { nowMs: now, clockSkewMs: 0 })).toBe(true);
    expect(await check(now + 1, now + 1_001, { nowMs: now, clockSkewMs: 0 })).toBe(false);
    expect(await check(now + 5_000, now + 6_000, { nowMs: now, clockSkewMs: 5_000 })).toBe(true);
    expect(await check(now + 5_001, now + 6_001, { nowMs: now, clockSkewMs: 5_000 })).toBe(false);

    // Zero lifetime: expires_at === issued_at rejects even while within skew and after now.
    expect(await check(now + 1_000, now + 1_000, { nowMs: now })).toBe(false);
    expect(await check(now + 1_000, now + 1_001, { nowMs: now })).toBe(true);

    // Max lifetime: exact lifetime accepted, +1 rejected.
    expect(await check(now, now + JWKS_SNAPSHOT_LIFETIME_MS, { nowMs: now })).toBe(true);
    expect(await check(now, now + JWKS_SNAPSHOT_LIFETIME_MS + 1, { nowMs: now })).toBe(false);
  });

  it('rejects payloads that are not JSON or violate the strict snapshot schema', async () => {
    const pins = parseJwksSnapshotPins(signing.x);
    expect(pins).not.toBeNull();
    const nowMs = 1_800_000_000_000;
    const expected = { issuer: config.issuer, nowMs, clockSkewMs: 0 };
    const publicJwk: TokenJwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: signing.x,
      kid: 'token-key-v1',
      alg: 'EdDSA',
      use: 'sig',
    };
    const validPayload = {
      issuer: config.issuer,
      key_version: KEY_VERSION,
      issued_at: nowMs,
      expires_at: nowMs + JWKS_SNAPSHOT_LIFETIME_MS,
      jwks: { keys: [publicJwk] },
    };
    const signBytes = async (bytes: Uint8Array): Promise<string> =>
      await new CompactSign(bytes)
        .setProtectedHeader({ alg: 'EdDSA', typ: JWKS_SNAPSHOT_TYPE, kid: KEY_VERSION })
        .sign(signing.privateKey);
    const verify = async (payload: unknown): Promise<boolean> =>
      (
        await verifyJwksSnapshot(
          await signBytes(new TextEncoder().encode(JSON.stringify(payload))),
          pins!,
          expected
        )
      ).ok;

    // Baseline: the same signer and pin accept the strict payload.
    expect(await verify(validPayload)).toBe(true);

    // Non-JSON payload.
    const nonJson = await signBytes(new TextEncoder().encode('{not json'));
    expect((await verifyJwksSnapshot(nonJson, pins!, expected)).ok).toBe(false);

    // Unexpected fields on the top-level payload, the jwks wrapper, and an individual JWK.
    expect(await verify({ ...validPayload, extra: true })).toBe(false);
    expect(await verify({ ...validPayload, jwks: { keys: [publicJwk], extra: true } })).toBe(false);
    expect(await verify({ ...validPayload, jwks: { keys: [{ ...publicJwk, extra: true }] } })).toBe(
      false
    );

    // Private key material is rejected for both OKP (`d`) and AKP (`priv`).
    expect(
      await verify({
        ...validPayload,
        jwks: { keys: [{ ...publicJwk, d: 'private-ed25519-material' }] },
      })
    ).toBe(false);
    const pqPair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const pqPublicJwk = await exportJWK(pqPair.publicKey);
    const pqJwk: TokenJwk = {
      kty: 'AKP',
      alg: 'ML-DSA-87',
      pub: 'pub' in pqPublicJwk && typeof pqPublicJwk.pub === 'string' ? pqPublicJwk.pub : '',
      kid: 'token-pq-v1',
      use: 'sig',
    };
    expect(await verify({ ...validPayload, jwks: { keys: [pqJwk] } })).toBe(true);
    expect(
      await verify({
        ...validPayload,
        jwks: { keys: [{ ...pqJwk, priv: 'private-ml-dsa-material' }] },
      })
    ).toBe(false);
  });

  it('rejects snapshots with an invalid protected header typ or kid', async () => {
    const pins = parseJwksSnapshotPins(signing.x);
    expect(pins).not.toBeNull();
    const nowMs = 1_800_000_000_000;
    const expected = { issuer: config.issuer, nowMs, clockSkewMs: 0 };
    const payload = {
      issuer: config.issuer,
      key_version: KEY_VERSION,
      issued_at: nowMs,
      expires_at: nowMs + JWKS_SNAPSHOT_LIFETIME_MS,
      jwks: { keys: [] },
    };
    const signWithHeader = async (header: Record<string, unknown>): Promise<string> =>
      await new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
        .setProtectedHeader(header as unknown as Parameters<CompactSign['setProtectedHeader']>[0])
        .sign(signing.privateKey);
    const verify = async (header: Record<string, unknown>): Promise<boolean> =>
      (await verifyJwksSnapshot(await signWithHeader(header), pins!, expected)).ok;

    expect(await verify({ alg: 'EdDSA', typ: JWKS_SNAPSHOT_TYPE, kid: KEY_VERSION })).toBe(true);
    for (const typ of [undefined, 'jwt', 'sts-jwks-snapshot+json']) {
      const header: Record<string, unknown> = { alg: 'EdDSA', kid: KEY_VERSION };
      if (typ !== undefined) header.typ = typ;
      expect(await verify(header)).toBe(false);
    }
    for (const kid of [undefined, '', 123]) {
      const header: Record<string, unknown> = { alg: 'EdDSA', typ: JWKS_SNAPSHOT_TYPE };
      if (kid !== undefined) header.kid = kid;
      expect(await verify(header)).toBe(false);
    }
  });

  it('rejects snapshots with a mismatched issuer or key_version-to-kid binding', async () => {
    const pins = parseJwksSnapshotPins(signing.x);
    expect(pins).not.toBeNull();
    const nowMs = 1_800_000_000_000;
    const expected = { issuer: config.issuer, nowMs, clockSkewMs: 0 };
    const basePayload = {
      issuer: config.issuer,
      key_version: KEY_VERSION,
      issued_at: nowMs,
      expires_at: nowMs + JWKS_SNAPSHOT_LIFETIME_MS,
      jwks: { keys: [] },
    };
    const verify = async (payload: unknown): Promise<boolean> =>
      (
        await verifyJwksSnapshot(
          await new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
            .setProtectedHeader({ alg: 'EdDSA', typ: JWKS_SNAPSHOT_TYPE, kid: KEY_VERSION })
            .sign(signing.privateKey),
          pins!,
          expected
        )
      ).ok;

    expect(await verify(basePayload)).toBe(true);
    expect(await verify({ ...basePayload, issuer: 'https://other.example' })).toBe(false);
    expect(await verify({ ...basePayload, key_version: 'snapshot-other' })).toBe(false);
  });

  it('rejects snapshots with empty, unpinned, mismatched, or unsupported algorithm pins', async () => {
    const nowMs = 1_800_000_000_000;
    const expected = { issuer: config.issuer, nowMs, clockSkewMs: 0 };
    const signSnapshot = async (signingKey: CryptoKey, keyVersion: string): Promise<string> => {
      const jws = await signJwksSnapshot({
        issuer: config.issuer,
        keyVersion,
        issuedAt: nowMs,
        keys: [],
        signingKey,
      });
      expect(jws).not.toBeNull();
      return jws ?? '';
    };
    const edJws = await signSnapshot(signing.privateKey, KEY_VERSION);
    const pqPair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const pqJwk = await exportJWK(pqPair.privateKey);
    const pqPub = 'pub' in pqJwk && typeof pqJwk.pub === 'string' ? pqJwk.pub : '';
    const pqJws = await signSnapshot(pqPair.privateKey, 'snapshot-pq');

    const otherEdPair = await generateKeyPair('EdDSA', { extractable: true });
    const otherEdX = (await exportJWK(otherEdPair.publicKey)).x ?? '';
    const secondEdPair = await generateKeyPair('EdDSA', { extractable: true });
    const secondEdX = (await exportJWK(secondEdPair.publicKey)).x ?? '';
    const otherPqPair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const otherPqJwk = await exportJWK(otherPqPair.privateKey);
    const otherPqPub =
      'pub' in otherPqJwk && typeof otherPqJwk.pub === 'string' ? otherPqJwk.pub : '';
    const nextPqPair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const nextPqJwk = await exportJWK(nextPqPair.privateKey);
    const nextPqPub = 'pub' in nextPqJwk && typeof nextPqJwk.pub === 'string' ? nextPqJwk.pub : '';

    const edPin = parseJwksSnapshotPins(signing.x);
    const edUnpinned = parseJwksSnapshotPins(otherEdX);
    const edDualUnpinned = parseJwksSnapshotPins(otherEdX, secondEdX);
    const pqPin = parseJwksSnapshotPins(pqPub);
    const pqUnpinned = parseJwksSnapshotPins(otherPqPub);
    const pqDualUnpinned = parseJwksSnapshotPins(otherPqPub, nextPqPub);
    const edDualMatches = parseJwksSnapshotPins(signing.x, otherEdX);
    for (const pins of [
      edPin,
      edUnpinned,
      edDualUnpinned,
      pqPin,
      pqUnpinned,
      pqDualUnpinned,
      edDualMatches,
    ]) {
      expect(pins).not.toBeNull();
    }

    // Baseline: matching pins accept both algorithms.
    expect((await verifyJwksSnapshot(edJws, edPin!, expected)).ok).toBe(true);
    expect((await verifyJwksSnapshot(edJws, edDualMatches!, expected)).ok).toBe(true);
    expect((await verifyJwksSnapshot(pqJws, pqPin!, expected)).ok).toBe(true);

    // Empty pin sets never verify a valid snapshot.
    for (const jws of [edJws, pqJws]) {
      expect((await verifyJwksSnapshot(jws, [], expected)).ok).toBe(false);
    }

    // Keys absent from single-pin and dual-pin sets are rejected for both algorithms.
    expect((await verifyJwksSnapshot(edJws, edUnpinned!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(edJws, edDualUnpinned!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(pqJws, pqUnpinned!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(pqJws, pqDualUnpinned!, expected)).ok).toBe(false);

    // A snapshot algorithm with no matching pin is rejected in either direction.
    expect((await verifyJwksSnapshot(edJws, pqPin!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(edJws, pqDualUnpinned!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(pqJws, edPin!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(pqJws, edDualUnpinned!, expected)).ok).toBe(false);

    // Unsupported JWS algorithms are rejected even with a valid pin for another algorithm.
    const esPair = await generateKeyPair('ES256', { extractable: true });
    const esJws = await new CompactSign(
      new TextEncoder().encode(
        JSON.stringify({
          issuer: config.issuer,
          key_version: KEY_VERSION,
          issued_at: nowMs,
          expires_at: nowMs + JWKS_SNAPSHOT_LIFETIME_MS,
          jwks: { keys: [] },
        })
      )
    )
      .setProtectedHeader({ alg: 'ES256', typ: JWKS_SNAPSHOT_TYPE, kid: KEY_VERSION })
      .sign(esPair.privateKey);
    expect((await verifyJwksSnapshot(esJws, edPin!, expected)).ok).toBe(false);
    expect((await verifyJwksSnapshot(esJws, edDualMatches!, expected)).ok).toBe(false);
  });

  it('rejects snapshots with tampered payloads, signatures, headers, or malformed JWS', async () => {
    const nowMs = 1_800_000_000_000;
    const expected = { issuer: config.issuer, nowMs, clockSkewMs: 0 };
    const edJws = await signJwksSnapshot({
      issuer: config.issuer,
      keyVersion: KEY_VERSION,
      issuedAt: nowMs,
      keys: [],
      signingKey: signing.privateKey,
    });
    const pqPair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const pqJwk = await exportJWK(pqPair.privateKey);
    const pqPub = 'pub' in pqJwk && typeof pqJwk.pub === 'string' ? pqJwk.pub : '';
    const pqJws = await signJwksSnapshot({
      issuer: config.issuer,
      keyVersion: 'snapshot-pq',
      issuedAt: nowMs,
      keys: [],
      signingKey: pqPair.privateKey,
    });
    expect(edJws).not.toBeNull();
    expect(pqJws).not.toBeNull();
    const edPin = parseJwksSnapshotPins(signing.x);
    const pqPin = parseJwksSnapshotPins(pqPub);
    expect(edPin).not.toBeNull();
    expect(pqPin).not.toBeNull();

    // Baseline: untampered snapshots verify.
    expect((await verifyJwksSnapshot(edJws!, edPin!, expected)).ok).toBe(true);
    expect((await verifyJwksSnapshot(pqJws!, pqPin!, expected)).ok).toBe(true);

    for (const [jws, alg, kid, pins] of [
      [edJws!, 'EdDSA', KEY_VERSION, edPin!],
      [pqJws!, 'ML-DSA-87', 'snapshot-pq', pqPin!],
    ] as const) {
      const [header, payload, signature] = jws.split('.');
      const tamperedPayload = bytesToBase64url(
        new TextEncoder().encode(
          JSON.stringify({
            issuer: config.issuer,
            key_version: kid,
            issued_at: nowMs - 1_000,
            expires_at: nowMs - 1_000 + JWKS_SNAPSHOT_LIFETIME_MS,
            jwks: { keys: [] },
          })
        )
      );
      const tamperedSignature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
      const tamperedHeader = bytesToBase64url(
        new TextEncoder().encode(
          JSON.stringify({ alg, typ: JWKS_SNAPSHOT_TYPE, kid, extra: 'tampered' })
        )
      );
      const tampered = [
        `${header}.${tamperedPayload}.${signature}`,
        `${header}.${payload}.${tamperedSignature}`,
        `${tamperedHeader}.${payload}.${signature}`,
      ];
      for (const candidate of tampered) {
        expect((await verifyJwksSnapshot(candidate, pins, expected)).ok).toBe(false);
      }

      const malformed = [
        '',
        'not-a-jws',
        `${jws}.extra`,
        `${header}.${payload}`,
        `${header}..${signature}`,
      ];
      for (const candidate of malformed) {
        expect((await verifyJwksSnapshot(candidate, pins, expected)).ok).toBe(false);
      }
    }
  });
});

describe('snapshot signing key bootstrap rejection', () => {
  async function rejectedBootstrap(
    version: string,
    overrides: Partial<Env>
  ): Promise<{ jws: string | null; persisted: string | undefined }> {
    return await runInDurableObject(keySet(), async (_instance, state) => {
      const bootstrapped = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: version,
        ...overrides,
      });
      const { jws } = await bootstrapped.signSnapshot(version, [unusedKid()]);
      return {
        jws,
        persisted: await state.storage.get<string>(`${SNAPSHOT_KEY_PREFIX}${version}`),
      };
    });
  }

  async function mlDsaMaterial(): Promise<{ privateJwkJson: string; pub: string }> {
    const pair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const privateJwk = await exportJWK(pair.privateKey);
    const pub = 'pub' in privateJwk && typeof privateJwk.pub === 'string' ? privateJwk.pub : '';
    return { privateJwkJson: JSON.stringify(privateJwk), pub };
  }

  it('rejects and does not persist bootstrap keys without a configured public-key pin', async () => {
    const pq = await mlDsaMaterial();
    const cases = [
      { version: 'snapshot-unpinned-ed', material: signing.pkcs8 },
      { version: 'snapshot-unpinned-pq', material: pq.privateJwkJson },
    ];
    for (const { version, material } of cases) {
      const outcome = await runInDurableObject(keySet(), async (_instance, state) => {
        const bootstrapped = new TokenKeySetDO(state, {
          ...env,
          JWKS_SNAPSHOT_KEY_VERSION: version,
          JWKS_SNAPSHOT_PUBLIC_KEY: undefined,
          JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: material,
        });
        const first = await bootstrapped.signSnapshot(version, [unusedKid()]);
        const second = await bootstrapped.signSnapshot(version, [unusedKid()]);
        return {
          first,
          second,
          persisted: await state.storage.get<string>(`${SNAPSHOT_KEY_PREFIX}${version}`),
        };
      });
      expect(outcome.first).toEqual({ jws: null });
      expect(outcome.second).toEqual({ jws: null });
      expect(outcome.persisted).toBeUndefined();
    }
  });

  it('rejects and does not persist bootstrap keys that match no configured pin', async () => {
    const otherEd = await generateKeyPair('EdDSA', { extractable: true });
    const otherEdX = (await exportJWK(otherEd.publicKey)).x ?? '';
    const secondEd = await generateKeyPair('EdDSA', { extractable: true });
    const secondEdX = (await exportJWK(secondEd.publicKey)).x ?? '';
    const pqBootstrap = await mlDsaMaterial();
    const pqOther = await mlDsaMaterial();
    const pqNext = await mlDsaMaterial();
    const cases: Array<{ version: string; overrides: Partial<Env> }> = [
      {
        version: 'snapshot-mismatch-ed',
        overrides: {
          JWKS_SNAPSHOT_PUBLIC_KEY: otherEdX,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
        },
      },
      {
        version: 'snapshot-mismatch-ed-dual',
        overrides: {
          JWKS_SNAPSHOT_PUBLIC_KEY: otherEdX,
          JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: secondEdX,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
        },
      },
      {
        version: 'snapshot-mismatch-pq',
        overrides: {
          JWKS_SNAPSHOT_PUBLIC_KEY: pqOther.pub,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: pqBootstrap.privateJwkJson,
        },
      },
      {
        version: 'snapshot-mismatch-pq-dual',
        overrides: {
          JWKS_SNAPSHOT_PUBLIC_KEY: pqOther.pub,
          JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: pqNext.pub,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: pqBootstrap.privateJwkJson,
        },
      },
    ];
    for (const { version, overrides } of cases) {
      const { jws, persisted } = await rejectedBootstrap(version, overrides);
      expect(jws).toBeNull();
      expect(persisted).toBeUndefined();
    }
  });

  it('rejects and does not persist bootstrap keys whose algorithm has no matching pin', async () => {
    const pq = await mlDsaMaterial();
    const cases: Array<{ version: string; overrides: Partial<Env> }> = [
      {
        version: 'snapshot-alg-ed-with-pq-pin',
        overrides: {
          JWKS_SNAPSHOT_PUBLIC_KEY: pq.pub,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
        },
      },
      {
        version: 'snapshot-alg-pq-with-ed-pin',
        overrides: {
          JWKS_SNAPSHOT_PUBLIC_KEY: signing.x,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: pq.privateJwkJson,
        },
      },
    ];
    for (const { version, overrides } of cases) {
      const { jws, persisted } = await rejectedBootstrap(version, overrides);
      expect(jws).toBeNull();
      expect(persisted).toBeUndefined();
    }
  });

  it('rejects an unstored version other than the configured bootstrap version without persisting either', async () => {
    const bootstrapVersion = 'snapshot-bootstrap-function';
    const requestedVersion = 'snapshot-requested-other';
    const outcome = await runInDurableObject(keySet(), async (_instance, state) => {
      const instance = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: bootstrapVersion,
        JWKS_SNAPSHOT_PUBLIC_KEY: signing.x,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
      });
      const requested = await instance.signSnapshot(requestedVersion, [unusedKid()]);
      const persistedRequested = await state.storage.get<string>(
        `${SNAPSHOT_KEY_PREFIX}${requestedVersion}`
      );
      const persistedBootstrap = await state.storage.get<string>(
        `${SNAPSHOT_KEY_PREFIX}${bootstrapVersion}`
      );
      const bootstrap = await instance.signSnapshot(bootstrapVersion, [unusedKid()]);
      return {
        requested,
        persistedRequested,
        persistedBootstrap,
        bootstrap,
        persistedAfterBootstrap: await state.storage.get<string>(
          `${SNAPSHOT_KEY_PREFIX}${bootstrapVersion}`
        ),
      };
    });
    expect(outcome.requested).toEqual({ jws: null });
    expect(outcome.persistedRequested).toBeUndefined();
    expect(outcome.persistedBootstrap).toBeUndefined();
    expect(outcome.bootstrap.jws).not.toBeNull();
    expect(outcome.persistedAfterBootstrap).toBe(signing.pkcs8);
  });

  it('does not poison state after rejecting a bootstrap key and accepts a later matching pin', async () => {
    const version = 'snapshot-recover-v1';
    const otherEd = await generateKeyPair('EdDSA', { extractable: true });
    const otherEdX = (await exportJWK(otherEd.publicKey)).x ?? '';
    const outcome = await runInDurableObject(keySet(), async (_instance, state) => {
      const rejected = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: version,
        JWKS_SNAPSHOT_PUBLIC_KEY: otherEdX,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
      });
      const first = await rejected.signSnapshot(version, [unusedKid()]);
      const second = await rejected.signSnapshot(version, [unusedKid()]);
      const persistedAfterReject = await state.storage.get<string>(
        `${SNAPSHOT_KEY_PREFIX}${version}`
      );
      const accepted = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: version,
        JWKS_SNAPSHOT_PUBLIC_KEY: signing.x,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: signing.pkcs8,
      });
      const retried = await accepted.signSnapshot(version, [unusedKid()]);
      const persistedAfterAccept = await state.storage.get<string>(
        `${SNAPSHOT_KEY_PREFIX}${version}`
      );
      return { first, second, persistedAfterReject, retried, persistedAfterAccept };
    });
    expect(outcome.first).toEqual({ jws: null });
    expect(outcome.second).toEqual({ jws: null });
    expect(outcome.persistedAfterReject).toBeUndefined();
    expect(outcome.retried.jws).not.toBeNull();
    expect(outcome.persistedAfterAccept).toBe(signing.pkcs8);
    const { payload } = await payloadOf(outcome.retried.jws ?? '');
    expect(payload.key_version).toBe(version);
  });

  it('bootstraps an Ed25519 OKP JSON JWK with or without alg, persists it, and signs after a cold start', async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    const publicJwk = await exportJWK(pair.publicKey);
    const privateJwk = await exportJWK(pair.privateKey);
    expect(privateJwk).toMatchObject({ kty: 'OKP', crv: 'Ed25519' });
    expect(typeof privateJwk.x).toBe('string');
    expect(typeof privateJwk.d).toBe('string');
    const pin = publicJwk.x ?? '';
    const pins = parseJwksSnapshotPins(pin);
    expect(pins).toHaveLength(1);
    if (pins === null) return;
    const baseJwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: privateJwk.x,
      d: privateJwk.d,
    };

    for (const [index, alg] of [undefined, 'EdDSA'].entries()) {
      const version = `snapshot-okp-jwk-${index}`;
      const material = JSON.stringify(alg === undefined ? baseJwk : { ...baseJwk, alg });
      const bootstrapped = await runInDurableObject(keySet(), async (_instance, state) => {
        const instance = new TokenKeySetDO(state, {
          ...env,
          JWKS_SNAPSHOT_KEY_VERSION: version,
          JWKS_SNAPSHOT_PUBLIC_KEY: pin,
          JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: material,
        });
        const { jws } = await instance.signSnapshot(version, [unusedKid()]);
        return {
          jws,
          persisted: await state.storage.get<string>(`${SNAPSHOT_KEY_PREFIX}${version}`),
        };
      });
      expect(bootstrapped.jws).not.toBeNull();
      expect(bootstrapped.persisted).toBe(material);
      const verified = await verifyJwksSnapshot(bootstrapped.jws ?? '', pins, {
        issuer: config.issuer,
      });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.alg).toBe('EdDSA');
        expect(verified.payload.key_version).toBe(version);
      }

      const cold = await runInDurableObject(keySet(), (_instance, state) =>
        new TokenKeySetDO(state, {
          ...env,
          JWKS_SNAPSHOT_KEY_VERSION: version,
          JWKS_SNAPSHOT_PUBLIC_KEY: undefined,
          JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined,
          JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: undefined,
        }).signSnapshot(version, [unusedKid()])
      );
      expect(cold.jws).not.toBeNull();
      const coldVerified = await verifyJwksSnapshot(cold.jws ?? '', pins, {
        issuer: config.issuer,
      });
      expect(coldVerified.ok).toBe(true);
      if (coldVerified.ok) {
        expect(coldVerified.alg).toBe('EdDSA');
        expect(coldVerified.payload.key_version).toBe(version);
      }
    }
  });

  it('rejects malformed or unsupported JSON JWKs without persisting them', async () => {
    const ed = await generateKeyPair('EdDSA', { extractable: true });
    const edPublicJwk = await exportJWK(ed.publicKey);
    const edPrivateJwk = await exportJWK(ed.privateKey);
    const ecPrivateJwk = await exportJWK(
      (await generateKeyPair('ES256', { extractable: true })).privateKey
    );
    const pq = await mlDsaMaterial();
    const pqPrivateJwk = JSON.parse(pq.privateJwkJson) as {
      kty: string;
      alg: string;
      pub: string;
      priv: string;
    };
    const edBase = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: edPrivateJwk.x,
      d: edPrivateJwk.d,
    };
    const cases: Array<{ name: string; material: string; pin: string }> = [
      { name: 'malformed-json', material: '{"kty":"OKP","crv":"Ed25519"', pin: signing.x },
      {
        name: 'public-only-okp',
        material: JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: edPublicJwk.x }),
        pin: edPublicJwk.x ?? '',
      },
      {
        name: 'public-only-akp',
        material: JSON.stringify({ kty: 'AKP', alg: 'ML-DSA-87', pub: pq.pub }),
        pin: pq.pub,
      },
      { name: 'ec-p256', material: JSON.stringify(ecPrivateJwk), pin: signing.x },
      { name: 'okp-ed448', material: JSON.stringify({ ...edBase, crv: 'Ed448' }), pin: signing.x },
      {
        name: 'okp-ml-dsa-87-alg',
        material: JSON.stringify({ ...edBase, alg: 'ML-DSA-87' }),
        pin: signing.x,
      },
      {
        name: 'akp-ml-dsa-65-alg',
        material: JSON.stringify({ ...pqPrivateJwk, alg: 'ML-DSA-65' }),
        pin: pq.pub,
      },
      {
        name: 'okp-invalid-bytes',
        material: JSON.stringify({ ...edBase, d: 'AAAA' }),
        pin: signing.x,
      },
      {
        name: 'akp-invalid-bytes',
        material: JSON.stringify({ kty: 'AKP', alg: 'ML-DSA-87', pub: 'AAAA', priv: 'AAAA' }),
        pin: pq.pub,
      },
    ];
    for (const [index, { name, material, pin }] of cases.entries()) {
      const version = `snapshot-invalid-jwk-${index}-${name}`;
      const { jws, persisted } = await rejectedBootstrap(version, {
        JWKS_SNAPSHOT_PUBLIC_KEY: pin,
        JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: material,
      });
      expect(jws).toBeNull();
      expect(persisted).toBeUndefined();
    }
  });

  it('accepts a valid Ed25519 OKP JSON JWK for the same version after rejecting invalid ones', async () => {
    const version = 'snapshot-okp-jwk-recover-v1';
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    const publicJwk = await exportJWK(pair.publicKey);
    const privateJwk = await exportJWK(pair.privateKey);
    const pin = publicJwk.x ?? '';
    const pins = parseJwksSnapshotPins(pin);
    expect(pins).toHaveLength(1);
    if (pins === null) return;
    const validMaterial = JSON.stringify({
      kty: 'OKP',
      crv: 'Ed25519',
      x: privateJwk.x,
      d: privateJwk.d,
    });

    const outcome = await runInDurableObject(keySet(), async (_instance, state) => {
      const malformed = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: version,
        JWKS_SNAPSHOT_PUBLIC_KEY: pin,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: '{"kty":"OKP"',
      });
      const malformedResult = await malformed.signSnapshot(version, [unusedKid()]);
      const unsupported = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: version,
        JWKS_SNAPSHOT_PUBLIC_KEY: pin,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: JSON.stringify({
          kty: 'OKP',
          crv: 'Ed25519',
          alg: 'ML-DSA-87',
          x: privateJwk.x,
          d: privateJwk.d,
        }),
      });
      const unsupportedResult = await unsupported.signSnapshot(version, [unusedKid()]);
      const persistedAfterReject = await state.storage.get<string>(
        `${SNAPSHOT_KEY_PREFIX}${version}`
      );
      const accepted = new TokenKeySetDO(state, {
        ...env,
        JWKS_SNAPSHOT_KEY_VERSION: version,
        JWKS_SNAPSHOT_PUBLIC_KEY: pin,
        JWKS_SNAPSHOT_SIGNING_KEY_PKCS8: validMaterial,
      });
      const acceptedResult = await accepted.signSnapshot(version, [unusedKid()]);
      const persistedAfterAccept = await state.storage.get<string>(
        `${SNAPSHOT_KEY_PREFIX}${version}`
      );
      return {
        malformedResult,
        unsupportedResult,
        persistedAfterReject,
        acceptedResult,
        persistedAfterAccept,
      };
    });
    expect(outcome.malformedResult).toEqual({ jws: null });
    expect(outcome.unsupportedResult).toEqual({ jws: null });
    expect(outcome.persistedAfterReject).toBeUndefined();
    expect(outcome.acceptedResult.jws).not.toBeNull();
    expect(outcome.persistedAfterAccept).toBe(validMaterial);
    const verified = await verifyJwksSnapshot(outcome.acceptedResult.jws ?? '', pins, {
      issuer: config.issuer,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.alg).toBe('EdDSA');
      expect(verified.payload.key_version).toBe(version);
    }
  });
});

describe('JWKS snapshot public key env validation', () => {
  async function ed25519Pin(): Promise<string> {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    return (await exportJWK(pair.publicKey)).x ?? '';
  }

  async function mlDsa87Pin(): Promise<string> {
    const pair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const jwk = await exportJWK(pair.privateKey);
    return 'pub' in jwk && typeof jwk.pub === 'string' ? jwk.pub : '';
  }

  function messagesAtPath(error: { issues: readonly unknown[] }, expectedPath: string): string[] {
    const messages: string[] = [];
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const record = value as Record<string, unknown>;
      if (typeof record.message === 'string') messages.push(record.message);
      visit(record.errors);
    };
    for (const raw of error.issues) {
      const issue = raw as { path?: readonly (string | number)[] };
      const path = Array.isArray(issue.path) ? issue.path.join('.') : '';
      if (path === expectedPath) visit(raw);
    }
    return messages;
  }

  it('rejects an orphan next pin when no primary pin is configured', async () => {
    const pins = [await ed25519Pin(), await mlDsa87Pin()];
    for (const pin of pins) {
      const input = {
        ...env,
        JWKS_SNAPSHOT_PUBLIC_KEY: undefined,
        JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: pin,
      };
      const parsed = EnvVarsSchema.safeParse(input);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ['JWKS_SNAPSHOT_PUBLIC_KEY_NEXT'],
              message: 'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT requires JWKS_SNAPSHOT_PUBLIC_KEY',
            }),
          ])
        );
      }
      expect(() => readConfig(input)).toThrow(/requires JWKS_SNAPSHOT_PUBLIC_KEY/);
    }
  });

  it('accepts an empty next pin and normalizes it to undefined', async () => {
    const primaryEd = await ed25519Pin();
    const nextEd = await ed25519Pin();
    const pqPin = await mlDsa87Pin();
    const cases: Array<{
      JWKS_SNAPSHOT_PUBLIC_KEY: string | undefined;
      JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: string;
    }> = [
      { JWKS_SNAPSHOT_PUBLIC_KEY: undefined, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: '' },
      { JWKS_SNAPSHOT_PUBLIC_KEY: primaryEd, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: '' },
      { JWKS_SNAPSHOT_PUBLIC_KEY: `${primaryEd},${pqPin}`, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: '' },
    ];
    for (const overrides of cases) {
      const input = { ...env, ...overrides };
      const parsed = EnvVarsSchema.safeParse(input);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT).toBe('');
      }
      const config = readConfig(input);
      expect(config.jwksSnapshotPublicKeyNext).toBeUndefined();
      expect(config.jwksSnapshotPublicKey).toBe(overrides.JWKS_SNAPSHOT_PUBLIC_KEY);
    }

    const validInput = {
      ...env,
      JWKS_SNAPSHOT_PUBLIC_KEY: primaryEd,
      JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: nextEd,
    };
    expect(EnvVarsSchema.safeParse(validInput).success).toBe(true);
    const validConfig = readConfig(validInput);
    expect(validConfig.jwksSnapshotPublicKey).toBe(primaryEd);
    expect(validConfig.jwksSnapshotPublicKeyNext).toBe(nextEd);
  });

  it('invalidates cached config when only the next pin changes', async () => {
    const primaryEd = await ed25519Pin();
    const nextEd = await ed25519Pin();
    const secondEd = await ed25519Pin();
    const base = {
      ...env,
      JWKS_SNAPSHOT_PUBLIC_KEY: primaryEd,
      JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined,
    };

    const initial = readConfig(base);
    expect(initial.jwksSnapshotPublicKeyNext).toBeUndefined();
    expect(readConfig({ ...base })).toBe(initial);

    const withPin = readConfig({ ...base, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: nextEd });
    expect(withPin).not.toBe(initial);
    expect(withPin.jwksSnapshotPublicKey).toBe(primaryEd);
    expect(withPin.jwksSnapshotPublicKeyNext).toBe(nextEd);
    expect(readConfig({ ...base, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: nextEd })).toBe(withPin);

    const withSecondPin = readConfig({ ...base, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: secondEd });
    expect(withSecondPin).not.toBe(withPin);
    expect(withSecondPin.jwksSnapshotPublicKeyNext).toBe(secondEd);

    const normalizedEmpty = readConfig({ ...base, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: '' });
    expect(normalizedEmpty).not.toBe(withSecondPin);
    expect(normalizedEmpty.jwksSnapshotPublicKey).toBe(primaryEd);
    expect(normalizedEmpty.jwksSnapshotPublicKeyNext).toBeUndefined();

    const pinAgain = readConfig({ ...base, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: nextEd });
    expect(pinAgain).not.toBe(normalizedEmpty);
    expect(pinAgain.jwksSnapshotPublicKeyNext).toBe(nextEd);

    const backToUndefined = readConfig({ ...base, JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined });
    expect(backToUndefined).not.toBe(pinAgain);
    expect(backToUndefined.jwksSnapshotPublicKeyNext).toBeUndefined();
  });

  it('invalidates cached config when only the next pin becomes invalid', async () => {
    const primaryEd = await ed25519Pin();
    const nextEd = await ed25519Pin();
    const valid = readConfig({
      ...env,
      JWKS_SNAPSHOT_PUBLIC_KEY: primaryEd,
      JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: nextEd,
    });
    expect(valid.jwksSnapshotPublicKeyNext).toBe(nextEd);

    expect(() =>
      readConfig({
        ...env,
        JWKS_SNAPSHOT_PUBLIC_KEY: primaryEd,
        JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: 'not-a-valid-pin',
      })
    ).toThrow();
  });

  it('rejects whitespace-only next pins and empty primary pins', async () => {
    const primaryEd = await ed25519Pin();
    const whitespaceNext = EnvVarsSchema.safeParse({
      ...env,
      JWKS_SNAPSHOT_PUBLIC_KEY: primaryEd,
      JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: '   ',
    });
    expect(whitespaceNext.success).toBe(false);
    if (!whitespaceNext.success) {
      expect(
        whitespaceNext.error.issues.some(
          issue => issue.path.join('.') === 'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT'
        )
      ).toBe(true);
    }

    const emptyPrimary = EnvVarsSchema.safeParse({
      ...env,
      JWKS_SNAPSHOT_PUBLIC_KEY: '',
      JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: undefined,
    });
    expect(emptyPrimary.success).toBe(false);
    if (!emptyPrimary.success) {
      expect(
        emptyPrimary.error.issues.some(issue => issue.path.join('.') === 'JWKS_SNAPSHOT_PUBLIC_KEY')
      ).toBe(true);
    }
  });

  it('rejects comma-separated multi-pin values in the next pin field', async () => {
    const primaryEd = await ed25519Pin();
    const secondEd = await ed25519Pin();
    const pqPin = await mlDsa87Pin();
    const multiPins = [`${primaryEd},${secondEd}`, `${primaryEd},${pqPin}`];

    for (const value of multiPins) {
      const field = EnvVarsSchema.shape.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT.safeParse(value);
      expect(field.success).toBe(false);
      if (!field.success) {
        expect(messagesAtPath(field.error, '')).toContain(
          'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT must hold a single Ed25519 or ML-DSA-87 pin'
        );
      }

      for (const primary of [primaryEd, undefined]) {
        const full = EnvVarsSchema.safeParse({
          ...env,
          JWKS_SNAPSHOT_PUBLIC_KEY: primary,
          JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: value,
        });
        expect(full.success).toBe(false);
        if (!full.success) {
          expect(messagesAtPath(full.error, 'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT')).toContain(
            'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT must hold a single Ed25519 or ML-DSA-87 pin'
          );
        }
      }
    }
  });
});
