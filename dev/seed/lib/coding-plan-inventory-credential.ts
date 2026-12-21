import { codingPlanInventoryKmsContext } from '@kilocode/app-shared/organizations';
import type { CodingPlanInventoryCredentialEnvelope } from '@kilocode/db/schema-types';

import { createByokEnvelope } from './byok';

export const inventoryKmsContext = codingPlanInventoryKmsContext;

/**
 * The credential column of a Coding Plan inventory row, sealed through the local `byok-kms`
 * service and bound to `inventoryId`. Insert the row with that explicit id.
 */
export async function sealInventoryCredential(
  inventoryId: string,
  plaintext: string
): Promise<{ encrypted_api_key_envelope: CodingPlanInventoryCredentialEnvelope }> {
  return {
    encrypted_api_key_envelope: await createByokEnvelope(
      inventoryKmsContext(inventoryId),
      plaintext
    ),
  };
}
