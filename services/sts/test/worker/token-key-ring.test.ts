import { ACCESS_TOKEN_ALGORITHM, TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import {
  TOKEN_KEY_CURRENT_MS,
  TOKEN_KEY_PUBLISH_AHEAD_MS,
  TOKEN_KEY_RETIRED_GRACE_MS,
} from '../../src/constants';
import {
  advanceKeyRing,
  keepLatestSignedExp,
  keyRingDueAt,
  PublicTokenJwkSchema,
  publishedKeys,
  readStoredKeyRing,
  recordSignedExp,
  TokenKeySchema,
  type GeneratedKey,
  type KeyRing,
} from '../../src/tokens/key-ring';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 0, 1);

/** Deterministic keys: `kid-1`, `kid-2`, ... padded to a thumbprint's 43 characters. */
function keyFactory(): () => Promise<GeneratedKey> {
  let made = 0;
  return async () => {
    made += 1;
    const kid = `kid-${made}`.padEnd(43, '_');
    return { kid, pkcs8: `pkcs8-${made}`, x: `x-${made}`.padEnd(43, '_') };
  };
}

const kid = (index: number) => `kid-${index}`.padEnd(43, '_');

function states(ring: KeyRing): Record<string, string> {
  return Object.fromEntries(ring.keys.map(key => [key.kid, key.state]));
}

async function ringAt(
  ring: KeyRing,
  now: number,
  generate: () => Promise<GeneratedKey>,
  revokedKids: string[] = []
) {
  return await advanceKeyRing(ring, { now, revokedKids, generate });
}

describe('token key ring rotation', () => {
  it('publishes the next key 7 days ahead, switches at 30 days, removes the retired key after its last token', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    expect(first.changes).toEqual([{ change: 'created', kid: kid(1) }]);
    expect(states(first.ring)).toEqual({ [kid(1)]: 'current' });

    // Nothing is due before day 23, and the ring says so.
    const publishAt = START + TOKEN_KEY_CURRENT_MS - TOKEN_KEY_PUBLISH_AHEAD_MS;
    expect(publishAt).toBe(START + 23 * DAY_MS);
    expect(keyRingDueAt(first.ring, [], START)).toBe(publishAt);
    const early = await ringAt(first.ring, publishAt - 1, generate);
    expect(early.changes).toEqual([]);

    // Day 23: the next key is generated and published, still not signing.
    const published = await ringAt(first.ring, publishAt, generate);
    expect(published.changes).toEqual([
      { change: 'published', kid: kid(2), activatesAt: START + 30 * DAY_MS },
    ]);
    expect(states(published.ring)).toEqual({ [kid(1)]: 'current', [kid(2)]: 'next' });
    expect(publishedKeys(published.ring).map(key => key.kid)).toEqual([kid(1), kid(2)]);
    expect(keyRingDueAt(published.ring, [], publishAt)).toBe(START + 30 * DAY_MS);

    // The current key signs a token expiring at day 30 + 5 minutes, just before the switch.
    const switchAt = START + 30 * DAY_MS;
    const lastExp = Math.floor((switchAt - 1_000) / 1000) + 300;
    expect(recordSignedExp(published.ring, kid(1), lastExp)).toBe(true);
    expect(recordSignedExp(published.ring, kid(1), lastExp - 30)).toBe(false);

    // Day 30: the next key signs; the old key is retired, keeps no private key, stays published.
    const switched = await ringAt(published.ring, switchAt, generate);
    expect(switched.changes).toEqual([{ change: 'activated', kid: kid(2), retiredKid: kid(1) }]);
    expect(states(switched.ring)).toEqual({ [kid(1)]: 'retired', [kid(2)]: 'current' });
    expect(switched.ring.keys.map(key => ('alg' in key ? key.priv : key.pkcs8))).toEqual([
      null,
      'pkcs8-2',
    ]);
    expect(publishedKeys(switched.ring).map(key => key.kid)).toEqual([kid(1), kid(2)]);

    // It leaves the key set once its last token (exp rounded up to the minute) is past the
    // verifier clock skew.
    expect(TOKEN_KEY_RETIRED_GRACE_MS).toBe(TOKEN_CLOCK_SKEW_SECONDS * 1000);
    const roundedExp = Math.ceil(lastExp / 60) * 60;
    const removeAt = roundedExp * 1000 + TOKEN_KEY_RETIRED_GRACE_MS;
    expect(keyRingDueAt(switched.ring, [], switchAt)).toBe(removeAt);
    const kept = await ringAt(switched.ring, removeAt - 1, generate);
    expect(states(kept.ring)).toEqual({ [kid(1)]: 'retired', [kid(2)]: 'current' });
    const removed = await ringAt(switched.ring, removeAt, generate);
    expect(removed.changes).toEqual([{ change: 'removed', kid: kid(1), lastTokenExp: roundedExp }]);
    expect(publishedKeys(removed.ring).map(key => key.kid)).toEqual([kid(2)]);

    // The new current key follows the same schedule from its own activation.
    expect(keyRingDueAt(removed.ring, [], removeAt)).toBe(switchAt + 23 * DAY_MS);
  });

  it('changes nothing when run twice at the same time', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    const published = await ringAt(first.ring, START + 23 * DAY_MS, generate);
    const again = await ringAt(published.ring, START + 23 * DAY_MS, generate);
    expect(again.changes).toEqual([]);
    expect(again.revocations).toEqual([]);
    expect(again.ring).toEqual(published.ring);
  });

  it('still publishes a full 7 days ahead after an object slept through the dates', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    const late = START + 40 * DAY_MS;
    const woke = await ringAt(first.ring, late, generate);
    expect(woke.changes).toEqual([
      { change: 'published', kid: kid(2), activatesAt: late + TOKEN_KEY_PUBLISH_AHEAD_MS },
    ]);
    expect(states(woke.ring)).toEqual({ [kid(1)]: 'current', [kid(2)]: 'next' });
  });

  it('removes a retired key that signed nothing a clock skew after it retired', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    const published = await ringAt(first.ring, START + 23 * DAY_MS, generate);
    const switched = await ringAt(published.ring, START + 30 * DAY_MS, generate);
    expect(keyRingDueAt(switched.ring, [], START + 30 * DAY_MS)).toBe(
      START + 30 * DAY_MS + TOKEN_KEY_RETIRED_GRACE_MS
    );
  });
});

describe('emergency key removal', () => {
  it('drops the current key and its ring-mate next key at once, and promotes fresh keys', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    const published = await ringAt(first.ring, START + 23 * DAY_MS, generate);
    const now = START + 24 * DAY_MS;
    expect(keyRingDueAt(published.ring, [kid(1)], now)).toBe(now);

    const revoked = await ringAt(published.ring, now, generate, [kid(1)]);
    // The next key lives in the same storage as the leaked current key, so it goes too.
    expect(revoked.revocations).toEqual([
      { kid: kid(1), state: 'current', cause: 'listed', replacementKid: kid(3) },
      { kid: kid(2), state: 'next', cause: 'same_ring', replacementKid: kid(4) },
    ]);
    expect(revoked.changes).toEqual([]);
    expect(states(revoked.ring)).toEqual({ [kid(3)]: 'current', [kid(4)]: 'next' });
    const served = publishedKeys(revoked.ring).map(key => key.kid);
    expect(served).not.toContain(kid(1));
    expect(served).not.toContain(kid(2));
    // The fresh key signs from now; the fresh next key is published now for its full 30 days.
    expect(revoked.ring.keys.find(key => key.kid === kid(3))?.activatesAt).toBe(now);
    expect(revoked.ring.keys.find(key => key.kid === kid(4))?.activatesAt).toBe(
      now + TOKEN_KEY_CURRENT_MS
    );
    expect(keyRingDueAt(revoked.ring, [kid(1)], now)).toBe(now + TOKEN_KEY_CURRENT_MS);

    // Still listed later: nothing more to do, and neither kid comes back.
    const later = await ringAt(revoked.ring, now + DAY_MS, generate, [kid(1)]);
    expect(later.revocations).toEqual([]);
    expect(later.ring.keys.map(key => key.kid)).toEqual([kid(3), kid(4)]);
  });

  it('drops only the current key when the ring has no next key yet', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    const revoked = await ringAt(first.ring, START + DAY_MS, generate, [kid(1)]);
    expect(revoked.revocations).toEqual([
      { kid: kid(1), state: 'current', cause: 'listed', replacementKid: kid(2) },
    ]);
    expect(states(revoked.ring)).toEqual({ [kid(2)]: 'current' });
  });

  it('drops the overlapping current key when revoking either a next or retired key', async () => {
    const generate = keyFactory();
    const initial = await ringAt({ keys: [] }, START, generate);
    const published = await ringAt(initial.ring, START + 23 * DAY_MS, generate);
    const nextRevoked = await ringAt(published.ring, START + 23 * DAY_MS + 1, generate, [kid(2)]);
    // Revoking `next` also rotates co-resident `current` (`cause: 'same_ring'`) since both live in the same DO storage.
    expect(nextRevoked.revocations).toEqual([
      { kid: kid(1), state: 'current', cause: 'same_ring', replacementKid: kid(3) },
      { kid: kid(2), state: 'next', cause: 'listed', replacementKid: kid(4) },
    ]);
    expect(states(nextRevoked.ring)).toEqual({ [kid(3)]: 'current', [kid(4)]: 'next' });

    const switched = await ringAt(published.ring, START + 30 * DAY_MS, generate);
    const retiredRevoked = await ringAt(switched.ring, START + 30 * DAY_MS + 1, generate, [kid(1)]);
    expect(retiredRevoked.revocations).toEqual([
      { kid: kid(1), state: 'retired', cause: 'listed', replacementKid: null },
      { kid: kid(2), state: 'current', cause: 'same_ring', replacementKid: kid(5) },
    ]);
    expect(states(retiredRevoked.ring)).toEqual({ [kid(5)]: 'current' });
  });

  it('revokes a live successor when a pruned key is emergency-listed later', async () => {
    const generate = keyFactory();
    const first = await ringAt({ keys: [] }, START, generate);
    const published = await ringAt(first.ring, START + 23 * DAY_MS, generate);
    const switched = await ringAt(published.ring, START + 30 * DAY_MS, generate);
    const removeAt = START + 30 * DAY_MS + TOKEN_KEY_RETIRED_GRACE_MS;
    const removed = await ringAt(switched.ring, removeAt, generate);
    expect(removed.ring.keys.map(key => key.kid)).toEqual([kid(2)]);
    // The pruned key leaves a non-secret tombstone naming its lifetime.
    expect(removed.tombstones).toEqual([
      { kid: kid(1), createdAt: START, retiredAt: START + 30 * DAY_MS },
    ]);
    const now = removeAt + DAY_MS;
    expect(keyRingDueAt(removed.ring, [kid(1)], now, removed.tombstones)).toBe(now);
    const revoked = await advanceKeyRing(removed.ring, {
      now,
      revokedKids: [kid(1)],
      generate,
      tombstones: removed.tombstones,
    });
    // kid(2) shared storage with the pruned kid(1), so listing kid(1) still condemns it.
    expect(revoked.revocations).toEqual([
      { kid: kid(2), state: 'current', cause: 'same_ring', replacementKid: kid(3) },
    ]);
    expect(states(revoked.ring)).toEqual({ [kid(3)]: 'current' });
    // No live key overlaps the pruned key any more, so its tombstone is forgotten.
    expect(revoked.tombstones).toEqual([]);
  });
});

describe('signed exp merge', () => {
  it('keeps an exp recorded on the live ring while a rotation built its ring from an older copy', async () => {
    const generate = keyFactory();
    const live = (await ringAt({ keys: [] }, START, generate)).ring;
    // The rotation copies the ring, then a mint records a token on the live ring meanwhile.
    const rotation = await ringAt(live, START + 23 * DAY_MS, generate);
    expect(recordSignedExp(live, kid(1), 1_900_000_000)).toBe(true);
    expect(rotation.ring.keys.find(key => key.kid === kid(1))?.maxExp).toBe(0);

    keepLatestSignedExp(rotation.ring, live);
    expect(rotation.ring.keys.find(key => key.kid === kid(1))?.maxExp).toBe(1_900_000_020);
    // A lower live value never lowers the rotation's.
    live.keys[0].maxExp = 0;
    keepLatestSignedExp(rotation.ring, live);
    expect(rotation.ring.keys.find(key => key.kid === kid(1))?.maxExp).toBe(1_900_000_020);
  });
});

describe('ML-DSA-87 (AKP) key-ring rollback floor', () => {
  it('reads, scrubs retired priv, rotates, and publishes AKP JWKs alongside Ed25519', async () => {
    const validPub = 'A'.repeat(3456);
    const stored = {
      keys: [
        {
          kid: kid(1),
          alg: 'ML-DSA-87' as const,
          priv: 'stale-retired-priv',
          pub: validPub,
          state: 'retired' as const,
          createdAt: START - 30 * DAY_MS,
          activatesAt: START - 30 * DAY_MS,
          retiredAt: START,
          maxExp: 0,
        },
        {
          kid: kid(2),
          alg: 'ML-DSA-87' as const,
          priv: 'active-mldsa-priv',
          pub: validPub,
          state: 'current' as const,
          createdAt: START,
          activatesAt: START,
          retiredAt: null,
          maxExp: 0,
        },
        {
          kid: kid(3),
          pkcs8: 'pkcs8-3',
          x: kid(3),
          state: 'next' as const,
          createdAt: START + 23 * DAY_MS,
          activatesAt: START + 30 * DAY_MS,
          retiredAt: null,
          maxExp: 0,
        },
      ],
    };

    const { ring, cleaned } = readStoredKeyRing(stored);
    expect(cleaned).toBe(true);
    expect(ring.keys[0]).toMatchObject({ kid: kid(1), state: 'retired', priv: null });

    const jwks = publishedKeys(ring);
    expect(jwks[0]).toEqual({
      kty: 'AKP',
      alg: 'ML-DSA-87',
      pub: validPub,
      kid: kid(1),
      use: 'sig',
    });
    expect(jwks[2]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', kid: kid(3) });

    // Rotating past activatesAt retires the ML-DSA-87 current key and clears its priv.
    const switched = await ringAt(ring, START + 30 * DAY_MS, keyFactory());
    const retiredMlDsa = switched.ring.keys.find(k => k.kid === kid(2));
    expect(retiredMlDsa).toMatchObject({ state: 'retired', priv: null });
  });
});

describe('discriminated key lifecycle and shared JWK validation', () => {
  const validX = 'A'.repeat(43);
  const activeEd25519 = {
    kid: kid(1),
    pkcs8: 'pkcs8-1',
    x: validX,
    state: 'next' as const,
    createdAt: START,
    activatesAt: START,
    retiredAt: null,
    maxExp: 0,
  };

  it('rejects impossible lifecycle combinations', () => {
    expect(TokenKeySchema.safeParse(activeEd25519).success).toBe(true);
    // An active key cannot be retired or lack private material.
    expect(TokenKeySchema.safeParse({ ...activeEd25519, retiredAt: START }).success).toBe(false);
    expect(TokenKeySchema.safeParse({ ...activeEd25519, pkcs8: null }).success).toBe(false);
    // A retired key must carry its retirement timestamp and no private material.
    expect(
      TokenKeySchema.safeParse({
        ...activeEd25519,
        state: 'retired',
        retiredAt: null,
        pkcs8: null,
      }).success
    ).toBe(false);
    expect(
      TokenKeySchema.safeParse({
        ...activeEd25519,
        state: 'retired',
        retiredAt: START,
        pkcs8: 'stale-private-material',
      }).success
    ).toBe(false);
    expect(
      TokenKeySchema.safeParse({
        ...activeEd25519,
        state: 'retired',
        retiredAt: START,
        pkcs8: null,
      }).success
    ).toBe(true);
  });

  it('validates Ed25519 public JWK x canonically and rejects extra private fields', () => {
    const jwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: validX,
      kid: 'key-1',
      alg: ACCESS_TOKEN_ALGORITHM,
      use: 'sig',
    };
    expect(PublicTokenJwkSchema.safeParse(jwk).success).toBe(true);
    expect(PublicTokenJwkSchema.safeParse({ ...jwk, x: 'short' }).success).toBe(false);
    expect(PublicTokenJwkSchema.safeParse({ ...jwk, x: 'A'.repeat(42) }).success).toBe(false);
    expect(PublicTokenJwkSchema.safeParse({ ...jwk, d: 'private-material' }).success).toBe(false);
  });

  it('cleans legacy stored rings by scrubbing private material and defaulting retiredAt', () => {
    const legacy = {
      kid: kid(1),
      pkcs8: 'legacy-private-key',
      x: validX,
      state: 'retired' as const,
      createdAt: START - 60_000,
      activatesAt: START - 60_000,
      maxExp: 0,
    };
    const { ring, cleaned } = readStoredKeyRing({ keys: [legacy] });
    expect(cleaned).toBe(true);
    expect(ring.keys[0]).toEqual({
      ...legacy,
      retiredAt: START - 60_000,
      pkcs8: null,
    });

    const nullRetiredAt = readStoredKeyRing({ keys: [{ ...legacy, retiredAt: null }] });
    expect(nullRetiredAt.cleaned).toBe(true);
    expect(nullRetiredAt.ring.keys[0]).toMatchObject({ retiredAt: START - 60_000, pkcs8: null });

    expect(() =>
      readStoredKeyRing({ keys: [{ ...activeEd25519, state: 'current', retiredAt: START }] })
    ).toThrow();
  });
});
