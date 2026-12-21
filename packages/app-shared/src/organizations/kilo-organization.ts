/** The Kilo organization that owns platform-level resources. */
export const KILO_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

/** The `provider_id` Coding Plan inventory data keys are bound to in the KMS encryption context. */
export const CODING_PLAN_INVENTORY_KMS_PROVIDER_ID = 'coding-plan-inventory';

/**
 * Inventory credentials are Kilo's pooled upstream credentials, so their data keys belong to
 * the Kilo organization whoever the row is assigned to. Each data key is bound to its
 * inventory row id, so an envelope copied onto another row does not decrypt.
 */
export function codingPlanInventoryKmsContext(inventoryId: string) {
  return {
    // Admin input may spell the UUID in uppercase while PostgreSQL returns it lowercase; the
    // binding uses the form a later read derives from the row.
    key_id: inventoryId.toLowerCase(),
    owner_type: 'organization',
    owner_id: KILO_ORGANIZATION_ID,
    provider_id: CODING_PLAN_INVENTORY_KMS_PROVIDER_ID,
  } as const;
}
