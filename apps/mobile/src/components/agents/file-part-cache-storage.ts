/* eslint-disable max-lines -- shared cache directory ownership, generation fencing, and fenced write/copy/download/share primitives keep their lifecycle invariants together */
import { Directory, File, Paths } from 'expo-file-system';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { type MaterializedRemoteFile } from '@/lib/share-remote-file';
import { observeTempFileDeletion, registerTempFile } from '@/lib/temp-file-registry';

/** Single owner of the on-disk directory shared by session file-part cache,
 *  renderer, and document-preview artifacts. */
export const FILE_PART_CACHE_DIR_NAME = 'session-file-parts';

/** Fence captured before a cache write starts. Both the shared storage
 *  generation and the caller's auth transition must stay unchanged for the
 *  write to publish its artifact or register it with the temp reaper. */
export type FilePartCacheWriteFence = {
  generation: number;
  authEpoch: number;
};

type FilePartCacheWriteResult = { status: 'written'; file: File } | { status: 'stale' };

type FilePartCacheDownloadResult =
  | { status: 'written'; file: MaterializedRemoteFile }
  | { status: 'stale' };

type DeletableFile = { delete: () => void; uri?: string };

let storageGeneration = 0;
let totalInFlightWrites = 0;
const inFlightWritesByGeneration = new Map<number, number>();
const liveUrisByGeneration = new Map<number, Set<string>>();
/** Reference counts of in-flight writes keyed by destination cache filename;
 *  keeps one failed attempt from deleting a file another attempt is writing. */
const inFlightDestinationWrites = new Map<string, number>();
const storageClearListeners = new Set<() => void>();

/** Observe a synchronous clear of the shared cache directory so in-memory
 *  preview indexes, presented marks, and fences drop with it. */
export function observeFilePartCacheStorageClear(listener: () => void): () => void {
  storageClearListeners.add(listener);
  return () => {
    storageClearListeners.delete(listener);
  };
}

function liveUrisFor(generation: number): Set<string> {
  let uris = liveUrisByGeneration.get(generation);
  if (uris === undefined) {
    uris = new Set<string>();
    liveUrisByGeneration.set(generation, uris);
  }
  return uris;
}

function beginWrite(generation: number): void {
  totalInFlightWrites += 1;
  inFlightWritesByGeneration.set(generation, (inFlightWritesByGeneration.get(generation) ?? 0) + 1);
}

function endWrite(generation: number): void {
  totalInFlightWrites = Math.max(0, totalInFlightWrites - 1);
  const remaining = (inFlightWritesByGeneration.get(generation) ?? 1) - 1;
  if (remaining > 0) {
    inFlightWritesByGeneration.set(generation, remaining);
  } else {
    inFlightWritesByGeneration.delete(generation);
  }
}

function currentGenerationInFlightWrites(): number {
  return inFlightWritesByGeneration.get(storageGeneration) ?? 0;
}

function deleteFileQuietly(file: DeletableFile | undefined): void {
  if (file === undefined) {
    return;
  }
  try {
    file.delete();
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
}

function deleteMaterializedQuietly(file: MaterializedRemoteFile | undefined): void {
  if (file === undefined) {
    return;
  }
  try {
    file.delete();
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
}

function trackLiveUri(generation: number, uri: string): void {
  if (generation !== storageGeneration) {
    return;
  }
  liveUrisFor(generation).add(uri);
}

function untrackLiveUri(uri: string): void {
  for (const uris of liveUrisByGeneration.values()) {
    uris.delete(uri);
  }
}

observeTempFileDeletion(untrackLiveUri);

function beginDestinationWrite(cacheFilename: string): void {
  inFlightDestinationWrites.set(
    cacheFilename,
    (inFlightDestinationWrites.get(cacheFilename) ?? 0) + 1
  );
}

function endDestinationWrite(cacheFilename: string): void {
  const remaining = (inFlightDestinationWrites.get(cacheFilename) ?? 1) - 1;
  if (remaining > 0) {
    inFlightDestinationWrites.set(cacheFilename, remaining);
  } else {
    inFlightDestinationWrites.delete(cacheFilename);
  }
}

function isOwnedByCurrentGeneration(uri: string | undefined, cacheFilename: string): boolean {
  if ((inFlightDestinationWrites.get(cacheFilename) ?? 0) > 0) {
    return true;
  }
  return uri !== undefined && liveUrisByGeneration.get(storageGeneration)?.has(uri) === true;
}

function maybeRemoveEmptyCacheDirectory(): void {
  if (totalInFlightWrites > 0 || currentGenerationInFlightWrites() > 0) {
    return;
  }
  const currentLive = liveUrisByGeneration.get(storageGeneration);
  if (currentLive !== undefined && currentLive.size > 0) {
    return;
  }
  try {
    const directory = new Directory(Paths.cache, FILE_PART_CACHE_DIR_NAME);
    if (!directory.exists) {
      return;
    }
    if (directory.list().length > 0) {
      return;
    }
    directory.delete();
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
}

function cleanUpStaleWrite(file: DeletableFile | undefined, cacheFilename: string): void {
  if (isOwnedByCurrentGeneration(file?.uri, cacheFilename)) {
    return;
  }
  deleteFileQuietly(file);
}

function ensureCacheDirectory(): Directory {
  const directory = new Directory(Paths.cache, FILE_PART_CACHE_DIR_NAME);
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}

export function captureFilePartCacheFence(authEpoch = currentAuthEpoch()): FilePartCacheWriteFence {
  return { generation: storageGeneration, authEpoch };
}

export function isFilePartCacheFenceCurrent(fence: FilePartCacheWriteFence): boolean {
  return (
    fence.generation === storageGeneration &&
    isCurrentAuthEpoch(fence.authEpoch) &&
    !isSignOutActive()
  );
}

export function scopedFilePartCacheId(id: string, generation: number): string {
  return generation === 0 ? id : `${id}-g${generation}`;
}

/** Delete a cache-owned file and drop its current-generation ownership mark. */
export function deleteFilePartCacheFile(file: File | undefined): void {
  if (file === undefined) {
    return;
  }
  deleteFileQuietly(file);
  untrackLiveUri(file.uri);
}

/** Drop a current-generation ownership mark after a caller deletes the file. */
export function releaseFilePartCacheFile(uri: string): void {
  untrackLiveUri(uri);
}

/** Write a base64 body into the shared cache directory and fence the result
 *  against both a storage clear and an auth transition. */
export async function writeFilePartCacheData(options: {
  base64: string;
  cacheFilename: (generation: number) => string;
  fence?: FilePartCacheWriteFence;
  authEpoch?: number;
  registerTemp?: boolean;
}): Promise<FilePartCacheWriteResult> {
  const fence = options.fence ?? captureFilePartCacheFence(options.authEpoch);
  if (!isFilePartCacheFenceCurrent(fence)) {
    return { status: 'stale' };
  }
  const cacheFilename = options.cacheFilename(fence.generation);
  beginWrite(fence.generation);
  beginDestinationWrite(cacheFilename);
  let file: File | undefined = undefined;
  let shouldDelete = false;
  let stale = false;
  try {
    try {
      const directory = ensureCacheDirectory();
      file = new File(directory, cacheFilename);
      await file.write(options.base64, { encoding: 'base64' });
    } catch (error) {
      shouldDelete = true;
      if (!isFilePartCacheFenceCurrent(fence)) {
        stale = true;
        return { status: 'stale' };
      }
      throw error;
    }
    if (!isFilePartCacheFenceCurrent(fence)) {
      shouldDelete = true;
      stale = true;
      return { status: 'stale' };
    }
    trackLiveUri(fence.generation, file.uri);
    if (options.registerTemp === true) {
      registerTempFile(file.uri);
    }
    return { status: 'written', file };
  } finally {
    endDestinationWrite(cacheFilename);
    endWrite(fence.generation);
    if (shouldDelete) {
      cleanUpStaleWrite(file, cacheFilename);
    }
    if (stale) {
      maybeRemoveEmptyCacheDirectory();
    }
  }
}

/** Copy a source file into the shared cache directory under a fenced write. */
export async function copyFilePartCacheFile(options: {
  source: File;
  cacheFilename: (generation: number) => string;
  fence?: FilePartCacheWriteFence;
  authEpoch?: number;
  registerTemp?: boolean;
}): Promise<FilePartCacheWriteResult> {
  const fence = options.fence ?? captureFilePartCacheFence(options.authEpoch);
  if (!isFilePartCacheFenceCurrent(fence)) {
    return { status: 'stale' };
  }
  const cacheFilename = options.cacheFilename(fence.generation);
  beginWrite(fence.generation);
  beginDestinationWrite(cacheFilename);
  let destination: File | undefined = undefined;
  let shouldDelete = false;
  let stale = false;
  try {
    try {
      const directory = ensureCacheDirectory();
      destination = new File(directory, cacheFilename);
      await options.source.copy(destination, { overwrite: true });
    } catch (error) {
      shouldDelete = true;
      if (!isFilePartCacheFenceCurrent(fence)) {
        stale = true;
        return { status: 'stale' };
      }
      throw error;
    }
    if (!isFilePartCacheFenceCurrent(fence)) {
      shouldDelete = true;
      stale = true;
      return { status: 'stale' };
    }
    trackLiveUri(fence.generation, destination.uri);
    if (options.registerTemp === true) {
      registerTempFile(destination.uri);
    }
    return { status: 'written', file: destination };
  } finally {
    endDestinationWrite(cacheFilename);
    endWrite(fence.generation);
    if (shouldDelete) {
      cleanUpStaleWrite(destination, cacheFilename);
    }
    if (stale) {
      maybeRemoveEmptyCacheDirectory();
    }
  }
}

/** Run a remote cache download under the shared storage/auth fence. The
 *  caller supplies its existing transfer primitive; this function owns the
 *  generation-scoped filename, stale cleanup, and temp-file/ownership gate. */
export async function downloadFilePartCacheFile(options: {
  cacheFilename: (generation: number) => string;
  download: (input: { cacheFilename: string }) => Promise<MaterializedRemoteFile>;
  fence?: FilePartCacheWriteFence;
  authEpoch?: number;
  registerTemp?: boolean;
}): Promise<FilePartCacheDownloadResult> {
  const fence = options.fence ?? captureFilePartCacheFence(options.authEpoch);
  if (!isFilePartCacheFenceCurrent(fence)) {
    return { status: 'stale' };
  }
  const cacheFilename = options.cacheFilename(fence.generation);
  beginWrite(fence.generation);
  beginDestinationWrite(cacheFilename);
  let downloaded: MaterializedRemoteFile | undefined = undefined;
  let shouldDelete = false;
  let stale = false;
  try {
    try {
      downloaded = await options.download({ cacheFilename });
      if (!isFilePartCacheFenceCurrent(fence)) {
        shouldDelete = true;
        stale = true;
        return { status: 'stale' };
      }
      trackLiveUri(fence.generation, downloaded.uri);
      if (options.registerTemp === true) {
        registerTempFile(downloaded.uri);
      }
      const written = downloaded;
      return {
        status: 'written',
        file: {
          uri: written.uri,
          delete: () => {
            try {
              written.delete();
            } finally {
              untrackLiveUri(written.uri);
            }
          },
        },
      };
    } catch (error) {
      if (!isFilePartCacheFenceCurrent(fence)) {
        stale = true;
        return { status: 'stale' };
      }
      throw error;
    }
  } finally {
    endDestinationWrite(cacheFilename);
    endWrite(fence.generation);
    if (
      shouldDelete &&
      downloaded !== undefined &&
      !isOwnedByCurrentGeneration(downloaded.uri, cacheFilename)
    ) {
      deleteMaterializedQuietly(downloaded);
    }
    if (stale) {
      maybeRemoveEmptyCacheDirectory();
    }
  }
}

/** Run a cache-backed share under the shared fence; the callback materializes
 *  and hands off its copy, and any stale outcome is cleaned up by the shared
 *  write primitives before this resolves. */
export async function runFencedFilePartCacheShare<T>(
  options: { fence?: FilePartCacheWriteFence; authEpoch?: number },
  run: (fence: FilePartCacheWriteFence) => Promise<T>
): Promise<{ status: 'completed'; value: T } | { status: 'stale' }> {
  const fence = options.fence ?? captureFilePartCacheFence(options.authEpoch);
  if (!isFilePartCacheFenceCurrent(fence)) {
    return { status: 'stale' };
  }
  beginWrite(fence.generation);
  let stale = false;
  try {
    try {
      const value = await run(fence);
      if (!isFilePartCacheFenceCurrent(fence)) {
        stale = true;
        return { status: 'stale' };
      }
      return { status: 'completed', value };
    } catch (error) {
      if (!isFilePartCacheFenceCurrent(fence)) {
        stale = true;
        return { status: 'stale' };
      }
      throw error;
    }
  } finally {
    endWrite(fence.generation);
    if (stale) {
      maybeRemoveEmptyCacheDirectory();
    }
  }
}

/** Delete the shared cache directory and advance the storage generation. */
export function clearFilePartCacheStorage(): void {
  try {
    const directory = new Directory(Paths.cache, FILE_PART_CACHE_DIR_NAME);
    if (directory.exists) {
      directory.delete();
    }
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
  storageGeneration += 1;
  liveUrisByGeneration.clear();
  for (const listener of storageClearListeners) {
    listener();
  }
}

/** Test-only: reset the shared storage generation and ownership tracking. */
export function __resetFilePartCacheStorageForTests(): void {
  storageGeneration = totalInFlightWrites > 0 ? storageGeneration + 1 : 0;
  liveUrisByGeneration.clear();
  inFlightDestinationWrites.clear();
}
