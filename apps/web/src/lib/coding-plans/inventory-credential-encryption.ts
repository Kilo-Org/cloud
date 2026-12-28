import 'server-only';

import { codingPlanInventoryKmsContext } from '@kilocode/app-shared/organizations';
import type { CodingPlanInventoryCredentialEnvelope } from '@kilocode/db/schema-types';
import {
  createByokDataKey,
  encryptByokWithDataKey,
  type ByokDataKey,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import { openKmsCredential } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';

export { codingPlanInventoryKmsContext };
export { CODING_PLAN_INVENTORY_KMS_PROVIDER_ID } from '@kilocode/app-shared/organizations';

/**
 * Creates the data key one write of an inventory row's credential uses. It carries no
 * plaintext, so callers create it before their transaction.
 */
export async function createCodingPlanInventoryDataKey(
  inventoryId: string,
  actorUserId: string
): Promise<ByokDataKey> {
  return await createByokDataKey({
    context: codingPlanInventoryKmsContext(inventoryId),
    actorUserId,
  });
}

export type CodingPlanInventoryCredentialColumns = {
  encrypted_api_key_envelope: CodingPlanInventoryCredentialEnvelope;
};

/** The credential column a write of an inventory row sets. */
export function sealCodingPlanInventoryCredential(
  apiKey: string,
  dataKey: ByokDataKey
): CodingPlanInventoryCredentialColumns {
  return { encrypted_api_key_envelope: encryptByokWithDataKey(apiKey, dataKey) };
}

/**
 * The credential column every revocation, termination and deletion path sets, so the
 * encrypted credential material is removed.
 */
export const CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL = {
  encrypted_api_key_envelope: null,
} as const;

/**
 * The current-assignment marker every transition out of `assigned` clears, so a
 * revocation, termination, reassignment or replacement never leaves a former owner
 * or assignment timestamp on the inventory row.
 */
export const CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT = {
  assigned_to_user_id: null,
  assigned_at: null,
} as const;

/**
 * Reads an inventory row's credential. Null when the credential was removed; a KMS failure
 * throws a `CredentialKmsError`.
 */
export async function openCodingPlanInventoryCredential(row: {
  id: string;
  encrypted_api_key_envelope: CodingPlanInventoryCredentialEnvelope | null;
}): Promise<string | null> {
  return await openKmsCredential(row.encrypted_api_key_envelope, () =>
    codingPlanInventoryKmsContext(row.id)
  );
}
