import { Directory, Paths } from 'expo-file-system';

export const SSH_FILES_CACHE_DIRECTORY = 'ssh-files';
export const SSH_FILE_PREVIEWS_CACHE_DIRECTORY = 'ssh-file-previews';

/** Live preview URIs tracked across mounted preview screens; cleared on account teardown. */
export const livePreviewUris = new Set<string>();

function deleteCacheDirectory(name: string): void {
  try {
    const directory = new Directory(Paths.cache, name);
    if (directory.exists) {
      directory.delete();
    }
  } catch {
    // Best-effort cache cleanup: a refused delete never stops remaining teardown steps.
  }
}

/**
 * Deletes downloaded SFTP files (`Paths.cache/ssh-files`) and preview cache
 * copies (`Paths.cache/ssh-file-previews`) at an account boundary so cached
 * remote files never outlive sign-out or leak across accounts.
 */
export function clearSshFileCaches(): void {
  livePreviewUris.clear();
  deleteCacheDirectory(SSH_FILES_CACHE_DIRECTORY);
  deleteCacheDirectory(SSH_FILE_PREVIEWS_CACHE_DIRECTORY);
}
