import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';

import { AGENT_ATTACHMENT_MAX_BYTES, AGENT_ATTACHMENT_MAX_FILES } from './constants';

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
  let start = PNG_DATA_PREFIX.length;
  let mimeType: ParsedClipboardImage['mimeType'] = 'image/png';
  let extension: ParsedClipboardImage['extension'] = 'png';
  if (data.startsWith(JPEG_DATA_PREFIX)) {
    // Defensive branch. `readClipboardImageFile` always requests
    // `format: 'png'`, so this branch is unreachable in production.
    // Kept so the parser stays honest if the requested format changes.
    start = JPEG_DATA_PREFIX.length;
    mimeType = 'image/jpeg';
    extension = 'jpg';
  } else if (!data.startsWith(PNG_DATA_PREFIX)) {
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

const CLIPBOARD_DIRECTORY_NAME = 'clipboard-images';

/**
 * Clipboard cache caps. Both sit at or above the maximum live composer
 * attachment set (5 files, 20 MB each): 4x the file cap and 5x the byte cap,
 * so eviction only removes orphaned or overflow copies, never all live chips.
 */
export const CLIPBOARD_IMAGE_MAX_FILES = AGENT_ATTACHMENT_MAX_FILES * 4;
export const CLIPBOARD_IMAGE_MAX_BYTES = AGENT_ATTACHMENT_MAX_BYTES * 5;

/** Bounded work before yielding to the event loop during a deletion sweep. */
const DELETE_BATCH_SIZE = 16;

type TrackedClipboardFile = { file: File; bytes: number };

/**
 * Files written by this process, in registration order (oldest first), keyed
 * by URI. Used to prefer evicting untracked prior-process leftovers and to
 * keep the most recent live composer attachments out of eviction.
 */
const trackedFiles = new Map<string, TrackedClipboardFile>();
/** Total decoded bytes of the files currently in `trackedFiles`. */
let trackedBytes = 0;
/** Whether this process has swept prior-process leftovers once. */
let boundsInitialized = false;
/** Whether the directory still holds files written before this process. */
let hasUntrackedFiles = false;

/**
 * Bumped by every account-boundary clear. An async write or sweep that began
 * in an older generation must not register a file or keep deleting in the
 * next account's session.
 */
let clipboardGeneration = 0;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

type CacheEntry = { uri?: string; size?: number; delete?: () => void };

/**
 * File entries expose a numeric `size`; directories do not. Checking it also
 * keeps the boundary clear from ever invoking a recursive directory delete.
 */
function bestEffortDelete(entry: CacheEntry): void {
  try {
    entry.delete?.();
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
}

function listCacheEntries(directory: Directory): CacheEntry[] | null {
  try {
    return directory.list().filter((entry): entry is File => 'size' in entry);
  } catch {
    return null;
  }
}

/**
 * Delete every entry in the `clipboard-images` cache directory in bounded
 * batches separated by event-loop yields, never calling the synchronous
 * recursive directory delete. Called on sign-out and account switch so a
 * prior account's pasted images never leak to the next session.
 *
 * The in-process registry and generation fence are updated synchronously
 * before the first await, so an in-flight pre-boundary write cannot register
 * a file after the boundary. Best-effort and never throws.
 */
export async function clearClipboardImages(): Promise<void> {
  trackedFiles.clear();
  trackedBytes = 0;
  boundsInitialized = false;
  hasUntrackedFiles = false;
  clipboardGeneration += 1;
  const generation = clipboardGeneration;
  try {
    const directory = new Directory(Paths.cache, CLIPBOARD_DIRECTORY_NAME);
    if (!directory.exists) {
      return;
    }
    const entries = listCacheEntries(directory) ?? [];
    let index = 0;
    while (index < entries.length) {
      if (generation !== clipboardGeneration) {
        return;
      }
      const end = Math.min(index + DELETE_BATCH_SIZE, entries.length);
      for (; index < end; index += 1) {
        bestEffortDelete(entries[index] as CacheEntry);
      }
      if (index < entries.length) {
        // oxlint-disable-next-line no-await-in-loop -- yield between bounded delete batches
        await yieldToEventLoop();
      }
    }
  } catch {
    // Best-effort cache hygiene; ignore delete/list failures.
  }
}

type EvictionCandidate = { entry: CacheEntry; uri: string; bytes: number; tracked: boolean };

/**
 * Bound the clipboard cache directory after a write: evict oldest untracked
 * prior-process leftovers first, then oldest tracked entries, until both the
 * entry-count and total-byte caps hold. Never evicts the just-written file or
 * the most recent `AGENT_ATTACHMENT_MAX_FILES` in-process registrations.
 * Chunked with event-loop yields and completely best-effort.
 */
async function enforceClipboardCacheBounds(
  directory: Directory,
  justWrittenUri: string,
  generation: number
): Promise<void> {
  const entries = listCacheEntries(directory);
  if (!entries) {
    return;
  }
  const seenUris = new Set(entries.flatMap(entry => (entry.uri ? [entry.uri] : [])));
  // External removals (e.g. chip removal) delete cache files behind this
  // registry's back; drop stale records so the registry matches the listing
  // and does not grow without bound.
  for (const [uri, record] of trackedFiles) {
    if (!seenUris.has(uri)) {
      trackedFiles.delete(uri);
      trackedBytes = Math.max(0, trackedBytes - record.bytes);
    }
  }
  const trackedUris = [...trackedFiles.keys()];
  const protectedUris = new Set([
    justWrittenUri,
    ...trackedUris.slice(-AGENT_ATTACHMENT_MAX_FILES),
  ]);

  let remainingCount = entries.length;
  let remainingBytes = 0;
  const untracked: EvictionCandidate[] = [];
  const trackedByUri = new Map<string, EvictionCandidate>();

  for (const entry of entries) {
    const key = entry.uri ?? '';
    const record = key ? trackedFiles.get(key) : undefined;
    const bytes = record?.bytes ?? entry.size ?? 0;
    remainingBytes += bytes;
    const candidate: EvictionCandidate = { entry, uri: key, bytes, tracked: Boolean(record) };
    if (record) {
      trackedByUri.set(key, candidate);
    } else {
      untracked.push(candidate);
    }
  }

  // Preserve tracked insertion order (oldest first), skipping tracked files
  // that are no longer present in the directory listing.
  const tracked = trackedUris
    .map(uri => trackedByUri.get(uri))
    .filter((candidate): candidate is EvictionCandidate => candidate !== undefined);

  const shouldEvict = (): boolean =>
    remainingCount > CLIPBOARD_IMAGE_MAX_FILES || remainingBytes > CLIPBOARD_IMAGE_MAX_BYTES;
  let processed = 0;
  let remainingUntracked = untracked.length;
  for (const candidate of [...untracked, ...tracked]) {
    if (!shouldEvict()) {
      break;
    }
    if (generation !== clipboardGeneration) {
      return;
    }
    if (!candidate.uri || !protectedUris.has(candidate.uri)) {
      bestEffortDelete(candidate.entry);
      if (candidate.tracked && candidate.uri) {
        trackedFiles.delete(candidate.uri);
        trackedBytes = Math.max(0, trackedBytes - candidate.bytes);
      } else {
        remainingUntracked -= 1;
      }
      remainingCount -= 1;
      remainingBytes -= candidate.bytes;
      processed += 1;
      if (processed % DELETE_BATCH_SIZE === 0) {
        // oxlint-disable-next-line no-await-in-loop -- yield after each bounded eviction batch
        await yieldToEventLoop();
        if (generation !== clipboardGeneration) {
          return;
        }
      }
    }
  }
  if (generation === clipboardGeneration) {
    hasUntrackedFiles = remainingUntracked > 0;
  }
}

/**
 * Fast path once prior-process leftovers are gone: evict oldest tracked files
 * directly from the registry without re-listing the directory.
 */
async function evictOldestTrackedFiles(justWrittenUri: string, generation: number): Promise<void> {
  const protectedUris = new Set([
    justWrittenUri,
    ...[...trackedFiles.keys()].slice(-AGENT_ATTACHMENT_MAX_FILES),
  ]);
  let processed = 0;
  for (const [uri, record] of trackedFiles) {
    if (
      trackedFiles.size <= CLIPBOARD_IMAGE_MAX_FILES &&
      trackedBytes <= CLIPBOARD_IMAGE_MAX_BYTES
    ) {
      return;
    }
    if (generation !== clipboardGeneration) {
      return;
    }
    if (!protectedUris.has(uri)) {
      bestEffortDelete(record.file);
      trackedFiles.delete(uri);
      trackedBytes = Math.max(0, trackedBytes - record.bytes);
      processed += 1;
      if (processed % DELETE_BATCH_SIZE === 0) {
        // oxlint-disable-next-line no-await-in-loop -- yield after each bounded eviction batch
        await yieldToEventLoop();
        if (generation !== clipboardGeneration) {
          return;
        }
      }
    }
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
 * 5. Bounds the cache directory by entry count and total bytes (best-effort).
 *
 * Returns `'too-large'` when `maxBytes` is set and the decoded payload
 * exceeds it. Returns `null` on every other failure: clipboard empty,
 * permission denied, unsupported type, or a write error.
 */
export async function readClipboardImageFile(
  maxBytes?: number
): Promise<ClipboardImageFile | 'too-large' | null> {
  const generation = clipboardGeneration;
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
    if (generation !== clipboardGeneration) {
      return null;
    }
    const directory = new Directory(Paths.cache, CLIPBOARD_DIRECTORY_NAME);
    directory.create({ idempotent: true, intermediates: true });
    const filename = `pasted-image-${Crypto.randomUUID()}.${parsed.extension}`;
    const file = new File(directory, filename);
    await file.write(parsed.base64, { encoding: 'base64' });
    if (generation !== clipboardGeneration) {
      bestEffortDelete(file);
      return null;
    }
    const bytes = decodedBase64ByteLength(parsed.base64);
    trackedFiles.set(file.uri, { file, bytes });
    trackedBytes += bytes;
    const overCap =
      trackedFiles.size > CLIPBOARD_IMAGE_MAX_FILES || trackedBytes > CLIPBOARD_IMAGE_MAX_BYTES;
    if (!boundsInitialized || overCap) {
      try {
        if (boundsInitialized && !hasUntrackedFiles) {
          await evictOldestTrackedFiles(file.uri, generation);
        } else {
          await enforceClipboardCacheBounds(directory, file.uri, generation);
          boundsInitialized = boundsInitialized || generation === clipboardGeneration;
        }
      } catch {
        // Best-effort cache hygiene; never changes a successful paste result.
      }
      if (generation !== clipboardGeneration || !file.exists) {
        return null;
      }
    }
    return {
      uri: file.uri,
      name: `pasted-image.${parsed.extension}`,
      mimeType: parsed.mimeType,
    };
  } catch {
    return null;
  }
}
