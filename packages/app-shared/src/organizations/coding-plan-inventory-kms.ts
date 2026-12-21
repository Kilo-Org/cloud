import { KILO_ORGANIZATION_ID } from './kilo-organization';

export const CODING_PLAN_INVENTORY_KMS_PROVIDER_ID = 'coding-plan-inventory';

/**
 * Encrypts inventory credentials under the Kilo organization, bound to the lowercased
 * inventory row id so an envelope copied to another row does not decrypt.
 */
export function codingPlanInventoryKmsContext(inventoryId: string) {
  return {
    key_id: inventoryId.toLowerCase(),
    owner_type: 'organization',
    owner_id: KILO_ORGANIZATION_ID,
    provider_id: CODING_PLAN_INVENTORY_KMS_PROVIDER_ID,
  } as const;
}
