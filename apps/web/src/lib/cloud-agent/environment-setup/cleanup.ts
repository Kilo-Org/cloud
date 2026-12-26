import 'server-only';

import { cleanupSetupRuns, networkSecretWrites } from '@kilocode/cloud-agent-profile';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { awsNetworkSecretStore } from '@/lib/byoc/aws-connection';

export async function cleanupEnvironmentSetupRuns() {
  return cleanupSetupRuns(db, new Date(), {
    networkSecretWritesFor: owner =>
      networkSecretWrites(
        awsNetworkSecretStore(
          owner.type === 'organization' ? { organizationId: owner.id } : { userId: owner.id }
        ),
        owner,
        // This scheduled job has no interactive caller identity, so it cannot query the
        // Worker for the live-workspace pin report. Keep every retired parameter rather than
        // risk deleting one a running workspace still pins; an orphaned parameter is recoverable.
        async candidates => [...candidates]
      ),
  });
}
