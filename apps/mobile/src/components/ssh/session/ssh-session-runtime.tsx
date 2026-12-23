import { useEffect } from 'react';

import { useAuth } from '@/lib/auth/auth-context';
import { startSshBackgroundSessions } from '@/lib/ssh/background';
import { setActiveSshAccountUserId } from '@/lib/ssh/session/owner';
import { rehydrateSshSessions } from '@/lib/ssh/session/rehydrate';
import { startSshReconnectTriggers } from '@/lib/ssh/session/reconnect-triggers';

/**
 * Brings a dropped session back when the app returns to the foreground or the
 * network does, hands the Android background session notification its copy, and
 * adopts whatever the native registry kept from a previous JavaScript runtime
 * for the currently signed-in account. It renders nothing and mounts once per
 * signed-in app: a session outlives the screen that opened it, so neither can
 * live on that screen.
 */
export function SshSessionRuntime() {
  const { utsUserId, authEpoch, isSigningOut } = useAuth();

  useEffect(() => startSshReconnectTriggers(), []);
  useEffect(() => startSshBackgroundSessions(), []);
  useEffect(() => {
    if (isSigningOut || !utsUserId) {
      return;
    }
    setActiveSshAccountUserId(utsUserId);
    void rehydrateSshSessions({ ownerUserId: utsUserId, authEpoch });
  }, [utsUserId, authEpoch, isSigningOut]);
  return null;
}
