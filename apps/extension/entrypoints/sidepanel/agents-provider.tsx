import { createStore, Provider as JotaiProvider } from 'jotai';
import { createContext, useContext, useEffect, useRef } from 'react';
import type { JSX, ReactNode } from 'react';
import { createBrowserLifecycleHooks, createUserWebConnection } from '@kilocode/cloud-agent-sdk';
import type { SessionManager, UserWebConnection } from '@kilocode/cloud-agent-sdk';
import type { ExtensionUtsScope } from '@/src/shared/uts-scopes';
import type { AccountCredential } from '@/src/shared/account-credential';
import { getSessionIngestWsUrl } from '@/src/shared/cloud-agent-config';
import { createExtensionTrpcClient } from '@/src/shared/extension-trpc-client';
import type { ExtensionTrpcClient } from '@/src/shared/extension-trpc-client';
import { createExtensionAgentSessionManager } from '@/src/shared/extension-agent-session-manager';

export interface ExtensionAgentsContextValue {
  readonly manager: SessionManager;
  readonly userWebConnection: UserWebConnection;
  readonly store: ReturnType<typeof createStore>;
  readonly trpcClient: ExtensionTrpcClient;
  readonly organizationId: string | null;
  readonly token: string;
}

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
}): JSX.Element => {
  const { apiBaseUrl } = credential;
  const sessionIngestWsUrl = getSessionIngestWsUrl();

  // Create-once via lazy useRef — matching web's CloudAgentProvider pattern.
  const ref = useRef<ExtensionAgentsContextValue | null>(null);
  if (ref.current === null) {
    const store = createStore();
    const getToken = (scope: ExtensionUtsScope): Promise<string> => credential.tokenFor(scope);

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

  return (
    <JotaiProvider store={ref.current.store}>
      <ExtensionAgentsContext.Provider value={ref.current}>
        {children}
      </ExtensionAgentsContext.Provider>
    </JotaiProvider>
  );
};
