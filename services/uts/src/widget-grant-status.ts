import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import type { IdentityStore } from './db/client';
import { firstPartyGrantLiveSql } from './grants/liveness';
import { accountActiveSql, preparedHoldAccountMaskSql } from './subjects/selected-sso';

const RowSchema = z.object({ id: z.string(), state: z.enum(['live', 'held', 'revoked']) });

const dialect = new PgDialect();
const sqlText = (fragment: SQL): string => dialect.sqlToQuery(fragment).sql;

const widgetGrantLiveSql = sqlText(
  firstPartyGrantLiveSql({
    grantStatus: sql.raw('g.status'),
    grantExpiresAt: sql.raw('g.expires_at'),
    grantIdleExpiresAt: sql.raw('g.idle_expires_at'),
    deviceSessionStatus: sql.raw('d.status'),
  })
);
const accountActiveText = sqlText(accountActiveSql(sql.raw('a.status')));
const accountHeldText = sqlText(preparedHoldAccountMaskSql(sql.raw('a.status'), sql.raw('a.id')));

export type WidgetGrantStates = { revoked: string[]; held: string[] };

/**
 * Which of these ids name a live widget grant, a grant a prepared authority hold masks, or
 * neither. A widget grant lives for days, so its revocation cannot ride the shared short-lived
 * feed; this reads the grant rows themselves.
 *
 * `revoked` is the fail-closed answer: every requested SID that does not match an active,
 * unexpired widget grant, except one a prepared hold masks on an account that was active when the
 * hold began. `held` names those: the grant itself is live, but its account is masked by a hold
 * that clears on its own, so a caller suppresses delivery without retiring the row.
 */
export async function widgetGrantStates(
  store: IdentityStore,
  sids: readonly string[]
): Promise<WidgetGrantStates> {
  const rows = await store.rows(
    {
      text: `SELECT DISTINCT s.id::text AS id,
               CASE
                 WHEN ${accountActiveText} THEN 'live'
                 WHEN ${accountHeldText} THEN 'held'
                 ELSE 'revoked'
               END AS state
             FROM unnest($1::uuid[]) AS s(id)
             LEFT JOIN (
               SELECT g.id, g.account_id
               FROM uts.refresh_grants AS g
               INNER JOIN uts.device_sessions AS d ON d.id = g.device_session_id
               WHERE g.parent_grant_id IS NOT NULL
                 AND ${widgetGrantLiveSql}
             ) AS live_grant ON live_grant.id = s.id
             LEFT JOIN uts.accounts AS a ON a.id = live_grant.account_id`,
      values: [sids],
    },
    RowSchema
  );
  const revoked: string[] = [];
  const held: string[] = [];
  for (const row of rows) {
    if (row.state === 'revoked') revoked.push(row.id);
    else if (row.state === 'held') held.push(row.id);
  }
  return { revoked, held };
}
