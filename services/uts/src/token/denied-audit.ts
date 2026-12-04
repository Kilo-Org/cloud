import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { browserSessions, refreshGrants, thirdPartyGrantFamilies } from '../db/schema';

export async function claimDeniedAudit(
  tx: UtsDb,
  clientKind: 'first_party' | 'third_party' | 'confidential_web',
  id: string
): Promise<boolean> {
  const table =
    clientKind === 'first_party'
      ? refreshGrants
      : clientKind === 'third_party'
        ? thirdPartyGrantFamilies
        : browserSessions;
  const [claimed] = await tx
    .update(table)
    .set({ deniedAuditedAt: sql`now()` })
    .where(
      and(
        eq(table.id, id),
        or(
          isNull(table.deniedAuditedAt),
          lte(table.deniedAuditedAt, sql`now() - interval '1 minute'`)
        )
      )
    )
    .returning({ id: table.id });
  return claimed !== undefined;
}
