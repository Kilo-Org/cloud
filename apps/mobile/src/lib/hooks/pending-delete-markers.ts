import { File, Paths } from 'expo-file-system';
import { z } from 'zod';

import {
  deleteAccountMetadataWithRetry,
  setAccountMetadata,
} from '@/lib/auth/account-metadata-write';
import { readStoredValueWithRetry } from '@/lib/auth/secure-store-read';
import { isProtectedDataAvailable } from '@/lib/protected-data';

/**
 * Durable markers for SecureStore keys whose deletion has not been confirmed.
 *
 * The marker lives in the app's document container, which stays readable while
 * the keychain is locked, so a clear() that was refused can be retried after a
 * restart instead of letting the next load read the stale stored value. A
 * marker written for a value that was superseded by a newer write records the
 * newer value's fingerprint, so a leftover marker does not remove that write.
 */
const MARKER_PREFIX = '.kilo-pending-secure-store-delete-';

export type PendingDeleteMarker =
  | { readonly status: 'absent' }
  | { readonly status: 'pending'; readonly allowedFingerprints: readonly string[] }
  | { readonly status: 'unknown' };

function markerFile(key: string): File {
  return new File(Paths.document, `${MARKER_PREFIX}${encodeURIComponent(key)}`);
}

/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
const HASH_MODULUS = 0x100000000;
const LOW_SEED = 0x811c9dc5;
const HIGH_SEED = 0x9e3779b9;
const LOW_PRIME = 0x01000193;
const HIGH_PRIME = 0x85ebca6b;
const MIX_PRIME = 0xc2b2ae35;
const BYTE_RADIX = 0x100;
const WORD_RADIX = 0x10000;

const pendingMarkerSchema = z.object({
  allowedFingerprints: z.array(z.string()),
});

// Keeps every intermediate product inside the exactly representable integer
// range so the fingerprint is identical across Node and Hermes.
function multiplyModulo(left: number, right: number, modulo: number): number {
  const rightLow = right % WORD_RADIX;
  const rightHigh = Math.floor(right / WORD_RADIX);
  const lowPart = (left * rightLow) % modulo;
  const highPart = (((left * rightHigh) % modulo) * WORD_RADIX) % modulo;
  return (lowPart + highPart) % modulo;
}

function foldByte(hash: number, byte: number, prime: number): number {
  return (multiplyModulo(hash, prime, HASH_MODULUS) + byte) % HASH_MODULUS;
}

/**
 * Stable fingerprint of a stored string. Deterministic across Node and Hermes
 * so a marker written in one process is comparable in the next, and the raw
 * stored value never enters the document container.
 */
export function valueFingerprint(value: string): string {
  let low = LOW_SEED;
  let high = HIGH_SEED;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? 0;
    if (code > 0xffff) {
      index += 1;
    }
    const lowerByte = code % BYTE_RADIX;
    const middleByte = Math.floor(code / BYTE_RADIX) % BYTE_RADIX;
    const upperByte = Math.floor(code / WORD_RADIX) % BYTE_RADIX;
    low = foldByte(low, lowerByte, LOW_PRIME);
    low = foldByte(low, middleByte, LOW_PRIME);
    low = foldByte(low, upperByte, LOW_PRIME);
    high = foldByte(high, upperByte, HIGH_PRIME);
    high = foldByte(high, lowerByte, MIX_PRIME);
    high = foldByte(high, middleByte, HIGH_PRIME);
  }
  return [
    value.length.toString(16),
    low.toString(16).padStart(8, '0'),
    high.toString(16).padStart(8, '0'),
  ].join(':');
}
/* oxlint-enable unicorn/number-literal-case */

/**
 * Reads the marker for `key`. `'unknown'` means the marker could not be
 * inspected, which is not the same as no marker: callers must not fall through
 * to reading the stored value until the marker can be checked.
 */
export function readPendingDeleteMarker(key: string): PendingDeleteMarker {
  try {
    const file = markerFile(key);
    if (!file.exists) {
      return { status: 'absent' };
    }
    const raw = file.textSync();
    if (raw === 'pending') {
      return { status: 'pending', allowedFingerprints: [] };
    }
    const parsed = pendingMarkerSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return { status: 'pending', allowedFingerprints: parsed.data.allowedFingerprints };
    }
    return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}

/**
 * Records that deleting `key` is pending so a later load retries it and
 * refuses to read the stale value in the meantime. Written before the first
 * await so termination anywhere in the delete leaves the marker behind.
 */
export function writePendingDeleteMarker(key: string): boolean {
  try {
    markerFile(key).writeSync('pending');
    return true;
  } catch {
    return false;
  }
}

/**
 * Records a value about to be written for a key with a pending-delete marker,
 * so a marker that outlives the write recognizes the newer value instead of
 * removing it on the next load. Returns false when the marker could not be
 * inspected or updated, and the caller must not write the value then.
 */
export function recordPendingValueWrite(key: string, value: string): boolean {
  const marker = readPendingDeleteMarker(key);
  if (marker.status === 'absent') {
    return true;
  }
  if (marker.status === 'unknown') {
    return false;
  }
  const fingerprint = valueFingerprint(value);
  if (marker.allowedFingerprints.includes(fingerprint)) {
    return true;
  }
  try {
    markerFile(key).writeSync(
      JSON.stringify({
        allowedFingerprints: [...marker.allowedFingerprints, fingerprint],
      })
    );
    return true;
  } catch {
    return false;
  }
}

/** Removes the marker once the key was deleted or a new value was written. */
export function clearPendingDeleteMarker(key: string): boolean {
  try {
    const file = markerFile(key);
    if (!file.exists) {
      return true;
    }
    file.delete();
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes the stored value, retrying a transient refusal so the removed value
 * converges off the disk, and reports whether the delete landed, so a read
 * that starts after a clear() knows whether the disk can still hold the
 * snapshot the clear removed.
 */
export async function removeStoredValueWithMarker(
  key: string,
  onLockedRetry: () => void
): Promise<boolean> {
  // Record the pending delete before the first await: termination while the
  // delete waits behind an in-flight save or retries still leaves the marker
  // behind for the next launch.
  const marked = writePendingDeleteMarker(key);
  try {
    await deleteAccountMetadataWithRetry(key);
    clearPendingDeleteMarker(key);
    return true;
  } catch {
    if (!marked && readPendingDeleteMarker(key).status === 'absent') {
      writePendingDeleteMarker(key);
    }
    // Retry at the next unlock when the keychain is what refused.
    if (!isProtectedDataAvailable()) {
      onLockedRetry();
    }
    return false;
  }
}

export type PendingDeleteResolution =
  | { readonly status: 'resolved'; readonly raw: string | null }
  | { readonly status: 'unresolved' };

/** Resolves a pending-delete marker before any load reads the stored value. */
export async function reconcilePendingDelete(
  key: string,
  onLockedRetry: () => void
): Promise<PendingDeleteResolution> {
  const marker = readPendingDeleteMarker(key);
  if (marker.status === 'unknown') {
    return { status: 'unresolved' };
  }
  if (marker.status === 'pending' && marker.allowedFingerprints.length > 0) {
    const stored = await readStoredValueWithRetry(key);
    if (stored !== null && marker.allowedFingerprints.includes(valueFingerprint(stored))) {
      // The marker outlived a newer write that reached the keychain: keep
      // that value and drop the leftover marker.
      clearPendingDeleteMarker(key);
      return { status: 'resolved', raw: stored };
    }
  }
  const deleted = await removeStoredValueWithMarker(key, onLockedRetry);
  if (!deleted) {
    return { status: 'unresolved' };
  }
  return { status: 'resolved', raw: null };
}

/**
 * Writes a value through the account-metadata path, recording its fingerprint
 * in any pending-delete marker first so a marker that outlives this write
 * recognizes the new value. Resolves whether the write actually ran.
 */
export function persistStoredValueWithMarker(key: string, value: string): Promise<boolean> {
  return setAccountMetadata(key, value, () => {
    if (!recordPendingValueWrite(key, value)) {
      throw new Error('pending delete marker could not be updated');
    }
  });
}
