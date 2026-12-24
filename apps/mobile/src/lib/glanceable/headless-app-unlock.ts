import { readStoredValue } from '@/lib/auth/secure-store-value';
import { APP_UNLOCK_ENABLED_KEY } from '@/lib/storage-keys';
import { reportSecureStoreFailure } from '@/lib/telemetry/secure-store-events';

/**
 * The outcome of the Biometric App Lock check a headless approval runs before
 * it settles any permission. `'locked'` means the user enabled the in-app lock,
 * so the approval must authenticate in the mounted app instead; `'unreadable'`
 * means the preference could not be read and the caller must fail closed.
 */
export type HeadlessAppUnlockGate = 'allowed' | 'locked' | 'unreadable';

/**
 * Whether a headless approval may answer a permission. The app's Biometric App
 * Lock gates the mounted React tree, but background contexts (the Android
 * ongoing-notification worker and the iOS Live Activity press) run outside it,
 * so they read the same stored preference the home widget checks. A failed read
 * is reported and fails closed rather than approving blind.
 */
export async function readHeadlessAppUnlockGate(): Promise<HeadlessAppUnlockGate> {
  try {
    const value = await readStoredValue(APP_UNLOCK_ENABLED_KEY);
    return value === 'enabled' ? 'locked' : 'allowed';
  } catch (error) {
    reportSecureStoreFailure('read', error);
    return 'unreadable';
  }
}
