import { useEffect } from 'react';
import { AppState } from 'react-native';

import { useAuth } from '@/lib/auth/auth-context';
import { startSshBackgroundSessions } from '@/lib/ssh/background';
import { reconnectDelayMs } from '@/lib/ssh/session/backoff';
import { setActiveSshAccountUserId } from '@/lib/ssh/session/owner';
import { rehydrateSshSessions } from '@/lib/ssh/session/rehydrate';
import { startSshReconnectTriggers } from '@/lib/ssh/session/reconnect-triggers';
import { sessionsRehydrated } from '@/lib/ssh/session/session-store';

const MAX_REHYDRATION_RETRIES = 3;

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
      return undefined;
    }
    setActiveSshAccountUserId(utsUserId);
    const lifecycle = { cancelled: false, inFlight: false };
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = async (): Promise<void> => {
      if (lifecycle.cancelled || lifecycle.inFlight) {
        return;
      }
      lifecycle.inFlight = true;
      try {
        await rehydrateSshSessions({ ownerUserId: utsUserId, authEpoch });
      } finally {
        lifecycle.inFlight = false;
      }
      if (lifecycle.cancelled || sessionsRehydrated() || retries >= MAX_REHYDRATION_RETRIES) {
        return;
      }
      retries += 1;
      timer = setTimeout(() => {
        timer = null;
        void run();
      }, reconnectDelayMs(retries));
    };
    const appStateSub = AppState.addEventListener('change', nextState => {
      if (
        nextState === 'active' &&
        !lifecycle.cancelled &&
        !sessionsRehydrated() &&
        timer === null
      ) {
        retries = 0;
        void run();
      }
    });
    void run();
    return () => {
      lifecycle.cancelled = true;
      appStateSub.remove();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [utsUserId, authEpoch, isSigningOut]);
  return null;
}
