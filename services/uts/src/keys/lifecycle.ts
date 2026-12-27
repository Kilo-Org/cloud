import {
  Es384PublicJwkSchema,
  FEED_MAX_FUTURE_MS,
  feedOfFeedKid,
  signerOfOidcKid,
  signerOfTokenKid,
  UTS_SIGNER_KEYS_HOLD_MS,
  UtsOidcKidSchema,
  UtsPublicJwkSchema,
  UtsSignerIndexSchema,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { UTS_MAX_TOKEN_LIFETIME_SECONDS } from './claims';
import { Es384PrivateJwkSchema, PrivateJwkSchema, type KeyMaterial } from './ed25519';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * Design 5.7: each signing key signs for 30 days. The next key is created when its predecessor
 * starts to sign, so it is published for a full interval before its own first token.
 */
export const ROTATION_INTERVAL_MS = 30 * DAY_MS;

/** Design 5.7: a key is published at least 7 days before it signs its first token. */
export const NEXT_KEY_MIN_LEAD_MS = 7 * DAY_MS;

/**
 * Design 5.7: a retired key stays published until 10 minutes after the last token it signed
 * expires. The signer refuses any token that outlives the UTS maximum lifetime, so the last
 * token a key signed expires at most that long after the key retired.
 */
export const RETIRED_KEY_PUBLISHED_MS = UTS_MAX_TOKEN_LIFETIME_SECONDS * 1000 + 10 * MINUTE_MS;

const TimestampSchema = z.number().int().nonnegative();

const KeyMaterialShape = {
  kid: z.string().min(1),
  publicJwk: UtsPublicJwkSchema,
  privateJwk: PrivateJwkSchema,
};

/**
 * The tombstone floor of an emergency removal (design 5.7), shared with the revocation row: a
 * verifier may hold a key set for `UTS_SIGNER_KEYS_HOLD_MS` (24 hours) after its read, so the
 * removal receipt must answer a retry for at least that long, plus the head's 5-second skew.
 */
export const KID_REMOVAL_RECEIPT_MS = UTS_SIGNER_KEYS_HOLD_MS + FEED_MAX_FUTURE_MS;

/**
 * What an emergency removal leaves for the revocation feed (design 5.7): verifiers must reject
 * tokens under `kid` until `revokeUntil`, the time the last token it can have signed has been
 * expired for 10 minutes. The revocation feed writes this entry; until it exists, removal takes
 * the key out of the published set only.
 */
const KidRemovalSchema = z.strictObject({
  kid: z.string().min(1),
  signer: UtsSignerIndexSchema,
  removedAt: TimestampSchema,
  revokeUntil: TimestampSchema,
});
export type KidRemoval = z.infer<typeof KidRemovalSchema>;

/** When the receipt of `removal` may leave the signer object. */
export function removalReceiptUntil(removal: KidRemoval): number {
  return removal.removedAt + KID_REMOVAL_RECEIPT_MS;
}

const BaseSignerStateSchema = z.strictObject({
  signer: UtsSignerIndexSchema,
  /** The key that signs now. */
  current: z.strictObject({ ...KeyMaterialShape, activatedAt: TimestampSchema }),
  /** The published key that takes over at `activatesAt`. Every state has one. */
  next: z.strictObject({
    ...KeyMaterialShape,
    publishedAt: TimestampSchema,
    activatesAt: TimestampSchema,
  }),
  /** Keys that no longer sign. Only the public half is kept, until `publishedUntil`. */
  retired: z.array(
    z.strictObject({
      kid: z.string().min(1),
      publicJwk: UtsPublicJwkSchema,
      retiredAt: TimestampSchema,
      publishedUntil: TimestampSchema,
    })
  ),
  /**
   * The receipt of each emergency removal, stored with the key change it made and kept for
   * `KID_REMOVAL_RECEIPT_MS` (24 hours and 5 seconds after `removedAt`), so a repeated removal of
   * that `kid` answers the same entry long after the feed entry's own `revokeUntil`. A state
   * without a removal may leave the list out.
   */
  removed: z.array(KidRemovalSchema).default([]),
});

/** Everything a signer object keeps: one record in its KV storage (see `README.md`). */
export const SignerStateSchema = BaseSignerStateSchema.superRefine((state, ctx) => {
  let ringRole: 'token' | 'feed' | null = null;
  const validateKey = (
    path: (string | number)[],
    entry: { kid: string; publicJwk: UtsPublicJwk; privateJwk?: { kty: string } }
  ) => {
    if (
      signerOfOidcKid(entry.kid) !== null ||
      signerOfOidcKid(entry.publicJwk.kid) !== null ||
      entry.publicJwk.alg === 'ES384' ||
      entry.privateJwk?.kty === 'EC'
    ) {
      ctx.addIssue({
        code: 'custom',
        path,
        message: 'token/feed key ring must not hold an ES384 OIDC key',
      });
      return;
    }
    if (entry.kid !== entry.publicJwk.kid) {
      ctx.addIssue({
        code: 'custom',
        path,
        message: 'key kid must match its public JWK',
      });
    }
    const tokenSigner = signerOfTokenKid(entry.kid);
    const feedOwner = feedOfFeedKid(entry.kid);
    const owner = tokenSigner ?? feedOwner;
    if (owner !== state.signer) {
      ctx.addIssue({
        code: 'custom',
        path,
        message: 'key must belong to its owning signer',
      });
    }
    const role = tokenSigner !== null ? 'token' : feedOwner !== null ? 'feed' : null;
    if (role !== null) {
      if (ringRole === null) ringRole = role;
      else if (ringRole !== role) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: 'key ring must not mix token and feed keys',
        });
      }
    }
  };
  validateKey(['current'], state.current);
  validateKey(['next'], state.next);
  state.retired.forEach((entry, index) => validateKey(['retired', index], entry));
});

/** The persisted signer state: exactly the pre-forgotten shape, so a rollback to a release whose
 * strict schema knows no `forgotten` field still parses it. */
export type StoredSignerState = z.infer<typeof SignerStateSchema>;

/** KV key of the forgotten kids, kept apart from `SignerStateSchema` for rollback safety. */
export const FORGOTTEN_KIDS_KEY = 'forgotten-kids';

export const ForgottenKidSchema = z.strictObject({
  kid: z.string().min(1),
  until: TimestampSchema,
});
export type ForgottenKid = z.infer<typeof ForgottenKidSchema>;
export const ForgottenKidsSchema = z.array(ForgottenKidSchema);

/**
 * The in-memory signer state: the persisted shape plus the forgotten kids. A retired key that
 * left the published set stays listed here, by `kid` only, until `until`, while a verifier can
 * still hold it, so an emergency removal must still reach it and put it on the revocation feed.
 */
export type SignerState = StoredSignerState & { forgotten: ForgottenKid[] };

/** The persisted form of a state: the forgotten kids live under their own KV key, never here. */
export function storedSignerState(state: SignerState): StoredSignerState {
  return {
    signer: state.signer,
    current: state.current,
    next: state.next,
    retired: state.retired,
    removed: state.removed,
  };
}

/**
 * KV key of a signer's `ES384` OIDC key state. It is a record of its own, so `signer-state` keeps
 * the shape every earlier release parses and a rollback only stops using this one.
 */
export const OIDC_ES384_STATE_KEY = 'oidc-es384-state';

const OidcKeyMaterialShape = {
  kid: UtsOidcKidSchema,
  publicJwk: Es384PublicJwkSchema,
  privateJwk: Es384PrivateJwkSchema,
};

/**
 * The whole `ES384` OIDC key state: the signer state's shape with its forgotten kids inside. Every
 * key is a P-384 key under an OIDC kid of this signer, never a token key.
 */
export const OidcEs384StateSchema = BaseSignerStateSchema.extend({
  current: z.strictObject({ ...OidcKeyMaterialShape, activatedAt: TimestampSchema }),
  next: z.strictObject({
    ...OidcKeyMaterialShape,
    publishedAt: TimestampSchema,
    activatesAt: TimestampSchema,
  }),
  retired: z.array(
    z.strictObject({
      kid: UtsOidcKidSchema,
      publicJwk: Es384PublicJwkSchema,
      retiredAt: TimestampSchema,
      publishedUntil: TimestampSchema,
    })
  ),
  removed: z.array(KidRemovalSchema.extend({ kid: UtsOidcKidSchema })).default([]),
  forgotten: z.array(ForgottenKidSchema.extend({ kid: UtsOidcKidSchema })),
}).refine(
  state =>
    [state.current, state.next, ...state.retired].every(
      key => key.publicJwk.kid === key.kid && signerOfOidcKid(key.kid) === state.signer
    ) &&
    [state.current, state.next].every(
      ({ publicJwk, privateJwk }) => publicJwk.x === privateJwk.x && publicJwk.y === privateJwk.y
    ),
  'every key must match its kid, its signer and its private half'
);

export type GenerateKey = () => Promise<KeyMaterial>;

/**
 * A key change the signer makes, for its log line now and its audit event once the UTS audit
 * pipeline carries signer events (design 8.3). Every `kid` is public.
 */
export type SignerKeyEvent =
  | {
      type: 'rotated';
      signer: number;
      at: number;
      kid: string;
      retiredKid: string;
      nextKid: string;
    }
  | {
      type: 'removed';
      signer: number;
      at: number;
      kid: string;
      role: 'current' | 'next' | 'retired';
      /** The keys that sign now and next once the removal is done. */
      currentKid: string;
      nextKid: string;
    };

export type Advanced = { state: SignerState; events: SignerKeyEvent[] };

function nextKey(key: KeyMaterial, publishedAt: number, activatesAt: number): SignerState['next'] {
  return { ...key, publishedAt, activatesAt };
}

/**
 * A new object's keys: one that signs at once and the next one, so the key set lists both from
 * the start. No token exists yet, so the first key needs no lead.
 */
export async function bootstrapState(
  signer: number,
  now: number,
  generate: GenerateKey
): Promise<SignerState> {
  const [current, next] = await Promise.all([generate(), generate()]);
  return {
    signer,
    current: { ...current, activatedAt: now },
    next: nextKey(next, now, now + ROTATION_INTERVAL_MS),
    retired: [],
    removed: [],
    forgotten: [],
  };
}

/**
 * The time the state next changes on its own: a rotation, a retired key leaving, a forgotten key
 * ending, or a removal receipt ending.
 */
export function nextChangeAt(state: SignerState): number {
  return Math.min(
    state.next.activatesAt,
    ...state.retired.map(key => key.publishedUntil),
    ...state.forgotten.map(key => key.until),
    ...state.removed.map(removal => removalReceiptUntil(removal))
  );
}

/**
 * Applies every change due at `now`, in order: retired keys past their window leave the published
 * set but stay removable while a verifier can still hold them, forgotten keys and removal receipts
 * past the window a retry can still read leave, and a due next key becomes current while a new
 * next key is created to sign 30 days later. Returns the same state object when nothing is due.
 */
export async function advance(
  state: SignerState,
  now: number,
  generate: GenerateKey
): Promise<Advanced> {
  let result = state;
  const events: SignerKeyEvent[] = [];
  if (result.retired.some(key => key.publishedUntil <= now)) {
    result = {
      ...result,
      retired: result.retired.filter(key => key.publishedUntil > now),
      forgotten: [
        ...result.forgotten,
        ...result.retired
          .filter(key => key.publishedUntil <= now)
          .map(key => ({ kid: key.kid, until: key.publishedUntil + UTS_SIGNER_KEYS_HOLD_MS })),
      ],
    };
  }
  if (result.forgotten.some(key => key.until <= now)) {
    result = { ...result, forgotten: result.forgotten.filter(key => key.until > now) };
  }
  if (result.removed.some(removal => removalReceiptUntil(removal) <= now)) {
    result = {
      ...result,
      removed: result.removed.filter(removal => removalReceiptUntil(removal) > now),
    };
  }
  if (now >= result.next.activatesAt) {
    const { kid, publicJwk, privateJwk } = result.next;
    const created = await generate();
    events.push({
      type: 'rotated',
      signer: result.signer,
      at: now,
      kid,
      retiredKid: result.current.kid,
      nextKid: created.kid,
    });
    result = {
      ...result,
      current: { kid, publicJwk, privateJwk, activatedAt: now },
      next: nextKey(created, now, now + ROTATION_INTERVAL_MS),
      retired: [
        ...result.retired,
        {
          kid: result.current.kid,
          publicJwk: result.current.publicJwk,
          retiredAt: now,
          publishedUntil: now + RETIRED_KEY_PUBLISHED_MS,
        },
      ],
    };
  }
  return { state: result, events };
}

/** Published order: the current key, the next key, then retired keys. */
export function publishedKeys(state: SignerState): UtsPublicJwk[] {
  return [
    state.current.publicJwk,
    state.next.publicJwk,
    ...state.retired.map(key => key.publicJwk),
  ];
}

export type RemoveKeyResult =
  | { status: 'removed'; state: SignerState; removal: KidRemoval; event: SignerKeyEvent }
  /** `kid` was removed before; its stored receipt answers again, and nothing changes. */
  | { status: 'already_removed'; removal: KidRemoval }
  | { status: 'unknown_kid' };

/**
 * Emergency removal of one key (design 5.7).
 * - A removed current key is replaced at once by the published next key, which verifiers already
 *   hold, and a new next key is created to sign 30 days later.
 * - A removed next key is replaced by a new one, published at least 7 days before it signs.
 * - A removed retired key leaves the published set.
 * When the signer's storage itself is exposed, the operator removes the next key first and the
 * current key second: the second removal then promotes the key the first removal created.
 */
export async function removeKey(
  state: SignerState,
  kid: string,
  now: number,
  generate: GenerateKey
): Promise<RemoveKeyResult> {
  const receipt = state.removed.find(removal => removal.kid === kid);
  if (receipt !== undefined) return { status: 'already_removed', removal: receipt };
  let result: SignerState;
  let role: 'current' | 'next' | 'retired';
  if (state.retired.some(key => key.kid === kid)) {
    role = 'retired';
    result = { ...state, retired: state.retired.filter(key => key.kid !== kid) };
  } else if (state.forgotten.some(key => key.kid === kid)) {
    // No longer published, but a verifier that read the key set before can still hold it.
    role = 'retired';
    result = { ...state, forgotten: state.forgotten.filter(key => key.kid !== kid) };
  } else if (state.next.kid === kid) {
    role = 'next';
    const activatesAt = Math.max(
      state.current.activatedAt + ROTATION_INTERVAL_MS,
      now + NEXT_KEY_MIN_LEAD_MS
    );
    result = { ...state, next: nextKey(await generate(), now, activatesAt) };
  } else if (state.current.kid === kid) {
    role = 'current';
    const { kid: newKid, publicJwk, privateJwk } = state.next;
    result = {
      ...state,
      current: { kid: newKid, publicJwk, privateJwk, activatedAt: now },
      next: nextKey(await generate(), now, now + ROTATION_INTERVAL_MS),
    };
  } else {
    return { status: 'unknown_kid' };
  }
  const removal: KidRemoval = {
    kid,
    signer: state.signer,
    removedAt: now,
    revokeUntil: now + RETIRED_KEY_PUBLISHED_MS,
  };
  return {
    status: 'removed',
    state: { ...result, removed: [...result.removed, removal] },
    removal,
    event: {
      type: 'removed',
      signer: state.signer,
      at: now,
      kid,
      role,
      currentKid: result.current.kid,
      nextKid: result.next.kid,
    },
  };
}
