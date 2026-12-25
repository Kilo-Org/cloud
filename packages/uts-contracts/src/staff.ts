/**
 * Shared operator staff-token constants and passkey step-up freshness policy. Kept in a leaf
 * module with no internal imports so scope/route contract files can reference it without cycles.
 */

import {
  UTS_STAFF_AUTHORIZATION_HEADER,
  UTS_STAFF_STEP_UP_MAX_AGE_SECONDS,
} from '@kilocode/sts-contracts';

/**
 * The header carrying the approving operator's own UTS access token on a staff route (the
 * signing-key removal, credential-recovery clear, and internal-read-proxy management routes read
 * the same header). Re-exported from `@kilocode/sts-contracts` so both contract packages share
 * one canonical spelling.
 */
export { UTS_STAFF_AUTHORIZATION_HEADER };

/**
 * The canonical staff passkey step-up freshness window, re-exported from `@kilocode/sts-contracts`
 * so UTS staff step-up contracts and STS verification share one definition.
 */
export { UTS_STAFF_STEP_UP_MAX_AGE_SECONDS };

/** The `amr` value of a passkey sign-in or step-up. */
export const UTS_PASSKEY_AMR = 'passkey';

/** Clock skew tolerated for a passkey `auth_time` just ahead of the current time. */
export const UTS_PASSKEY_CLOCK_SKEW_SECONDS = 60;

/**
 * Whether a passkey `auth_time` is fresh at `nowMs`: within `maxAgeMs`, allowing
 * {@link UTS_PASSKEY_CLOCK_SKEW_SECONDS} of future clock skew. Non-finite timestamps are stale.
 */
export function isFreshPasskeyAuthTimeMs(
  authTimeMs: number,
  maxAgeMs: number,
  nowMs: number
): boolean {
  if (!Number.isFinite(authTimeMs) || !Number.isFinite(nowMs)) return false;
  const clockSkewMs = UTS_PASSKEY_CLOCK_SKEW_SECONDS * 1_000;
  return authTimeMs <= nowMs + clockSkewMs && nowMs - authTimeMs <= maxAgeMs;
}

/**
 * Whether `amr` names a passkey sign-in whose `auth_time` is fresh at `nowSeconds`: signed in
 * within `maxAgeSeconds`, allowing 60 seconds of clock skew for an `auth_time` just ahead of
 * `nowSeconds` (an in-place step-up may advance it past `issued_at`, never far into the future).
 */
export function isFreshPasskeyAuth(
  amr: readonly string[] | undefined,
  authTimeSeconds: number | undefined,
  maxAgeSeconds: number,
  nowSeconds: number
): boolean {
  return (
    amr !== undefined &&
    amr.includes(UTS_PASSKEY_AMR) &&
    authTimeSeconds !== undefined &&
    isFreshPasskeyAuthTimeMs(authTimeSeconds * 1_000, maxAgeSeconds * 1_000, nowSeconds * 1_000)
  );
}
