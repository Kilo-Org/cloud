import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The module loader compares real paths, but a launcher keeps the path it was given in argv. A
 * release staged under the `current` symlink therefore needs the same resolution here.
 */
export function isEntrypoint(argvPath: string | undefined, moduleUrl: string): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(argvPath) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}
