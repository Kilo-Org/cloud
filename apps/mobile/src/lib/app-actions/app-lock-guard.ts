// The one admission question every entry point of a `StartAgent` action asks
// before it resolves data, confirms the run, or sends the create.
//
// Kept beside the action path rather than in the provider so the dispatcher,
// the headless create, and the native replay read the same gate without
// importing React. The stored switch is loaded on demand: the unlock provider
// owns its read at launch, and a caller that already knows the status never
// touches keychain storage.

import { getAppLockStatus } from '@/lib/app-lock-state';
import { i18n } from '@/i18n';
import { APP_UNLOCK_ENABLED_KEY } from '@/lib/storage-keys';
import { reportSecureStoreFailure } from '@/lib/telemetry/secure-store-events';

import { type AppActionResult } from './app-action-contract';

/**
 * Whether the device lock currently blocks a `StartAgent` run.
 *
 * While the preference is still loading, read the stored switch and fail closed
 * if it is enabled or unreadable. An absent or disabled value behaves like the
 * documented default and lets the run proceed.
 */
export async function isStartAgentBlockedByAppLock(): Promise<boolean> {
  const current = getAppLockStatus();
  if (current === 'locked') {
    return true;
  }
  if (current === 'unlocked') {
    return false;
  }
  try {
    const { readStoredValue } = await import('@/lib/auth/secure-store-value');
    return (await readStoredValue(APP_UNLOCK_ENABLED_KEY)) === 'enabled';
  } catch (error) {
    reportSecureStoreFailure('read', error);
    return true;
  }
}

/** The retryable refusal reported while the device lock stands. */
export function appLockedRefusal(): AppActionResult {
  return {
    ok: false,
    action: 'StartAgent',
    retryable: true,
    code: 'app-locked',
    message: i18n.t('preferences.biometricUnlock'),
  };
}
