import 'server-only';
import { z } from 'zod';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { KiloOrganizationIdSchema } from '@kilocode/usage-contracts';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  claudeBillingEffectiveConnection,
  getGrantedClaudeBillingConnection,
  type ClaudeBillingOwner,
} from './store';
import { claudeBillingOwnerMatches } from './owner';
import type { ConnectionConnector } from '../connector';

/**
 * The owner a pending link completes, and the owner the web app's internal
 * payer-state route reads. Parsing ignores fields it does not name.
 */
export const ClaudeBillingOwnerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('personal'), kiloUserId: z.string().min(1) }),
  z.object({ kind: z.literal('organization'), organizationId: KiloOrganizationIdSchema }),
]) satisfies z.ZodType<ClaudeBillingOwner>;

/**
 * The connection fields routing reads, and the reply of the web app's internal
 * payer-state route. `kilo_user_id` and `organization_id` name the owner the
 * connection is granted to, and `created_by` who wrote that grant.
 */
export type ClaudeBillingPayerState = Pick<
  ClaudeBillingConnectionRow,
  'status' | 'user_profile_id' | 'kilo_user_id' | 'organization_id' | 'created_by'
> & { connected_at: string | null; has_refusal: boolean; connector?: ConnectionConnector };

export function claudeBillingPayerState(
  row: ClaudeBillingConnectionRow | null,
  connector?: ConnectionConnector
): ClaudeBillingPayerState | null {
  return row
    ? {
        status: row.status,
        user_profile_id: row.user_profile_id,
        connected_at: row.connected_at ? new Date(row.connected_at).toISOString() : null,
        kilo_user_id: row.kilo_user_id,
        organization_id: row.organization_id,
        created_by: row.created_by,
        has_refusal: row.last_refusal_code !== null || row.last_refusal_at !== null,
        ...(connector ? { connector } : {}),
      }
    : null;
}

/**
 * The owner's Claude payer state, read from the replica (`readDb`) in every
 * region like the gateway's other route and payer settings. Replica lag can delay
 * a link, unlink or status change by a moment, which is accepted. A failed read
 * rejects, and the router refuses the request retryably instead of treating it
 * as no link. There is no in-process cache: every request reads again.
 */
export async function getClaudeBillingPayerState(
  owner: ClaudeBillingOwner
): Promise<ClaudeBillingPayerState | null> {
  const granted = await getGrantedClaudeBillingConnection(owner, readDb);
  if (!granted) return null;
  const connection = claudeBillingEffectiveConnection(granted);
  return claudeBillingOwnerMatches(connection, owner)
    ? claudeBillingPayerState(connection, granted.connector)
    : null;
}
