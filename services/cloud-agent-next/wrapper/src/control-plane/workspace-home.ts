import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import {
  CONTROL_HOME_ROOT,
  LEGACY_CONTROL_HOME_DIR_NAME,
} from '../../../src/shared/runtime-environment.js';

/** Where a wrapper keeps HOME directories; tests point both roots at a temporary tree. */
export type HomeRoots = {
  /** Directory-keyed homes of `worktree` runtime allocations. */
  directory: string;
  /** Per-session homes of allocations that keep their original layout. */
  legacy: string;
};

export function defaultHomeRoots(): HomeRoots {
  return {
    directory: CONTROL_HOME_ROOT,
    legacy: path.join(os.tmpdir(), LEGACY_CONTROL_HOME_DIR_NAME),
  };
}

/**
 * The canonical environment layout for running with a fixed HOME under a
 * workspace directory. Builder setup, sandbox setup, and the session runtime
 * share this layout so caches and runtime files land in the same paths.
 */
export function fixedHomeEnvironment(directory: string, home: string): Record<string, string> {
  return {
    PWD: directory,
    HOME: home,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_RUNTIME_DIR: path.join(home, '.run'),
    KILO_PLATFORM: 'cloud-agent',
  };
}

/**
 * The fixed HOME of one workspace directory. The environment builder and each
 * session in that directory compute the same path, so `~/.cache` and other
 * toolchains written by builder setup are the session's own home after restore.
 */
export function directoryHome(directory: string, root: string = CONTROL_HOME_ROOT): string {
  return path.join(root, createHash('sha256').update(directory).digest('hex'));
}

/**
 * HOME for one route. A spec that still carries `runtimeIsolation` belongs to an
 * allocation that keeps its per-session runtime and HOME; the Sandbox DO strips
 * the field only for a negotiated `worktree` runtime, which keys HOME by
 * directory alone.
 */
export function routeHome(spec: ControlPlaneRouteSpec, roots: HomeRoots): string {
  if (spec.runtimeIsolation === 'per-session') {
    const id = createHash('sha256')
      .update(spec.sessionId)
      .update('\0')
      .update(spec.directory)
      .digest('hex');
    return path.join(roots.legacy, id);
  }
  return directoryHome(spec.directory, roots.directory);
}
