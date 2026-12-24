import { File, Paths } from 'expo-file-system';

/**
 * Durable markers for SecureStore keys whose deletion could not land.
 *
 * The marker lives in the app's document container, which stays readable while
 * the keychain is locked, so a clear() that was refused can be retried after a
 * restart instead of letting the next load read the stale stored value.
 */
const MARKER_PREFIX = '.kilo-pending-secure-store-delete-';

function markerFile(key: string): File {
  return new File(Paths.document, `${MARKER_PREFIX}${encodeURIComponent(key)}`);
}

/** Whether the key still has a pending-delete marker on disk. */
export function hasPendingDeleteMarker(key: string): boolean {
  try {
    return markerFile(key).exists;
  } catch {
    return false;
  }
}

/**
 * Records that deleting `key` failed so a later load retries it and refuses to
 * read the stale value in the meantime. Best effort: a marker that cannot be
 * written leaves the in-memory clear in charge for this process.
 */
export function writePendingDeleteMarker(key: string): void {
  try {
    const file = markerFile(key);
    if (!file.exists) {
      file.writeSync('pending');
    }
  } catch {
    // Nowhere durable to record the retry; the in-memory state still hides the
    // cleared value for the rest of this process.
  }
}

/** Removes the marker once the key was deleted or a new value was written. */
export function clearPendingDeleteMarker(key: string): void {
  try {
    const file = markerFile(key);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // A marker whose delete is refused stays and is retried with the next load.
  }
}
