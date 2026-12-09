import { z } from 'zod';

import type { IdentityStore } from './db/client';

const RowSchema = z.object({ id: z.string() });

/**
 * Which of these ids do not name a live widget grant. A widget grant lives for days, so its
 * revocation cannot ride the shared short-lived feed; this reads the grant rows themselves. The
 * answer fails closed: every requested SID that does not match an active, unexpired widget grant
 * is answered, so a deleted account (its child grant cascades away), a blocked account, an ended
 * device session, an expired grant, a revoked grant and an ordinary grant all read the same way.
 * Answering only the not-live ones discloses nothing: an ordinary grant is never live as a widget
 * grant, whether it is active or revoked.
 */
export async function revokedWidgetGrants(
  store: IdentityStore,
  sids: readonly string[]
): Promise<string[]> {
  const rows = await store.rows(
    {
      text: `SELECT DISTINCT s.id::text AS id
             FROM unnest($1::uuid[]) AS s(id)
             WHERE NOT EXISTS (
               SELECT 1 FROM uts.refresh_grants AS g
               JOIN uts.device_sessions AS d ON d.id = g.device_session_id
               JOIN uts.accounts AS a ON a.id = g.account_id
               WHERE g.id = s.id
                 AND g.parent_grant_id IS NOT NULL
                 AND g.status = 'active'
                 AND g.expires_at > now()
                 AND g.idle_expires_at > now()
                AND d.status = 'active'
                AND (
                  a.status = 'active'
                  OR EXISTS (
                    SELECT 1 FROM uts.authority_holds AS h
                    WHERE h.subject = a.id AND h.state = 'prepared'
                  )
                )
            )`,
      values: [sids],
    },
    RowSchema
  );
  return rows.map(row => row.id);
}
