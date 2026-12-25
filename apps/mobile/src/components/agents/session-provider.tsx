import { type ReactNode, useContext, useEffect, useRef } from 'react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { type KiloSessionId, type SessionManager } from '@kilocode/cloud-agent-sdk';
import { useLocalSearchParams } from 'expo-router';
import { parseParam } from '@/lib/route-params';
import {
  createMobileAgentSessionManager,
  type InitialCatalogSession,
  type MobileAgentSessionManager,
} from '@/components/agents/mobile-session-manager';
import {
  registerLiveSessionManager,
  unregisterLiveSessionManager,
} from '@/components/agents/live-session-manager-registry';
import { useUserWebConnection } from '@/components/agents/user-web-connection-provider';
import { SessionManagerContext } from '@/components/agents/session-manager-context';
import {
  getAuthenticatedOwner,
  isCurrentOwner,
  subscribeAuthenticatedOwner,
} from '@/lib/context-scope';

type AgentSessionProviderProps = {
  children: ReactNode;
  organizationId?: string;
  /**
   * The account resolved from the encrypted read cache on a cold start whose
   * live owner is not confirmed yet — the API is unreachable, so the route
   * cannot confirm the credentials. The live owner always wins; a restored id
   * only keeps this manager alive while the same credentials still own it.
   */
  restoredUserId?: string;
  /** Set when the route opens a session just cloned onto a remote CLI. */
  clonedSessionId?: KiloSessionId;
  /** Route-level metadata already fetched for this session, if fresh. */
  initialCatalogSession?: InitialCatalogSession;
};

export function AgentSessionProvider({
  children,
  organizationId,
  restoredUserId,
  clonedSessionId,
  initialCatalogSession,
}: Readonly<AgentSessionProviderProps>) {
  const userWebConnection = useUserWebConnection();
  const storeRef = useRef(createStore());
  const managerRef = useRef<MobileAgentSessionManager | null>(null);
  // Route metadata that has already been handed to the manager. Compared by
  // value because the route recomputes the object on every render, so only a
  // genuinely new observation is seeded into the mounted manager.
  const seededCatalogSession = useRef<InitialCatalogSession | undefined>(undefined);
  // Capture the owner before the manager is created so its resolved-delivery
  // failure memory is scoped to this account. The route keys the provider on
  // the owner, so a new account gets a new manager; the scope falls back to the
  // restored id only while the live owner is unconfirmed, and `?? ''` makes the
  // manager skip the memory if neither is known.
  const owner = useRef(getAuthenticatedOwner()).current;
  const scopeUserId = owner.userId ?? restoredUserId ?? '';
  const previousSeed = seededCatalogSession.current;
  if (managerRef.current === null) {
    managerRef.current = createMobileAgentSessionManager({
      store: storeRef.current,
      userWebConnection,
      organizationId,
      userId: scopeUserId,
      clonedSessionId,
      initialCatalogSession,
    });
    seededCatalogSession.current = initialCatalogSession;
  } else if (
    initialCatalogSession !== undefined &&
    (previousSeed === undefined ||
      previousSeed.sessionId !== initialCatalogSession.sessionId ||
      previousSeed.row !== initialCatalogSession.row ||
      previousSeed.updatedAt !== initialCatalogSession.updatedAt)
  ) {
    managerRef.current.seedCatalogSession(initialCatalogSession);
    seededCatalogSession.current = initialCatalogSession;
  }

  // The provider only mounts on the agent-chat route, so the route's session id
  // is the session this manager owns. Publishing it lets the front-approval
  // orchestrator answer through this live connection instead of attaching a
  // second one to a relay that allows a single owner per session.
  const params = useLocalSearchParams<{ 'session-id'?: string | string[] }>();
  const sessionId = parseParam(params['session-id']);

  useEffect(() => {
    if (sessionId === null) {
      return undefined;
    }
    const manager = managerRef.current;
    if (manager === null) {
      return undefined;
    }
    const handle = { manager, store: storeRef.current };
    registerLiveSessionManager(sessionId, handle);
    return () => {
      unregisterLiveSessionManager(sessionId, handle);
    };
  }, [sessionId]);

  useEffect(() => {
    const manager = managerRef.current;
    // Ownership revocation must destroy the manager; a restored scope keeps it
    // alive only while the captured credentials are still current.
    const retire = () => {
      if (scopeUserId === '' || !isCurrentOwner(owner)) {
        manager?.destroy();
      }
    };
    const unsubscribe = subscribeAuthenticatedOwner(retire);
    retire();
    return () => {
      unsubscribe();
      manager?.destroy();
    };
  }, [owner, scopeUserId]);

  return (
    <JotaiProvider store={storeRef.current}>
      <SessionManagerContext.Provider value={managerRef.current}>
        {children}
      </SessionManagerContext.Provider>
    </JotaiProvider>
  );
}

export function useSessionManager(): SessionManager {
  const manager = useContext(SessionManagerContext);
  if (!manager) {
    throw new Error('useSessionManager must be used within AgentSessionProvider');
  }
  return manager;
}
