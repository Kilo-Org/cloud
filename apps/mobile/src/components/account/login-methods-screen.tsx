import { useQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { providerLabel } from '@/lib/auth/provider-label';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Globe, KeyRound, Plus } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { useAuth } from '@/lib/auth/auth-context';
import { utsConnectedAppsUrl } from '@/lib/auth/uts-apps-url';
import { openExternalUrl } from '@/lib/external-link';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

const SKELETON_ROWS = [0, 1, 2];

type ProviderSummary = Readonly<{
  provider: string;
  email: string;
}>;

function ProviderRow({
  provider,
  email,
}: Readonly<{
  provider: string;
  email: string;
}>) {
  return (
    <ConfigureRow
      icon={KeyRound}
      title={providerLabel(provider)}
      subtitle={email}
      subtitleNumberOfLines={1}
    />
  );
}

type LoginMethodsViewProps = Readonly<{
  providers: readonly ProviderSummary[];
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  connectedAppsUrl: string | null;
  onRetry: () => void;
  onOpenConnectedApps: () => void;
  onOpenConnectedAccounts: () => void;
}>;

/**
 * The sign-in methods of the account, and the ways to manage them.
 *
 * Linked methods are read-only here: the server only lets a browser session
 * with an emailed verification code unlink a method. The connected-accounts
 * handoff page renders `LoginMethodsWrapper` in shell mode (`readOnly={shell}`
 * on the login-methods and connected-accounts cards), so it is read-only as
 * well and directs users to the web app to link or unlink sign-in methods,
 * because the shell session is not a browser session. Adding a method is the
 * web's round trip (the OAuth callback needs the browser session that starts
 * it), so the row opens the connected-accounts page in the in-app browser; the
 * list refreshes when the reader comes back. Managing connected apps opens the
 * issuer's connected-apps page for the signed-in account in the in-app browser.
 */
export function LoginMethodsView({
  providers,
  isPending,
  isError,
  isFetching,
  connectedAppsUrl,
  onRetry,
  onOpenConnectedApps,
  onOpenConnectedAccounts,
}: LoginMethodsViewProps) {
  const { t } = useTranslation();

  let body: ReactNode = null;
  if (isPending) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle />
        ))}
      </RowGroup>
    );
  } else if (isError) {
    body = <QueryError onRetry={onRetry} isRetrying={isFetching} />;
  } else if (providers.length === 0) {
    body = (
      <EmptyState
        icon={KeyRound}
        title={t('profile.signInMethods.emptyTitle')}
        description={t('profile.signInMethods.emptyDescription')}
      />
    );
  } else {
    body = (
      <RowGroup leadingTile>
        {providers.map(provider => (
          <ProviderRow
            key={provider.provider}
            provider={provider.provider}
            email={provider.email}
          />
        ))}
      </RowGroup>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.signInMethods.title')} backFallback={PROFILE_TAB_HREF} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {body}
        <RowGroup leadingTile>
          <ConfigureRow
            icon={Plus}
            title={t('profile.signInMethods.linkAnother')}
            subtitle={t('profile.signInMethods.linkAnotherSubtitle')}
            subtitleNumberOfLines={2}
            onPress={onOpenConnectedAccounts}
          />
          {connectedAppsUrl !== null ? (
            <ConfigureRow
              icon={Globe}
              title={t('profile.signInMethods.manageConnectedApps')}
              subtitle={t('profile.signInMethods.manageConnectedAppsSubtitle')}
              subtitleNumberOfLines={2}
              onPress={onOpenConnectedApps}
            />
          ) : null}
        </RowGroup>
      </TabScreenScrollView>
    </View>
  );
}

export function LoginMethodsScreen() {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const { utsUserId } = useAuth();
  useRouteForegroundRefresh([[['user']]]);

  const providers = useQuery(trpc.user.getAuthProviders.queryOptions());
  const connectedAppsUrl = utsConnectedAppsUrl(utsUserId);

  return (
    <LoginMethodsView
      providers={providers.data?.providers ?? []}
      isPending={providers.isPending}
      isError={providers.isError}
      isFetching={providers.isFetching}
      connectedAppsUrl={connectedAppsUrl}
      onRetry={() => void providers.refetch()}
      onOpenConnectedApps={() => {
        if (connectedAppsUrl === null) {
          return;
        }
        void openExternalUrl(connectedAppsUrl, {
          label: t('profile.signInMethods.manageConnectedApps'),
          retryOnError: true,
        });
      }}
      onOpenConnectedAccounts={() => {
        void openAppShellHandoff(
          { page: 'connected-accounts' },
          {
            label: t('profile.signInMethods.title'),
            retryOnError: true,
          }
        );
      }}
    />
  );
}
