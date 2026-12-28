/** Client-side helpers for the local config import flow. */

const BASE64_CHUNK_BYTES = 0x8000;

/**
 * Base64-encode the archive for the tRPC transport without spreading a whole
 * multi-megabyte archive into one `String.fromCharCode` call.
 */
export function encodeArchiveBody(archive: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < archive.length; offset += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...archive.subarray(offset, offset + BASE64_CHUNK_BYTES));
  }
  return btoa(binary);
}

/**
 * Base64-encode the archive without blocking the main thread when the browser
 * supports `FileReader`, which reads the blob off-thread. Falls back to the
 * synchronous encoder when `FileReader` is unavailable.
 */
export function encodeArchiveFile(archive: Uint8Array): Promise<string> {
  if (typeof FileReader === 'undefined') {
    return Promise.resolve(encodeArchiveBody(archive));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('Failed to encode the archive'));
        return;
      }
      const comma = result.indexOf(',');
      if (comma === -1) {
        reject(new Error('Failed to encode the archive'));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read the archive'));
    reader.readAsDataURL(new Blob([archive as BlobPart]));
  });
}

/** Decoded byte length of a base64 payload, accounting for `=` padding. */
export function decodedBase64ByteLength(encoded: string): number {
  if (encoded.length === 0) return 0;
  let padding = 0;
  if (encoded.endsWith('==')) padding = 2;
  else if (encoded.endsWith('=')) padding = 1;
  return Math.floor((encoded.length * 3) / 4) - padding;
}

export type SelectionGuard = {
  /** Start a selection and return its token. */
  begin(): number;
  /** Whether `token` still belongs to the active selection. */
  isCurrent(token: number): boolean;
  /** Drop the active selection so any pending response is ignored. */
  invalidate(): void;
};

/**
 * Guards one import selection at a time. `begin` returns a token that
 * `isCurrent` checks when a preview or apply response arrives, so a superseded
 * archive can never write its result over the displayed selection; `invalidate`
 * drops the active selection on reset.
 */
export function createSelectionGuard(): SelectionGuard {
  let current = 0;
  return {
    begin: () => (current += 1),
    isCurrent: token => token === current,
    invalidate: () => {
      current += 1;
    },
  };
}
