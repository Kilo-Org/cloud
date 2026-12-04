import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { thirdPartyGrantFamilies, thirdPartyRefreshTokens } from '../db/schema';

type NewFamily = Pick<
  typeof thirdPartyGrantFamilies.$inferInsert,
  'accountId' | 'clientId' | 'consentId' | 'scopes' | 'orgId' | 'authTime' |
  'selectedSsoBrowserSessionId' | 'selectedSsoConnection' | 'selectedSsoOrganization'
> & { id: string; amr: readonly string[] };

export async function createThirdPartyFamily(tx: UtsDb, family: NewFamily) {
  await tx.insert(thirdPartyGrantFamilies).values({
    ...family,
    amr: sql`array(select distinct method from unnest(${sql.param(family.amr)}::uts.auth_method[]) method order by method)`,
    expiresAt: sql`now() + interval '90 days'`,
  });
}

export async function createThirdPartyRefresh(tx: UtsDb, familyId: string, tokenHash: Uint8Array) {
  const [token] = await tx.insert(thirdPartyRefreshTokens).values({
    familyId,
    tokenHash: Buffer.from(tokenHash),
    idleExpiresAt: sql`now() + interval '30 days'`,
  }).returning({ deadline: thirdPartyRefreshTokens.idleExpiresAt });
  return token.deadline;
}
