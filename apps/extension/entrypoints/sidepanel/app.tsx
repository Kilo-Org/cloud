/* eslint-disable import/max-dependencies -- the release entry composes the panel, its auth states and the account stores */
import { browser, storage } from '#imports';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { legacyCredential } from '@/src/shared/account-credential';
import { resetAnalyticsUser } from '@/src/shared/analytics';
import {
  getKiloApiBaseUrl,
  loadStoredAuth,
  saveStoredAuth,
  validateAuthToken,
} from '@/src/shared/auth';
import type { FetchLike, StoredAuth } from '@/src/shared/auth';
import {
  getAuthValidationQueryKey,
  removeAccountScopedAgentsQueries,
} from '@/src/shared/side-panel-query-options';
import {
  LoadingView,
  PendingView,
  SignedInView,
  SignedOutView,
  ValidationErrorView,
} from './auth-views';
import { clearAccountScopedState } from './account-state';
import { useAnalyticsIdentity } from './use-analytics-identity';
import type { SignInSource } from './use-analytics-identity';
import { useDeviceSignIn } from './use-device-sign-in';
import type { DescribedFetchError } from './use-device-sign-in';

const apiBaseUrl = getKiloApiBaseUrl();
const fetchFromWindow: FetchLike = (input, init) => fetch(input, init);
const storedAuthQueryKey = ['side-panel', 'stored-auth'] as const;

type AuthValidationData =
  | {
      readonly auth: StoredAuth;
      readonly status: 'signedIn';
    }
  | {
      readonly message?: string;
      readonly status: 'signedOut';
    }
  | {
      readonly status: 'validationError';
    };

export interface AppProps {
  /**
   * Called when this install's legacy session is gone (expired or signed out), so a release
   * entry can move the side panel to UTS.
   */
  readonly onSessionEnded?: () => void;
}

export const App = ({ onSessionEnded }: AppProps): JSX.Element => {
  const queryClient = useQueryClient();
  const [signedOutMessage, setSignedOutMessage] = useState<string | null>(null);
  const [signedOutError, setSignedOutError] = useState<DescribedFetchError | null>(null);
  /*
   * Ref (not state): device-approval must write the source synchronously before
   * the signed-in cache write, so the identity hook never sees a stale source.
   */
  const signInSourceRef = useRef<SignInSource>('stored_session');
  const {
    data: storedAuth,
    isLoading: isStoredAuthLoading,
    isSuccess: isStoredAuthSuccess,
    refetch: refetchStoredAuth,
  } = useQuery({
    /*
     * React Query forbids a queryFn resolving to undefined. Return null for the
     * signed-out state and map it back to undefined for the UI via select.
     */
    queryFn: async () => (await loadStoredAuth(storage)) ?? null,
    queryKey: storedAuthQueryKey,
    select: data => data ?? undefined,
  });
  const {
    data: authValidationData,
    isError: isAuthValidationError,
    isLoading: isAuthValidationLoading,
    refetch: refetchAuthValidation,
  } = useQuery({
    // Skip validation with no token; a message-less signedOut would clobber the expiry message.
    enabled: isStoredAuthSuccess && storedAuth !== undefined,
    queryFn: async ({ signal }): Promise<AuthValidationData> => {
      if (storedAuth === undefined) {
        return { status: 'signedOut' };
      }

      const result = await validateAuthToken({
        apiBaseUrl,
        fetch: fetchFromWindow,
        signal,
        token: storedAuth.token,
      });

      if (result.status === 'valid') {
        await saveStoredAuth(storage, result.auth);
        return { auth: result.auth, status: 'signedIn' };
      }

      if (result.status === 'invalid') {
        // Clear account data (conversations, drafts, and cached agents data) like sign-out; local-agent settings stay. Message returned below.
        await clearAccountScopedState(queryClient, null);
        return { message: 'Your session expired. Sign in again.', status: 'signedOut' };
      }

      return { status: 'validationError' };
    },
    queryKey:
      storedAuth === undefined
        ? getAuthValidationQueryKey('none')
        : getAuthValidationQueryKey(storedAuth.token),
  });

  const handleApproved = useCallback(
    (auth: StoredAuth): void => {
      // Agents caches are keyed by identity; clear them for this transition.
      removeAccountScopedAgentsQueries(queryClient);
      /*
       * Must precede the signed-in cache writes so the identity hook reads
       * device_auth for this transition (ref is sync; useState would race).
       */
      signInSourceRef.current = 'device_auth';
      queryClient.setQueryData(storedAuthQueryKey, auth);
      queryClient.setQueryData(getAuthValidationQueryKey(auth.token), {
        auth,
        status: 'signedIn',
      } satisfies AuthValidationData);
    },
    [queryClient]
  );

  const handleApprovalLost = useCallback((): void => {
    queryClient.setQueryData(storedAuthQueryKey, undefined);
  }, [queryClient]);

  const { cancelSignIn, isStarting, pendingAuthRequest, startSignIn } = useDeviceSignIn({
    apiBaseUrl,
    fetch: fetchFromWindow,
    onApprovalLost: handleApprovalLost,
    onApproved: handleApproved,
    reportError: setSignedOutError,
    reportMessage: setSignedOutMessage,
  });

  useEffect(() => {
    if (authValidationData?.status === 'signedOut') {
      setSignedOutMessage(authValidationData.message ?? null);
      setSignedOutError(null);
      queryClient.setQueryData(storedAuthQueryKey, undefined);
      signInSourceRef.current = 'stored_session';
      void resetAnalyticsUser({ reason: 'expired' });
      onSessionEnded?.();
    }
  }, [authValidationData, onSessionEnded, queryClient]);

  useAnalyticsIdentity({
    email:
      authValidationData?.status === 'signedIn' ? authValidationData.auth.userEmail : undefined,
    signInSource: signInSourceRef,
    status: authValidationData?.status,
    storageArea: storage,
  });

  const signOut = useCallback((): void => {
    setSignedOutMessage(null);
    setSignedOutError(null);
    signInSourceRef.current = 'stored_session';
    void resetAnalyticsUser({ reason: 'explicit' });
    void (async (): Promise<void> => {
      try {
        await clearAccountScopedState(queryClient, null);
      } finally {
        queryClient.setQueryData(storedAuthQueryKey, undefined);
        if (storedAuth !== undefined) {
          queryClient.setQueryData(getAuthValidationQueryKey(storedAuth.token), {
            status: 'signedOut',
          } satisfies AuthValidationData);
        }
      }
      onSessionEnded?.();
    })();
  }, [onSessionEnded, queryClient, storedAuth]);

  const retrySessionCheck = useCallback((): void => {
    if (storedAuth === undefined) {
      void refetchStoredAuth();
      return;
    }

    void refetchAuthValidation();
  }, [refetchAuthValidation, refetchStoredAuth, storedAuth]);

  if (isStoredAuthLoading || isAuthValidationLoading) {
    return <LoadingView />;
  }

  if (isStarting) {
    return (
      <SignedOutView
        error={signedOutError}
        isStarting
        message={signedOutMessage}
        onSignIn={startSignIn}
      />
    );
  }

  if (pendingAuthRequest !== undefined) {
    return (
      <PendingView
        onCancel={cancelSignIn}
        onOpen={() => {
          void browser.tabs.create({ url: pendingAuthRequest.verificationUrl });
        }}
        userCode={pendingAuthRequest.userCode}
      />
    );
  }

  if (authValidationData?.status === 'validationError' || isAuthValidationError) {
    return <ValidationErrorView onRetry={retrySessionCheck} onSignInAgain={startSignIn} />;
  }

  if (authValidationData?.status === 'signedIn') {
    return (
      <SignedInView
        auth={authValidationData.auth}
        credential={legacyCredential(authValidationData.auth)}
        onSignOut={signOut}
      />
    );
  }

  return (
    <SignedOutView
      error={signedOutError}
      isStarting={false}
      message={signedOutMessage}
      onSignIn={startSignIn}
    />
  );
};
