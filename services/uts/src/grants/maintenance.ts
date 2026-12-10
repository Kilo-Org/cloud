import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  authorizationCodes,
  dpopProofs,
  refreshGrants,
  revocations,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
  thirdPartyRotatedTokens,
} from '../db/schema';
import { recordThirdPartyFamilyRevocations } from './end';
import { grantFeedCutoff } from './limits';

const batch = 5000;

async function retireExpiredGrants(
  tx: UtsDb,
  table: typeof refreshGrants | typeof thirdPartyGrantFamilies
) {
  const deadline = table === refreshGrants ? refreshGrants.idleExpiresAt : table.expiresAt;
  const expired = tx
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.status, 'active'), lte(deadline, grantFeedCutoff)))
    .limit(batch)
    .for('update', { skipLocked: true });
  const result = await tx
    .update(table)
    .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: 'session_ended' })
    .where(inArray(table.id, expired));
  return result.rowCount ?? 0;
}

export async function maintainThirdPartyClients(tx: UtsDb) {
  const result = await tx.execute(sql`
    DELETE FROM ${thirdPartyClients} AS client
    WHERE client.client_id IN (
      SELECT stale.client_id FROM ${thirdPartyClients} AS stale
      WHERE stale.status = 'active' AND stale.cache_expires_at < now() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM ${thirdPartyConsents} AS consent WHERE consent.client_id = stale.client_id)
      LIMIT ${batch} FOR UPDATE OF stale SKIP LOCKED
    ) AND client.status = 'active' AND client.cache_expires_at < now() - interval '1 day'
  `);
  return [{ kind: 'third_party_clients', deleted: result.rowCount ?? 0 }];
}

export async function maintainOAuthRows(tx: UtsDb) {
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE ${thirdPartyGrantFamilies} AS family
    SET status = 'revoked', revoked_at = now(), revoke_reason = 'client_blocked'
    WHERE family.id IN (
      SELECT live.id FROM ${thirdPartyClients} AS client
      JOIN ${thirdPartyGrantFamilies} AS live ON live.client_id = client.client_id AND live.status = 'active'
      WHERE client.status = 'blocked' LIMIT ${batch} FOR UPDATE OF live SKIP LOCKED
    ) AND family.status = 'active'
    RETURNING family.id
  `);
  await recordThirdPartyFamilyRevocations(
    tx,
    rows.map(row => row.id)
  );
  const result = [
    { kind: 'blocked_client_families', deleted: rows.length },
    { kind: 'expired_first_party_grants', deleted: await retireExpiredGrants(tx, refreshGrants) },
    {
      kind: 'expired_third_party_families',
      deleted: await retireExpiredGrants(tx, thirdPartyGrantFamilies),
    },
  ];
  const deletions = {
    authorization_codes: sql`DELETE FROM ${authorizationCodes} WHERE code_hash IN (
      SELECT stale.code_hash FROM ${authorizationCodes} AS stale
      WHERE stale.expires_at < now() - interval '1 hour' LIMIT ${batch}
    )`,
    third_party_refresh_tokens: sql`DELETE FROM ${thirdPartyRefreshTokens} WHERE family_id IN (
      SELECT ended.family_id FROM ${thirdPartyGrantFamilies} AS family
      JOIN ${thirdPartyRefreshTokens} AS ended ON ended.family_id = family.id
      WHERE family.status = 'revoked' OR family.expires_at <= ${grantFeedCutoff} LIMIT ${batch}
    )`,
    third_party_rotated_tokens: sql`DELETE FROM ${thirdPartyRotatedTokens} WHERE token_key IN (
      SELECT stale.token_key FROM ${thirdPartyRotatedTokens} AS stale WHERE stale.family_expires_at <= now()
      ORDER BY stale.family_expires_at LIMIT ${batch}
    )`,
    revocations: sql`DELETE FROM ${revocations} WHERE id IN (
      SELECT stale.id FROM ${revocations} AS stale WHERE stale.feed_expires_at < now() LIMIT ${batch}
    )`,
    dpop_proofs: sql`DELETE FROM ${dpopProofs} WHERE (jkt, jti) IN (
      SELECT stale.jkt, stale.jti FROM ${dpopProofs} AS stale WHERE stale.expires_at < now() LIMIT ${batch}
    )`,
  };
  for (const [kind, statement] of Object.entries(deletions)) {
    const deletion = await tx.execute(statement);
    result.push({ kind, deleted: deletion.rowCount ?? 0 });
  }
  return result;
}
