import {
  and,
  count,
  eq,
  exists,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { UtsDb } from '../db/client';
import {
  accountUserCodeFailures,
  browserSessions,
  ciTrustPolicies,
  deviceCodes,
  gatePasses,
  networkUserCodeFailures,
  oidcTrustPolicies,
  orgBotKeys,
  passkeyCredentials,
  personalAccessTokens,
  signInFlows,
  signInMethods,
  secretCrudConfirmations,
  stepUps,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  tickets,
  webauthnChallenges,
} from '../db/schema';
import { ROW_MAINTENANCE_BATCH } from '../audit/row-maintenance';
import { RATE_HOUR_AGO } from '../signin/rate-limits';

const batch = ROW_MAINTENANCE_BATCH;
const hourAgo = RATE_HOUR_AGO;
// Keep this expression aligned with the browser_sessions_cleanup_idx expression
// index and the guard_browser_session_retention trigger predicate so the scan
// uses the index and never selects a session the database guard rejects.
// The coalesce(cleanup_kept_at, '-infinity') term enforces the 24-hour backoff:
// a session kept for gate-pass provenance is stamped with now(), which the
// browser_sessions_guard_retention_clock trigger accepts, and is skipped until
// the next day.
const sessionDue = sql`greatest(
  least(${browserSessions.idleExpiresAt}, ${browserSessions.expiresAt}, coalesce(${browserSessions.revokedAt}, 'infinity')),
  coalesce(${browserSessions.cleanupKeptAt}, '-infinity')
) < now() - interval '1 day'`;

async function deleteStale(tx: UtsDb, table: PgTable, key: PgColumn, time: PgColumn, cutoff: SQL) {
  const due = lt(time, cutoff);
  const result = await tx
    .delete(table)
    .where(and(due, inArray(key, tx.select({ key }).from(table).where(due).limit(batch))));
  return result.rowCount ?? 0;
}

async function deleteStaleDeviceCodes(tx: UtsDb) {
  const code = deviceCodes;
  const family = thirdPartyGrantFamilies;
  const due = lt(code.expiresAt, hourAgo);
  const deleted = tx.$with('deleted_device_codes').as(
    tx
      .delete(code)
      .where(
        and(due, inArray(code.id, tx.select({ id: code.id }).from(code).where(due).limit(batch)))
      )
      .returning({ id: code.id, consumedAt: code.consumedAt })
  );
  const retired = tx.$with('retired_unredeemed_families').as(
    tx
      .update(family)
      .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: 'session_ended' })
      .where(
        and(
          eq(family.status, 'active'),
          inArray(
            family.id,
            tx.select({ id: deleted.id }).from(deleted).where(isNull(deleted.consumedAt))
          )
        )
      )
      .returning({ id: family.id })
  );
  const [result] = await tx.with(deleted, retired).select({ count: count() }).from(deleted);
  return result.count;
}

function hasGatedProvenance(tx: UtsDb) {
  // Keep this list aligned with every gate-pass foreign key and with
  // guard_browser_session_retention so cleanup never attempts to delete a
  // session that the FK or retention trigger refuses, aborting the batch.
  const references = [
    [passkeyCredentials, passkeyCredentials.gatePassId],
    [personalAccessTokens, personalAccessTokens.gatePassId],
    [orgBotKeys, orgBotKeys.gatePassId],
    [oidcTrustPolicies, oidcTrustPolicies.gatePassId],
    [ciTrustPolicies, ciTrustPolicies.gatePassId],
    [thirdPartyConsents, thirdPartyConsents.gatePassId],
    [deviceCodes, deviceCodes.gatePassId],
    [signInMethods, signInMethods.gatePassId],
    [signInFlows, signInFlows.gatePassId],
  ] satisfies [PgTable, SQLWrapper][];
  return exists(
    tx
      .select({ id: gatePasses.id })
      .from(gatePasses)
      .where(
        and(
          eq(gatePasses.browserSessionId, browserSessions.id),
          or(
            ...references.map(([table, gatePassId]) =>
              exists(
                tx
                  .select({ gatePassId: sql`1` })
                  .from(table)
                  .where(sql`${gatePassId} = ${gatePasses.id}`)
              )
            )
          )
        )
      )
  );
}

export async function maintainSignInRows(tx: UtsDb) {
  const counts = [];
  for (const [kind, table, key, time] of [
    [
      'webauthn_challenges',
      webauthnChallenges,
      webauthnChallenges.challengeHash,
      webauthnChallenges.expiresAt,
    ],
    ['device_codes', deviceCodes, deviceCodes.id, deviceCodes.expiresAt],
    ['tickets', tickets, tickets.ticketHash, tickets.expiresAt],
    ['step_ups', stepUps, stepUps.id, stepUps.expiresAt],
    [
      'secret_crud_confirmations',
      secretCrudConfirmations,
      secretCrudConfirmations.id,
      secretCrudConfirmations.expiresAt,
    ],
    [
      'account_user_code_failures',
      accountUserCodeFailures,
      accountUserCodeFailures.accountId,
      accountUserCodeFailures.windowStartedAt,
    ],
    [
      'network_user_code_failures',
      networkUserCodeFailures,
      networkUserCodeFailures.clientNetwork,
      networkUserCodeFailures.windowStartedAt,
    ],
  ] satisfies [string, PgTable, PgColumn, PgColumn][]) {
    const deleted =
      kind === 'device_codes'
        ? await deleteStaleDeviceCodes(tx)
        : await deleteStale(tx, table, key, time, hourAgo);
    counts.push({ kind, deleted });
  }

  const due = tx.$with('due_browser_sessions').as(
    tx
      .select({ id: browserSessions.id, kept: sql<boolean>`${hasGatedProvenance(tx)}`.as('kept') })
      .from(browserSessions)
      .where(sessionDue)
      .limit(batch)
  );
  const ids = tx.select({ id: due.id }).from(due);
  const stamped = tx.$with('stamped_browser_sessions').as(
    tx
      .update(browserSessions)
      .set({ cleanupKeptAt: sql`now()` })
      .where(and(sessionDue, inArray(browserSessions.id, ids.where(eq(due.kept, true)))))
      .returning({ id: browserSessions.id })
  );
  const result = await tx
    .with(due, stamped)
    .delete(browserSessions)
    .where(
      and(
        sessionDue,
        inArray(browserSessions.id, tx.select({ id: due.id }).from(due).where(eq(due.kept, false)))
      )
    );
  counts.push({ kind: 'browser_sessions', deleted: result.rowCount ?? 0 });
  return counts;
}
