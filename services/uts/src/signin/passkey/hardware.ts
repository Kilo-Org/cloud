/** Whether a stored passkey is device-bound: created without the backup-eligible flag. */
export function deviceBound(passkey: { backupEligible: boolean }): boolean {
  return passkey.backupEligible === false;
}
