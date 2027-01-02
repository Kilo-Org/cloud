import { useCallback, useSyncExternalStore } from 'react';

import { useUserWebConnection } from '@/components/agents/user-web-connection-provider';
import { isHomeFixtureConnectionLost, subscribeHomeFixture } from '@/lib/home-fixture';

/**
 * Reactive binding to the shared user-web-connection transport
 * readiness. Used by `useActiveSessions` to flip its `refetchInterval`
 * between 10s (offline) and disabled (connected). Concurrent consumers
 * share one subscription per connection.
 */
export function useUserWebConnectionState(): boolean {
  const connection = useUserWebConnection();
  const subscribe = useCallback(
    (listener: () => void) => connection.onConnectionChange(listener),
    [connection]
  );
  return useSyncExternalStore(subscribe, () => connection.isConnected());
}

type UserWebConnectionHealth = {
  isConnected: boolean;
  reconnectExhausted: boolean;
};

/**
 * Reactive binding to both user-web transport signals: readiness and
 * reconnect exhaustion. Readiness keeps driving the automatic
 * `Reconnecting…` / `Connecting…` labels; exhaustion drives the explicit
 * recovery UI (`Connection lost` + `Retry`).
 */
export function useUserWebConnectionHealth(): UserWebConnectionHealth {
  const connection = useUserWebConnection();
  const subscribeConnection = useCallback(
    (listener: () => void) => connection.onConnectionChange(listener),
    [connection]
  );
  const subscribeReconnectExhaustion = useCallback(
    (listener: () => void) => connection.onReconnectExhaustionChange(listener),
    [connection]
  );
  const isConnected = useSyncExternalStore(subscribeConnection, () => connection.isConnected());
  const reconnectExhausted = useSyncExternalStore(subscribeReconnectExhaustion, () =>
    connection.isReconnectExhausted()
  );
  // Dev-only `home-fixture/connection-lost` link (`home-fixture.ts`).
  const fixtureLost = useSyncExternalStore(subscribeHomeFixture, isHomeFixtureConnectionLost);
  if (fixtureLost) {
    return { isConnected: false, reconnectExhausted: true };
  }
  return { isConnected, reconnectExhausted };
}
