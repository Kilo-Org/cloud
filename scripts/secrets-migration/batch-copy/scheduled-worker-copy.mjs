import { copyReviewedRows } from './copy-reviewed-rows.mjs';
import { runRuntimeAdmission } from './runtime-admission.mjs';

/**
 * Supply a reviewed manifest and batch, an independently authenticated runtime attestation,
 * and the provider's scheduled time. Never derive the attestation from the batch or a request.
 * Bind createClaim to the same durable claim namespace for every tick of the batch.
 * isEnabled must read the current trusted enable signal and resolve to literal true to proceed.
 */
export async function runScheduledWorkerCopy({
  manifest,
  batch,
  attestation,
  activation,
  scheduledAt,
  now,
  isEnabled,
  createClaim,
  readApprovedSource,
  createAtApprovedDestination,
}) {
  if (typeof isEnabled !== 'function') return { outcome: 'invalid_adapter' };

  let notBefore;
  let copyResult;
  const admission = await runRuntimeAdmission({
    manifest: {
      entriesFor(scope) {
        const entries = manifest.entriesFor(scope);
        if (entries[0].runtime !== 'workers') throw new Error('Expected Worker scope');
        return entries;
      },
    },
    batch,
    attestation,
    activation,
    scheduledAt,
    now,
    createClaim:
      typeof createClaim === 'function'
        ? claim => {
            notBefore = claim.notBefore;
            return createClaim(claim);
          }
        : undefined,
    async run({ entries, expiresAt }) {
      // The admitted rows are immutable; don't read the caller's batch again after claiming.
      const [{ runtime, service, environment }] = entries;
      copyResult = await copyReviewedRows({
        manifest,
        scope: { runtime, service, environment },
        readApprovedSource,
        createAtApprovedDestination,
        async isActive() {
          if ((await isEnabled()) !== true) return false;
          const time = now();
          return Number.isSafeInteger(time) && time >= notBefore && time < expiresAt;
        },
      });
    },
  });
  return admission === 'completed' ? copyResult : { outcome: admission };
}
