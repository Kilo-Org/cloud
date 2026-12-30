import type { Metadata } from 'next';
import {
  APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY,
  authorizeAppShellOrganization,
} from '@/lib/app-shell/guards';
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
  const authorization = await authorizeAppShellOrganization(id);
  if (!authorization.ok) {
    const copy = APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY[authorization.reason];
    return <ShellOutcome kind="failure" title={copy.title} description={copy.description} />;
  }

  const { access } = authorization;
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
