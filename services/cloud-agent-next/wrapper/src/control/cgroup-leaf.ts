import { closeSync, constants, fstatSync, lstatSync, openSync, rmdirSync } from 'node:fs';

export type DirectoryIdentity = { dev: number; ino: number };

/** True for process states that can still run; Z/X/x are dead. */
export function isLiveProcessState(state: string): boolean {
  return state !== 'Z' && state !== 'X' && state !== 'x';
}

/** Opens a directory without following symlinks and pins its dev/ino identity. */
export function openPinnedDirectory(directory: string): { descriptor: number } & DirectoryIdentity {
  const descriptor = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  try {
    const stat = fstatSync(descriptor);
    return { descriptor, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    try {
      closeSync(descriptor);
    } catch {
      // The descriptor is already closed.
    }
    throw error;
  }
}

/** Opens a cgroup control file for writing without following symlinks. */
export function openCgroupDescriptor(file: string): number {
  return openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW);
}

/** Opens an optional cgroup control file, returning undefined when unavailable. */
export function openOptionalCgroupDescriptor(file: string): number | undefined {
  try {
    return openCgroupDescriptor(file);
  } catch {
    return undefined;
  }
}

/** Closes each descriptor once, tolerating already-closed descriptors. */
export function closeDescriptors(descriptors: number[], onError?: () => void): void {
  for (const descriptor of descriptors.splice(0).reverse()) {
    try {
      closeSync(descriptor);
    } catch {
      onError?.();
    }
  }
}

/** True when the path is still the directory with the expected dev/ino identity. */
export function directoryStillMatches(directory: string, expected: DirectoryIdentity): boolean {
  try {
    const stat = lstatSync(directory);
    return stat.isDirectory() && stat.dev === expected.dev && stat.ino === expected.ino;
  } catch {
    return false;
  }
}

/** Removes an identity-verified directory, rejecting symlinks and non-directories. */
export function removeDirectoryIfIdentity(
  directory: string,
  expected: DirectoryIdentity | undefined,
  options: { remove?: (directory: string) => void; onError?: () => void } = {}
): boolean {
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory()) return false;
    if (expected !== undefined && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
      return false;
    }
    (options.remove ?? rmdirSync)(directory);
    return true;
  } catch {
    options.onError?.();
    return false;
  }
}
