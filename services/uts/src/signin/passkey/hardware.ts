import type { UtsConfig } from '../../env';
import type { ChallengeInput } from '../store';

/**
 * The opt-in step-up rule `UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY` (src/env.ts). While it is on, a
 * passkey step-up (the step-up page, the device and consent approvals, the secret-CRUD
 * confirmation) admits only a device-bound passkey: one created without the backup-eligible flag,
 * which WebAuthn fixes for the credential's life, so no synced copy of it exists. The options list
 * only those passkeys, and an account holding none gets `hardware_passkey_required` and no
 * challenge (src/signin/passkey/store.ts). The verification refuses any other stored passkey
 * before its signature is checked, so an assertion from a passkey the options never offered
 * fails closed too. Off, every passkey of the account passes as before.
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

/** Whether the rule refuses this stored passkey's step-up assertion. */
export function stepUpRefusesPasskey(
  config: HardwareRule,
  passkey: { backupEligible: boolean }
): boolean {
  return config.stepUpRequireHardwarePasskey === true && !deviceBound(passkey);
}
