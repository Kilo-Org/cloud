import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';

/**
 * `getImageAsync({ format: 'png' })` re-encodes a copied JPEG as PNG.
 * A large photo can grow past the 20 MB agent cap,
 * and is then rejected with the same toast as an oversized pick. Screenshots,
 * the dominant paste case, are already PNG.
 */

export type ParsedClipboardImage = {
  base64: string;
  mimeType: 'image/png' | 'image/jpeg';
  extension: 'png' | 'jpg';
};

/**
 * Exact decoded byte length of a base64 payload, without decoding it.
 * Handles padded (`==`), single-padded (`=`), and unpadded payloads.
 */
export function decodedBase64ByteLength(payload: string, start = 0, end = payload.length): number {
  let padding = 0;
  if (payload.endsWith('==', end)) {
    padding = 2;
  } else if (payload.endsWith('=', end)) {
    padding = 1;
  }
  return Math.floor(((end - start) * 3) / 4) - padding;
}

const PNG_DATA_PREFIX = 'data:image/png;base64,';
const JPEG_DATA_PREFIX = 'data:image/jpeg;base64,';

/**
 * Parse a `data:<mime>;base64,<payload>` string returned by
 * `expo-clipboard`'s `getImageAsync`. Accepts only PNG and JPEG.
 * Returns `null` for every unsupported or empty input. When `maxBytes` is
 * set, returns `'too-large'` if the decoded data exceeds it without
 * copying the base64 data. Never throws.
 */
export function parseClipboardImageData(
  data: string,
  maxBytes?: number
): ParsedClipboardImage | 'too-large' | null {
  let mimeType: ParsedClipboardImage['mimeType'] = 'image/png';
  let extension: ParsedClipboardImage['extension'] = 'png';
  let start = 0;
  if (data.startsWith(PNG_DATA_PREFIX)) {
    start = PNG_DATA_PREFIX.length;
  } else if (data.startsWith(JPEG_DATA_PREFIX)) {
    // Defensive branch. `readClipboardImageFile` always requests
    // `format: 'png'`, so this branch is unreachable in production.
    // Kept so the parser stays honest if the requested format changes.
    mimeType = 'image/jpeg';
    extension = 'jpg';
    start = JPEG_DATA_PREFIX.length;
  } else {
    return null;
  }

  let end = data.length;
  while (start < end && /\s/.test(data.charAt(start))) {
    start += 1;
  }
  while (end > start && /\s/.test(data.charAt(end - 1))) {
    end -= 1;
  }
  if (start === end) {
    return null;
  }

  if (maxBytes !== undefined && decodedBase64ByteLength(data, start, end) > maxBytes) {
    return 'too-large';
  }

  return { base64: data.slice(start, end), mimeType, extension };
}

/**
 * Check whether the clipboard holds an image of any type.
 * Uses `hasImageAsync`, which inspects only the content type and raises
 * no iOS paste-permission prompt. Returns `false` on any error.
 */
export async function hasClipboardImage(): Promise<boolean> {
  try {
    return await Clipboard.hasImageAsync();
  } catch {
    return false;
  }
}

/**
 * Check whether the clipboard holds a URL.
 * Uses `hasUrlAsync`, which is iOS/macOS only and raises no iOS paste
 * prompt. Returns `false` on any error (including the Android
 * `UnavailabilityError`).
 */
export async function hasClipboardUrl(): Promise<boolean> {
  try {
    return await Clipboard.hasUrlAsync();
  } catch {
    return false;
  }
}

/**
 * Check whether the clipboard holds text of any kind.
 * Uses `hasStringAsync`, which inspects only the content type and raises
 * no iOS paste-permission prompt. Returns `false` on any error.
 *
 * Pairs with `readClipboardText`: an empty read while this returns `true`
 * means the read was denied, not that the clipboard is empty.
 */
export async function hasClipboardText(): Promise<boolean> {
  try {
    return await Clipboard.hasStringAsync();
  } catch {
    return false;
  }
}

/**
 * Read the clipboard text. Returns `''` when the clipboard holds no text,
 * the read was denied, or the read failed.
 */
export async function readClipboardText(): Promise<string> {
  try {
    return await Clipboard.getStringAsync();
  } catch {
    return '';
  }
}

export type ClipboardImageFile = { uri: string; name: string; mimeType: string };

/**
 * Delete the `clipboard-images` cache directory (if present). Called on
 * sign-out and account switch so a prior account's pasted images never
 * leak to the next session. Best-effort and never throws.
 */
export function clearClipboardImages(): void {
  try {
    const directory = new Directory(Paths.cache, 'clipboard-images');
    if (directory.exists) {
      directory.delete();
    }
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
}

/**
 * Read the clipboard image into a cache file.
 *
 * 1. Requests a PNG (`format: 'png'`) from the clipboard.
 * 2. Parses the returned data URI.
 * 3. Rejects an oversized image before any directory or file is created.
 * 4. Writes the decoded base64 payload into `Paths.cache/clipboard-images/`
 *    through the modern `expo-file-system` API.
 *
 * Returns `'too-large'` when `maxBytes` is set and the decoded payload
 * exceeds it. Returns `null` on every other failure: clipboard empty,
 * permission denied, unsupported type, or a write error.
 */
export async function readClipboardImageFile(
  maxBytes?: number
): Promise<ClipboardImageFile | 'too-large' | null> {
  try {
    const image = await Clipboard.getImageAsync({ format: 'png' });
    if (!image) {
      return null;
    }
    const parsed = parseClipboardImageData(image.data, maxBytes);
    if (parsed === 'too-large') {
      return 'too-large';
    }
    if (!parsed) {
      return null;
    }
    const directory = new Directory(Paths.cache, 'clipboard-images');
    directory.create({ idempotent: true, intermediates: true });
    const filename = `pasted-image-${Crypto.randomUUID()}.${parsed.extension}`;
    const file = new File(directory, filename);
    await file.write(parsed.base64, { encoding: 'base64' });
    return {
      uri: file.uri,
      name: `pasted-image.${parsed.extension}`,
      mimeType: parsed.mimeType,
    };
  } catch {
    return null;
  }
}
