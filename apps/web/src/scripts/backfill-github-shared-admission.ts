import '@/lib/load-env';

import { closeAllDrizzleConnections } from '@kilocode/web-shared/lib/drizzle';
import { backfillGitHubSharedAdmissionMarkers } from '@/lib/integrations/db/github-shared-admission-backfill';
import { getSharedGitHubInstallationOrganizationIds } from '@/lib/integrations/github/multiple-installations';

async function main() {
  try {
    const organizationIds = getSharedGitHubInstallationOrganizationIds();
    const result = await backfillGitHubSharedAdmissionMarkers([...organizationIds]);
    console.log(JSON.stringify({ organizations: organizationIds.size, ...result }));
  } finally {
    await closeAllDrizzleConnections();
  }
}

void main();
