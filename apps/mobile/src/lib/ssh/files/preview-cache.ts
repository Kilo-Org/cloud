import { Directory, File, Paths } from 'expo-file-system';

import { getSafeCacheFilename } from '@/lib/share-remote-file';
import { isTempFileRegistered } from '@/lib/temp-file-registry';

import { livePreviewUris, SSH_FILE_PREVIEWS_CACHE_DIRECTORY } from './cache-cleanup';

let counter = 0;

export type PreviewCacheFile = Readonly<{
  uri: string;
  release: () => void;
}>;

function previewDirectory(): Directory {
  return new Directory(Paths.cache, SSH_FILE_PREVIEWS_CACHE_DIRECTORY);
}

function deletePreviewFile(uri: string): void {
  livePreviewUris.delete(uri);
  // A shared preview may still be read by the receiving app after the preview
  // closes; the temp-file reaper owns its deletion from then on.
  if (isTempFileRegistered(uri)) {
    return;
  }
  try {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // A delete the platform refused is left for the next startup sweep.
  }
}

/**
 * Reserves a cache path for one preview. Every call gets a new name, so a
 * download still in flight can never overwrite the preview on screen.
 */
export function allocatePreviewCache(name: string): PreviewCacheFile {
  counter += 1;
  const directory = previewDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const uri = new File(
    directory,
    getSafeCacheFilename({ id: `preview-${Date.now()}-${counter}`, filename: name })
  ).uri;
  livePreviewUris.add(uri);
  return {
    uri,
    release: () => {
      deletePreviewFile(uri);
    },
  };
}

/**
 * Drops preview copies an earlier mount left behind. A live preview is kept so
 * sweeping one screen never blanks a preview another screen still shows.
 */
export function sweepPreviewCache(): void {
  try {
    const directory = previewDirectory();
    if (!directory.exists) {
      return;
    }
    for (const entry of directory.list()) {
      if (!livePreviewUris.has(entry.uri) && !isTempFileRegistered(entry.uri)) {
        entry.delete();
      }
    }
  } catch {
    // A failed sweep leaves the copies for the next startup.
  }
}
