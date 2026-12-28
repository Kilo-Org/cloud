import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  findAcceptedDisputeDisabledReason,
  type DisputeCaseReader,
} from '@kilocode/web-shared/lib/autoTopUpDispute';

/**
 * Returns the dispute-disabled reason for an organization when an accepted (or in-progress
 * acceptance) dispute case exists, even if the auto-top-up config row was deleted. The config row
 * also carries the reason when present; this durable lookup keeps the lock from being cleared by
 * deleting or recreating that row.
 */
export async function findOrganizationAcceptedDisputeReason(
  organizationId: string,
  database: DisputeCaseReader = db
): Promise<string | null> {
  return findAcceptedDisputeDisabledReason({ type: 'organization', organizationId }, database);
}
