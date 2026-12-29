import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { utsOrganizationDisplayName } from '@kilocode/uts-contracts';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { SignedInDevicesCard } from '@/components/auth/SignedInDevicesCard';
import { prefetchSignedInDevices } from '@/lib/auth/signed-in-devices-prefetch';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Signed-in apps and devices',
  robots: { index: false, follow: false },
};

function sessionOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Start again from the Kilo App"
      description="This page's session has ended. Close this window and start again from the Kilo App."
    />
  );
}

function sessionUnavailableOutcome(retryAfterSeconds: number | null) {
  return (
    <div role="status" className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">Kilo could not check this browser</h1>
      <p className="text-muted-foreground">
        {retryAfterSeconds === null
          ? 'Could not check your session. Try again in a moment.'
          : `Could not check your session. Try again in ${retryAfterSeconds} seconds.`}
      </p>
    </div>
  );
}

/**
 * Signed-in app and device management inside the shell. The device API is bound
 * to the browser's live UTS session, so the page verifies the shell session and
 * the browser session belong to the same account before rendering the existing
 * signed-in devices card. Sign-in and reauth actions stay disabled so nothing
 * can navigate outside the shell.
 */
export default async function AppShellSignedInDevicesPage() {
  const requestHeaders = await headers();
  const active = await readActiveAppShellSession();
  if (!active) {
    return sessionOutcome();
  }

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders });
  if (auth.sessionCheckUnavailable) {
    return sessionUnavailableOutcome(auth.sessionCheckUnavailable.retryAfterSeconds);
  }
  if (auth.user?.id !== active.user.id || auth.browserSessionFamily !== 'uts') {
    return sessionOutcome();
  }

  const sessionRef = await getCredentialCardReference(active.user.id, auth);
  if (!sessionRef) {
    return sessionOutcome();
  }

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const devicesPrefetch = prefetchSignedInDevices(queryClient, {
    userId: active.user.id,
    auth,
    sessionRef,
    cookieHeader: requestHeaders.get('cookie'),
  });
  const [memberships] = await Promise.all([
    loadEffectiveMembershipNames(active.user.id).catch(() => {
      console.error('Could not load organization names for signed-in devices');
      return [];
    }),
    devicesPrefetch,
  ]);

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Signed-in apps and devices</h1>
        <p className="text-muted-foreground text-sm">
          Review and disconnect apps and devices signed in to your Kilo account.
        </p>
      </header>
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
    </>
  );
}
