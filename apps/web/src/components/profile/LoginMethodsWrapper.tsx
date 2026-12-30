'use client';

import { useTRPC } from '@/lib/trpc/utils';
import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { LoginMethodsCard } from './LoginMethodsCard';
import { ConnectedAccountsCard } from './ConnectedAccountsCard';
import { PasskeysCard } from './PasskeysCard';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { X } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { AccountLinkedSuccessHeader } from './AccountLinkedSuccessHeader';
import { parseConnectedAccountsCallback } from '@/lib/auth/connected-accounts-callback';
import { CardLoadFailure } from '@/components/CardLoadFailure';
import { DiscordGuildStatus } from './DiscordGuildStatus';
import type { SignInMethodChallenge } from './SignInMethodCodeDialog';
import { accountQueryRetryDelay, retryTransientAccountQuery } from './account-query-retry';

type LoginMethodsWrapperProps = {
  primaryEmail: string;
  /**
   * Where a provider link round trip returns, and whether marketing links stay
   * out of the page. The app shell passes its own page and sets `shell`.
   */
  callbackPath?: string;
  shell?: boolean;
  /** The UTS browser session reference for passkey enrollment re-authentication. */
  sessionRef?: string | null;
  claudeSignInConfigured?: boolean;
};

export function LoginMethodsWrapper({
  primaryEmail,
  callbackPath,
  shell = false,
  sessionRef = null,
  claudeSignInConfigured = false,
}: LoginMethodsWrapperProps) {
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [linkedProviderName, setLinkedProviderName] = useState<string | null>(null);
  // The server keeps one live sign-in method code per account, so both cards
  // read the same one: a code sent from one card ends the other's.
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);
  const trpc = useTRPC();
  const searchParams = useSearchParams();

  const {
    data: providersData,
    isPending,
    isFetching,
    error: providersError,
    refetch: refetchProviders,
  } = useQuery(
    trpc.user.getAuthProviders.queryOptions(undefined, {
      trpc: { context: { skipBatch: true } },
      retry: retryTransientAccountQuery,
      retryDelay: accountQueryRetryDelay,
    })
  );

  useEffect(() => {
    const callback = parseConnectedAccountsCallback({
      linked: searchParams.get('linked'),
      error: searchParams.get('error'),
    });
    if (callback.kind === 'failure') {
      setErrorMessage(callback.error);
      const url = new URL(window.location.href);
      url.searchParams.delete('error');
      window.history.replaceState({}, '', url.toString());
    } else if (callback.kind === 'success') {
      setSuccessMessage(`${callback.providerName} account linked successfully!`);
      setLinkedProviderName(callback.providerName);
      const url = new URL(window.location.href);
      url.searchParams.delete('linked');
      window.history.replaceState({}, '', url.toString());
      void refetchProviders();
    }
  }, [searchParams, refetchProviders]);

  const providers = providersData?.providers || [];
  const hasDiscordLinked = providers.some(p => p.provider === 'discord');
  // During SSR and the first client render an unhydrated query is pending but
  // not fetching, so `isLoading` would emit empty cards and then swap to the
  // skeleton on hydration. `isPending` keeps both renders on the skeleton.
  const loading = isPending || (isFetching && !providersData);

  // A failed read must not render as an account with no sign-in methods: that
  // is a different answer, and on a shell page it is the only thing on screen.
  if (providersError && !providersData && !loading) {
    return (
      <CardLoadFailure
        title="Could not load your sign-in methods"
        description={
          shell
            ? 'The request did not complete. Try again, or close this window and reopen it from the Kilo App.'
            : 'The request did not complete. Try again.'
        }
        onRetry={() => void refetchProviders()}
      />
    );
  }

  if (loading) {
    return (
      <div
        className="grid items-start gap-6 lg:grid-cols-2"
        role="status"
        aria-busy="true"
        aria-label="Loading your sign-in methods"
      >
        {/* Left Card Skeleton */}
        <Card className="w-full rounded-xl shadow-sm">
          <CardContent className="space-y-6 pt-6">
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Skeleton className="h-4 w-4" />
                <Skeleton className="h-4 w-24" />
              </div>
              <div className="flex items-center justify-between rounded-lg border p-3">
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-5 w-12 rounded-full" />
              </div>
            </div>
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Skeleton className="h-4 w-4" />
                <Skeleton className="h-4 w-28" />
              </div>
              <div className="space-y-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Right Column Skeleton */}
        <div className="space-y-6">
          <Card className="w-full rounded-xl shadow-sm">
            <CardContent className="space-y-6 pt-6">
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-4 w-4" />
                  <Skeleton className="h-4 w-32" />
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between rounded-lg border p-3">
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-6 w-6" />
                      <Skeleton className="h-6 w-6 rounded-full" />
                      <div>
                        <Skeleton className="mb-1 h-4 w-16" />
                        <Skeleton className="h-3 w-32" />
                      </div>
                    </div>
                    <Skeleton className="h-8 w-16" />
                  </div>
                  <div className="flex items-center justify-between rounded-lg border p-3">
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-6 w-6" />
                      <Skeleton className="h-6 w-6 rounded-full" />
                      <div>
                        <Skeleton className="mb-1 h-4 w-16" />
                        <Skeleton className="h-3 w-28" />
                      </div>
                    </div>
                    <Skeleton className="h-8 w-16" />
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Passkeys Card Skeleton is omitted in the app shell, matching the loaded view. */}
          {shell ? null : (
            <Card className="w-full rounded-xl shadow-sm">
              <CardContent className="space-y-6 pt-6">
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-4 w-4" />
                    <Skeleton className="h-4 w-20" />
                  </div>
                  <div className="space-y-2">
                    <Skeleton className="h-[62px] w-full rounded-lg" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {errorMessage && (
        <div className="relative">
          <AuthErrorNotification error={errorMessage} />
          <button
            onClick={() => setErrorMessage(null)}
            className="absolute top-2 right-2 rounded-full bg-red-100 p-1 hover:bg-red-200"
            aria-label="Close error"
          >
            <X className="h-4 w-4 text-red-600" />
          </button>
        </div>
      )}

      {successMessage && (
        <AccountLinkedSuccessHeader
          providerName={linkedProviderName || 'Account'}
          onDismiss={() => {
            setSuccessMessage(null);
            setLinkedProviderName(null);
          }}
        />
      )}

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <LoginMethodsCard
          primaryEmail={primaryEmail}
          providers={providers}
          onError={setErrorMessage}
          callbackPath={callbackPath}
          readOnly={shell}
          codeChallenge={codeChallenge}
          onCodeChallengeChange={setCodeChallenge}
          claudeSignInConfigured={claudeSignInConfigured}
        />
        <div className="space-y-6">
          <ConnectedAccountsCard
            providers={providers}
            onRefetch={refetchProviders}
            onError={setErrorMessage}
            readOnly={shell}
            codeChallenge={codeChallenge}
            onCodeChallengeChange={setCodeChallenge}
          />
          {/* Passkeys are managed by the app's own Passkeys screen. Enrolling one
              needs the web session's step-up route, which the shell cookie cannot
              present, and the app already lists, adds, renames and deletes them. */}
          {shell ? null : <PasskeysCard sessionRef={sessionRef} pathname={callbackPath} />}
        </div>
      </div>

      <DiscordGuildStatus hasDiscordLinked={hasDiscordLinked} shell={shell} />
    </div>
  );
}
