import { useEffect } from 'react';

import { setAppLockStatus } from '@/lib/app-lock-state';
import { useAppUnlock } from '@/lib/app-unlock-context';

/**
 * Hands the unlock provider's status to the code outside React that waits for
 * it. It mounts at the app root, so an action that arrives while signed out reads
 * the real status too, and before every other child of the provider, so their
 * effects read the status of the same commit.
 */
export function AppLockStatusPublisher(): null {
  const { status } = useAppUnlock();
  useEffect(() => {
    setAppLockStatus(status);
  }, [status]);
  return null;
}
