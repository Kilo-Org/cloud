import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClientContext } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import type { JSX, ReactNode } from 'react';
import { createBrowserLifecycleHooks, createUserWebConnection } from '@kilocode/cloud-agent-sdk';
import type { SessionManager, UserWebConnection } from '@kilocode/cloud-agent-sdk';
import type { ExtensionUtsScope } from '@/src/shared/uts-scopes';
import { ORGANIZATION_STREAM_TICKET_PATH } from '@/src/shared/account-credential';
import type { AccountCredential } from '@/src/shared/account-credential';
import { getSessionIngestWsUrl } from '@/src/shared/cloud-agent-config';
import { createExtensionTrpcClient } from '@/src/shared/extension-trpc-client';
import type { ExtensionTrpcClient } from '@/src/shared/extension-trpc-client';
import { createExtensionAgentSessionManager } from '@/src/shared/extension-agent-session-manager';
import type { ExtensionActiveSessionsResult } from '@/src/shared/extension-agent-session-manager';
import { activeSessionsQueryKey } from '@/src/shared/side-panel-query-options';

/** Maximum shared age before reusing React Query's active-sessions cache. */
const ACTIVE_SESSIONS_QUERY_FRESH_MS = 5000;

function readFreshCachedActiveSessions(
  queryClient: QueryClient | undefined,
  organizationId: string | null,
  token: string
): ExtensionActiveSessionsResult | null {
  if (queryClient === undefined) {
    return null;
  }
  const queryKey = activeSessionsQueryKey({ organizationId, token });
  const state = queryClient.getQueryState<ExtensionActiveSessionsResult>(queryKey);
  if (
    state === undefined ||
    state.isInvalidated ||
    state.data === undefined ||
    Date.now() - state.dataUpdatedAt > ACTIVE_SESSIONS_QUERY_FRESH_MS
  ) {
    return null;
  }
  return state.data;
}

export interface ExtensionAgentsContextValue {
  readonly manager: SessionManager;
  readonly userWebConnection: UserWebConnection;
  readonly store: ReturnType<typeof createStore>;
  readonly trpcClient: ExtensionTrpcClient;
  readonly organizationId: string | null;
  readonly token: string;
  readonly isActive: boolean;
}

type ExtensionAgentsBaseContextValue = Omit<ExtensionAgentsContextValue, 'isActive'>;

const ExtensionAgentsContext = createContext<ExtensionAgentsContextValue | null>(null);

export const useExtensionAgents = (): ExtensionAgentsContextValue => {
  const value = useContext(ExtensionAgentsContext);
  if (value === null) {
    throw new Error('useExtensionAgents must be used within an ExtensionAgentsProvider');
  }
  return value;
};

export const ExtensionAgentsProvider = ({
  children,
  credential,
  isActive = true,
  organizationId,
}: {
  children: ReactNode;
  credential: AccountCredential;
  /** Retains the live user-web socket only while the Agents view is on screen. */
  isActive?: boolean;
  organizationId: string | null;
}): JSX.Element | null => {
  const { apiBaseUrl } = credential;
  const sessionIngestWsUrl = getSessionIngestWsUrl();
  const queryClient = useContext(QueryClientContext);

  // Create-once via lazy useRef — matching web's CloudAgentProvider pattern.
  // Defer allocation until the Agents view is first activated.
  // Browser-mode side panels then avoid hidden resources and subtree mounts.
  const ref = useRef<ExtensionAgentsBaseContextValue | null>(null);
  if (ref.current === null && isActive) {
    const store = createStore();
    // An organization session's stream ticket is checked against that organization's grant.
    const streamTicketPath = organizationId === null ? undefined : ORGANIZATION_STREAM_TICKET_PATH;
    const getToken = (scope: ExtensionUtsScope): Promise<string> =>
      credential.tokenFor(scope, streamTicketPath);

    const trpcClient = createExtensionTrpcClient({ apiBaseUrl, credential });

    const userWebConnection = createUserWebConnection({
      getAuthToken: async () => {
        const tokenResult = await trpcClient.activeSessions.createWebTicket.mutate();
        return tokenResult.token;
      },
      lifecycleHooks: createBrowserLifecycleHooks(),
      websocketUrl: `${sessionIngestWsUrl}/api/user/web`,
    });

    const manager = createExtensionAgentSessionManager({
      apiBaseUrl,
      getCachedActiveSessions: () =>
        readFreshCachedActiveSessions(queryClient, organizationId, credential.identity),
      getToken,
      organizationId,
      store,
      trpcClient,
      userWebConnection,
    });

    ref.current = {
      manager,
      organizationId,
      store,
      token: credential.identity,
      trpcClient,
      userWebConnection,
    };
  }

  useEffect(() => {
    if (!isActive) {
      return;
    }
    const { current } = ref;
    if (current === null) {
      return;
    }
    const { userWebConnection } = current;
    return userWebConnection.retain();
  }, [isActive]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const { current } = ref;
      if (current === null) {
        return;
      }
      const { manager, userWebConnection } = current;
      queueMicrotask(() => {
        if (mountedRef.current) {
          return;
        }
        manager.destroy();
        userWebConnection.destroy();
      });
    };
  }, []);

  const base = ref.current;
  const contextValue = useMemo<ExtensionAgentsContextValue | null>(() => {
    if (base === null) {
      return null;
    }
    return { ...base, isActive };
  }, [base, isActive]);
  if (base === null || contextValue === null) {
    return null;
  }

  return (
    <JotaiProvider store={base.store}>
      <ExtensionAgentsContext.Provider value={contextValue}>
        {children}
      </ExtensionAgentsContext.Provider>
    </JotaiProvider>
  );
};
