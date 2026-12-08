import { and, eq, exists, inArray, lt, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { UtsDb } from '../db/client';
import {
  accountUserCodeFailures,
  browserSessions,
  ciTrustPolicies,
  deviceCodes,
  gatePasses,
  networkUserCodeFailures,
  orgBotKeys,
  passkeyCredentials,
  personalAccessTokens,
  signInFlows,
  signInMethods,
  secretCrudConfirmations,
  stepUps,
  thirdPartyConsents,
  tickets,
  webauthnChallenges,
} from '../db/schema';

const batch = 5000;
const hourAgo = sql`now() - interval '1 hour'`;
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

function hasGatedProvenance(tx: UtsDb) {
  const references = [
    [passkeyCredentials, passkeyCredentials.gatePassId],
    [personalAccessTokens, personalAccessTokens.gatePassId],
    [orgBotKeys, orgBotKeys.gatePassId],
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
    counts.push({ kind, deleted: await deleteStale(tx, table, key, time, hourAgo) });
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
