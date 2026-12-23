/**
 * Mutable foreground-unlock state for stored SSH keys, separated from the
 * `AppState` listener so account-boundary teardown can relock keys without
 * pulling in `react-native`.
 */
export const biometricKeyState: {
  unlocked: boolean;
  foreground: number;
  pending: Promise<boolean> | null;
} = {
  unlocked: false,
  foreground: 0,
  pending: null,
};

/**
 * Relocks stored SSH keys at an account boundary so the next signed-in user
 * cannot inherit a foreground biometric unlock granted to the previous user.
 */
export function resetKeyAccess(): void {
  biometricKeyState.unlocked = false;
  biometricKeyState.foreground += 1;
  biometricKeyState.pending = null;
}
