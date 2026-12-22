import { UTS_DEVICE_GRANTS_PER_CLIENT_MAX } from '@kilocode/uts-contracts';
import {
  and,
  eq,
  exists,
  gt,
  isNull,
  lte,
  ne,
  not,
  notExists,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';
import { issuanceLockSql } from '../db/advisory-locks';
import type { UtsDb } from '../db/client';
import {
  authorizationCodes,
  deviceCodes,
  refreshGrants,
  revocations,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
} from '../db/schema';
import { grantFeedCutoff, grantFeedGrace } from '../revocation/entries';
import { BEARER_FAMILY_LIFETIME_SECONDS } from './third-party-family';
export { grantFeedCutoff, grantFeedExpiry } from '../revocation/entries';

const CODES_PER_ACCOUNT = 30;
const CODES_PER_CLIENT = 10;
const GRANTS_PER_ACCOUNT = 100;
const GRANTS_PER_CLIENT = UTS_DEVICE_GRANTS_PER_CLIENT_MAX;

// Longer than any access token: a recently expired refresh credential can still need a feed row.
const bearerFeedCutoff = sql`${grantFeedCutoff} - make_interval(secs => ${BEARER_FAMILY_LIFETIME_SECONDS})`;
const family = thirdPartyGrantFamilies;
const deviceFamily = sql`'device_grant'::uts.auth_method = any(${family.amr})`;
const familyWithinFeedGrace = gt(family.expiresAt, grantFeedCutoff);

export function thirdPartyFamilyFeedEligible(tx: UtsDb) {
  const token = thirdPartyRefreshTokens;
  const refreshForFamily = eq(token.familyId, family.id);
  const hasRefresh = exists(
    tx
      .select({ id: token.familyId })
      .from(token)
      .where(and(refreshForFamily, gt(token.idleExpiresAt, grantFeedCutoff)))
  );
  // An older maintenance run could already have deleted the refresh row of a long-lived family
  // that just expired. Retain its full verifier grace rather than guessing it was bearer-only.
  const expiredLegacyRefresh = and(
    lte(family.expiresAt, sql`now()`),
    gt(family.expiresAt, sql`${family.createdAt} + interval '1 day'`),
    notExists(tx.select({ id: token.familyId }).from(token).where(refreshForFamily))
  );
  return and(
    familyWithinFeedGrace,
    or(
      hasRefresh,
      and(not(deviceFamily), gt(family.createdAt, bearerFeedCutoff)),
      expiredLegacyRefresh
    )
  );
}

// Creation is serialized across clients and isolates. Revocation never needs these locks.
async function lockIssuance(tx: UtsDb, accountId: string, kind: 'code' | 'grant'): Promise<void> {
  await tx.execute(sql`select ${issuanceLockSql(kind, accountId)}`);
}

async function underLimit(
  tx: UtsDb,
  candidates: SQLWrapper,
  clientId: string,
  accountLimit: number,
  clientLimit: number
): Promise<boolean> {
  const {
    rows: [row],
  } = await tx.execute<{ allowed: boolean }>(sql`
    SELECT count(*) < ${accountLimit} AND count(*) FILTER (WHERE client_id = ${clientId}) < ${clientLimit} AS allowed
    FROM (${candidates}) AS candidates(client_id)
  `);
  return row.allowed;
}

/** Counts recent codes even after redemption, so cycling grants does not reopen the window. */
export async function codeIssuanceAllowed(tx: UtsDb, accountId: string, clientId: string) {
  await lockIssuance(tx, accountId, 'code');
  const minuteAgo = sql`now() - interval '1 minute'`;
  const codes = tx
    .select({ clientId: authorizationCodes.clientId })
    .from(authorizationCodes)
    .where(
      and(eq(authorizationCodes.accountId, accountId), gt(authorizationCodes.expiresAt, sql`now()`))
    )
    .limit(CODES_PER_ACCOUNT);
  const approvedDevices = tx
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
  return underLimit(
    tx,
    codes.unionAll(approvedDevices),
    clientId,
    CODES_PER_ACCOUNT,
    CODES_PER_CLIENT
  );
}

/** Bounds the set of parent grants that could still add feed entries if revoked together. */
export async function grantIssuanceAllowed(
  tx: UtsDb,
  accountId: string,
  clientId: string,
  replacingApproval?: string
) {
  await lockIssuance(tx, accountId, 'grant');
  // A revoked grant keeps its slot until its 20-minute feed row expires (`grantFeedCutoff`):
  // counting only active grants would let revocation free slots at once, so cycling
  // create-and-revoke could overflow the capped revocation feed.
  const grants = tx
    .select({ clientId: refreshGrants.clientId })
    .from(refreshGrants)
    .where(
      and(
        eq(refreshGrants.accountId, accountId),
        isNull(refreshGrants.parentGrantId),
        or(
          and(eq(refreshGrants.status, 'active'), gt(refreshGrants.idleExpiresAt, grantFeedCutoff)),
          gt(refreshGrants.revokedAt, grantFeedCutoff)
        )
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
  const families = tx
    .select({ clientId: family.clientId })
    .from(family)
    .where(
      and(
        eq(family.accountId, accountId),
        replacingApproval === undefined ? undefined : ne(family.id, replacingApproval),
        or(
          and(
            eq(family.status, 'active'),
            or(and(familyWithinFeedGrace, activeApproval), thirdPartyFamilyFeedEligible(tx))
          ),
          // A sign-out also revokes OIDC families that expired long ago, for their Logout Tokens.
          // Those wrote no feed row, so they hold no slot and never block the next sign-in. A
          // `conservative` revocation feeds even an expired family, which then holds one.
          and(
            gt(family.revokedAt, grantFeedCutoff),
            or(
              gt(family.expiresAt, sql`${family.revokedAt} - ${grantFeedGrace}`),
              exists(
                tx
                  .select({ id: revocations.id })
                  .from(revocations)
                  .where(
                    and(
                      eq(revocations.kind, 'third_party_family'),
                      eq(revocations.subjectId, sql`${family.id}::text`),
                      gt(revocations.feedExpiresAt, sql`now()`)
                    )
                  )
              )
            )
          )
        )
      )
    )
    .limit(GRANTS_PER_ACCOUNT);
  return underLimit(tx, grants.unionAll(families), clientId, GRANTS_PER_ACCOUNT, GRANTS_PER_CLIENT);
}
