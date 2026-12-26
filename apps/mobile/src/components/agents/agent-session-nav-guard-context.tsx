import { createContext, type ReactNode, useContext, useRef } from 'react';

import { type AgentSessionNavGuardState } from '@/components/agents/agent-session-nav-guard';

const AgentSessionNavGuardContext = createContext<AgentSessionNavGuardState | null>(null);

/**
 * One guard state for a screen, so rapid taps on different session rows or
 * screen actions still push the session route at most once.
 */
export function AgentSessionNavGuardProvider({ children }: Readonly<{ children: ReactNode }>) {
  const guardRef = useRef<AgentSessionNavGuardState>({ lastPushAt: 0 });
  return (
    <AgentSessionNavGuardContext.Provider value={guardRef.current}>
      {children}
    </AgentSessionNavGuardContext.Provider>
  );
}

/**
 * The screen's shared guard state, or a hook-local fallback for consumers
 * rendered outside a provider.
 */
export function useAgentSessionNavGuardState(): AgentSessionNavGuardState {
  const shared = useContext(AgentSessionNavGuardContext);
  const fallbackRef = useRef<AgentSessionNavGuardState>({ lastPushAt: 0 });
  return shared ?? fallbackRef.current;
}
