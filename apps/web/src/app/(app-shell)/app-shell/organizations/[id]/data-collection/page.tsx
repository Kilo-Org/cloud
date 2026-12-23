import type { Metadata } from 'next';
import { TRPCError } from '@trpc/server';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { readOrganizationEntitlementClassification } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { isStatusReadOnly } from '@kilocode/web-shared/lib/organizations/trial-utils';
import { AppShellDataCollectionCard } from '../../../components/organization-cards';
import { ShellOutcome } from '../../../components/shell-outcome';

export const metadata: Metadata = {
  title: 'Data collection',
  robots: { index: false, follow: false },
};

/** The organization's data-collection card, on its own shell page. */
export default async function AppShellOrganizationDataCollectionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const active = await readActiveAppShellSession();
  if (!active) {
    return (
      <ShellOutcome
        kind="failure"
        title="Start again from the Kilo App"
        description="This page's session has ended. Close this window and start again from the Kilo App."
      />
    );
  }

  const access = await loadAppShellOrganization(active.user, id);
  if (!access) {
    return (
      <ShellOutcome
        kind="failure"
        title="No access to this organization"
        description="You are not a member of this organization. Close this window and start again from the Kilo App."
      />
    );
  }

  // Enforce the organization's live SSO policy against the shell session's
  // verified browser provenance before reading its data-collection settings or
  // entitlement. A legacy shell session carries no provenance, so it is
  // represented as an empty browserSso context and SSO-required organizations
  // fail closed.
  try {
    await assertOrganizationSso(
      { browserSso: active.browserSso ?? {} },
      access.organization.id.toLowerCase()
    );
  } catch (error) {
    const requiresSso = error instanceof TRPCError && error.code === 'FORBIDDEN';
    return (
      <ShellOutcome
        kind="failure"
        title={requiresSso ? 'SSO sign-in required' : 'Could not verify organization access'}
        description={
          requiresSso
            ? 'This organization requires SSO sign-in. Close this window and start again from the Kilo App.'
            : 'The organization sign-in requirement could not be verified. Close this window and try again from the Kilo App.'
        }
      />
    );
  }

  const initialDataCollection = access.organization.settings.data_collection ?? null;
  let initialReadOnly = false;
  try {
    const entitlement = await readOrganizationEntitlementClassification(access.organization.id);
    initialReadOnly =
      entitlement && 'displayStatus' in entitlement
        ? isStatusReadOnly(entitlement.displayStatus)
        : false;
  } catch {
    // A failed status read leaves the card editable, matching the client hook's fallback.
    initialReadOnly = false;
  }

  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground text-sm">{access.organization.name}</p>
        <h1 className="text-2xl font-semibold tracking-tight">Data collection</h1>
      </header>
      <AppShellDataCollectionCard
        organizationId={access.organization.id}
        role={access.role}
        initialDataCollection={initialDataCollection}
        initialReadOnly={initialReadOnly}
      />
    </>
  );
}
