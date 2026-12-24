import { useEffect } from 'react';

import { setAppLockStatus } from '@/lib/app-lock-state';
import {
  setArtifactsProviderLock,
  setArtifactsProviderUnlocked,
} from '@/lib/artifacts/artifact-provider-native';
import { BACKGROUND_LOCK_MS, useAppUnlock } from '@/lib/app-unlock-context';

/**
 * Hands the unlock provider's status to the code outside React that waits for
 * it. It mounts at the app root, so an action that arrives while signed out reads
 * the real status too, and before every other child of the provider, so their
 * effects read the status of the same commit.
 */
export function AppLockStatusPublisher(): null {
  const { status, enabled } = useAppUnlock();
  useEffect(() => {
    setAppLockStatus(status);
  }, [status]);
  useEffect(() => {
    setArtifactsProviderUnlocked(status === 'unlocked');
  }, [status]);
  useEffect(() => {
    if (status === 'preference-loading') {
      return;
    }
    setArtifactsProviderLock(enabled, BACKGROUND_LOCK_MS);
  }, [enabled, status]);
  return null;
}
