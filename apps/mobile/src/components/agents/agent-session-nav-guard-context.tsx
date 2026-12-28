import { createContext, type ReactNode, useCallback, useContext, useRef } from 'react';
import { useFocusEffect } from 'expo-router';

import { type AgentSessionNavGuardState } from '@/components/agents/agent-session-nav-guard';

const AgentSessionNavGuardContext = createContext<AgentSessionNavGuardState | null>(null);

/**
 * One guard state for a screen, so rapid taps on different session rows or
 * screen actions still push the session route at most once.
 */
export function AgentSessionNavGuardProvider({ children }: Readonly<{ children: ReactNode }>) {
  const guardRef = useRef<AgentSessionNavGuardState>({ lastPushAt: 0 });
  // One focus reset per screen: consumers mounting while the screen is already
  // focused must not re-arm the shared guard and let a second tap through.
  useFocusEffect(
    useCallback(() => {
      guardRef.current.lastPushAt = 0;
    }, [])
  );
  return (
    <AgentSessionNavGuardContext.Provider value={guardRef.current}>
      {children}
    </AgentSessionNavGuardContext.Provider>
  );
}

/**
 * Result of `useAgentSessionNavGuardState`: the active guard state plus whether
 * a screen provider owns it (and therefore owns the focus reset).
 */
export type AgentSessionNavGuardContextValue = {
  state: AgentSessionNavGuardState;
  hasProvider: boolean;
};

/**
 * The screen's shared guard state, or a hook-local fallback for consumers
 * rendered outside a provider. `hasProvider` tells the consumer whether the
 * provider already owns the focus reset.
 */
export function useAgentSessionNavGuardState(): AgentSessionNavGuardContextValue {
  const shared = useContext(AgentSessionNavGuardContext);
  const fallbackRef = useRef<AgentSessionNavGuardState>({ lastPushAt: 0 });
  return { state: shared ?? fallbackRef.current, hasProvider: shared !== null };
}
