import { copyReviewedRows } from './copy-reviewed-rows.mjs';
import { admitVercelBuild } from './vercel-build-admission.mjs';

function ownData(record, key) {
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

/**
 * Build only. Supply `expected`, `buildMetadata`, `sourceScope` and `writerPresent` as in
 * `admitVercelBuild`, a reviewed `createManifest` result, and the runner callbacks. The caller
 * supplies the active grant/deadline check. Preview proof must not use this entry point.
 */
export async function runVercelReviewedBuild(input) {
  const admission = admitVercelBuild(input);
  if (admission.outcome !== 'admitted') return admission;
  if (admission.mode !== 'migration') return { outcome: 'invalid_approval' };

  try {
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
