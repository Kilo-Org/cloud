import type { Metadata } from 'next';
import { utsOrganizationDisplayName } from '@kilocode/uts-contracts';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { SignedInDevicesCard } from '@/components/auth/SignedInDevicesCard';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Signed-in apps and devices',
  robots: { index: false, follow: false },
};

/**
 * Signed-in apps and devices inside the shell. The device API is bound to a
 * live UTS browser session, so the page requires a UTS-bound shell session and
 * its live credential reference, then renders the existing devices card without
 * any sign-in escape or billing surface.
 */
export default async function AppShellSignedInDevicesPage() {
  const active = await readActiveAppShellSession();
  if (!active || active.session.utsSessionId === null) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const sessionRef = await getCredentialCardReference(active.user.id);
  if (!sessionRef) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This browser session can no longer manage signed-in apps and devices. Close this window and start again from the Kilo App."
      />
    );
  }

  const memberships = await loadEffectiveMembershipNames(active.user.id).catch(() => {
    console.error('Could not load organization names for signed-in devices');
    return [];
  });

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Signed-in apps and devices</h1>
        <p className="text-muted-foreground text-sm">
          Review apps and devices signed in with the newer sign-in method.
        </p>
      </header>
      <SignedInDevicesCard
        key={sessionRef}
        sessionRef={sessionRef}
        canSignIn={false}
        organizations={memberships.map(({ organizationId, name }) => ({
          id: organizationId,
          name: utsOrganizationDisplayName(name, organizationId),
        }))}
      />
    </>
  );
}
