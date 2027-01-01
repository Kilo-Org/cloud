import { accessSync, constants, lstatSync, statfsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const KWF_TRANSFORM_CACHE_ROOT = '/cache/kwf-transforms';

/**
 * @param {string} path
 * @returns {boolean}
 */
function isWritableDirectoryIfPresent(path) {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    accessSync(path, constants.W_OK | constants.X_OK);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}

/**
 * Native KWF tasks bind an OverlayFS transform cache at the fixed root below
 * and set KWF_NATIVE=1 only after the mount is active and writable. A missing
 * marker, symlink, unwritable directory or <=20% free space rejects the mount
 * so every consumer keeps its cold local cache default.
 *
 * @param {string} family
 * @param {{ suffix?: string }} [options]
 * @returns {string | undefined}
 */
export function resolveNativeTransformCacheDir(family, options = {}) {
  if (process.env.KWF_NATIVE !== '1') return undefined;
  const configured = process.env.KWF_TRANSFORM_CACHE_DIR ?? KWF_TRANSFORM_CACHE_ROOT;
  if (typeof configured !== 'string' || !isAbsolute(configured)) return undefined;
  const root = resolve(configured);
  const familyName = options.suffix ? `${family}${options.suffix}` : family;
  const familyDir = join(root, familyName);
  try {
    const rootStats = lstatSync(root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return undefined;
    accessSync(root, constants.W_OK | constants.X_OK);
    const fsStats = statfsSync(root);
    if (fsStats.blocks > 0 && fsStats.bavail / fsStats.blocks <= 0.2) return undefined;
    if (!isWritableDirectoryIfPresent(familyDir)) return undefined;
    return familyDir;
  } catch {
    return undefined;
  }
}
