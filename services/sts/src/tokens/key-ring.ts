import { ACCESS_TOKEN_ALGORITHM, MlDsa87PublicJwkSchema } from '@kilocode/sts-contracts';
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

const Ed25519TokenKeyFieldsSchema = z.strictObject({
  kid: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  /**
   * The Ed25519 private key, PKCS#8, base64url; null once retired, since a retired key never
   * signs again. Never leaves the token signer object.
   */
  pkcs8: z.string().min(1).nullable(),
  /** The public key, base64url (JWK `x`). */
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.enum(['next', 'current', 'retired']),
  createdAt: z.number().int().nonnegative(),
  /** When a next key becomes current; when a current or retired key did. */
  activatesAt: z.number().int().nonnegative(),
  retiredAt: z.number().int().nonnegative().nullable(),
  /** Latest `exp` (seconds) of a token this key signed, rounded up to a whole minute; 0 for none. */
  maxExp: z.number().int().nonnegative(),
});

const MlDsa87TokenKeyFieldsSchema = z.strictObject({
  kid: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  alg: z.literal('ML-DSA-87'),
  /** Base64url JWK `priv`; null once retired, since a retired key never signs again. */
  priv: z.string().min(1).nullable(),
  /** Base64url JWK `pub` (RFC 9964 AKP). */
  pub: MlDsa87PublicJwkSchema.shape.pub,
  state: z.enum(['next', 'current', 'retired']),
  createdAt: z.number().int().nonnegative(),
  activatesAt: z.number().int().nonnegative(),
  retiredAt: z.number().int().nonnegative().nullable(),
  maxExp: z.number().int().nonnegative(),
});

const TokenKeyFieldsSchema = z.union([Ed25519TokenKeyFieldsSchema, MlDsa87TokenKeyFieldsSchema]);

export function hasPrivateKey(key: z.infer<typeof TokenKeyFieldsSchema>): boolean {
  return 'alg' in key ? key.priv !== null : key.pkcs8 !== null;
}

const TokenKeySchema = TokenKeyFieldsSchema.refine(
  key => !hasPrivateKey(key) === (key.state === 'retired'),
  { message: 'a retired key, and only a retired key, has no private key' }
);
export type TokenKey = z.infer<typeof TokenKeySchema>;

const KeyRingSchema = z.strictObject({ keys: z.array(TokenKeySchema).max(16) });
export type KeyRing = z.infer<typeof KeyRingSchema>;

/** A stored ring, which an earlier build may have written with a retired key's private key. */
const StoredKeyRingSchema = z.strictObject({ keys: z.array(TokenKeyFieldsSchema).max(16) });

/**
 * Reads the stored ring. A retired key that still holds its private key (stored before retired
 * keys dropped it) loses it here; `cleaned` says the ring must be written back.
 */
export function readStoredKeyRing(stored: unknown): { ring: KeyRing; cleaned: boolean } {
  const { keys } = StoredKeyRingSchema.parse(stored);
  let cleaned = false;
  for (const key of keys) {
    if (key.state === 'retired' && hasPrivateKey(key)) {
      if ('alg' in key) {
        key.priv = null;
      } else {
        key.pkcs8 = null;
      }
      cleaned = true;
    }
  }
  return { ring: KeyRingSchema.parse({ keys }), cleaned };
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
 * One emergency removal, audited as `ai.kilo.sts.token_key.revoked`: a listed kid, or the `next`
 * key dropped with its shard's listed current key (`same_ring`).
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

function newKey(generated: GeneratedKey, state: TokenKeyState, now: number, activatesAt: number) {
  return { ...generated, state, createdAt: now, activatesAt, retiredAt: null, maxExp: 0 };
}

/**
 * When a retired key leaves the key set: once its last token, or its retirement if later, is past
 * the verifier clock skew. No legitimate token verifies under it after that.
 */
function removalAt(key: TokenKey): number {
  return Math.max(key.maxExp * 1000, key.retiredAt ?? key.activatesAt) + TOKEN_KEY_RETIRED_GRACE_MS;
}

/**
 * When the next key is published: a publish-ahead period before the current key's 30 days end.
 * A key generated late (an object that slept through the date) still activates no sooner than a
 * full publish-ahead period after it was published.
 */
function nextActivation(current: TokenKey, now: number): number {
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
  let keys = ring.keys.map(key => ({ ...key }));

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
    const current = keys.find(key => key.state === 'current');
    if (current === undefined) throw new Error('the key ring has no current key');
    const replacement = newKey(await generate(), 'next', now, nextActivation(current, now));
    keys.push(replacement);
    revokedNext.replacementKid = replacement.kid;
  }

  for (;;) {
    const current = keys.find(key => key.state === 'current');
    if (current === undefined) throw new Error('the key ring has no current key');
    const next = keys.find(key => key.state === 'next');
    if (next === undefined) {
      if (now < current.activatesAt + TOKEN_KEY_CURRENT_MS - TOKEN_KEY_PUBLISH_AHEAD_MS) break;
      const published = newKey(await generate(), 'next', now, nextActivation(current, now));
      keys.push(published);
      changes.push({ change: 'published', kid: published.kid, activatesAt: published.activatesAt });
      continue;
    }
    if (now < next.activatesAt) break;
    current.state = 'retired';
    current.retiredAt = now;
    if ('alg' in current) {
      current.priv = null;
    } else {
      current.pkcs8 = null;
    }
    next.state = 'current';
    changes.push({ change: 'activated', kid: next.kid, retiredKid: current.kid });
  }

  for (const key of keys.filter(candidate => candidate.state === 'retired')) {
    if (now < removalAt(key)) continue;
    changes.push({ change: 'removed', kid: key.kid, lastTokenExp: key.maxExp });
    tombstones.push({
      kid: key.kid,
      createdAt: key.createdAt,
      retiredAt: key.retiredAt ?? key.activatesAt,
    });
  }
  keys = keys.filter(key => key.state !== 'retired' || now < removalAt(key));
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
  const current = ring.keys.find(key => key.state === 'current');
  if (current === undefined || ring.keys.some(key => revokedKids.includes(key.kid))) return now;
  if (
    tombstones.some(
      tombstone =>
        revokedKids.includes(tombstone.kid) && ring.keys.some(key => overlaps(key, tombstone))
    )
  ) {
    return now;
  }
  const next = ring.keys.find(key => key.state === 'next');
  let due =
    next === undefined
      ? current.activatesAt + TOKEN_KEY_CURRENT_MS - TOKEN_KEY_PUBLISH_AHEAD_MS
      : next.activatesAt;
  for (const key of ring.keys) {
    if (key.state === 'retired') due = Math.min(due, removalAt(key));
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
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: z.string().min(1),
    kid: z.string().min(1),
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
