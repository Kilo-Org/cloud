import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { playIntegrityCallerDecodeRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  native_admission_challenges,
  native_attested_keys,
  play_integrity_decode_budget,
} from '@kilocode/db/schema';
import { eq, and, lt, isNull, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  appAttestClientDataHash,
  verifyAppleAttestation,
  verifyAppleAssertion,
} from './native-admission-apple';
import type { AppleAttestError } from './native-admission-apple';
import { verifyPlayIntegrity } from './native-admission-google';
import type { PlayIntegrityDiagnostics, PlayIntegrityError } from './native-admission-google';
import { checkFirewallRateLimit } from './firewall-rate-limit';
import {
  countAdmissionCondition,
  reportAdmissionRefusalOnce,
  rollAdmissionWindowIfNeeded,
} from './native-admission-counters';
import {
  ADMISSION_RECOVERY_UNKNOWN_KEY,
  DEV_SENTINEL_PAYLOAD,
  type AdmissionKind,
  type AdmissionPayload,
  type AdmissionPlatform,
  type AdmissionRecoveryHint,
} from '@kilocode/app-shared/auth';

export { DEV_SENTINEL_PAYLOAD } from '@kilocode/app-shared/auth';
export type { AdmissionKind, AdmissionPayload, AdmissionPlatform } from '@kilocode/app-shared/auth';

// ── Expected-condition telemetry ───────────────────────────────────────────

export {
  countAdmissionCondition,
  resetAdmissionCountersForTests,
  rollAdmissionWindowIfNeeded,
} from './native-admission-counters';

/**
 * Counts one cross-user attested-key collision and sends the throttled
 * per-event report. Every route that catches `KeyCollisionError` calls this:
 * the count keeps the per-window volume, while the throttled report survives
 * an aggregate window this instance never closes.
 */
export function reportAttestedKeyCollision(): void {
  countAdmissionCondition('native_attested_key_cross_user_collision');
  countAdmissionCondition('native_admission_refused');
  reportAdmissionRefusalOnce('native_attested_key_cross_user_collision');
}

// ── Challenge lifecycle ────────────────────────────────────────────────────

export const CHALLENGE_EXPIRY_MS = 2 * 60 * 1000; // 2 minutes
const CHALLENGE_RATE_LIMIT_ID = 'native-admission-challenge';

/**
 * Issue a server-side challenge for native admission.
 *
 * Runs the shared `checkFirewallRateLimit` per client IP, matching the email
 * sign-in rate-limit pattern, so the whole app keeps one check-and-report path.
 * Only an answer that permits the caller issues a challenge: a limited caller
 * is refused, and so is a limiter that could not be consulted. The shared
 * helper reports both an unconfigured rule and a limiter that could not be
 * evaluated through one throttled reporter.
 */
export async function issueAdmissionChallenge(
  request: Request,
  ipAddress: string
): Promise<{ challenge: string; expiresIn: number }> {
  const limit = await checkFirewallRateLimit(CHALLENGE_RATE_LIMIT_ID, {
    source: 'native_admission_challenge',
    request,
    rateLimitKey: `native-challenge:${ipAddress}`,
  });

  if (limit !== 'allowed') {
    throw new ChallengeRateLimitError();
  }

  const challenge = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + CHALLENGE_EXPIRY_MS);

  await db.insert(native_admission_challenges).values({
    challenge,
    expires_at: expiresAt.toISOString(),
  });

  return { challenge, expiresIn: Math.floor(CHALLENGE_EXPIRY_MS / 1000) };
}

export class ChallengeRateLimitError extends Error {
  constructor() {
    super('Too many challenges');
    this.name = 'ChallengeRateLimitError';
  }
}

// ── Admission payload validation ───────────────────────────────────────────

/**
 * Longest `payload` string the admission wire contract accepts, in characters
 * of the base64 form the client sends.
 *
 * Chosen from the size of a real device proof plus headroom: an App Attest
 * attestation object with either documented certificate chain shape stays well
 * inside this limit, and a Play Integrity verdict is a JWE of similar size.
 */
export const MAX_ADMISSION_PAYLOAD_CHARS = 16 * 1024;

/**
 * Why the admission gate refused a request body. Every value names a shape
 * rule that failed, never a field value, so a telemetry record built from it
 * carries no client-supplied string. `absent` means the body had no
 * `admission` field at all; every other value means the field was supplied and
 * failed that rule.
 */
export type AdmissionMissingReason =
  | 'absent'
  | 'not_an_object'
  | 'platform_invalid'
  | 'kind_invalid'
  | 'challenge_missing'
  | 'challenge_invalid'
  | 'payload_missing'
  | 'payload_oversized'
  | 'payload_invalid'
  | 'key_id_missing'
  | 'key_id_invalid';

/** Server challenges are 32 random bytes in base64url; the bound leaves headroom. */
const MAX_ADMISSION_CHALLENGE_CHARS = 128;
/** Apple credential IDs are 32 bytes; both base64 alphabets stay well under this. */
const MAX_ADMISSION_KEY_ID_CHARS = 256;
const ADMISSION_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ADMISSION_KEY_ID_PATTERN = /^[A-Za-z0-9+/=_-]{1,256}$/;
/**
 * A Play Integrity token is either a classic compact JWE (five base64url
 * segments) or an opaque Standard Integrity token. Both are non-empty
 * base64url segments joined by single dots; a real verdict is far longer
 * than this floor.
 */
const PLAY_INTEGRITY_PAYLOAD_PATTERN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const MIN_PLAY_INTEGRITY_PAYLOAD_CHARS = 100;

/**
 * Cheap structural check for a Play Integrity token (classic compact JWE or
 * opaque Standard Integrity token). Enforced both at payload classification
 * and directly inside `verifyAndroidAdmission` so malformed tokens never spend
 * either a per-caller or global decode slot.
 */
function isStructurallyValidPlayIntegrityToken(payload: string): boolean {
  return (
    payload.length >= MIN_PLAY_INTEGRITY_PAYLOAD_CHARS &&
    payload.length <= MAX_ADMISSION_PAYLOAD_CHARS &&
    PLAY_INTEGRITY_PAYLOAD_PATTERN.test(payload)
  );
}

export type AdmissionClassification =
  | { ok: true; payload: AdmissionPayload }
  | { ok: false; reason: AdmissionMissingReason };

/** Apple credential IDs are 32 bytes: 43 base64url chars unpadded, 44 standard chars padded. */
const APPLE_KEY_ID_BYTES = 32;

/**
 * The one spelling every stored attested key id takes: unpadded base64url.
 * Accepts either base64 alphabet, padded or not, and returns null unless the
 * value decodes to exactly 32 bytes in a canonical spelling. Two spellings
 * of the same 32 bytes must never again store as two rows.
 */
export function canonicalAttestedKeyId(keyId: string): string | null {
  if (keyId.length === 0 || keyId.length > MAX_ADMISSION_KEY_ID_CHARS) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(keyId)) return null;
  const bytes = Buffer.from(keyId, 'base64');
  if (bytes.length !== APPLE_KEY_ID_BYTES) return null;
  const canonical = bytes.toString('base64url');
  const unpadded = keyId.replace(/=+$/, '');
  if (unpadded !== canonical && unpadded !== bytes.toString('base64').replace(/=+$/, '')) {
    return null;
  }
  return canonical.length === 43 ? canonical : null;
}

/**
 * Every stored spelling a key id may still be found under, deduplicated:
 * canonical unpadded base64url first, then padded base64url, padded standard
 * base64, and unpadded standard base64. Rows written before canonicalization
 * may carry any of the four, so a lookup must ask for all of them — asking
 * for only two would let the same key bytes settle under a second account
 * through a spelling nobody queried.
 */
export function attestedKeyIdAliases(keyId: string): string[] {
  const canonical = canonicalAttestedKeyId(keyId);
  if (canonical === null) return [keyId];
  const bytes = Buffer.from(canonical, 'base64url');
  const paddedStandard = bytes.toString('base64');
  return [
    ...new Set([canonical, `${canonical}=`, paddedStandard, paddedStandard.replace(/=+$/, '')]),
  ];
}

/**
 * Classify the admission payload received from the client against the wire
 * contract. This is the single shape rule `requireAdmissionPayload` applies;
 * it additionally names the rule that failed.
 */
export function classifyAdmissionPayload(raw: unknown): AdmissionClassification {
  if (raw === undefined) return { ok: false, reason: 'absent' };
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'not_an_object' };
  const obj = raw as Record<string, unknown>;

  // Length is checked before the other shape rules so the aggregate counter
  // built on this reason keeps firing for every oversized payload, whatever
  // else about it is wrong. This preserves the pre-existing counter semantics.
  const rawPayload = obj['payload'];
  if (typeof rawPayload === 'string' && rawPayload.length > MAX_ADMISSION_PAYLOAD_CHARS) {
    return { ok: false, reason: 'payload_oversized' };
  }

  const platform = obj['platform'];
  if (platform !== 'ios' && platform !== 'android') {
    return { ok: false, reason: 'platform_invalid' };
  }

  const kind = obj['kind'];
  if (kind !== 'attestation' && kind !== 'assertion') {
    return { ok: false, reason: 'kind_invalid' };
  }

  const challenge = obj['challenge'];
  if (typeof challenge !== 'string' || !challenge) {
    return { ok: false, reason: 'challenge_missing' };
  }
  // Bounds before any indexed DB work: an out-of-contract challenge never
  // reaches a lookup.
  if (
    challenge.length > MAX_ADMISSION_CHALLENGE_CHARS ||
    !ADMISSION_CHALLENGE_PATTERN.test(challenge)
  ) {
    return { ok: false, reason: 'challenge_invalid' };
  }

  const payload = obj['payload'];
  if (typeof payload !== 'string' || !payload) {
    return { ok: false, reason: 'payload_missing' };
  }

  // An Android proof is a Play Integrity token: dot-joined base64url
  // segments. Anything else cannot decode, so it is refused here instead
  // of spending a Play Integrity decode (a quota'd provider call) on it. The
  // non-production sentinel keeps its exact spelling; the gate below still
  // only honors it outside production.
  if (
    platform === 'android' &&
    payload !== DEV_SENTINEL_PAYLOAD &&
    !isStructurallyValidPlayIntegrityToken(payload)
  ) {
    return { ok: false, reason: 'payload_invalid' };
  }

  const keyId = obj['keyId'];
  if (platform === 'ios' && (typeof keyId !== 'string' || !keyId)) {
    return { ok: false, reason: 'key_id_missing' };
  }
  if (
    typeof keyId === 'string' &&
    keyId &&
    (keyId.length > MAX_ADMISSION_KEY_ID_CHARS || !ADMISSION_KEY_ID_PATTERN.test(keyId))
  ) {
    return { ok: false, reason: 'key_id_invalid' };
  }
  // An iOS key id must canonicalize to its one stored spelling (unpadded
  // base64url of exactly 32 bytes); every other shape is refused here, before
  // any lookup or insert could store a second spelling of the same key.
  const canonicalKeyId =
    platform === 'ios' && typeof keyId === 'string' ? canonicalAttestedKeyId(keyId) : undefined;
  if (platform === 'ios' && canonicalKeyId === null) {
    return { ok: false, reason: 'key_id_invalid' };
  }

  return {
    ok: true,
    payload: {
      platform,
      kind,
      challenge,
      payload,
      keyId:
        platform === 'ios'
          ? (canonicalKeyId ?? undefined)
          : typeof keyId === 'string'
            ? keyId
            : undefined,
    },
  };
}

// ── Admission gate ─────────────────────────────────────────────────────────

/**
 * The proof a native request must carry. Token issuance is attested-device
 * only: a missing or malformed `admission` field is refused, never admitted.
 * There is no legacy, report, or disabled mode — the only exception is the
 * non-production sentinel below, which no production request can reach.
 */
export function requireAdmissionPayload(
  body: Record<string, unknown>,
  onMissing?: (reason: AdmissionMissingReason) => void
): AdmissionPayload | undefined {
  rollAdmissionWindowIfNeeded(Date.now());

  const result = classifyAdmissionPayload(body['admission']);
  if (!result.ok) {
    // A payload longer than the contract accepts is aggregated as
    // native_admission_oversized.
    if (result.reason === 'payload_oversized') {
      countAdmissionCondition('native_admission_oversized');
    }
    onMissing?.(result.reason);
    return undefined;
  }
  return result.payload;
}

function isDevSentinel(admission: AdmissionPayload): boolean {
  return (
    process.env.NODE_ENV !== 'production' &&
    getEnvVariable('NATIVE_ADMISSION_DEV_SENTINEL') === 'true' &&
    admission.payload === DEV_SENTINEL_PAYLOAD
  );
}

// ── Async attestation / assertion verification ─────────────────────────────

/**
 * The one recovery a refused admission names, when the client can repair the
 * refusal itself. Only an iOS assertion whose key id this database has never
 * seen qualifies: the device holds a stored key id that was never persisted
 * here, so dropping it and attesting a new key is the fix.
 *
 * Nothing else gets a hint. A malformed or invalid attestation, an invalid or
 * replayed assertion, a stale sign count, a negative Play Integrity verdict, a
 * missing proof, and a key already bound to another account are all refusals
 * the client must not paper over with a new key.
 */
export type { AdmissionRecoveryHint };

/**
 * Fixed, log-safe reason a verifier refused a proof. Each value names the rule
 * that failed, never the values compared: no key id, nonce, digest, sign count,
 * or Google verdict string can reach a log record through it.
 */
export type AdmissionRefusalReason =
  | 'challenge_unknown_or_expired'
  | 'key_id_missing'
  | 'attestation_invalid_format'
  | 'attestation_cert_chain_invalid'
  | 'attestation_rp_id_mismatch'
  | 'attestation_nonce_mismatch'
  | 'attestation_key_id_mismatch'
  | 'assertion_key_unknown'
  | 'assertion_invalid'
  | 'assertion_stale_or_replayed'
  | 'integrity_token_invalid'
  | 'integrity_nonce_mismatch'
  | 'integrity_package_mismatch'
  | 'integrity_app_not_recognized'
  | 'integrity_cert_digest_mismatch'
  | 'integrity_device_not_recognized'
  | 'integrity_kind_unsupported';

/**
 * Where a refusal was decided. `apple` and `play_integrity` ran a platform
 * verifier; `challenge` failed before any verifier ran.
 */
export type AdmissionRefusalSource = 'challenge' | 'apple' | 'play_integrity';

/**
 * The log-safe description of a refusal. It is deliberately separate from the
 * wire response: `errorCode` stays what shipped clients read, and this detail
 * is what telemetry consumes.
 */
export type AdmissionRefusalDetail = {
  reason: AdmissionRefusalReason;
  source: AdmissionRefusalSource;
  /** The platform the parsed payload declared. */
  proofPlatform: AdmissionPlatform;
  /** The proof shape from the payload, for an Apple or Android refusal. */
  proofKind?: AdmissionKind;
  /** Allowlisted Play Integrity classification, on an Android refusal only. */
  android?: PlayIntegrityDiagnostics;
};

/** The one refusal code an admission verifier returns. */
export const ADMISSION_REQUIRED = 'ADMISSION_REQUIRED' as const;

/**
 * A refused admission proof. `recovery` is set only for the unknown-key case
 * above; every other refusal leaves it undefined so the wire response stays
 * exactly what it was. `detail` is for telemetry only and never serialized to
 * the client.
 *
 * `errorCode` stays `string` rather than the literal above: the route writes it
 * straight into the response body, and a caller that branches on it must keep
 * accepting a code this module did not name.
 */
export type AdmissionRefusal = {
  ok: false;
  errorCode: string;
  recovery?: AdmissionRecoveryHint;
  detail: AdmissionRefusalDetail;
};

export type VerifyAdmissionOk = {
  ok: true;
  /** Platform that verified */
  platform: AdmissionPlatform;
  /**
   * The keyId for the attested/asserted key. Absent when the platform has no
   * persistent key to track, which means the caller persists nothing.
   */
  keyId?: string;
  /** DER-encoded SPKI public key (base64) — set on attestation only */
  publicKey?: string;
  /** Sign count from the assertion authenticator data — set on assertion only */
  signCount?: number;
  /**
   * The userId that owns this key (from DB row) — set when the key id is already
   * bound to an account (attestation or assertion)
   */
  existingKeyUserId?: string;
  /**
   * True when verification already wrote the assertion's `sign_count`,
   * `last_used_at`, canonical key id, and duplicate cleanup. Persistence only
   * needs to enforce key ownership and can skip the redundant writes.
   */
  assertionPersisted?: boolean;
};

export type VerifyAdmissionOptions = {
  /**
   * Platform-observed caller address (from `callerAddressFromHeaders`). Scopes
   * the per-caller Play Integrity decode cap so one caller cannot exhaust the
   * project-wide daily decode budget for other callers. Defaults to `'unknown'`
   * when omitted.
   */
  callerAddress?: string;
};

/**
 * Perform full async admission verification BEFORE user settlement.
 *
 * Must be called before createOrUpdateUser in the token route so that:
 * - Failed admission never leaves a settled user.
 * - Keys are written after the user id exists (via the token route after
 *   successful settlement).
 *
 * Atomically consumes the challenge, so a caller that retries a refusal must
 * fetch a fresh challenge. On provider infrastructure errors, throws so the
 * caller can surface a 5xx.
 *
 * Returns the key data to persist after settlement, or a refusal carrying the
 * recovery hint when the client may produce a new proof.
 */
export async function verifyAdmissionAsync(
  admission: AdmissionPayload,
  options?: VerifyAdmissionOptions
): Promise<VerifyAdmissionOk | AdmissionRefusal> {
  // Atomically consume the challenge
  const now = new Date().toISOString();
  const [consumed] = await db
    .update(native_admission_challenges)
    .set({ consumed_at: now })
    .where(
      and(
        eq(native_admission_challenges.challenge, admission.challenge),
        gt(native_admission_challenges.expires_at, now),
        isNull(native_admission_challenges.consumed_at)
      )
    )
    .returning();

  if (!consumed) {
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'challenge_unknown_or_expired',
        source: 'challenge',
        proofPlatform: admission.platform,
      },
    };
  }

  if (isDevSentinel(admission)) {
    // Android shape on purpose: no key id means nothing is persisted and the
    // device session is created without an attested-key binding.
    return { ok: true, platform: 'android' };
  }

  // The payload validator admits exactly these two platforms, so the dispatch
  // is total.
  return admission.platform === 'ios'
    ? verifyAppleAdmission(admission)
    : verifyAndroidAdmission(admission, options?.callerAddress);
}

// ── Apple (iOS) admission ──────────────────────────────────────────────────

type AttestedKeyExecutor = typeof db | DrizzleTransaction;

type AttestedKeyRow = typeof native_attested_keys.$inferSelect;

/**
 * Every row stored under any spelling of one key id, resolved to a single
 * deterministic owner row. Rows are read with `findMany` over every alias
 * spelling because `findFirst` would silently pick an arbitrary spelling:
 *
 * - rows owned by different accounts are a cross-user collision and throw
 *   `KeyCollisionError` immediately, whichever spelling a caller presented;
 * - rows owned by one account resolve to the canonical-spelling row when
 *   present, else the first row sorted by `key_id`, and `maxSignCount` is
 *   the watermark across all of them, so no spelling can replay a count a
 *   sibling row already spent.
 *
 * `row` carries `sign_count` overwritten with that watermark. Callers that
 * advance the counter or persist the key migrate the duplicate spellings
 * onto the picked row (see the assertion path and `persistAttestedKey`).
 */
async function findAttestedKeyResolution(
  executor: AttestedKeyExecutor,
  keyId: string,
  platform: AdmissionPlatform
): Promise<
  | {
      row: AttestedKeyRow;
      rows: AttestedKeyRow[];
      maxSignCount: number;
      canonicalKeyId: string;
    }
  | undefined
> {
  // Look up by every stored spelling so a row written before
  // canonicalization still resolves its key.
  // Materialize a single native Promise: Drizzle's QueryPromise invokes execute() on every
  // .then()/.catch(), so returning it directly would run the query twice when overlapped.
  const rows = await executor.query.native_attested_keys.findMany({
    where: and(
      inArray(native_attested_keys.key_id, attestedKeyIdAliases(keyId)),
      eq(native_attested_keys.platform, platform)
    ),
  });
  if (rows.length === 0) return undefined;
  if (new Set(rows.map(row => row.kilo_user_id)).size > 1) {
    throw new KeyCollisionError();
  }
  const sorted = [...rows].sort((a, b) => (a.key_id < b.key_id ? -1 : a.key_id > b.key_id ? 1 : 0));
  const canonicalKeyId = canonicalAttestedKeyId(keyId) ?? keyId;
  const picked =
    sorted.find(row => row.key_id === canonicalKeyId) ??
    sorted.reduce((a, b) => (a.key_id <= b.key_id ? a : b));
  const maxSignCount = Math.max(...sorted.map(row => row.sign_count));
  return {
    row: { ...picked, sign_count: maxSignCount },
    rows: sorted,
    maxSignCount,
    canonicalKeyId,
  };
}

/**
 * Delete every resolved row except `keepKeyId`. Runs only after the kept
 * row's conditional sign-count update (or consolidation update) has landed,
 * so the watermark sits on the surviving row before its duplicates go.
 */
async function deleteAttestedKeyDuplicates(
  executor: AttestedKeyExecutor,
  rows: AttestedKeyRow[],
  keepKeyId: string,
  platform: AdmissionPlatform
): Promise<void> {
  for (const row of rows) {
    if (row.key_id === keepKeyId) continue;
    await executor
      .delete(native_attested_keys)
      .where(
        and(
          eq(native_attested_keys.key_id, row.key_id),
          eq(native_attested_keys.platform, platform),
          eq(native_attested_keys.kilo_user_id, row.kilo_user_id)
        )
      );
  }
}

/**
 * Consolidate every resolved row onto one canonical row: the canonical
 * row when present, else the deterministically picked row renamed to the
 * canonical spelling in the same update. The kept row takes
 * `maxSignCount` across all of them, then the duplicate spellings are
 * deleted. Returns the surviving row's `key_id` (the canonical spelling
 * whenever one exists). A single canonical row needs no writes.
 */
async function consolidateAttestedKeyRows(
  executor: AttestedKeyExecutor,
  resolution: {
    rows: AttestedKeyRow[];
    maxSignCount: number;
    canonicalKeyId: string;
  },
  platform: AdmissionPlatform
): Promise<string> {
  const { rows, maxSignCount, canonicalKeyId } = resolution;
  const target =
    rows.find(row => row.key_id === canonicalKeyId) ??
    rows.reduce((a, b) => (a.key_id <= b.key_id ? a : b));
  if (rows.length === 1 && target.key_id === canonicalKeyId) return target.key_id;
  const monotonicSignCount = sql`GREATEST(${native_attested_keys.sign_count}, ${maxSignCount})`;
  await executor
    .update(native_attested_keys)
    .set(
      target.key_id === canonicalKeyId
        ? { sign_count: monotonicSignCount }
        : { key_id: canonicalKeyId, sign_count: monotonicSignCount }
    )
    .where(
      and(
        eq(native_attested_keys.key_id, target.key_id),
        eq(native_attested_keys.platform, platform),
        eq(native_attested_keys.kilo_user_id, target.kilo_user_id)
      )
    );
  await deleteAttestedKeyDuplicates(executor, rows, target.key_id, platform);
  return canonicalKeyId;
}

/** Whether `error` (or a cause it wraps) is a Postgres unique violation. */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current !== null && typeof current === 'object') {
    if ('code' in current && current.code === '23505') return true;
    if (!('cause' in current)) return false;
    current = current.cause;
  }
  return false;
}

/**
 * Fixed reasons for each attestation verifier error. A lookup table keeps the
 * two enums from drifting: a new verifier error fails type checking here rather
 * than silently reporting an unmapped value.
 */
const ATTESTATION_REFUSAL_REASONS: Record<AppleAttestError, AdmissionRefusalReason> = {
  INVALID_ATTEST_FORMAT: 'attestation_invalid_format',
  CERT_CHAIN_INVALID: 'attestation_cert_chain_invalid',
  RP_ID_MISMATCH: 'attestation_rp_id_mismatch',
  NONCE_MISMATCH: 'attestation_nonce_mismatch',
  KEY_ID_MISMATCH: 'attestation_key_id_mismatch',
};

async function verifyAppleAdmission(
  admission: AdmissionPayload
): Promise<VerifyAdmissionOk | AdmissionRefusal> {
  const { kind, challenge, payload, keyId } = admission;

  if (!keyId) {
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'key_id_missing',
        source: 'apple',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // Every key id from here on is the canonical spelling; a direct caller that
  // bypassed classification keeps its raw spelling (no canonical form exists).
  const canonicalKeyId = canonicalAttestedKeyId(keyId) ?? keyId;

  if (kind === 'attestation') {
    // Start the lazy query before crypto. An invalid attestation still answers
    // before an ownership lookup failure, and never needs the lookup result.
    const existingKey = findAttestedKeyResolution(db, canonicalKeyId, 'ios').then(
      resolution => resolution?.row
    );
    void existingKey.catch(() => undefined);
    const result = await verifyAppleAttestation(payload, challenge, canonicalKeyId);

    if (!result.ok) {
      // The error is a fixed server-side enum, so the per-cause metric stays
      // bounded — one metric per reason, like the Play Integrity counters.
      countAdmissionCondition(`apple_attestation_failed:${result.error}`);
      return {
        ok: false,
        errorCode: ADMISSION_REQUIRED,
        detail: {
          reason: ATTESTATION_REFUSAL_REASONS[result.error],
          source: 'apple',
          proofPlatform: admission.platform,
          proofKind: kind,
        },
      };
    }

    return {
      ok: true,
      platform: 'ios',
      keyId: canonicalKeyId,
      publicKey: result.publicKeySpkiBase64,
      existingKeyUserId: (await existingKey)?.kilo_user_id,
    };
  }

  // kind === 'assertion': verify against existing key
  // Must have an existing attested key (under any spelling). The resolution
  // throws `KeyCollisionError` when spellings of these bytes are owned by
  // different accounts, and otherwise picks one deterministic row plus the
  // `max(sign_count)` watermark across every spelling.
  const resolution = await findAttestedKeyResolution(db, canonicalKeyId, 'ios');
  const existingKey = resolution?.row;

  if (!existingKey) {
    // The device holds a key id this database has never seen — the usual shape
    // of an attestation that never reached the server. Name the recovery so the
    // client can drop that id and attest a new key once. No other refusal gets
    // this hint, and the assertion itself was never verified, so nothing here
    // is weakened by telling the client to re-attest.
    countAdmissionCondition('apple_assertion_unknown_key');
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      recovery: ADMISSION_RECOVERY_UNKNOWN_KEY,
      detail: {
        reason: 'assertion_key_unknown',
        source: 'apple',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // Cross-user key collision already threw above; the caller still checks
  // ownership after settlement (we return the existing user id for that check).

  const assertionResult = await verifyAppleAssertion(
    appAttestClientDataHash(challenge),
    payload,
    existingKey.public_key
  );

  if (!assertionResult.ok) {
    countAdmissionCondition(`apple_assertion_failed:${assertionResult.error}`);
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'assertion_invalid',
        source: 'apple',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // Watermark first, when duplicates exist: an asserted count at or below
  // the highest count any spelling already spent is stale or replayed,
  // whatever the surviving row's own count is. Refuse before any migration
  // or delete runs. A single row needs no pre-check — the conditional
  // UPDATE below is its atomic gate.
  if (resolution.rows.length > 1 && assertionResult.signCount <= resolution.maxSignCount) {
    countAdmissionCondition('apple_assertion_stale_or_replayed');
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'assertion_stale_or_replayed',
        source: 'apple',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // The surviving row is the canonical row when one spelling already holds
  // it, else the deterministically picked row, which this same conditional
  // update renames to the canonical spelling. Duplicate spellings are
  // deleted only after that update lands (below), so the asserted count is
  // on the surviving row before any duplicate goes.
  const targetRow = resolution.rows.find(row => row.key_id === canonicalKeyId) ?? existingKey;
  const storedKeyId = targetRow.key_id;

  // Atomic monotonic sign-count gate. The check and the update are a single
  // conditional UPDATE requiring sign_count < assertion count, so two
  // concurrent assertions cannot both accept the same count and a lower or
  // equal count can never overwrite a higher stored count. Zero updated rows
  // means the assertion is stale or replayed — refuse admission. A legacy
  // row is rewritten to the canonical spelling in this same update.
  let updatedKey: { key_id: string } | undefined;
  try {
    const now = new Date().toISOString();
    [updatedKey] = await db
      .update(native_attested_keys)
      .set(
        storedKeyId === canonicalKeyId
          ? { sign_count: assertionResult.signCount, last_used_at: now }
          : { key_id: canonicalKeyId, sign_count: assertionResult.signCount, last_used_at: now }
      )
      .where(
        and(
          eq(native_attested_keys.key_id, storedKeyId),
          eq(native_attested_keys.platform, 'ios'),
          eq(native_attested_keys.kilo_user_id, existingKey.kilo_user_id),
          lt(native_attested_keys.sign_count, assertionResult.signCount)
        )
      )
      .returning({ key_id: native_attested_keys.key_id });
  } catch (error) {
    // A canonical row appeared concurrently: the rewrite collides on the PK.
    if (isUniqueViolation(error)) throw new KeyCollisionError();
    throw error;
  }

  if (!updatedKey) {
    countAdmissionCondition('apple_assertion_stale_or_replayed');
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'assertion_stale_or_replayed',
        source: 'apple',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // The asserted count now sits on the surviving row (renamed to the
  // canonical spelling in that same update when it was legacy); every
  // other spelling of these bytes for this account goes.
  await deleteAttestedKeyDuplicates(db, resolution.rows, targetRow.key_id, 'ios');

  return {
    ok: true,
    platform: 'ios',
    keyId: canonicalKeyId,
    signCount: assertionResult.signCount,
    existingKeyUserId: existingKey.kilo_user_id,
    assertionPersisted: true,
  };
}

// ── Android (Play Integrity) admission ─────────────────────────────────────

/**
 * Fixed reasons for each Play Integrity verdict error. Same contract as the
 * attestation table: a new verifier error fails type checking here.
 */
const INTEGRITY_REFUSAL_REASONS: Record<PlayIntegrityError, AdmissionRefusalReason> = {
  INVALID_TOKEN: 'integrity_token_invalid',
  NONCE_MISMATCH: 'integrity_nonce_mismatch',
  PACKAGE_MISMATCH: 'integrity_package_mismatch',
  APP_NOT_RECOGNIZED: 'integrity_app_not_recognized',
  CERT_DIGEST_MISMATCH: 'integrity_cert_digest_mismatch',
  DEVICE_NOT_RECOGNIZED: 'integrity_device_not_recognized',
};

/**
 * The project-wide daily cap on web Play Integrity decodes, one budget day
 * being the Pacific day Google resets its quota on. A decode is charged
 * before Google is called and never refunded, whatever the verdict: the cap
 * bounds how much unauthenticated traffic can spend of Google's quota.
 */
export const PLAY_INTEGRITY_DECODE_BUDGET_CAP = 2000;

/**
 * Per-caller cap on Play Integrity decodes within one 24-hour window (2.5% of
 * the daily project-wide cap). Checked before `reservePlayIntegrityDecode` so
 * one unauthenticated IP cannot exhaust the global decode budget for other
 * users, while remaining generous for legitimate Android users on shared NATs
 * (refresh tokens do not consume Play Integrity decodes).
 */
export const PLAY_INTEGRITY_CALLER_DECODE_CAP = 50;

/** Fixed window length for the per-caller Play Integrity decode cap (24 hours). */
export const PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS = 24 * 60 * 60;

/** The web budget day: the database's Pacific date, shared by every isolate. */
const PACIFIC_BUDGET_DAY = sql`(now() at time zone 'America/Los_Angeles')::date`;

/**
 * One caller spent its Play Integrity decode allowance for the current window.
 * A typed, retryable 429 refusal thrown before the global daily budget is
 * charged, so one caller cannot exhaust decodes for legitimate callers.
 */
export class PlayIntegrityCallerRateLimitError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('Too many Play Integrity decode attempts for this caller');
    this.name = 'PlayIntegrityCallerRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * The day's decode budget is spent. A typed, retryable fault — never an
 * `ADMISSION_REQUIRED` refusal of the device: the caller answers 503 with the
 * seconds until the Pacific day rolls over.
 */
export class PlayIntegrityDecodeBudgetExhaustedError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('Play Integrity decode budget spent for today');
    this.name = 'PlayIntegrityDecodeBudgetExhaustedError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Seconds from now until the next Pacific midnight, asked of the database that owns the budget day. */
async function secondsUntilPacificMidnight(): Promise<number> {
  const result = await db.execute(
    sql`select floor(extract(epoch from ((date_trunc('day', now() at time zone 'America/Los_Angeles') + interval '1 day') at time zone 'America/Los_Angeles' - now())))::int as seconds`
  );
  const [row] = z.array(z.object({ seconds: z.coerce.number() })).parse(result.rows);
  return Math.max(1, row?.seconds ?? 1);
}

/**
 * Atomically charge one Play Integrity decode against the caller's fixed-window
 * Redis allowance before touching the global daily budget. Keyed by a SHA-256
 * digest of the normalized caller address and window bucket so IPv6 colons
 * never collide with key delimiters, raw IPs stay out of Redis keys, and each
 * window self-heals on rollover. Fails closed (throws) on Redis errors or
 * invalid replies so an outage cannot open an uncapped path to the global cap.
 */
async function reservePlayIntegrityCallerDecode(
  callerAddress?: string
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const now = Date.now();
  const windowMs = PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS * 1000;
  const bucket = Math.floor(now / windowMs);
  const retryAfterSeconds = Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000));
  const normalizedCaller = callerAddress?.trim() || 'unknown';
  const digest = createHash('sha256').update(normalizedCaller).digest('hex');
  const key = playIntegrityCallerDecodeRedisKey(digest, bucket);

  const redis = await getRedisClient();
  const result = await redis
    .multi()
    .incr(key)
    .expire(key, PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS * 2)
    .exec();
  const count = Array.isArray(result) ? result[0] : undefined;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
    throw new Error('Play Integrity caller decode limiter returned an invalid Redis reply');
  }
  if (count > PLAY_INTEGRITY_CALLER_DECODE_CAP) {
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true };
}

/**
 * Atomically charge one decode against today's Pacific-day budget. True when
 * the charge landed; false once the day's cap is spent, charged by no one.
 */
async function reservePlayIntegrityDecode(): Promise<boolean> {
  const budget = play_integrity_decode_budget;
  const rows = await db
    .insert(budget)
    .values({ budget_day: PACIFIC_BUDGET_DAY, decodes: 1 })
    .onConflictDoUpdate({
      target: budget.budget_day,
      set: { decodes: sql`${budget.decodes} + 1` },
      setWhere: sql`${budget.decodes} < ${PLAY_INTEGRITY_DECODE_BUDGET_CAP}`,
    })
    .returning({ decodes: budget.decodes });
  return rows.length !== 0;
}

async function verifyAndroidAdmission(
  admission: AdmissionPayload,
  callerAddress?: string
): Promise<VerifyAdmissionOk | AdmissionRefusal> {
  const { kind, challenge, payload } = admission;

  // Android sends Play Integrity tokens with kind 'assertion' per the plan.
  if (kind !== 'assertion') {
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'integrity_kind_unsupported',
        source: 'play_integrity',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // Reject structurally invalid tokens before charging either the per-caller
  // allowance or the global daily Play Integrity decode budget.
  if (!isStructurallyValidPlayIntegrityToken(payload)) {
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: 'integrity_token_invalid',
        source: 'play_integrity',
        proofPlatform: admission.platform,
        proofKind: kind,
      },
    };
  }

  // Enforce the per-caller decode cap BEFORE charging the global daily budget
  // so one caller cannot exhaust the project-wide quota for legitimate users.
  const callerCharge = await reservePlayIntegrityCallerDecode(callerAddress);
  if (!callerCharge.allowed) {
    countAdmissionCondition('play_integrity_caller_decode_rate_limited');
    throw new PlayIntegrityCallerRateLimitError(callerCharge.retryAfterSeconds);
  }

  // Charge the decode budget before Google decodes anything. An exhausted
  // budget is a retryable 503 (typed, with the Pacific-midnight Retry-After),
  // never a refusal of this device, and the charge is kept on any verdict.
  if (!(await reservePlayIntegrityDecode())) {
    countAdmissionCondition('play_integrity_decode_budget_spent');
    throw new PlayIntegrityDecodeBudgetExhaustedError(await secondsUntilPacificMidnight());
  }

  // verifyPlayIntegrity throws on infrastructure faults — caller must
  // catch and surface as 5xx. Every refusal verdict it returns is counted
  // there on its own reason metric, so the admission layer adds no second
  // count: each counted refusal is reported exactly once.
  const result = await verifyPlayIntegrity(payload, challenge);

  if (!result.ok) {
    return {
      ok: false,
      errorCode: ADMISSION_REQUIRED,
      detail: {
        reason: INTEGRITY_REFUSAL_REASONS[result.error],
        source: 'play_integrity',
        proofPlatform: admission.platform,
        proofKind: kind,
        android: result.diagnostics,
      },
    };
  }

  // Android Play Integrity tokens are per-request — no persistent key
  // tracking. The result carries no key id, so the caller persists nothing.
  return { ok: true, platform: 'android' };
}

// ── Key persistence (after settlement) ─────────────────────────────────────

/**
 * Persist an attested key after user settlement.
 *
 * For attestation: inserts a new key row.
 * For assertion, verification has already atomically persisted `sign_count`
 * and `last_used_at` and cleaned up duplicate spellings in
 * `verifyAppleAdmission`; when `assertionPersisted` is true, persistence only
 * enforces key ownership. Direct signCount-only callers still refresh
 * `last_used_at` here.
 *
 * Cross-user collision: if the keyId already exists for a different user,
 * refuses the insert/update.
 *
 * `executor` defaults to `db`. Pass a transaction when key persistence must be
 * atomic with device session creation.
 */
export async function persistAttestedKey(
  userId: string,
  verification: VerifyAdmissionOk,
  executor: typeof db | DrizzleTransaction = db
): Promise<void> {
  if (verification.platform === 'android') return;

  // A result without a key id has nothing to persist. Every verifier that
  // reaches here carries one. Only the canonical spelling is ever inserted;
  // a direct caller with no canonical form keeps its raw spelling.
  const { keyId } = verification;
  if (keyId === undefined) return;
  if (verification.assertionPersisted) {
    // Verification already persisted sign_count and last_used_at atomically
    // and cleaned up duplicate spellings; only ownership remains to enforce.
    if (verification.existingKeyUserId !== userId) {
      throw new KeyCollisionError();
    }
    return;
  }
  const canonicalKeyId = canonicalAttestedKeyId(keyId) ?? keyId;

  if (verification.publicKey !== undefined) {
    // A row under any spelling already holds these key bytes: this sign-in
    // proceeds only when every such row belongs to this user, and inserts
    // nothing. The resolution throws on a cross-user collision; same-user
    // duplicate spellings consolidate onto the canonical row here.
    const existing = await findAttestedKeyResolution(
      executor,
      canonicalKeyId,
      verification.platform
    );
    if (existing) {
      if (existing.row.kilo_user_id !== userId) {
        // The caller is the single reporting point: the route that catches this
        // error counts the refusal and sends one throttled per-event report
        // through reportAttestedKeyCollision, so reporting here would duplicate it.
        throw new KeyCollisionError();
      }
      try {
        await consolidateAttestedKeyRows(executor, existing, verification.platform);
      } catch (error) {
        if (isUniqueViolation(error)) throw new KeyCollisionError();
        throw error;
      }
      return;
    }
    // Attestation: insert the new key. `RETURNING` says whether this call
    // inserted it; the ownership read runs only on conflict, when an existing
    // row decided the outcome.
    const [inserted] = await executor
      .insert(native_attested_keys)
      .values({
        key_id: canonicalKeyId,
        kilo_user_id: userId,
        platform: verification.platform,
        public_key: verification.publicKey,
        sign_count: 0,
        attested_at: new Date().toISOString(),
      })
      .onConflictDoNothing()
      .returning({ kilo_user_id: native_attested_keys.kilo_user_id });

    if (inserted === undefined) {
      // The key id already exists: this sign-in proceeds only when the
      // existing rows belong to this user (cross-user collision check in the
      // resolution throws first).
      const raced = await findAttestedKeyResolution(
        executor,
        canonicalKeyId,
        verification.platform
      );

      if (!raced || raced.row.kilo_user_id !== userId) {
        throw new KeyCollisionError();
      }
      try {
        await consolidateAttestedKeyRows(executor, raced, verification.platform);
      } catch (error) {
        if (isUniqueViolation(error)) throw new KeyCollisionError();
        throw error;
      }
    }
  } else if (verification.signCount !== undefined) {
    // Assertion: refresh last_used_at only. The sign count was already bumped
    // atomically during verification; never rewrite it here so a stale
    // assertion cannot regress a newer count beyond the consolidation max
    // below. The ownership predicate is preserved.
    const now = new Date().toISOString();
    const resolution = await findAttestedKeyResolution(
      executor,
      canonicalKeyId,
      verification.platform
    );
    if (resolution) {
      if (resolution.row.kilo_user_id !== userId) {
        throw new KeyCollisionError();
      }
      // Verification already consolidated in the normal flow; this makes a
      // direct caller consolidate duplicate spellings onto the canonical
      // row at the cross-spelling max before refreshing it.
      let survivingKeyId: string;
      try {
        survivingKeyId = await consolidateAttestedKeyRows(
          executor,
          resolution,
          verification.platform
        );
      } catch (error) {
        if (isUniqueViolation(error)) throw new KeyCollisionError();
        throw error;
      }
      await executor
        .update(native_attested_keys)
        .set({ last_used_at: now })
        .where(
          and(
            eq(native_attested_keys.key_id, survivingKeyId),
            eq(native_attested_keys.platform, verification.platform),
            eq(native_attested_keys.kilo_user_id, userId)
          )
        );
      return;
    }
    // No row resolved (verification ran elsewhere): fall back to refreshing
    // every spelling for this user, as before.
    await executor
      .update(native_attested_keys)
      .set({
        last_used_at: now,
      })
      .where(
        and(
          inArray(native_attested_keys.key_id, attestedKeyIdAliases(canonicalKeyId)),
          eq(native_attested_keys.platform, verification.platform),
          eq(native_attested_keys.kilo_user_id, userId)
        )
      );
  }
}

export class KeyCollisionError extends Error {
  constructor() {
    super('Attested key already belongs to a different user');
    this.name = 'KeyCollisionError';
  }
}

// ── Cleanup ────────────────────────────────────────────────────────────────

/** Rows one expired-challenge delete statement removes at most. */
export const ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE = 5_000;
/** Delete statements one cleanup run issues at most. */
export const ADMISSION_CHALLENGE_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete expired admission challenges in bounded, indexed batches. Called by
 * the cron jobs. Uses the existing `expires_at` index and counts deleted rows
 * from `rowCount` instead of materializing them through `RETURNING`.
 */
export async function cleanupExpiredAdmissionChallenges(): Promise<number> {
  const cutoff = new Date().toISOString();
  let deleted = 0;
  for (let batch = 0; batch < ADMISSION_CHALLENGE_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${native_admission_challenges}
      WHERE challenge = ANY (ARRAY(
        SELECT challenge FROM ${native_admission_challenges}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
