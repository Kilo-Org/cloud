/**
 * The single source of truth for the control-plane storage cutover contract.
 * Both control-plane Durable Objects read and write this key and must agree on
 * when stored state belongs to an incompatible generation and requires a wipe.
 */
export const CONTROL_PLANE_STORAGE_GENERATION_KEY = 'control_plane_generation';
export const CONTROL_PLANE_STORAGE_GENERATION = 2;

/** Storage is current only when its recorded generation exactly matches the current one. */
export function storageRequiresGenerationWipe(storedGeneration: unknown): boolean {
  return storedGeneration !== CONTROL_PLANE_STORAGE_GENERATION;
}
