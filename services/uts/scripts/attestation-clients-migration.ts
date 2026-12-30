import type { UtsFirstPartyClient } from '@kilocode/uts-contracts';
import { UTS_FIRST_PARTY_CLIENTS } from '@kilocode/uts-contracts';

/**
 * Render the attestation backstop trigger function from the `attestation: 'required'` clients of
 * the canonical contracts catalog. Migration 0017 created the trigger and is immutable;
 * `test/repo/attestation-clients.test.ts` asserts that the active trigger definition across the
 * ordered migration history matches this renderer's output byte-for-byte, so changing the required
 * client list requires emitting a new migration from this renderer instead of editing SQL by hand.
 */
export function attestationRequiredClientIds(clients: readonly UtsFirstPartyClient[]): string[] {
  return clients
    .filter(client => client.kind === 'public_native' && client.attestation === 'required')
    .map(client => client.clientId)
    .sort();
}

export function renderAttestationClientsTriggerSql(
  clients: readonly UtsFirstPartyClient[] = UTS_FIRST_PARTY_CLIENTS
): string {
  const clientIds = attestationRequiredClientIds(clients);
  if (clientIds.length === 0) {
    throw new Error('At least one first-party client must require attestation');
  }
  const quotedClientIds = clientIds
    .map(clientId => `'${clientId.replaceAll("'", "''")}'`)
    .join(', ');

  return `CREATE OR REPLACE FUNCTION uts.require_code_attestation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.client_id IN (${quotedClientIds})
    AND NOT (
      NEW.mobile_browser_verified
      AND NOT EXISTS (
        SELECT 1 FROM uts.code_attestations AS existing
        WHERE existing.code_hash = NEW.code_hash
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM uts.code_attestations AS attested
      WHERE attested.code_hash = NEW.code_hash AND attested.state IN ('attested', 'exempt')
    ) THEN
    RAISE EXCEPTION 'an attestation-required code is consumed only once attested'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
`;
}
