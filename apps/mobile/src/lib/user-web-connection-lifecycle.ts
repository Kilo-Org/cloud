import { type ConnectionLifecycleHooks } from '@kilocode/cloud-agent-sdk';
import { AppState, type AppStateStatus } from 'react-native';

import {
  getCommittedConnectivityStatus,
  subscribeCommittedConnectivityStatus,
} from '@/lib/hooks/use-offline-banner-state';

type NativeLifecycleSources = {
  getAppState: () => typeof AppState.currentState;
  onAppStateChange: (listener: (state: AppStateStatus) => void) => () => void;
};

const nativeLifecycleSources: NativeLifecycleSources = {
  getAppState: () => AppState.currentState,
  onAppStateChange: listener => {
    const subscription = AppState.addEventListener('change', listener);
    return () => {
      subscription.remove();
    };
  },
};

// A socket outlives short trips out of the app (app switcher, notification
// shade, a quick reply). After this delay in the background it closes, and no
// socket or ticket is opened until the app is active again, so a backgrounded
// app streams and renders nothing.
export const HIDDEN_SOCKET_PAUSE_DELAY_MS = 15_000;

export function createNativeUserWebConnectionLifecycleHooks(
  sources: NativeLifecycleSources = nativeLifecycleSources
): ConnectionLifecycleHooks {
  return {
    hiddenPauseDelayMs: HIDDEN_SOCKET_PAUSE_DELAY_MS,
    onVisibilityChange: (onResume, onHidden) => {
      let state = sources.getAppState();
      return sources.onAppStateChange(nextState => {
        const wasActive = state === 'active';
        const isActive = nextState === 'active';
        state = nextState;

        if (isActive && !wasActive) {
          onResume();
        } else if (!isActive && wasActive) {
          onHidden();
        }
      });
    },
    onOnline: onOnline => {
      // Subscribe to the app's committed connectivity store rather than raw
      // NetInfo, so recovery agrees with the banner and write gates. The
      // subscription is a baseline, not a recovery: only a later offline/unknown
      // → online transition resumes the socket.
      let previousStatus = getCommittedConnectivityStatus();
      return subscribeCommittedConnectivityStatus(() => {
        const status = getCommittedConnectivityStatus();
        if (status === 'online' && previousStatus !== 'online') {
          onOnline();
        }
        previousStatus = status;
      });
    },
  };
}
