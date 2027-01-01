import {
  ACCESS_TOKEN_ALGORITHM,
  Ed25519PublicJwkSchema,
  MlDsa87PublicJwkSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  TOKEN_KEY_CURRENT_MS,
  TOKEN_KEY_PUBLISH_AHEAD_MS,
  TOKEN_KEY_RETIRED_GRACE_MS,
} from '../constants';

/**
 * The token-signing key ring of one environment (design 5.7). Exactly one `current` key signs. A
 * `next` key is generated and published `TOKEN_KEY_PUBLISH_AHEAD_MS` before it becomes current, so
 * every verifier holds it first; the current key it replaces turns `retired`, drops its private
 * key at once, and stays published until `TOKEN_KEY_RETIRED_GRACE_MS` (the verifier clock skew)
 * after the last token it signed expires. Every function here takes the time as an argument, so
 * the timeline is tested without a clock.
 */
export type TokenKeyState = 'next' | 'current' | 'retired';

const KidSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const TimestampSchema = z.number().int().nonnegative();

const Ed25519ActiveTokenKeySchema = z.strictObject({
  kid: KidSchema,
  /** The Ed25519 private key, PKCS#8, base64url. Never leaves the token signer object. */
  pkcs8: z.string().min(1),
  /** The public key, base64url (JWK `x`). */
  x: Ed25519PublicJwkSchema.shape.x,
  state: z.enum(['next', 'current']),
  createdAt: TimestampSchema,
  /** When a next key becomes current; when a current key did. */
  activatesAt: TimestampSchema,
  retiredAt: z.null(),
  /** Latest `exp` (seconds) of a token this key signed, rounded up to a whole minute; 0 for none. */
  maxExp: TimestampSchema,
});

const Ed25519RetiredTokenKeySchema = z.strictObject({
  kid: KidSchema,
  pkcs8: z.null(),
  x: Ed25519PublicJwkSchema.shape.x,
  state: z.literal('retired'),
  createdAt: TimestampSchema,
  activatesAt: TimestampSchema,
  retiredAt: TimestampSchema,
  maxExp: TimestampSchema,
});

const MlDsa87ActiveTokenKeySchema = z.strictObject({
  kid: KidSchema,
  alg: z.literal('ML-DSA-87'),
  /** Base64url JWK `priv`. */
  priv: z.string().min(1),
  /** Base64url JWK `pub` (RFC 9964 AKP). */
  pub: MlDsa87PublicJwkSchema.shape.pub,
  state: z.enum(['next', 'current']),
  createdAt: TimestampSchema,
  activatesAt: TimestampSchema,
  retiredAt: z.null(),
  maxExp: TimestampSchema,
});

const MlDsa87RetiredTokenKeySchema = z.strictObject({
  kid: KidSchema,
  alg: z.literal('ML-DSA-87'),
  priv: z.null(),
  pub: MlDsa87PublicJwkSchema.shape.pub,
  state: z.literal('retired'),
  createdAt: TimestampSchema,
  activatesAt: TimestampSchema,
  retiredAt: TimestampSchema,
  maxExp: TimestampSchema,
});

const ActiveTokenKeySchema = z.union([Ed25519ActiveTokenKeySchema, MlDsa87ActiveTokenKeySchema]);
const RetiredTokenKeySchema = z.union([Ed25519RetiredTokenKeySchema, MlDsa87RetiredTokenKeySchema]);
export type ActiveTokenKey = z.infer<typeof ActiveTokenKeySchema>;
export type RetiredTokenKey = z.infer<typeof RetiredTokenKeySchema>;

/** A key's lifecycle state is bound to its `retiredAt` and private material presence. */
export const TokenKeySchema = z.union([ActiveTokenKeySchema, RetiredTokenKeySchema]);
export type TokenKey = ActiveTokenKey | RetiredTokenKey;

export function hasPrivateKey(key: TokenKey): boolean {
  return key.state !== 'retired';
}

const KeyRingSchema = z.strictObject({ keys: z.array(TokenKeySchema).max(16) });
export type KeyRing = z.infer<typeof KeyRingSchema>;

/** A stored ring, which an earlier build may have written with a retired key's private key. */
const Ed25519StoredTokenKeySchema = Ed25519ActiveTokenKeySchema.extend({
  pkcs8: z.string().min(1).nullable(),
  state: z.enum(['next', 'current', 'retired']),
  retiredAt: TimestampSchema.nullable().optional(),
});
const MlDsa87StoredTokenKeySchema = MlDsa87ActiveTokenKeySchema.extend({
  priv: z.string().min(1).nullable(),
  state: z.enum(['next', 'current', 'retired']),
  retiredAt: TimestampSchema.nullable().optional(),
});
const StoredKeyRingSchema = z.strictObject({
  keys: z.array(z.union([Ed25519StoredTokenKeySchema, MlDsa87StoredTokenKeySchema])).max(16),
});

/**
 * Reads the stored ring. A retired key that still holds its private key (stored before retired
 * keys dropped it) loses it here, and a legacy retired key missing `retiredAt` falls back to its
 * `activatesAt`; `cleaned` says the ring must be written back.
 */
export function readStoredKeyRing(stored: unknown): { ring: KeyRing; cleaned: boolean } {
  const { keys } = StoredKeyRingSchema.parse(stored);
  let cleaned = false;
  const normalized = keys.map(key => {
    if (key.state !== 'retired') return key;
    let retiredAt = key.retiredAt;
    if (retiredAt == null) {
      retiredAt = key.activatesAt;
      cleaned = true;
    }
    if ('alg' in key) {
      if (key.priv !== null) cleaned = true;
      return { ...key, retiredAt, priv: null };
    }
    if (key.pkcs8 !== null) cleaned = true;
    return { ...key, retiredAt, pkcs8: null };
  });
  return { ring: KeyRingSchema.parse({ keys: normalized }), cleaned };
}

export type GeneratedKey =
  | { kid: string; pkcs8: string; x: string }
  | { kid: string; alg: 'ML-DSA-87'; priv: string; pub: string };

/** One scheduled change, audited as `ai.kilo.sts.token_key.rotated`. */
export type KeyRingChange =
  | { change: 'created'; kid: string }
  | { change: 'published'; kid: string; activatesAt: number }
  | { change: 'activated'; kid: string; retiredKid: string | null }
  | { change: 'removed'; kid: string; lastTokenExp: number };

/**
 * One emergency removal, audited as `ai.kilo.sts.token_key.revoked`: a listed kid, or any key
 * whose lifetime overlaps a listed live key or tombstone (`same_ring`).
 */
export type KeyRevocation = {
  kid: string;
  state: TokenKeyState;
  cause: 'listed' | 'same_ring';
  replacementKid: string | null;
};

export type KeyRingAdvance = {
  ring: KeyRing;
  changes: KeyRingChange[];
  revocations: KeyRevocation[];
  tombstones: KeyTombstone[];
};

/**
 * A non-secret record of a pruned key's lifetime, kept (under its own storage key, never inside
 * the ring value a rollback build must still parse) until no live key overlaps it. Emergency-
 * listing a pruned kid then still same_ring-revokes the live keys that shared storage with it.
 */
export type KeyTombstone = { kid: string; createdAt: number; retiredAt: number };

const KeyTombstonesSchema = z
  .array(
    z.strictObject({
      kid: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      createdAt: z.number().int().nonnegative(),
      retiredAt: z.number().int().nonnegative(),
    })
  )
  .max(64);

/** Reads stored tombstones; a missing or unreadable value is none (the pre-tombstone behavior). */
export function readStoredTombstones(stored: unknown): KeyTombstone[] {
  if (stored === undefined) return [];
  const parsed = KeyTombstonesSchema.safeParse(stored);
  return parsed.success ? parsed.data : [];
}

function overlaps(
  left: { createdAt: number; retiredAt: number | null },
  right: { createdAt: number; retiredAt: number | null }
): boolean {
  return (
    left.createdAt < (right.retiredAt ?? Infinity) && right.createdAt < (left.retiredAt ?? Infinity)
  );
}

function newKey(
  generated: GeneratedKey,
  state: 'next' | 'current',
  now: number,
  activatesAt: number
): ActiveTokenKey {
  if ('alg' in generated) {
    return {
      kid: generated.kid,
      alg: 'ML-DSA-87',
      priv: generated.priv,
      pub: generated.pub,
      state,
      createdAt: now,
      activatesAt,
      retiredAt: null,
      maxExp: 0,
    };
  }
  return {
    kid: generated.kid,
    pkcs8: generated.pkcs8,
    x: generated.x,
    state,
    createdAt: now,
    activatesAt,
    retiredAt: null,
    maxExp: 0,
  };
}

function activateKey(key: ActiveTokenKey): ActiveTokenKey {
  return { ...key, state: 'current' };
}

function retireKey(key: ActiveTokenKey, retiredAt: number): RetiredTokenKey {
  if ('alg' in key) {
    return { ...key, state: 'retired', retiredAt, priv: null };
  }
  return { ...key, state: 'retired', retiredAt, pkcs8: null };
}

const isRetiredKey = (key: TokenKey): key is RetiredTokenKey => key.state === 'retired';

/**
 * When a retired key leaves the key set: once its last token, or its retirement if later, is past
 * the verifier clock skew. No legitimate token verifies under it after that.
 */
function removalAt(key: RetiredTokenKey): number {
  return Math.max(key.maxExp * 1000, key.retiredAt) + TOKEN_KEY_RETIRED_GRACE_MS;
}

/**
 * When the next key is published: a publish-ahead period before the current key's 30 days end.
 * A key generated late (an object that slept through the date) still activates no sooner than a
 * full publish-ahead period after it was published.
 */
function nextActivation(current: ActiveTokenKey, now: number): number {
  return Math.max(current.activatesAt + TOKEN_KEY_CURRENT_MS, now + TOKEN_KEY_PUBLISH_AHEAD_MS);
}

/**
 * Applies every change due at `now`, in order: emergency removals, a first key for an empty ring,
 * the next key's publication, its activation, and the removal of retired keys past their grace
 * period. A listed key takes keys whose lifetimes overlap its own (`cause: 'same_ring'`), since
 * a leak of the same storage exposes them. A ring left without a current key gets a
 * freshly generated one at once. Running it again at the same time changes nothing.
 */
export async function advanceKeyRing(
  ring: KeyRing,
  options: {
    now: number;
    revokedKids: readonly string[];
    generate: () => Promise<GeneratedKey>;
    tombstones?: readonly KeyTombstone[];
  }
): Promise<KeyRingAdvance> {
  const { now, revokedKids, generate } = options;
  const changes: KeyRingChange[] = [];
  const revocations: KeyRevocation[] = [];
  let tombstones = (options.tombstones ?? []).map(tombstone => ({ ...tombstone }));
  let keys: TokenKey[] = ring.keys.map(key => ({ ...key }));

  const listed = keys.filter(key => revokedKids.includes(key.kid));
  // A listed kid already pruned from the ring still condemns the keys that overlapped it.
  const listedWindows: { createdAt: number; retiredAt: number | null }[] = [
    ...listed,
    ...tombstones.filter(tombstone => revokedKids.includes(tombstone.kid)),
  ];
  for (const key of keys) {
    if (revokedKids.includes(key.kid)) {
      revocations.push({ kid: key.kid, state: key.state, cause: 'listed', replacementKid: null });
    } else if (listedWindows.some(other => overlaps(key, other))) {
      revocations.push({
        kid: key.kid,
        state: key.state,
        cause: 'same_ring',
        replacementKid: null,
      });
    }
  }
  const dropped = new Set(revocations.map(revocation => revocation.kid));
  keys = keys.filter(key => !dropped.has(key.kid));

  if (!keys.some(key => key.state === 'current')) {
    const replacement = newKey(await generate(), 'current', now, now);
    keys.push(replacement);
    const revokedCurrent = revocations.find(revocation => revocation.state === 'current');
    if (revokedCurrent === undefined) changes.push({ change: 'created', kid: replacement.kid });
    else revokedCurrent.replacementKid = replacement.kid;
  }
  const revokedNext = revocations.find(revocation => revocation.state === 'next');
  if (revokedNext !== undefined) {
    // A fresh next key, published now and active no sooner than a full publish-ahead period on.
    const current = keys.find((key): key is ActiveTokenKey => key.state === 'current');
    if (current === undefined) throw new Error('the key ring has no current key');
    const replacement = newKey(await generate(), 'next', now, nextActivation(current, now));
    keys.push(replacement);
    revokedNext.replacementKid = replacement.kid;
  }

  for (;;) {
    const current = keys.find((key): key is ActiveTokenKey => key.state === 'current');
    if (current === undefined) throw new Error('the key ring has no current key');
    const next = keys.find((key): key is ActiveTokenKey => key.state === 'next');
    if (next === undefined) {
      if (now < current.activatesAt + TOKEN_KEY_CURRENT_MS - TOKEN_KEY_PUBLISH_AHEAD_MS) break;
      const published = newKey(await generate(), 'next', now, nextActivation(current, now));
      keys.push(published);
      changes.push({ change: 'published', kid: published.kid, activatesAt: published.activatesAt });
      continue;
    }
    if (now < next.activatesAt) break;
    const retired = retireKey(current, now);
    const activated = activateKey(next);
    keys = keys.map(key =>
      key.kid === current.kid ? retired : key.kid === next.kid ? activated : key
    );
    changes.push({ change: 'activated', kid: next.kid, retiredKid: current.kid });
  }

  for (const key of keys.filter(isRetiredKey)) {
    if (now < removalAt(key)) continue;
    changes.push({ change: 'removed', kid: key.kid, lastTokenExp: key.maxExp });
    tombstones.push({
      kid: key.kid,
      createdAt: key.createdAt,
      retiredAt: key.retiredAt,
    });
  }
  keys = keys.filter(key => !isRetiredKey(key) || now < removalAt(key));
  // A tombstone matters only while a live key overlaps it; the rest can be forgotten.
  tombstones = tombstones
    .filter(
      (tombstone, index) =>
        tombstones.findIndex(other => other.kid === tombstone.kid) === index &&
        keys.some(key => overlaps(key, tombstone))
    )
    .slice(-64);

  return { ring: { keys }, changes, revocations, tombstones };
}

/** When `advanceKeyRing` next has work, or now when a listed key is still in the ring. */
export function keyRingDueAt(
  ring: KeyRing,
  revokedKids: readonly string[],
  now: number,
  tombstones: readonly KeyTombstone[] = []
): number {
  const current = ring.keys.find((key): key is ActiveTokenKey => key.state === 'current');
  if (current === undefined || ring.keys.some(key => revokedKids.includes(key.kid))) return now;
  if (
    tombstones.some(
      tombstone =>
        revokedKids.includes(tombstone.kid) && ring.keys.some(key => overlaps(key, tombstone))
    )
  ) {
    return now;
  }
  const next = ring.keys.find((key): key is ActiveTokenKey => key.state === 'next');
  let due =
    next === undefined
      ? current.activatesAt + TOKEN_KEY_CURRENT_MS - TOKEN_KEY_PUBLISH_AHEAD_MS
      : next.activatesAt;
  for (const key of ring.keys) {
    if (isRetiredKey(key)) due = Math.min(due, removalAt(key));
  }
  return due;
}

/**
 * Raises a key's recorded latest `exp` after it signed a token expiring at `exp`. The value is
 * rounded up to a whole minute, so a busy signer persists it at most once a minute; the retired
 * key then stays published up to a minute longer. Returns whether the ring changed.
 */
export function recordSignedExp(ring: KeyRing, kid: string, exp: number): boolean {
  const key = ring.keys.find(candidate => candidate.kid === kid);
  const rounded = Math.ceil(exp / 60) * 60;
  if (key === undefined || rounded <= key.maxExp) return false;
  key.maxExp = rounded;
  return true;
}

/**
 * Raises each key of `next` to the latest `exp` `latest` records for it, so a ring built from an
 * older copy never forgets a token signed meanwhile.
 */
export function keepLatestSignedExp(next: KeyRing, latest: KeyRing): void {
  for (const key of next.keys) {
    const seen = latest.keys.find(candidate => candidate.kid === key.kid);
    if (seen !== undefined && seen.maxExp > key.maxExp) key.maxExp = seen.maxExp;
  }
}

/** Only public fields can cross the RPC boundary or enter a persisted document. */
export const PublicTokenJwkSchema = z.discriminatedUnion('kty', [
  z.strictObject({
    kty: Ed25519PublicJwkSchema.shape.kty,
    crv: Ed25519PublicJwkSchema.shape.crv,
    x: Ed25519PublicJwkSchema.shape.x,
    kid: Ed25519PublicJwkSchema.shape.kid,
    alg: z.literal(ACCESS_TOKEN_ALGORITHM),
    use: z.literal('sig'),
  }),
  MlDsa87PublicJwkSchema,
]);
export type TokenJwk = z.infer<typeof PublicTokenJwkSchema>;

/** The public keys verifiers accept: next, current and retired keys inside their grace period. */
export function publishedKeys(ring: KeyRing): TokenJwk[] {
  return ring.keys.map(key =>
    'alg' in key
      ? {
          kty: 'AKP',
          alg: 'ML-DSA-87',
          pub: key.pub,
          kid: key.kid,
          use: 'sig',
        }
      : {
          kty: 'OKP',
          crv: 'Ed25519',
          x: key.x,
          kid: key.kid,
          alg: ACCESS_TOKEN_ALGORITHM,
          use: 'sig',
        }
  );
}
