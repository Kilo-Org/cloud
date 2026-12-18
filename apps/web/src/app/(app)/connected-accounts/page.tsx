import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getUserFromAuth, getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { PageLayout } from '@/components/PageLayout';
import { ConnectedAppsCard } from '@/components/profile/ConnectedAppsCard';
import { LoginMethodsWrapper } from '@/components/profile/LoginMethodsWrapper';
import { utsConnectedAppsUrl } from '@/lib/auth/uts-apps-url';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { rootRouter } from '@/routers/root-router';

export default async function AccountsPage() {
  // Ordinary browser auth stays resilient to a transient issuer outage (serving a cached session),
  // while still supplying `utsBrowserSession` to `getCredentialCardReference` without a second read.
  const auth = await getUserFromAuth({ adminOnly: false });
  const user = auth.user ?? (await getUserFromAuthOrRedirect('/users/sign_in'));
  const sessionRef = await getCredentialCardReference(user.id, auth.user ? auth : undefined);
  const connectedAppsUrl = utsConnectedAppsUrl(user.id);

  // Seed the two cards' queries from the user this page already authenticated.
  // A failed prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
    const results = await Promise.allSettled([
      queryClient.query(trpc.user.getAuthProviders.queryOptions()),
      queryClient.query(trpc.user.getPasskeys.queryOptions()),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') Sentry.captureException(result.reason);
    }
  } catch (error) {
    Sentry.captureException(error);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <PageLayout
        title="Connected Accounts"
        subtitle="Manage your primary email and connected authentication providers"
      >
        <div className="space-y-6">
          <LoginMethodsWrapper
            primaryEmail={user.google_user_email}
            sessionRef={sessionRef}
            callbackPath="/connected-accounts"
          />
          {connectedAppsUrl !== null ? (
            <div className="grid gap-6 lg:grid-cols-2">
              <ConnectedAppsCard appsUrl={connectedAppsUrl} />
            </div>
          ) : null}
        </div>
      </PageLayout>
    </HydrationBoundary>
  );
}
