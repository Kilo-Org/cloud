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
import { KeyRound, Plus } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

const SKELETON_ROWS = [0, 1, 2];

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

/**
 * The sign-in methods of the account, and the way to add another.
 *
 * Linked methods are read-only here: the server only lets a browser session
 * with an emailed verification code unlink a method. The connected-accounts
 * handoff page renders `LoginMethodsWrapper` in shell mode (`readOnly={shell}`
 * on the login-methods and connected-accounts cards), so it is read-only as
 * well and directs users to the web app to link or unlink sign-in methods,
 * because the shell session is not a browser session. Adding a method is the
 * web's round trip (the OAuth callback needs the browser session that starts
 * it), so the row opens the connected-accounts page in the in-app browser; the
 * list refreshes when the reader comes back.
 */
export function LoginMethodsScreen() {
  const { t } = useTranslation();
  const trpc = useTRPC();
  useRouteForegroundRefresh([[['user']]]);

  const providers = useQuery(trpc.user.getAuthProviders.queryOptions());

  let body: ReactNode = null;
  if (providers.isPending) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle />
        ))}
      </RowGroup>
    );
  } else if (providers.isError) {
    body = (
      <QueryError onRetry={() => void providers.refetch()} isRetrying={providers.isFetching} />
    );
  } else if (providers.data.providers.length === 0) {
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
        {providers.data.providers.map(provider => (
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
        <RowGroup>
          <ConfigureRow
            icon={Plus}
            title={t('profile.signInMethods.linkAnother')}
            subtitle={t('profile.signInMethods.linkAnotherSubtitle')}
            subtitleNumberOfLines={2}
            onPress={() => {
              void openAppShellHandoff(
                { page: 'connected-accounts' },
                {
                  label: t('profile.signInMethods.title'),
                  retryOnError: true,
                }
              );
            }}
          />
        </RowGroup>
      </TabScreenScrollView>
    </View>
  );
}
