import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  authorizationCodes,
  deviceCodes,
  refreshGrants,
  thirdPartyGrantFamilies,
} from '../db/schema';

const CODES_PER_ACCOUNT = 30;
const CODES_PER_CLIENT = 10;
const GRANTS_PER_ACCOUNT = 100;
const GRANTS_PER_CLIENT = 30;

// Longer than any access token: a recently expired refresh credential can still need a feed row.
export const grantFeedCutoff = sql`now() - interval '20 minutes'`;

// Creation is serialized across clients and isolates. Revocation never needs these locks.
async function lockIssuance(tx: UtsDb, accountId: string, kind: 'code' | 'grant'): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`uts.issuance:${kind}:${accountId}`}, 0))`
  );
}

function underLimit(
  first: readonly { clientId: string }[],
  second: readonly { clientId: string }[],
  clientId: string,
  accountLimit: number,
  clientLimit: number
): boolean {
  if (first.length + second.length >= accountLimit) return false;
  let count = 0;
  for (const grant of first) {
    if (grant.clientId === clientId && ++count >= clientLimit) return false;
  }
  for (const grant of second) {
    if (grant.clientId === clientId && ++count >= clientLimit) return false;
  }
  return true;
}

/** Counts recent codes even after redemption, so cycling grants does not reopen the window. */
export async function codeIssuanceAllowed(tx: UtsDb, accountId: string, clientId: string) {
  await lockIssuance(tx, accountId, 'code');
  const minuteAgo = sql`now() - interval '1 minute'`;
  const codes = await tx
    .select({ clientId: authorizationCodes.clientId })
    .from(authorizationCodes)
    .where(
      and(eq(authorizationCodes.accountId, accountId), gt(authorizationCodes.expiresAt, sql`now()`))
    )
    .limit(CODES_PER_ACCOUNT);
  const approvedDevices = await tx
    .select({ clientId: deviceCodes.clientId })
    .from(deviceCodes)
    .where(
      and(
        eq(deviceCodes.accountId, accountId),
        gt(deviceCodes.expiresAt, minuteAgo),
        gt(deviceCodes.approvedAt, minuteAgo)
      )
    )
    .limit(CODES_PER_ACCOUNT);
  return underLimit(codes, approvedDevices, clientId, CODES_PER_ACCOUNT, CODES_PER_CLIENT);
}

/** Bounds the set of parent grants that could still add feed entries if revoked together. */
export async function grantIssuanceAllowed(tx: UtsDb, accountId: string, clientId: string) {
  await lockIssuance(tx, accountId, 'grant');
  const grants = await tx
    .select({ clientId: refreshGrants.clientId })
    .from(refreshGrants)
    .where(
      and(
        eq(refreshGrants.accountId, accountId),
        eq(refreshGrants.status, 'active'),
        isNull(refreshGrants.parentGrantId),
        gt(refreshGrants.idleExpiresAt, grantFeedCutoff)
      )
    )
    .limit(GRANTS_PER_ACCOUNT);
  const families = await tx
    .select({ clientId: thirdPartyGrantFamilies.clientId })
    .from(thirdPartyGrantFamilies)
    .where(
      and(
        eq(thirdPartyGrantFamilies.accountId, accountId),
        eq(thirdPartyGrantFamilies.status, 'active'),
        gt(thirdPartyGrantFamilies.expiresAt, grantFeedCutoff)
      )
    )
    .limit(GRANTS_PER_ACCOUNT);
  return underLimit(grants, families, clientId, GRANTS_PER_ACCOUNT, GRANTS_PER_CLIENT);
}
