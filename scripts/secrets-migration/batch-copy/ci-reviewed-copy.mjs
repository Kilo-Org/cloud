import { admitCiCopy } from './ci-copy-admission.mjs';
import { copyReviewedRows } from './copy-reviewed-rows.mjs';

function ownData(record, key) {
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

/**
 * Supply the reviewed createManifest result and metadata as in admitCiCopy. The out-of-band
 * source attestation must cover every selected binding in that manifest, and the named reader
 * must be bound to that origin without fallback. Use the runner's Create-only callback contract.
 *
 * Supply `ready: true` from trusted approval, not dispatch inputs, and an `isActive()` check of
 * the current enable signal and deadline before each read and Create. Admission checks attempt
 * one; it does not claim this scope across dispatches.
 */
export async function runCiReviewedCopy(input) {
  const admission = admitCiCopy(input);
  if (admission.outcome !== 'admitted') return admission;

  try {
    if (ownData(input, 'ready') !== true) return { outcome: 'disabled' };
    return await copyReviewedRows({
      manifest: ownData(input, 'manifest'),
      scope: admission.scope,
      readApprovedSource: ownData(input, 'readApprovedSource'),
      createAtApprovedDestination: ownData(input, 'createAtApprovedDestination'),
      isActive: ownData(input, 'isActive'),
    });
  } catch {
    return { outcome: 'invalid_input' };
  }
}
