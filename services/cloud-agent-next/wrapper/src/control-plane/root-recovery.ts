import path from 'node:path';
import { pathBelowCwd, rootPathPrefix } from '../../../src/shared/environment-workspace.js';
import type { WorktreeRecovery } from '../../../src/shared/worktree-changes-wire.js';
import { rootForPath } from '../restore-roots.js';
import type { RestoreDiffSkip } from '../restore-session.js';
import type { restoreWorktreeRecovery } from './worktree-recovery.js';
import type { RouteRoot } from './workspace-roots.js';

export type RootRecoveryDiffs = {
  applied: number;
  skipped: number;
  total: number;
  skippedDiffs: RestoreDiffSkip[];
};

/** The report keeps this many skipped files, as the one-root restore does. */
const MAX_SKIPPED_DIFFS = 100;

/** Independent roots restored in parallel, matching the wrapper's per-root bound. */
export const ROOT_RECOVERY_CONCURRENCY = 4;

type RootRecovery = { root: RouteRoot; recovery: WorktreeRecovery };

/**
 * Splits the saved changes of a route by repository. A saved path is relative
 * to the Kilo cwd, so it starts with its repository's directory below the cwd
 * (`web/src/a.ts`); the patch of the file is relative to the repository and is
 * not touched. A route with one root, or a path in no root, keeps the saved
 * form: a V1 route restores exactly what it saved.
 */
function splitRecovery(
  cwd: string,
  roots: readonly RouteRoot[],
  recovery: WorktreeRecovery
): { perRoot: RootRecovery[]; unrouted: WorktreeRecovery['files'] } {
  const [only] = roots;
  if (only !== undefined && roots.length === 1 && rootPathPrefix(cwd, only.directory) === '') {
    return { perRoot: [{ root: only, recovery }], unrouted: [] };
  }
  const directories = roots.map(root => root.directory);
  const files = new Map<string, WorktreeRecovery['files']>(
    roots.map(root => [path.resolve(root.directory), []])
  );
  const unrouted: WorktreeRecovery['files'] = [];
  for (const file of recovery.files) {
    // A saved path is relative to the cwd; the longest root that contains it owns it.
    const absolute = path.resolve(cwd, file.path);
    const owner = rootForPath(directories, absolute);
    if (owner === undefined || absolute === owner) unrouted.push(file);
    else files.get(owner)?.push({ ...file, path: absolute.slice(owner.length + 1) });
  }
  return {
    perRoot: roots.map(root => ({
      root,
      recovery: { files: files.get(path.resolve(root.directory)) ?? [] },
    })),
    unrouted,
  };
}

type RootRestoreResult = { ok: true; diffs: RootRecoveryDiffs } | { ok: false; error: unknown };

/**
 * Restores the saved changes of each root with that root's own repository-
 * relative paths and patches. A root with nothing to restore counts as
 * restored. Dirty roots run concurrently up to ROOT_RECOVERY_CONCURRENCY;
 * roots share one deadline, but an individual failure does not stop the
 * others before that deadline. Once the concurrent restores settle, `onRoot`
 * reports each root in `perRoot` order, so ingest restoration does not
 * overwrite it with older diffs. Totals, skipped diffs, and the selected
 * failure also follow `perRoot` order so a concurrent finish order never
 * changes the report.
 */
export async function restoreRootRecoveries(input: {
  cwd: string;
  roots: readonly RouteRoot[];
  recovery: WorktreeRecovery;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  restore: typeof restoreWorktreeRecovery;
  onRoot: (directory: string, recovered: boolean) => void;
}): Promise<RootRecoveryDiffs> {
  const { perRoot, unrouted } = splitRecovery(input.cwd, input.roots, input.recovery);
  if (perRoot.length > 0) input.signal.throwIfAborted();
  const totals: RootRecoveryDiffs = {
    applied: 0,
    skipped: unrouted.length,
    total: unrouted.length,
    skippedDiffs: unrouted
      .slice(0, MAX_SKIPPED_DIFFS)
      .map(file => ({ file: file.path, reason: 'outside_workspace' as const })),
  };
  const tasks = perRoot.flatMap(({ root, recovery }, index) =>
    recovery.files.length === 0 ? [] : [{ index, root, recovery }]
  );
  const results = new Array<RootRestoreResult | undefined>(perRoot.length);
  let next = 0;
  const worker = async () => {
    while (!input.signal.aborted) {
      const task = tasks[next++];
      if (task === undefined) return;
      try {
        results[task.index] = {
          ok: true,
          diffs: await input.restore(task.root.directory, task.recovery, input.env, input.signal),
        };
      } catch (error) {
        results[task.index] = { ok: false, error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(ROOT_RECOVERY_CONCURRENCY, tasks.length) }, () => worker())
  );
  const failures: unknown[] = [];
  for (let index = 0; index < perRoot.length; index++) {
    const entry = perRoot[index];
    if (entry === undefined) continue;
    const { root, recovery } = entry;
    if (recovery.files.length === 0) {
      input.onRoot(root.directory, true);
      continue;
    }
    const result = results[index];
    if (result === undefined) break;
    if (!result.ok) {
      failures.push(result.error);
      continue;
    }
    const diffs = result.diffs;
    totals.applied += diffs.applied;
    totals.skipped += diffs.skipped;
    totals.total += diffs.total;
    const prefix = rootPathPrefix(input.cwd, root.directory);
    for (const skip of diffs.skippedDiffs) {
      if (totals.skippedDiffs.length >= MAX_SKIPPED_DIFFS) break;
      totals.skippedDiffs.push({
        ...skip,
        file: pathBelowCwd(prefix, skip.file),
      });
    }
    input.onRoot(root.directory, diffs.applied > 0 || diffs.total === 0);
  }
  if (input.signal.aborted) input.signal.throwIfAborted();
  if (failures.length > 0) throw failures[0];
  return totals;
}
