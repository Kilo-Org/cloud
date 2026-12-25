import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { JWKS_PATH } from '@kilocode/sts-contracts';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOKEN_JWKS_CACHE_MS,
  TOKEN_KEY_PUBLISH_AHEAD_MS,
  TOKEN_KEY_SET_REFRESH_AHEAD_MS,
  TOKEN_KEY_SET_RETRY_MS,
  TOKEN_SIGNER_SHARDS,
} from '../../src/constants';
import { getTokenKeySetStub, getTokenSignerStub } from '../../src/dos/stubs';
import {
  DOCUMENT_PREFIX,
  TokenKeySetDO,
  documentName,
  type TokenKeySetRead,
} from '../../src/dos/TokenKeySetDO';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import type { Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import type { KeyRing, TokenJwk } from '../../src/tokens/key-ring';
import { stubOfflineNetwork } from './manager';
import { resetTokenKeySetObject, resetTokenSignerObject } from './reset';
import { config, env } from './test-env';

const DAY_MS = 24 * 60 * 60 * 1000;
const PUBLIC_FIELDS = ['alg', 'kid', 'kty', 'pub', 'use'];
const OKP_PUBLIC_FIELDS = ['alg', 'crv', 'kid', 'kty', 'use', 'x'];

const keySet = () => getTokenKeySetStub(env, config);
const shard = (index: number) => getTokenSignerStub(env, config, index);
const shardIndexes = Array.from({ length: TOKEN_SIGNER_SHARDS }, (_, index) => index);

type StoredDocument = {
  keys: TokenJwk[];
  revokedKids: string;
  builtAt: number;
  stale: boolean;
  read: boolean;
};

beforeEach(async () => {
  stubOfflineNetwork();
  for (const index of shardIndexes) await resetTokenSignerObject(shard(index));
  await resetTokenKeySetObject(keySet());
});

afterEach(async () => {
  vi.restoreAllMocks();
  // No key-set alarm may fire after the file's storage is gone (see setup.ts).
  await runInDurableObject(keySet(), (_instance, state) => state.storage.deleteAlarm());
});

/** A well-formed kid no ring holds: each test's list differs, so no isolate copy answers it. */
function unusedKid(): string {
  return bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The key set as STS served it before the key-set object: every shard's keys, in shard order. */
async function perShardKeys(revoked: readonly string[]): Promise<TokenJwk[]> {
  const keys: TokenJwk[] = [];
  for (const index of shardIndexes) {
    const jwks = await shard(index).getJwks();
    keys.push(...jwks.keys.map(key => ({ ...key })));
  }
  return keys.filter(key => !revoked.includes(key.kid));
}

async function served(revoked: readonly string[], overrides: Partial<Env> = {}) {
  const response = await handleRequest(
    new Request(`${config.issuer}${JWKS_PATH}`),
    { ...env, TOKEN_SIGNING_KIDS_REVOKED: revoked.join(','), ...overrides },
    createExecutionContext()
  );
  const body = await response.json<{ keys?: TokenJwk[] }>();
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    keys: body.keys ?? [],
  };
}

async function read(revoked: readonly string[] = []): Promise<TokenJwk[]> {
  const result: TokenKeySetRead = await keySet().read([...revoked]);
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result.keys.map(key => ({ ...key }));
}

const kids = (keys: readonly TokenJwk[]) => keys.map(key => key.kid);

async function storedDocument(revoked: readonly string[] = []) {
  const name = await documentName(revoked.join(','));
  return runInDurableObject(keySet(), (_instance, state) =>
    state.storage.get<StoredDocument>(name)
  );
}

function storedLists(): Promise<string[]> {
  return runInDurableObject(keySet(), async (_instance, state) =>
    [...(await state.storage.list<StoredDocument>({ prefix: DOCUMENT_PREFIX })).values()].map(
      document => document.revokedKids
    )
  );
}

function storedAlarm(): Promise<number | null> {
  return runInDurableObject(keySet(), (_instance, state) => state.storage.getAlarm());
}

/**
 * Rewrites one shard's stored ring, restarts the shard, and has it apply what is due, as its alarm
 * would; the shard then tells the key-set object before it answers. Returns the shard's keys.
 */
async function changeRing(index: number, rewrite: (ring: KeyRing) => KeyRing): Promise<string[]> {
  await runInDurableObject(shard(index), async (instance, state) => {
    await instance.getJwks();
    const ring = await state.storage.get<KeyRing>('token-key-ring');
    if (ring === undefined) throw new Error('expected a stored ring');
    await state.storage.put('token-key-ring', rewrite(ring));
  });
  await runInDurableObject(shard(index), (_instance, state) => state.abort('restart')).catch(
    () => undefined
  );
  return kids((await shard(index).getJwks()).keys);
}

/** The current key of the ring is `ageMs` old, as is everything else in it. */
function aged(ring: KeyRing, ageMs: number): KeyRing {
  return {
    keys: ring.keys.map(key => ({
      ...key,
      createdAt: key.createdAt - ageMs,
      activatesAt: key.activatesAt - ageMs,
    })),
  };
}

type ShardKey = Record<string, unknown>;

function validAkpKey(kid = unusedKid()): ShardKey {
  return {
    kty: 'AKP',
    alg: 'ML-DSA-87',
    pub: 'A'.repeat(3456),
    kid,
    use: 'sig',
  };
}

function validOkpKey(kid = unusedKid()): ShardKey {
  return {
    kty: 'OKP',
    crv: 'Ed25519',
    x: 'B'.repeat(43),
    kid,
    alg: 'EdDSA',
    use: 'sig',
  };
}

function shardAnswer(provider: (index: number) => readonly ShardKey[]) {
  return async function (this: TokenSignerDO): Promise<{ keys: TokenJwk[] }> {
    const { ctx } = this as unknown as { ctx: DurableObjectState };
    const index = shardIndexes.find(candidate => ctx.id.equals(shard(candidate).id));
    if (index === undefined) throw new Error('unexpected token signer');
    return { keys: [...provider(index)] as unknown as TokenJwk[] };
  };
}

function mockShardKeys(provider: (index: number) => readonly ShardKey[]) {
  return vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(shardAnswer(provider));
}

const malformedShardKeys: ReadonlyArray<readonly [string, ShardKey]> = [
  [
    'AKP pub with the wrong length',
    { ...validAkpKey('bad-akp-pub-length'), pub: 'A'.repeat(3455) },
  ],
  [
    'AKP pub with non-base64url characters',
    { ...validAkpKey('bad-akp-pub-chars'), pub: `${'A'.repeat(3455)}!` },
  ],
  ['AKP with a mismatched alg', { ...validAkpKey('bad-akp-alg'), alg: 'EdDSA' }],
  ['AKP with an invalid use', { ...validAkpKey('bad-akp-use'), use: 'enc' }],
  ['AKP with an empty kid', { ...validAkpKey(''), kid: '' }],
  ['OKP with an invalid curve', { ...validOkpKey('bad-okp-curve'), crv: 'X25519' }],
  ['OKP with an empty x', { ...validOkpKey('bad-okp-x'), x: '' }],
  [
    'unknown kty',
    {
      kty: 'RSA',
      alg: 'RS256',
      n: 'A',
      e: 'AQAB',
      kid: 'bad-unknown-kty',
      use: 'sig',
    },
  ],
];

describe('token key-set object', () => {
  it('omits a newly revoked key from a stored document for the old caller list', async () => {
    const [revoked, ...remaining] = await read();
    if (revoked === undefined || remaining.length === 0) throw new Error('missing shard keys');

    const result = await runInDurableObject(keySet(), (_instance, state) =>
      new TokenKeySetDO(state, {
        ...env,
        TOKEN_SIGNING_KIDS_REVOKED: revoked.kid,
      }).read([])
    );
    expect(result).toMatchObject({ status: 'ok', keys: remaining });
    expect(await storedLists()).toEqual(['']);
  });

  it('serves the same key set as the per-shard read, with public fields only', async () => {
    const before = await perShardKeys([]);
    expect(before).toHaveLength(TOKEN_SIGNER_SHARDS);

    const plain = await served([unusedKid()]);
    expect(plain).toMatchObject({ status: 200, cacheControl: 'no-store' });
    expect(plain.keys).toEqual(before);

    // A listed kid is left out of the answer exactly as before.
    const listed = before[2].kid;
    const filtered = await served([listed]);
    expect(filtered.keys).toEqual(await perShardKeys([listed]));
    expect(kids(filtered.keys)).not.toContain(listed);

    for (const key of [...plain.keys, ...filtered.keys]) {
      expect(Object.keys(key).sort()).toEqual(PUBLIC_FIELDS);
    }
    // The stored document holds the same public fields and nothing else.
    const stored = await storedDocument([listed]);
    expect(stored?.keys.length).toBeGreaterThan(0);
    for (const key of stored?.keys ?? []) expect(Object.keys(key).sort()).toEqual(PUBLIC_FIELDS);
    expect(JSON.stringify(stored)).not.toMatch(/"d"|pkcs8/);
  });

  it('copies only public fields from a shard answer', async () => {
    const getJwks = TokenSignerDO.prototype.getJwks;
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
      this: TokenSignerDO
    ) {
      const jwks = await getJwks.call(this);
      // As if a shard leaked private material into its answer.
      return { keys: jwks.keys.map(key => ({ ...key, d: 'private-scalar', pkcs8: 'private' })) };
    });
    const keys = await read();
    expect(keys).toHaveLength(TOKEN_SIGNER_SHARDS);
    for (const key of keys) expect(Object.keys(key).sort()).toEqual(PUBLIC_FIELDS);
    expect(JSON.stringify(await storedDocument())).not.toMatch(/private/);
  });

  it('strips leaked private and stray fields from AKP keys in responses and storage', async () => {
    mockShardKeys(index => [
      {
        ...validAkpKey(),
        priv: `leaked-priv-${index}`,
        d: `leaked-d-${index}`,
        pkcs8: `leaked-pkcs8-${index}`,
        crv: 'Ed25519',
        x: `leaked-x-${index}`,
        extra: 'leaked-extra',
      },
    ]);

    const keys = await read();
    expect(keys).toHaveLength(TOKEN_SIGNER_SHARDS);
    for (const key of keys) {
      expect(Object.keys(key).sort()).toEqual(PUBLIC_FIELDS);
      expect(key).toMatchObject({ kty: 'AKP', alg: 'ML-DSA-87', use: 'sig' });
    }
    expect(JSON.stringify(keys)).not.toMatch(/leaked-/);

    const stored = await storedDocument();
    expect(stored?.keys).toEqual(keys);
    for (const key of stored?.keys ?? []) expect(Object.keys(key).sort()).toEqual(PUBLIC_FIELDS);
    expect(JSON.stringify(stored)).not.toMatch(/leaked-/);
  });

  it('projects mixed AKP and OKP keys with leaked fields and serves both after a restart', async () => {
    const keysByShard = shardIndexes.map((index): ShardKey[] =>
      index % 2 === 0
        ? [
            {
              ...validAkpKey(),
              priv: `leaked-priv-${index}`,
              d: `leaked-d-${index}`,
              pkcs8: `leaked-pkcs8-${index}`,
              crv: 'Ed25519',
              x: `leaked-x-${index}`,
            },
          ]
        : [
            {
              ...validOkpKey(),
              priv: `leaked-priv-${index}`,
              d: `leaked-d-${index}`,
              pkcs8: `leaked-pkcs8-${index}`,
              pub: `leaked-pub-${index}`,
            },
          ]
    );
    const shardReads = mockShardKeys(index => keysByShard[index] ?? []);
    const list = [unusedKid()];

    const keys = await read(list);
    expect(new Set(keys.map(key => key.kty))).toEqual(new Set(['AKP', 'OKP']));
    expect(keys).toHaveLength(TOKEN_SIGNER_SHARDS);
    for (const key of keys) {
      expect(Object.keys(key).sort()).toEqual(
        key.kty === 'AKP' ? PUBLIC_FIELDS : OKP_PUBLIC_FIELDS
      );
    }
    expect(JSON.stringify(keys)).not.toMatch(/leaked-/);

    const stored = await storedDocument(list);
    expect(stored?.keys).toEqual(keys);
    for (const key of stored?.keys ?? []) {
      expect(Object.keys(key).sort()).toEqual(
        key.kty === 'AKP' ? PUBLIC_FIELDS : OKP_PUBLIC_FIELDS
      );
    }
    expect(JSON.stringify(stored)).not.toMatch(/leaked-/);

    await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
      () => undefined
    );
    shardReads.mockClear();
    const restarted = await served(list);
    expect(restarted).toMatchObject({ status: 200, cacheControl: 'no-store' });
    expect(restarted.keys).toEqual(keys);
    expect(shardReads).not.toHaveBeenCalled();
  });

  it.each(malformedShardKeys)(
    'rejects a cold build when a shard returns a malformed key: %s',
    async (_name, malformed) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const list = [unusedKid()];
      mockShardKeys(index => [index === 1 ? malformed : validAkpKey()]);

      expect(await keySet().read(list)).toEqual({ status: 'unavailable' });
      expect(warn).toHaveBeenCalledWith('sts: token key set could not be built', {
        outcome: 'malformed_key',
      });
      expect(await storedDocument(list)).toBeUndefined();
      expect(await storedLists()).toEqual([]);

      const answer = await served(list);
      expect(answer).toMatchObject({ status: 503, cacheControl: 'no-store' });
      expect(answer.keys).toEqual([]);
    }
  );

  it('rejects a malformed stale rebuild without overwriting storage and serves the prior keys', async () => {
    const list = [unusedKid()];
    const validByShard = shardIndexes.map(() => [validAkpKey()]);
    const getJwks = mockShardKeys(index => validByShard[index] ?? []);
    const built = await read(list);
    const name = await documentName(list.join(','));

    await runInDurableObject(keySet(), async (_instance, state) => {
      const document = await state.storage.get<StoredDocument>(name);
      if (document === undefined) throw new Error('expected a stored document');
      await state.storage.put(name, { ...document, stale: true });
      await state.storage.deleteAlarm();
    });
    await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
      () => undefined
    );
    const marked = await storedDocument(list);
    expect(marked).toMatchObject({ stale: true });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getJwks.mockImplementation(
      shardAnswer(index => [
        index === 1 ? { ...validAkpKey('bad-rebuild'), pub: 'short' } : validAkpKey(),
      ])
    );

    const fallback = await keySet().read(list);
    expect(fallback).toMatchObject({ status: 'ok', stale: true });
    expect(fallback.status === 'ok' ? fallback.keys : []).toEqual(built);
    expect(warn).toHaveBeenCalledWith('sts: token key set could not be built', {
      outcome: 'malformed_key',
    });
    expect(await storedDocument(list)).toEqual(marked);
  });

  it('makes one object call per isolate-copy miss and no shard call while its document is fresh', async () => {
    const reads = vi.spyOn(TokenKeySetDO.prototype, 'read');
    const shardReads = vi.spyOn(TokenSignerDO.prototype, 'getJwks');

    // A list no isolate copy holds: one call to the key-set object, which builds its document.
    const list = [unusedKid()];
    expect((await served(list)).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(shardReads).toHaveBeenCalledTimes(TOKEN_SIGNER_SHARDS);

    // A restarted object answers from its stored document: still no shard call.
    await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
      () => undefined
    );
    shardReads.mockClear();
    const restarted = kids(await read(list));
    expect(shardReads).not.toHaveBeenCalled();
    expect(restarted).toEqual(kids(await perShardKeys(list)));
  });

  it('shares one rebuild between concurrent reads', async () => {
    const shardReads = vi.spyOn(TokenSignerDO.prototype, 'getJwks');
    const [first, second] = await Promise.all([read(), read()]);
    expect(second).toEqual(first);
    expect(shardReads).toHaveBeenCalledTimes(TOKEN_SIGNER_SHARDS);
  });

  it('coalesces concurrent HTTP key-set misses into one object read', async () => {
    const revoked = unusedKid();
    const keys = await perShardKeys([]);
    const ownerStarted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    const read = vi.fn(async (): Promise<TokenKeySetRead> => {
      reads += 1;
      if (reads === 1) {
        ownerStarted.resolve();
        await gate.promise;
      }
      return { status: 'ok', keys, builtAt: Date.now(), stale: false };
    });
    const namespace = new Proxy(env.STS_TOKEN_KEY_SET_DO, {
      get(target, property): unknown {
        if (property === 'getByName') return () => ({ read });
        return Reflect.get(target, property);
      },
    });
    const overrides = { STS_TOKEN_KEY_SET_DO: namespace };
    vi.useFakeTimers();
    try {
      const pending = Promise.all(Array.from({ length: 3 }, () => served([revoked], overrides)));
      await ownerStarted.promise;
      // Hold the owner's read open while the followers reach the miss path and start polling.
      await vi.advanceTimersByTimeAsync(20);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(500);
      const results = await pending;
      expect(results.map(result => result.status)).toEqual([200, 200, 200]);
      expect(read).toHaveBeenCalledTimes(1);
      for (const result of results) expect(result.keys).toEqual(keys);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 503 to followers waiting on a failed owner instead of issuing another object read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const revoked = unusedKid();
    const keys = await perShardKeys([]);
    const ownerStarted = Promise.withResolvers<void>();
    const releaseOwner = Promise.withResolvers<void>();
    let reads = 0;
    const read = vi.fn(async (): Promise<TokenKeySetRead> => {
      reads += 1;
      if (reads === 1) {
        ownerStarted.resolve();
        await releaseOwner.promise;
        return { status: 'unavailable' };
      }
      return { status: 'ok', keys, builtAt: Date.now(), stale: false };
    });
    const namespace = new Proxy(env.STS_TOKEN_KEY_SET_DO, {
      get(target, property): unknown {
        if (property === 'getByName') return () => ({ read });
        return Reflect.get(target, property);
      },
    });
    const overrides = { STS_TOKEN_KEY_SET_DO: namespace };
    vi.useFakeTimers();
    try {
      const pending = Array.from({ length: 4 }, () => served([revoked], overrides));
      await ownerStarted.promise;
      // Let the followers reach the miss path and begin polling before the owner fails.
      await vi.advanceTimersByTimeAsync(20);
      releaseOwner.resolve();
      await vi.advanceTimersByTimeAsync(500);
      const results = await Promise.all(pending);
      expect(results.map(result => result.status)).toEqual([503, 503, 503, 503]);
      expect(read).toHaveBeenCalledTimes(1);
      // The failed owner cleared the marker; the next request after the burst recovers.
      const recovered = await served([revoked], overrides);
      expect(recovered.status).toBe(200);
      expect(recovered.keys).toEqual(keys);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a build stale when a shard changes after it answered, and no isolate keeps it', async () => {
    const getJwks = TokenSignerDO.prototype.getJwks;
    let shard0Answered = false;
    let changed = false;
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
      this: TokenSignerDO
    ) {
      const jwks = await getJwks.call(this);
      const { ctx } = this as unknown as { ctx: DurableObjectState };
      if (ctx.id.equals(shard(0).id)) {
        shard0Answered = true;
      } else if (ctx.id.equals(shard(1).id) && !changed) {
        // Shard 0 changes its ring after its answer reached the build, once.
        while (!shard0Answered) await scheduler.wait(5);
        await scheduler.wait(20);
        changed = true;
        await keySet().invalidate(0);
      }
      return jwks;
    });
    const reads = vi.spyOn(TokenKeySetDO.prototype, 'read');
    const list = [unusedKid()];

    expect((await served(list)).keys).toHaveLength(TOKEN_SIGNER_SHARDS);
    expect(changed).toBe(true);
    expect((await storedDocument(list))?.stale).toBe(true);
    // The isolate did not keep the stale set: the next request asks the object again, which
    // rebuilds; that clean set is kept.
    expect((await served(list)).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(2);
    expect((await storedDocument(list))?.stale).toBe(false);
    expect((await served(list)).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('marks every kept list stale before it awaits the first store', async () => {
    const first = [unusedKid()];
    const second = [unusedKid()];
    await read(first);
    await read(second);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Every shard is down: a read can answer only from a document already marked stale.
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockRejectedValue(new Error('shard down'));
    const during = await runInDurableObject(keySet(), async (instance, state) => {
      const invalidation = instance.invalidate(0);
      const outcome = await instance.read(second);
      await invalidation;
      // Clear the due alarm before returning so workerd does not rebuild while shards are down.
      await state.storage.deleteAlarm();
      return outcome;
    });
    expect(during).toMatchObject({ status: 'ok', stale: true });
  });

  it('answers stale for a read whose rebuild an invalidation overlaps', async () => {
    const list = [unusedKid()];
    await read(list);
    // In one turn of the object, so its own alarm cannot rebuild the document before the read.
    await runInDurableObject(keySet(), async (instance, state) => {
      await instance.invalidate(0);
      await state.storage.deleteAlarm();
    });

    const getJwks = TokenSignerDO.prototype.getJwks;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const changedShardAnswered = Promise.withResolvers<void>();
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
      this: TokenSignerDO
    ) {
      const { ctx } = this as unknown as { ctx: DurableObjectState };
      // Shard 0 holds the build open until the test has landed the change note for shard 1.
      if (ctx.id.equals(shard(0).id)) {
        held.resolve();
        await release.promise;
      }
      const jwks = await getJwks.call(this);
      // Its call returned, so the build sampled shard 1's change count for this answer.
      if (ctx.id.equals(shard(1).id)) changedShardAnswered.resolve();
      return jwks;
    });

    const outcome = await runInDurableObject(keySet(), async (instance, state) => {
      const pendingRead = instance.read(list);
      await held.promise;
      // The change note for a shard that already answered must still make the build stale.
      await changedShardAnswered.promise;
      await scheduler.wait(0);
      const invalidation = instance.invalidate(1);
      release.resolve();
      const result = await pendingRead;
      await invalidation;
      // Clear the due alarm before returning so workerd does not rebuild the stale document.
      await state.storage.deleteAlarm();
      return result;
    });
    expect(outcome).toMatchObject({ status: 'ok', stale: true });
  });

  it('persists overlapping invalidations of every kept list', async () => {
    const [first, second] = [[unusedKid()], [unusedKid()]];
    await read(first);
    await read(second);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Every shard is down: the marks are all a read can answer from.
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockRejectedValue(new Error('shard down'));
    const outcome = await runInDurableObject(keySet(), async (instance, state) => {
      // Both notes overlap: each list must end stored stale, whichever write lands first.
      await Promise.all([instance.invalidate(0), instance.invalidate(1)]);
      // Clear the due alarm before returning so workerd does not run it while shards are mocked down.
      await state.storage.deleteAlarm();
      return instance.read(first);
    });
    expect(outcome).toMatchObject({ status: 'ok', stale: true });
    expect((await storedDocument(first))?.stale).toBe(true);
    expect((await storedDocument(second))?.stale).toBe(true);

    // A later change note's alarm rebuilds both clean once the shards answer again.
    vi.restoreAllMocks();
    await runInDurableObject(keySet(), instance => instance.alarm());
    expect((await storedDocument(first))?.stale).toBe(false);
    expect((await storedDocument(second))?.stale).toBe(false);
  });

  it('marks a cold build stale when an invalidation lands while its document is stored', async () => {
    const list = [unusedKid()];
    // Warm every shard, so the only digest the store waits on is the document name's.
    await perShardKeys([]);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const storing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let gated = false;
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      if (!gated) {
        gated = true;
        storing.resolve();
        await release.promise;
      }
      return await digest(algorithm, data);
    });

    const { outcome, alarm } = await runInDurableObject(keySet(), async (instance, state) => {
      const pendingRead = instance.read(list);
      await storing.promise;
      // A cold build holds no document for the change note to mark; the store must notice it.
      const invalidation = instance.invalidate(0);
      release.resolve();
      const result = await pendingRead;
      await invalidation;
      const scheduled = await state.storage.getAlarm();
      // Clear the due alarm so workerd does not rebuild the document before storedDocument() reads it.
      await state.storage.deleteAlarm();
      return { outcome: result, alarm: scheduled };
    });
    expect(outcome).toMatchObject({ status: 'ok', stale: true });
    expect((await storedDocument(list))?.stale).toBe(true);
    // It must be rebuilt now, not left clean until the next read.
    expect(alarm).not.toBeNull();
  });

  it('never answers fresh for a read invalidated while its read mark was stored', async () => {
    const list = [unusedKid()];
    await read(list);
    // A stale document, rebuilt by the alarm: it is clean again, and no read has marked it.
    await runInDurableObject(keySet(), async (instance, state) => {
      await instance.invalidate(0);
      await state.storage.deleteAlarm();
    });
    await runInDurableObject(keySet(), instance => instance.alarm());

    const outcome = await runInDurableObject(keySet(), async (instance, state) => {
      // The read pauses in `#store` awaiting the document digest; the invalidation marks the
      // document stale in that window.
      const pendingRead = instance.read(list);
      const invalidation = instance.invalidate(0);
      const result = await pendingRead;
      await invalidation;
      await state.storage.deleteAlarm();
      return result;
    });
    expect(outcome).toMatchObject({ status: 'ok', stale: true });
    expect((await storedDocument(list))?.stale).toBe(true);
  });

  it('shows a publication at the next read', async () => {
    const before = kids(await read());
    // Shard 1's current key is 24 days old: its next key is due for publication.
    const published = await changeRing(1, ring => aged(ring, 24 * DAY_MS));
    expect(published).toHaveLength(2);
    const after = kids(await read());
    expect(after).toEqual(expect.arrayContaining(published));
    expect(after).toHaveLength(before.length + 1);
    expect(after).toEqual(kids(await perShardKeys([])));
  });

  it('shows an activation and a retired key leaving its ring at the next read', async () => {
    await changeRing(1, ring => aged(ring, 24 * DAY_MS));
    const published = kids(await read());
    // The next key's activation is due: the current key retires and stays published.
    const activated = await changeRing(1, ring => aged(ring, TOKEN_KEY_PUBLISH_AHEAD_MS));
    expect(activated).toHaveLength(2);
    expect(kids(await read())).toEqual(published);

    // The retired key's last token expired more than the clock skew ago: it leaves the ring.
    let retiredKid = '';
    const remaining = await changeRing(1, ring => ({
      keys: ring.keys.map(key => {
        if (key.state !== 'retired') return key;
        retiredKid = key.kid;
        return { ...key, retiredAt: Date.now() - 10 * 60_000, maxExp: 0 };
      }),
    }));
    expect(remaining).toHaveLength(1);
    const after = kids(await read());
    expect(after).not.toContain(retiredKid);
    expect(after).toEqual(kids(await perShardKeys([])));
  });

  it('shows an emergency removal and its replacement at the next read under the new list', async () => {
    const list = [unusedKid()];
    const before = await served(list);
    const revoked = before.keys[2].kid;
    // The shard's change note is lost: the new list alone must rebuild the document.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(TokenKeySetDO.prototype, 'invalidate').mockRejectedValue(new Error('note lost'));

    // The deploy that lists the kid restarts shard 2 with the new list: it drops the key and
    // promotes a fresh one.
    await runInDurableObject(shard(2), async (_instance, state) => {
      const restarted = new TokenSignerDO(state, { ...env, TOKEN_SIGNING_KIDS_REVOKED: revoked });
      await restarted.getJwks();
      state.abort('restart');
    }).catch(() => undefined);
    const [replacement] = kids((await shard(2).getJwks()).keys);
    expect(replacement).not.toBe(revoked);

    const after = await served([...list, revoked]);
    expect(after.status).toBe(200);
    expect(kids(after.keys)).toContain(replacement);
    // The object's own document for the new list, not just the Worker's filter, lacks the kid.
    const document = await storedDocument([...list, revoked]);
    expect(kids(document?.keys ?? [])).toContain(replacement);
    expect(kids(document?.keys ?? [])).not.toContain(revoked);
  });

  it('expires its document one period after the shard reads when a change note is lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(TokenKeySetDO.prototype, 'invalidate').mockRejectedValue(new Error('note lost'));
    const before = kids(await read());
    const builtAt = (await storedDocument())?.builtAt ?? 0;

    const published = await changeRing(3, ring => aged(ring, 24 * DAY_MS));
    // Not told: the document still serves, inside its period.
    expect(kids(await read())).toEqual(before);

    vi.spyOn(Date, 'now').mockReturnValue(builtAt + TOKEN_JWKS_CACHE_MS);
    expect(kids(await read())).toEqual(expect.arrayContaining(published));
  });

  it('keeps an isolate copy no longer than one period after the shard reads', async () => {
    const reads = vi.spyOn(TokenKeySetDO.prototype, 'read');
    const list = [unusedKid()];
    await read(list);
    const builtAt = (await storedDocument(list))?.builtAt ?? 0;
    reads.mockClear();
    const clock = vi.spyOn(Date, 'now');

    // Four minutes on, an isolate without a copy reads the four-minute-old document.
    clock.mockReturnValue(builtAt + 4 * 60_000);
    expect((await served(list)).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(1);

    // Its copy serves until one period after the shard reads, not after its own call.
    clock.mockReturnValue(builtAt + TOKEN_JWKS_CACHE_MS - 1);
    expect((await served(list)).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(builtAt + TOKEN_JWKS_CACHE_MS);
    expect((await served(list)).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('schedules the refresh on a read and keeps the read mark across an eviction', async () => {
    await read();
    const builtAt = (await storedDocument())?.builtAt ?? 0;
    const refreshAt = builtAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS;
    expect(await storedAlarm()).toBe(refreshAt);
    expect((await storedDocument())?.read).toBe(true);

    // Evicted before the alarm: the new instance still refreshes, from the stored mark.
    await runInDurableObject(keySet(), (_instance, state) => state.abort('evicted')).catch(
      () => undefined
    );
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(refreshAt);
    await runInDurableObject(keySet(), instance => instance.alarm());
    expect((await storedDocument())?.builtAt).toBe(refreshAt);

    // No read since that rebuild: the next alarm leaves the document alone.
    clock.mockReturnValue(refreshAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS);
    await runInDurableObject(keySet(), instance => instance.alarm());
    expect((await storedDocument())?.builtAt).toBe(refreshAt);
  });

  it('retries a failed background rebuild until the document it replaces expires', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await read();
    const builtAt = (await storedDocument())?.builtAt ?? 0;
    // A stale document with no alarm, then every shard down.
    const name = await documentName('');
    await runInDurableObject(keySet(), async (_instance, state) => {
      const document = await state.storage.get<StoredDocument>(name);
      await state.storage.put(name, { ...document, stale: true });
      await state.storage.deleteAlarm();
    });
    // A separate turn, so the write above is committed before the restart.
    await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
      () => undefined
    );
    expect(await storedDocument()).toMatchObject({ builtAt, stale: true });
    expect(await storedAlarm()).toBeNull();
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockRejectedValue(new Error('shard down'));

    // The rebuild fails: the alarm retries one retry interval on, well before the refresh-ahead
    // time a fresh document would be scheduled at.
    const now = Date.now();
    await runInDurableObject(keySet(), instance => instance.alarm());
    const retryAt = await storedAlarm();
    expect(retryAt).toBeGreaterThanOrEqual(now + TOKEN_KEY_SET_RETRY_MS);
    expect(retryAt).toBeLessThan(builtAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS);
    await runInDurableObject(keySet(), (_instance, state) => state.storage.deleteAlarm());

    // Within one retry of the document's expiry, the alarm gives up.
    vi.spyOn(Date, 'now').mockReturnValue(builtAt + TOKEN_JWKS_CACHE_MS - 1_000);
    await runInDurableObject(keySet(), instance => instance.alarm());
    expect(await storedAlarm()).toBeNull();
  });

  it('keeps one document per revoked-kid list for the latest two lists', async () => {
    const [first, second, third] = [[unusedKid()], [unusedKid()], [unusedKid()]];
    await read(first);
    await read(second);
    const shardReads = vi.spyOn(TokenSignerDO.prototype, 'getJwks');
    // A rollout that alternates two lists rebuilds neither.
    await read(first);
    await read(second);
    await read(first);
    expect(shardReads).not.toHaveBeenCalled();
    expect((await storedLists()).sort()).toEqual([first[0], second[0]].sort());

    // A third list drops the oldest.
    await read(third);
    expect((await storedLists()).sort()).toEqual([second[0], third[0]].sort());
  });

  it('answers a stale document inside its period when a rebuild fails, and nothing after', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = kids(await read());
    const builtAt = (await storedDocument())?.builtAt ?? 0;
    // Every shard is down before the change note, so the read's rebuild fails too.
    vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockRejectedValue(new Error('shard down'));
    // In one turn of the object, so its own alarm cannot rebuild before the assertions below.
    await runInDurableObject(keySet(), async (instance, state) => {
      await instance.invalidate(0);
      await state.storage.deleteAlarm();
    });
    expect((await storedDocument())?.stale).toBe(true);

    const fallback = await keySet().read([]);
    expect(fallback).toMatchObject({ status: 'ok', stale: true });
    expect(fallback.status === 'ok' ? kids(fallback.keys) : []).toEqual(before);
    vi.spyOn(Date, 'now').mockReturnValue(builtAt + TOKEN_JWKS_CACHE_MS);
    expect(await keySet().read([])).toEqual({ status: 'unavailable' });
    const answer = await served([unusedKid()]);
    expect(answer).toMatchObject({ status: 503, cacheControl: 'no-store' });
  });

  it('refuses a malformed list or shard', async () => {
    const outcome = await keySet()
      .read(['not-a-kid'])
      .then(
        () => 'answered',
        () => 'refused'
      );
    expect(outcome).toBe('refused');
    const shardOutcome = await keySet()
      .invalidate(TOKEN_SIGNER_SHARDS)
      .then(
        () => 'answered',
        () => 'refused'
      );
    expect(shardOutcome).toBe('refused');
  });

  it('refuses to sign a stale snapshot after rebuild failure and throttles foreground rebuilds', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await read();
    const spy = vi
      .spyOn(TokenSignerDO.prototype, 'getJwks')
      .mockRejectedValue(new Error('shard down'));
    await runInDurableObject(keySet(), async (instance, state) => {
      await instance.invalidate(0);
      await state.storage.deleteAlarm();
    });
    const first = await keySet().read([]);
    const callsAfterFirst = spy.mock.calls.length;
    const second = await keySet().read([]);
    expect(first).toMatchObject({ status: 'ok', stale: true });
    expect(second).toMatchObject({ status: 'ok', stale: true });
    // Second immediate foreground read honors backoff without fanning out to shards again.
    expect(spy.mock.calls.length).toBe(callsAfterFirst);

    const signed = await keySet().signSnapshot('v1', []);
    expect(signed.jws).toBeNull();
  });
});
