export type TriggerRegistryFence = {
  rowId: string;
  createdAtMs: number;
};

export type StoredTriggerRegistryFence = {
  rowId: string | null | undefined;
  createdAtMs: number | null | undefined;
};

export function resolveTriggerRegistryFence(input: {
  registryRowId?: string;
  registryCreatedAtMs?: number;
}): TriggerRegistryFence | undefined {
  if (input.registryRowId === undefined && input.registryCreatedAtMs === undefined) {
    return undefined;
  }
  if (input.registryRowId === undefined || input.registryCreatedAtMs === undefined) {
    throw new Error('Trigger registry fence requires both row id and creation time');
  }
  return { rowId: input.registryRowId, createdAtMs: input.registryCreatedAtMs };
}

/**
 * A reused trigger id keeps the same Durable Object key. Reject a configuration
 * from a registry row older than the row currently owning the object so a
 * delayed request cannot replace a recreated trigger's configuration.
 */
export function isStaleTriggerRegistryFence(
  existing: StoredTriggerRegistryFence | undefined,
  incoming: TriggerRegistryFence | undefined
): boolean {
  if (
    !incoming ||
    !existing?.rowId ||
    existing.createdAtMs === null ||
    existing.createdAtMs === undefined
  ) {
    return false;
  }
  if (existing.rowId === incoming.rowId) return false;
  return incoming.createdAtMs <= existing.createdAtMs;
}

/**
 * A newer registry row may replace an object left by an older row that reused
 * the same trigger id, including immutable fields that belong to the new trigger.
 */
export function isNewTriggerRegistryGeneration(
  existing: StoredTriggerRegistryFence | undefined,
  incoming: TriggerRegistryFence | undefined
): boolean {
  if (!incoming || !existing?.rowId) return false;
  if (existing.rowId === incoming.rowId) return false;
  if (existing.createdAtMs === null || existing.createdAtMs === undefined) return true;
  return incoming.createdAtMs > existing.createdAtMs;
}

/**
 * Deletion is fenced on the registry row that requested it. Missing stored row
 * ids cover objects created before row tracking existed.
 */
export function triggerRegistryDeleteAllowed(
  existingRowId: string | null | undefined,
  expectedRowId: string | undefined
): boolean {
  if (expectedRowId === undefined) return true;
  if (!existingRowId) return true;
  return existingRowId === expectedRowId;
}
