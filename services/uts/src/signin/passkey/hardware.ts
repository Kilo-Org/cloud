import type { UtsConfig } from '../../env';
import type { ChallengeInput } from '../store';

/**
 * The opt-in step-up rule `UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY` (src/env.ts). It governs passkey
 * step-ups only: while it is on, a passkey step-up ceremony (the step-up page, the device and
 * consent approvals, the secret-CRUD confirmation) admits only a device-bound passkey, one
 * created without the backup-eligible flag, which WebAuthn fixes for the credential's life, so no
 * synced copy of it exists. A tier B gate that a recent sign-in passes (`recent_sign_in`) is not a
 * passkey step-up: the sign-in policy governs it, and this rule leaves it unchanged.
 *
 * The options list only device-bound passkeys, and an account holding none gets
 * `hardware_passkey_required` and no challenge (src/signin/passkey/store.ts). The verification
 * refuses twice: a stored passkey recorded as backup-eligible before its signature is checked, and
 * then an assertion whose own signed flags report backup eligibility (BE) or a backup (BS), so a
 * credential whose stored flag is stale or wrong fails closed too (WebAuthn section 7.2). Off,
 * every passkey of the account passes as before.
 */
type HardwareRule = Pick<UtsConfig, 'stepUpRequireHardwarePasskey'>;

/** Whether a stored passkey is device-bound: created without the backup-eligible flag. */
export function deviceBound(passkey: { backupEligible: boolean }): boolean {
  return passkey.backupEligible === false;
}

/** The step-up challenge's passkey filter under the rule; empty while the rule is off. */
export function stepUpPasskeyFilter(config: HardwareRule): Pick<ChallengeInput, 'deviceBoundOnly'> {
  return config.stepUpRequireHardwarePasskey === true ? { deviceBoundOnly: true } : {};
}

/**
 * Whether the rule refuses a step-up: a stored passkey by its recorded flag, or a verified
 * assertion by the BE and BS flags it signed.
 */
export function stepUpRefusesPasskey(
  config: HardwareRule,
  passkey: { backupEligible: boolean; backedUp?: boolean }
): boolean {
  return (
    config.stepUpRequireHardwarePasskey === true &&
    (!deviceBound(passkey) || passkey.backedUp === true)
  );
}
