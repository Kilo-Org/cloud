import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import type { IdentityStore } from './db/client';
import { preparedHoldAccountMaskSql, refreshGrantLivenessSql } from './subjects/predicates';

const dialect = new PgDialect();
const widgetGrantLiveSql = dialect.sqlToQuery(
  refreshGrantLivenessSql({
    status: sql`g.status`,
    deviceStatus: sql`d.status`,
    expiresAt: sql`g.expires_at`,
    idleExpiresAt: sql`g.idle_expires_at`,
  })
).sql;
const widgetAccountHeldSql = dialect.sqlToQuery(
  preparedHoldAccountMaskSql(sql`a.status`, sql`a.id`)
).sql;

const RowSchema = z.object({ id: z.string(), state: z.enum(['live', 'held', 'revoked']) });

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
                 WHEN a.status = 'active' THEN 'live'
                 WHEN ${widgetAccountHeldSql} THEN 'held'
                 ELSE 'revoked'
               END AS state
             FROM unnest($1::uuid[]) AS s(id)
             LEFT JOIN uts.refresh_grants AS g ON g.id = s.id
               AND g.parent_grant_id IS NOT NULL
             LEFT JOIN uts.device_sessions AS d ON d.id = g.device_session_id
               AND ${widgetGrantLiveSql}
             LEFT JOIN uts.accounts AS a ON a.id = g.account_id AND d.id IS NOT NULL`,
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
