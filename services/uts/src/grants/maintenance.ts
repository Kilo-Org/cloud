import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  authorizationCodes,
  backchannelLogoutTokens,
  dpopProofs,
  pushedAuthorizationRequests,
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
  const result = [{ kind: 'blocked_client_families', deleted: rows.length }];
  const deletions = {
    authorization_codes: sql`DELETE FROM ${authorizationCodes} WHERE code_hash IN (
      SELECT stale.code_hash FROM ${authorizationCodes} AS stale
      WHERE stale.expires_at < now() - interval '1 hour' LIMIT ${batch}
      FOR UPDATE OF stale SKIP LOCKED
    )`,
    third_party_refresh_tokens: sql`DELETE FROM ${thirdPartyRefreshTokens} AS ended
      USING (
        SELECT candidate.family_id FROM (
          SELECT expired.family_id
          FROM ${thirdPartyRefreshTokens} AS expired
          JOIN ${thirdPartyGrantFamilies} AS family ON family.id = expired.family_id
          WHERE expired.idle_expires_at <= ${grantFeedCutoff}
            AND (family.status = 'revoked' OR family.expires_at <= ${grantFeedCutoff})
          UNION ALL
          SELECT future_token.family_id
          FROM ${thirdPartyGrantFamilies} AS family
          JOIN ${thirdPartyRefreshTokens} AS future_token ON future_token.family_id = family.id
          WHERE family.status = 'revoked' AND future_token.idle_expires_at > ${grantFeedCutoff}
          UNION ALL
          SELECT future_token.family_id
          FROM ${thirdPartyGrantFamilies} AS family
          JOIN ${thirdPartyRefreshTokens} AS future_token ON future_token.family_id = family.id
          WHERE family.status = 'active' AND family.expires_at <= ${grantFeedCutoff}
            AND future_token.idle_expires_at > ${grantFeedCutoff}
        ) AS candidate
        JOIN ${thirdPartyRefreshTokens} AS ended ON ended.family_id = candidate.family_id
        JOIN ${thirdPartyGrantFamilies} AS family ON family.id = ended.family_id
        WHERE family.status = 'revoked' OR family.expires_at <= ${grantFeedCutoff}
        LIMIT ${batch}
        FOR UPDATE OF ended SKIP LOCKED
      ) AS locked
      WHERE ended.family_id = locked.family_id
        AND EXISTS (
          SELECT 1 FROM ${thirdPartyGrantFamilies} AS family
          WHERE family.id = ended.family_id
            AND (family.status = 'revoked' OR family.expires_at <= ${grantFeedCutoff})
        )`,
    third_party_rotated_tokens: sql`DELETE FROM ${thirdPartyRotatedTokens} WHERE token_key IN (
      SELECT stale.token_key FROM ${thirdPartyRotatedTokens} AS stale WHERE stale.family_expires_at <= now()
      ORDER BY stale.family_expires_at LIMIT ${batch}
    )`,
    revocations: sql`DELETE FROM ${revocations} WHERE id IN (
      SELECT stale.id FROM ${revocations} AS stale WHERE stale.feed_expires_at < now() LIMIT ${batch}
      FOR UPDATE OF stale SKIP LOCKED
    ) AND feed_expires_at < now()`,
    dpop_proofs: sql`DELETE FROM ${dpopProofs} WHERE (jkt, jti) IN (
      SELECT stale.jkt, stale.jti FROM ${dpopProofs} AS stale WHERE stale.expires_at < now() LIMIT ${batch}
    )`,
    backchannel_logout_tokens: sql`DELETE FROM ${backchannelLogoutTokens} WHERE (issuer, client_id, jti) IN (
      SELECT stale.issuer, stale.client_id, stale.jti FROM ${backchannelLogoutTokens} AS stale
      WHERE stale.expires_at < now() LIMIT ${batch}
    )`,
    pushed_authorization_requests: sql`DELETE FROM ${pushedAuthorizationRequests} WHERE request_hash IN (
      SELECT stale.request_hash FROM ${pushedAuthorizationRequests} AS stale
      WHERE stale.expires_at < now() LIMIT ${batch}
      FOR UPDATE OF stale SKIP LOCKED
    )`,
  };
  for (const [kind, statement] of Object.entries(deletions)) {
    const deletion = await tx.execute(statement);
    result.push({ kind, deleted: deletion.rowCount ?? 0 });
  }
  return result;
}
