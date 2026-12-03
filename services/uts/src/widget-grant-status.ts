import { z } from 'zod';

import type { IdentityStore } from './db/client';

const RowSchema = z.object({ id: z.string() });

/**
 * Which of these ids name a widget grant the identity store no longer holds as active. Only a
 * widget grant (a child of the app grant that exchanged it) may be answered: an ordinary
 * first-party or delegated grant's status is not the feed Worker's to disclose, so a SID that is
 * not a widget child is omitted even when it is revoked or ended.
 */
export async function revokedWidgetGrants(
  store: IdentityStore,
  sids: readonly string[]
): Promise<string[]> {
  const rows = await store.rows(
    {
      text: `SELECT id::text AS id FROM uts.refresh_grants
             WHERE id = ANY($1::uuid[]) AND status <> 'active'
               AND parent_grant_id IS NOT NULL`,
      values: [sids],
    },
    RowSchema
  );
  return rows.map(row => row.id);
}
