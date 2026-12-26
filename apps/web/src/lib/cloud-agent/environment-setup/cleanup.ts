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
        owner
      ),
  });
}
