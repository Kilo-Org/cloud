/**
 * Mutable foreground-unlock state for stored SSH keys, separated from the
 * `AppState` listener so account-boundary teardown can relock keys without
 * pulling in `react-native`.
 */
let unlocked = false;
let foreground = 0;
let pending: Promise<boolean> | null = null;

export function isKeyAccessUnlocked(): boolean {
  return unlocked;
}

export function setKeyAccessUnlocked(next: boolean): void {
  unlocked = next;
}

export function currentKeyAccessPeriod(): number {
  return foreground;
}

export function getPendingKeyAccess(): Promise<boolean> | null {
  return pending;
}

export function setPendingKeyAccess(next: Promise<boolean> | null): void {
  pending = next;
}

/**
 * Relocks stored SSH keys at an account boundary so the next signed-in user
 * cannot inherit a foreground biometric unlock granted to the previous user.
 */
export function resetKeyAccess(): void {
  unlocked = false;
  foreground += 1;
  pending = null;
}
