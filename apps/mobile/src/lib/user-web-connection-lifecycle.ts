import { type ConnectionLifecycleHooks } from '@kilocode/cloud-agent-sdk';
import { AppState, type AppStateStatus } from 'react-native';

import {
  getCommittedConnectivityStatus,
  subscribeCommittedConnectivityStatus,
} from '@/lib/hooks/use-offline-banner-state';
import { type BannerState } from '@/lib/offline-banner-state';

type NativeLifecycleSources = {
  getAppState: () => typeof AppState.currentState;
  onAppStateChange: (listener: (state: AppStateStatus) => void) => () => void;
  getConnectivityStatus: () => BannerState;
  onConnectivityChange: (listener: () => void) => () => void;
};

const nativeLifecycleSources: NativeLifecycleSources = {
  getAppState: () => AppState.currentState,
  onAppStateChange: listener => {
    const subscription = AppState.addEventListener('change', listener);
    return () => {
      subscription.remove();
    };
  },
  getConnectivityStatus: getCommittedConnectivityStatus,
  onConnectivityChange: subscribeCommittedConnectivityStatus,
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
      // The committed connectivity store only notifies on state changes, and
      // the state read at subscription is the baseline: the first notification
      // is an edge away from it, not a replay. Only an offline/unknown → online
      // transition is a real recovery. Firing on the baseline re-entered the
      // SDK metadata-recovery retry on every failed open (the hook is
      // re-registered per failure), an endless retry loop that kept the
      // skeleton up and never surfaced the terminal load error.
      let previousStatus = sources.getConnectivityStatus();
      return sources.onConnectivityChange(() => {
        const status = sources.getConnectivityStatus();
        // Resume only on a real recovery: offline → online, or the first
        // online after an unknown boot. Never while unknown, and never on
        // unknown → offline.
        if (status === 'online' && (previousStatus === 'offline' || previousStatus === 'unknown')) {
          onOnline();
        }
        previousStatus = status;
      });
    },
  };
}
