import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { utsOrganizationDisplayName } from '@kilocode/uts-contracts';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { SignedInDevicesCard } from '@/components/auth/SignedInDevicesCard';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { prefetchSignedInDevices } from '@/lib/auth/signed-in-devices-prefetch';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Signed-in apps and devices',
  robots: { index: false, follow: false },
};

/**
 * Signed-in apps and devices inside the shell. The device API is bound to a
 * live browser-session handle; this page renders the existing card with
 * sign-in disabled so no link or redirect can leave the shell.
 */
export default async function AppShellSignedInDevicesPage() {
  const requestHeaders = await headers();
  const user = await requireAppShellUser();
  if (!user) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const auth = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
  const sameUser = auth.user?.id === user.id;
  const sessionRef = sameUser ? await getCredentialCardReference(user.id, auth) : null;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const [memberships] = await Promise.all([
    sessionRef
      ? loadEffectiveMembershipNames(user.id).catch(() => {
          console.error('Could not load organization names for signed-in devices');
          return [];
        })
      : Promise.resolve([]),
    prefetchSignedInDevices(queryClient, {
      userId: user.id,
      auth,
      sessionRef,
      cookieHeader: requestHeaders.get('cookie'),
    }),
  ]);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Signed-in apps and devices</h1>
        <p className="text-muted-foreground text-sm">
          Review and disconnect apps and devices using the newer sign-in method.
        </p>
      </header>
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
        <p role="status" className="text-muted-foreground text-sm">
          This browser can’t list apps and devices that use the newer sign-in method.
        </p>
      )}
    </>
  );
}
