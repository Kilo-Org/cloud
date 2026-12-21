/**
 * Shared operator staff-token constants and passkey step-up freshness policy. Kept in a leaf
 * module with no internal imports so scope/route contract files can reference it without cycles.
 */

import { UTS_STAFF_AUTHORIZATION_HEADER } from '@kilocode/sts-contracts';

/**
 * The header carrying the approving operator's own UTS access token on a staff route (the
 * signing-key removal, credential-recovery clear, and internal-read-proxy management routes read
 * the same header). Re-exported from `@kilocode/sts-contracts` so both contract packages share
 * one canonical spelling.
 */
export { UTS_STAFF_AUTHORIZATION_HEADER };

/** The `amr` value of a passkey sign-in or step-up. */
export const UTS_PASSKEY_AMR = 'passkey';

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
    authTimeSeconds <= nowSeconds + 60 &&
    nowSeconds - authTimeSeconds <= maxAgeSeconds
  );
}
