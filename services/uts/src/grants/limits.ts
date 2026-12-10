import { and, eq, exists, gt, isNull, lte, ne, not, or, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  authorizationCodes,
  deviceCodes,
  refreshGrants,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
} from '../db/schema';
import { BEARER_FAMILY_LIFETIME_SECONDS } from './third-party-family';

const CODES_PER_ACCOUNT = 30;
const CODES_PER_CLIENT = 10;
const GRANTS_PER_ACCOUNT = 100;
const GRANTS_PER_CLIENT = 30;

// Longer than any access token: a recently expired refresh credential can still need a feed row.
export const grantFeedCutoff = sql`now() - interval '20 minutes'`;
const bearerFeedCutoff = sql`${grantFeedCutoff} - make_interval(secs => ${BEARER_FAMILY_LIFETIME_SECONDS})`;
const family = thirdPartyGrantFamilies;
const deviceFamily = sql`'device_grant'::uts.auth_method = any(${family.amr})`;

function familyCanHaveLiveTokens(tx: UtsDb, preserveUnknownRedemption: boolean) {
  const token = thirdPartyRefreshTokens;
  const hasRefresh = exists(
    tx.select({ id: token.familyId }).from(token).where(eq(token.familyId, family.id))
  );
  const deviceCode = tx.select({ id: deviceCodes.id }).from(deviceCodes);
  const redeemed = preserveUnknownRedemption
    ? not(
        exists(
          deviceCode.where(and(eq(deviceCodes.id, family.id), ne(deviceCodes.status, 'consumed')))
        )
      )
    : exists(
        deviceCode.where(and(eq(deviceCodes.id, family.id), eq(deviceCodes.status, 'consumed')))
      );
  // An older maintenance run could already have deleted the refresh row of a long-lived family
  // that just expired. Retain its full verifier grace rather than guessing it was bearer-only.
  const expiredLegacyRefresh = preserveUnknownRedemption
    ? and(
        lte(family.expiresAt, sql`now()`),
        gt(family.expiresAt, sql`${family.createdAt} + interval '1 day'`)
      )
    : undefined;
  return or(
    hasRefresh,
    and(deviceFamily, redeemed),
    and(not(deviceFamily), or(gt(family.createdAt, bearerFeedCutoff), expiredLegacyRefresh))
  );
}

export function thirdPartyFamilyFeedEligible(tx: UtsDb) {
  return and(gt(family.expiresAt, grantFeedCutoff), familyCanHaveLiveTokens(tx, true));
}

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
export async function grantIssuanceAllowed(
  tx: UtsDb,
  accountId: string,
  clientId: string,
  replacingApproval?: string
) {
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
  const activeApproval = exists(
    tx
      .select({ id: deviceCodes.id })
      .from(deviceCodes)
      .where(
        and(
          eq(deviceCodes.id, family.id),
          eq(deviceCodes.status, 'approved'),
          gt(deviceCodes.expiresAt, sql`clock_timestamp()`)
        )
      )
  );
  const families = await tx
    .select({ clientId: family.clientId })
    .from(family)
    .where(
      and(
        eq(family.accountId, accountId),
        eq(family.status, 'active'),
        gt(family.expiresAt, grantFeedCutoff),
        replacingApproval === undefined ? undefined : ne(family.id, replacingApproval),
        or(activeApproval, familyCanHaveLiveTokens(tx, false))
      )
    )
    .limit(GRANTS_PER_ACCOUNT);
  return underLimit(grants, families, clientId, GRANTS_PER_ACCOUNT, GRANTS_PER_CLIENT);
}
