const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function ownData(record, key) {
  return record != null && typeof record === 'object'
    ? Object.getOwnPropertyDescriptor(record, key)?.value
    : undefined;
}

const isEpochMs = time => Number.isSafeInteger(time) && time >= 0;
const inside = (time, notBefore, expiresAt) =>
  isEpochMs(time) && time >= notBefore && time < expiresAt;

function clockInside(now, notBefore, expiresAt) {
  try {
    return inside(now(), notBefore, expiresAt);
  } catch {
    return false;
  }
}

/**
 * Scheduler adapter boundary. Supply a reviewed createManifest result and batch { id, scope },
 * a trusted runtime attestation { batchId, scope }, and the provider's scheduledAt. Never derive
 * the attestation or scheduledAt from a request. All times are epoch milliseconds.
 *
 * createClaim({ key, notBefore, expiresAt }) must atomically create a durable one-shot record
 * within that window using storage time. Only a confirmed insert returns 'created'; an existing
 * record returns 'exists'. Expiry limits admission, not record retention. Never delete or reset a
 * claim on expiry, an unknown result, or work failure. The key is stable across ticks and windows.
 *
 * run({ entries, expiresAt }) may start source work only when called here. It rejects on failure;
 * its return value is discarded. Subsequent deadline checks within work belong to the adapter.
 */
export async function runRuntimeAdmission({
  manifest,
  batch,
  attestation,
  activation,
  scheduledAt,
  now,
  createClaim,
  run,
}) {
  let notBefore;
  let expiresAt;
  try {
    if (ownData(activation, 'armed') !== true) return 'unarmed';
    notBefore = ownData(activation, 'notBefore');
    expiresAt = ownData(activation, 'expiresAt');
  } catch {
    return 'invalid_activation';
  }
  if (
    !isEpochMs(notBefore) ||
    !isEpochMs(expiresAt) ||
    expiresAt <= notBefore ||
    expiresAt - notBefore > MAX_WINDOW_MS
  ) {
    return 'invalid_activation';
  }
  if (!inside(scheduledAt, notBefore, expiresAt) || !clockInside(now, notBefore, expiresAt)) {
    return 'outside_window';
  }

  let entries;
  let key;
  try {
    const id = ownData(batch, 'id');
    if (typeof id !== 'string' || !BATCH_ID.test(id) || id !== ownData(attestation, 'batchId')) {
      return 'scope_mismatch';
    }
    entries = manifest.entriesFor(ownData(batch, 'scope'));
    const { runtime, service, environment } = entries[0];
    if (runtime !== 'workers' && runtime !== 'vercel') return 'scope_mismatch';
    const [observed] = manifest.entriesFor(ownData(attestation, 'scope'));
    if (
      observed.runtime !== runtime ||
      observed.service !== service ||
      observed.environment !== environment
    ) {
      return 'scope_mismatch';
    }
    key = `batch-copy/${id}/${runtime}/${service}/${environment}`;
  } catch {
    return 'scope_mismatch';
  }

  if (typeof createClaim !== 'function' || typeof run !== 'function') return 'invalid_adapter';
  let claim;
  try {
    claim = await createClaim({ key, notBefore, expiresAt });
  } catch {
    return 'claim_unconfirmed';
  }
  if (claim === 'exists') return 'already_claimed';
  if (claim !== 'created') return 'claim_unconfirmed';
  if (!clockInside(now, notBefore, expiresAt)) return 'outside_window';

  try {
    await run({ entries, expiresAt });
    return 'completed';
  } catch {
    return 'work_failed';
  }
}
