import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { type UserWebConnection } from '@kilocode/cloud-agent-sdk';

import { useAuth } from '@/lib/auth/auth-context';
import {
  type AuthenticatedOwner,
  getAuthenticatedOwner,
  isCurrentOwner,
  subscribeAuthenticatedOwner,
} from '@/lib/context-scope';
import { createMobileUserWebConnection } from '@/lib/user-web-connection-factory';

const UserWebConnectionContext = createContext<UserWebConnection | null>(null);

type IdentityConfirmation = {
  isPending: boolean;
  isError: boolean;
  retry: () => void;
};

const IdentityConfirmationContext = createContext<IdentityConfirmation | null>(null);

type UserWebConnectionProviderProps = {
  children: ReactNode;
};

export function UserWebConnectionProvider({ children }: Readonly<UserWebConnectionProviderProps>) {
  const { hasSession, isLoading, isSigningOut, sessionEnded } = useAuth();
  const owner = useSyncExternalStore(subscribeAuthenticatedOwner, getAuthenticatedOwner);
  if (!hasSession || isLoading || isSigningOut || sessionEnded || !isCurrentOwner(owner)) {
    return null;
  }
  return (
    <OwnedUserWebConnectionProvider key={`${owner.authEpoch}:${owner.generation}`} owner={owner}>
      {children}
    </OwnedUserWebConnectionProvider>
  );
}

type OwnedUserWebConnectionProviderProps = UserWebConnectionProviderProps & {
  owner: AuthenticatedOwner;
};

function OwnedUserWebConnectionProvider({
  children,
  owner,
}: Readonly<OwnedUserWebConnectionProviderProps>) {
  const captured = useRef(owner).current;
  const [confirmation, setConfirmation] = useState({
    isPending: captured.userId === null,
    isError: false,
  });
  const retryRef = useRef<(() => void) | null>(null);
  const connectionRef = useRef<UserWebConnection | null>(null);
  connectionRef.current ??= createMobileUserWebConnection({
    owner: captured,
    onIdentityPending: () => {
      setConfirmation(state => ({ ...state, isPending: true }));
    },
    onIdentityConfirmed: () => {
      setConfirmation({ isPending: false, isError: false });
    },
    onIdentityError: () => {
      setConfirmation(state => ({ ...state, isPending: false, isError: true }));
    },
    // Reuse SDK recovery before a socket exists, including its backoff and single-flight guard.
    onRetryChange: retry => {
      retryRef.current = retry;
    },
  });
  const connection = connectionRef.current;
  const identityConfirmation = useMemo(
    () => ({
      ...confirmation,
      retry: () => {
        if (isCurrentOwner(captured) && getAuthenticatedOwner().userId === null) {
          retryRef.current?.();
        }
      },
    }),
    [captured, confirmation]
  );

  useEffect(() => {
    // Ownership revocation must win even while a session holds another retain.
    const retire = () => {
      if (!isCurrentOwner(captured)) {
        connection.destroy();
      }
    };
    const unsubscribe = subscribeAuthenticatedOwner(retire);
    retire();
    const release = connection.retain();
    return () => {
      unsubscribe();
      release();
      // Effect replay keeps a current connection reusable; account changes do not.
      retire();
    };
  }, [captured, connection]);

  return (
    <UserWebConnectionContext.Provider value={connection}>
      <IdentityConfirmationContext.Provider value={identityConfirmation}>
        {children}
      </IdentityConfirmationContext.Provider>
    </UserWebConnectionContext.Provider>
  );
}

export function useIdentityConfirmation(): IdentityConfirmation {
  const confirmation = useContext(IdentityConfirmationContext);
  if (!confirmation) {
    throw new Error('useIdentityConfirmation must be used within UserWebConnectionProvider');
  }
  return confirmation;
}

export function useUserWebConnection(): UserWebConnection {
  const connection = useContext(UserWebConnectionContext);
  if (!connection) {
    throw new Error('useUserWebConnection must be used within UserWebConnectionProvider');
  }
  return connection;
}
