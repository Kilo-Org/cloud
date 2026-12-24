import { headers } from 'next/headers';
import { utsOrganizationDisplayName } from '@kilocode/uts-contracts';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getUserFromAuth, userOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { SignedInDevicesCard } from '@/components/auth/SignedInDevicesCard';
import { PageLayout } from '@/components/PageLayout';
import { describeUserAgent } from '@/lib/auth/sign-in-method-change-request';
import { prefetchSignedInDevices } from '@/lib/auth/signed-in-devices-prefetch';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { SessionsPageContent } from './SessionsPageContent';

export default async function SessionsPage() {
  // Capture request-scoped headers before any async I/O so auth and redirect handling never
  // touch dynamic request APIs after the response shell has entered the after() phase.
  const requestHeaders = await headers();
  const auth = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
  const user = await userOrRedirect(auth, '/users/sign_in', { requestHeaders });
  const sessionRef = await getCredentialCardReference(user.id, auth);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const devicesPrefetch = prefetchSignedInDevices(queryClient, {
    userId: user.id,
    auth,
    sessionRef,
    cookieHeader: requestHeaders.get('cookie'),
  });
  const [memberships] = await Promise.all([
    sessionRef
      ? loadEffectiveMembershipNames(user.id).catch(() => {
          console.error('Could not load organization names for signed-in devices');
          return [];
        })
      : Promise.resolve([]),
    devicesPrefetch,
  ]);
  const currentBrowserLabel = describeUserAgent(requestHeaders.get('user-agent'));

  return (
    <PageLayout title="Sessions & devices" subtitle="Review where your Kilo account is signed in.">
      <div className="space-y-6">
        <SessionsPageContent
          key={user.id}
          currentBrowserLabel={currentBrowserLabel}
          currentUserId={user.id}
        />
        {sessionRef ? (
          <HydrationBoundary state={dehydrate(queryClient)}>
            <SignedInDevicesCard
              key={sessionRef}
              sessionRef={sessionRef}
              canSignIn={false}
              organizations={memberships.map(({ organizationId, name }) => ({
                id: organizationId,
                name: utsOrganizationDisplayName(name, organizationId),
              }))}
            />
          </HydrationBoundary>
        ) : (
          <p role="status" className="text-muted-foreground">
            This browser can’t list devices that use the newer sign-in method.
          </p>
        )}
      </div>
    </PageLayout>
  );
}
