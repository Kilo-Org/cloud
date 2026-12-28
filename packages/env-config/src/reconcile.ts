import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { computeReconcilePlan, ProtectedVarConflictError, type ReconcilePlan } from './diff';
import { loadManifest, type LoadedManifest, type ResolvedTarget } from './load';
import { loadStsSecretNames, runSecretGuard, type SecretGuardViolation } from './guard';
import { spliceEnvironmentCatalog } from './adapters/docs';
import {
  applyEasPlan,
  readEasPlainVars,
  type EasApplyState,
  type EasTargetScope,
} from './adapters/eas';
import { applyGithubPlan, readGithubVariables, validateGithubPlan } from './adapters/github';
import type { HttpRetryOptions } from './adapters/http';
import {
  applyVercelPlan,
  readVercelProductionPlainVars,
  type VercelManagedRecord,
} from './adapters/vercel';
import {
  readWranglerRawVars,
  readWranglerVarEntries,
  updateWranglerVars,
} from './adapters/wrangler';
import {
  isRemoteTargetDefinition,
  type RemoteTargetKind,
  type RepoVisibility,
  type TargetId,
} from './schema';

export type FileSyncChange = {
  targetId: string;
  filePath: string;
  changed: boolean;
  plan?: ReconcilePlan;
};

export type RemoteAuthConfig = {
  githubToken?: string;
  vercelToken?: string;
  expoToken?: string;
  githubApiBase?: string;
  vercelApiBase?: string;
  expoApiUrl?: string;
  allowEasPrune?: boolean;
  retry?: HttpRetryOptions;
};

export type ValidateResult =
  | { ok: true; manifest: LoadedManifest }
  | { ok: false; violations: SecretGuardViolation[] };

/**
 * Selects remote hosted targets in manifest order with the canonical target/kind filter semantics.
 */
export function selectRemoteTargets(
  manifest: LoadedManifest,
  filters: {
    targetFilter?: ReadonlySet<string>;
    kindFilter?: ReadonlySet<RemoteTargetKind>;
  } = {}
): ResolvedTarget[] {
  const selected: ResolvedTarget[] = [];
  for (const target of manifest.targets.values()) {
    const def = target.definition;
    if (!isRemoteTargetDefinition(def)) continue;
    if (filters.targetFilter && !filters.targetFilter.has(target.id)) continue;
    if (filters.kindFilter && !filters.kindFilter.has(def.kind)) continue;
    selected.push(target);
  }
  return selected;
}

/**
 * Selects Worker targets in manifest order with the canonical target filter semantics.
 */
export function selectWorkerTargets(
  manifest: LoadedManifest,
  filters: { targetFilter?: ReadonlySet<string> } = {}
): ResolvedTarget[] {
  const selected: ResolvedTarget[] = [];
  for (const target of manifest.targets.values()) {
    if (target.definition.kind !== 'worker') continue;
    if (filters.targetFilter && !filters.targetFilter.has(target.id)) continue;
    selected.push(target);
  }
  return selected;
}

/**
 * Resolves `relPath` inside `repoRoot` and inspects every path component via `lstatSync` to
 * reject absolute paths, `..` traversal, and ANY symlink component (including dangling symlinks).
 */
export function resolveContainedRepoPath(repoRoot: string, relPath: string): string {
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path must be repo-relative, got absolute path: ${relPath}`);
  }
  const canonicalRoot = fs.realpathSync(repoRoot);
  const candidate = path.resolve(canonicalRoot, relPath);
  const relFromRoot = path.relative(canonicalRoot, candidate);
  if (relFromRoot === '' || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`Path '${relPath}' escapes repository root`);
  }

  const segments = relFromRoot.split(path.sep).filter(Boolean);
  let cursor = canonicalRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        // Remaining leaf does not exist yet (e.g. creating docs file); no earlier segment was a symlink.
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Path '${relPath}' traverses a symlink component, which is forbidden`);
    }
  }

  return candidate;
}

/**
 * Loads a manifest and runs the full secret-leak guard against STS policies and value patterns.
 */
export function loadAndValidateManifest(options: {
  manifestPath: string;
  repoRoot?: string;
  stsPolicyDir?: string;
  requireStsPolicyDir?: boolean;
  enforcedVisibility?: RepoVisibility;
}): ValidateResult {
  const manifest = loadManifest(options.manifestPath, { repoRoot: options.repoRoot });
  const stsSecretNames =
    options.stsPolicyDir !== undefined
      ? loadStsSecretNames(options.stsPolicyDir, {
          requireDirectory: options.requireStsPolicyDir ?? false,
        })
      : new Set<string>();
  const violations = runSecretGuard(manifest, {
    stsSecretNames,
    enforcedVisibility: options.enforcedVisibility,
  });
  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true, manifest };
}

function desiredProductionMap(target: ResolvedTarget): Map<string, string> {
  const map = new Map<string, string>();
  for (const [key, entry] of target.production.entries()) {
    map.set(key, entry.value);
  }
  return map;
}

/**
 * Computes a stable SHA-256 digest of one target's resolved `production` env vars.
 * Used by deploy gates (e.g. `vercel-app-decision.mjs`) to rebuild only affected apps when
 * a manifest var changes.
 */
export function hashTargetProductionVars(manifest: LoadedManifest, targetId: TargetId): string {
  const target = manifest.targets.get(targetId);
  if (!target) {
    throw new Error(`Unknown target '${targetId}'`);
  }
  const sortedEntries = [...target.production.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => [key, item.value]);
  const sortedDefinition = Object.fromEntries(
    Object.entries(target.definition).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  return createHash('sha256')
    .update(
      JSON.stringify({
        definition: sortedDefinition,
        production: sortedEntries,
      })
    )
    .digest('hex');
}

/**
 * Synchronizes (or checks in dry-run mode) all Git-tracked generated targets.
 * Preflights ALL paths, canonical destination uniqueness, and accumulated in-memory edits per file
 * BEFORE writing each modified file once (so root + named-env targets in one wrangler.jsonc compose cleanly).
 */
export function syncTrackedFiles(options: {
  manifest: LoadedManifest;
  repoRoot: string;
  write: boolean;
  docsPath?: string;
  targetFilter?: ReadonlySet<string>;
}): FileSyncChange[] {
  const changes: FileSyncChange[] = [];
  const seenDestinations = new Map<string, string>();
  const fileBuffers = new Map<string, { writePath: string; original: string; current: string }>();

  const fileIdentityKey = (absPath: string, allowMissing: boolean): string => {
    try {
      const stat = fs.lstatSync(absPath);
      return `inode:${String(stat.dev)}:${String(stat.ino)}`;
    } catch (error) {
      if (
        allowMissing &&
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return `path:${absPath}`;
      }
      throw error;
    }
  };

  const loadBuffer = (
    absPath: string,
    fileKey: string,
    allowMissing: boolean
  ): { writePath: string; original: string; current: string } => {
    const existing = fileBuffers.get(fileKey);
    if (existing) return existing;
    const text = allowMissing && !fs.existsSync(absPath) ? '' : fs.readFileSync(absPath, 'utf8');
    const buf = { writePath: absPath, original: text, current: text };
    fileBuffers.set(fileKey, buf);
    return buf;
  };

  for (const target of selectWorkerTargets(options.manifest, {
    targetFilter: options.targetFilter,
  })) {
    if (target.definition.kind !== 'worker') continue;
    const absPath = resolveContainedRepoPath(options.repoRoot, target.definition.wranglerPath);
    const fileKey = fileIdentityKey(absPath, false);
    const destKey = `${fileKey}::${target.definition.wranglerEnv ?? '<root>'}`;
    const existingTarget = seenDestinations.get(destKey);
    if (existingTarget !== undefined) {
      throw new Error(
        `Worker targets '${existingTarget}' and '${target.id}' resolve to the same destination '${destKey}'`
      );
    }
    seenDestinations.set(destKey, target.id);

    const buffer = loadBuffer(absPath, fileKey, false);
    const jsonKeys = new Set<string>();
    for (const [key, item] of target.production.entries()) {
      if (item.json) jsonKeys.add(key);
    }

    let entries: ReturnType<typeof readWranglerVarEntries>;
    let rawVars: ReturnType<typeof readWranglerRawVars>;
    try {
      entries = readWranglerVarEntries(buffer.current, target.definition.wranglerEnv);
      rawVars = readWranglerRawVars(buffer.current, target.definition.wranglerEnv);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse ${target.definition.wranglerPath}: ${detail}`, {
        cause: error,
      });
    }
    const current = new Map<string, string>();
    const forceUpdateKeys = new Set<string>();
    for (const [key, entry] of entries.entries()) {
      current.set(key, entry.value);
      if (!jsonKeys.has(key) && !entry.isStringLiteral) {
        forceUpdateKeys.add(key);
      }
    }

    const rawDesired = desiredProductionMap(target);
    const desired = new Map<string, string>();
    for (const [key, value] of rawDesired.entries()) {
      if (jsonKeys.has(key)) {
        const matches = isDeepStrictEqual(rawVars.get(key), JSON.parse(value));
        if (!matches) {
          forceUpdateKeys.add(key);
        }
        desired.set(key, matches && current.has(key) ? (current.get(key) ?? value) : value);
      } else {
        desired.set(key, value);
      }
    }
    const plan = computeReconcilePlan({
      targetId: target.id,
      desired,
      current,
      forceUpdateKeys,
    });

    if (!plan.hasChanges) {
      changes.push({
        targetId: target.id,
        filePath: target.definition.wranglerPath,
        changed: false,
        plan,
      });
      continue;
    }

    const updated = updateWranglerVars(
      buffer.current,
      rawDesired,
      target.definition.wranglerEnv,
      jsonKeys
    );
    if (updated === buffer.current) {
      throw new Error(
        `Worker target '${target.id}' reported changes but updateWranglerVars produced no edit for ${target.definition.wranglerPath}`
      );
    }
    const changed = updated !== buffer.current;
    buffer.current = updated;
    changes.push({
      targetId: target.id,
      filePath: target.definition.wranglerPath,
      changed,
      plan,
    });
  }

  if (options.docsPath !== undefined) {
    const absDocs = resolveContainedRepoPath(options.repoRoot, options.docsPath);
    const docsKey = fileIdentityKey(absDocs, true);
    // Check docs destination against EVERY Worker target in the manifest (even filtered-out ones).
    const allWorkerKeys = new Set<string>(fileBuffers.keys());
    for (const target of options.manifest.targets.values()) {
      if (target.definition.kind !== 'worker') continue;
      const workerAbs = resolveContainedRepoPath(options.repoRoot, target.definition.wranglerPath);
      allWorkerKeys.add(fileIdentityKey(workerAbs, true));
    }
    if (allWorkerKeys.has(docsKey)) {
      throw new Error(
        `Docs destination '${options.docsPath}' aliases a managed Worker wrangler.jsonc file`
      );
    }
    const buffer = loadBuffer(absDocs, docsKey, true);
    const updated = spliceEnvironmentCatalog(buffer.current, options.manifest);
    const changed = updated !== buffer.current;
    buffer.current = updated;
    changes.push({
      targetId: 'docs:environment-md',
      filePath: options.docsPath,
      changed,
    });
  }

  if (options.write) {
    for (const buffer of fileBuffers.values()) {
      if (buffer.current !== buffer.original) {
        fs.writeFileSync(buffer.writePath, buffer.current, 'utf8');
      }
    }
  }

  return changes;
}

type PreparedRemoteTarget =
  | {
      kind: 'github';
      target: ResolvedTarget;
      scope:
        | { kind: 'github-repo'; repository: string }
        | { kind: 'github-env'; repository: string; environment: string };
      plan: ReconcilePlan;
      deps: { token: string; apiBase?: string; retry?: HttpRetryOptions };
    }
  | {
      kind: 'vercel';
      target: ResolvedTarget;
      scope: { projectId: string; projectName: string; teamId?: string };
      plan: ReconcilePlan;
      records: Map<string, VercelManagedRecord>;
      deps: { token: string; apiBase?: string; retry?: HttpRetryOptions };
    }
  | {
      kind: 'eas';
      scope: EasTargetScope;
      plan: ReconcilePlan;
      state: EasApplyState;
      deps: { expoToken: string; apiUrl?: string; allowDelete?: boolean; retry?: HttpRetryOptions };
    };

type RemoteReadTask =
  | {
      kind: 'github';
      target: ResolvedTarget;
      desired: Map<string, string>;
      scope:
        | { kind: 'github-repo'; repository: string }
        | { kind: 'github-env'; repository: string; environment: string };
      deps: { token: string; apiBase?: string; retry?: HttpRetryOptions };
    }
  | {
      kind: 'vercel';
      target: ResolvedTarget;
      desired: Map<string, string>;
      scope: { projectId: string; projectName: string; teamId?: string };
      deps: { token: string; apiBase?: string; retry?: HttpRetryOptions };
    }
  | {
      kind: 'eas';
      target: ResolvedTarget;
      desired: Map<string, string>;
      scope: EasTargetScope;
      deps: { expoToken: string; apiUrl?: string; allowDelete?: boolean; retry?: HttpRetryOptions };
    };

async function readRemoteTask(task: RemoteReadTask): Promise<PreparedRemoteTarget> {
  if (task.kind === 'github') {
    const current = await readGithubVariables(task.scope, task.deps);
    const plan = computeReconcilePlan({
      targetId: task.target.id,
      desired: task.desired,
      current,
    });
    return { kind: 'github', target: task.target, scope: task.scope, plan, deps: task.deps };
  }

  if (task.kind === 'vercel') {
    const { current, records, skippedProtected } = await readVercelProductionPlainVars(
      task.scope,
      task.deps
    );
    const plan = computeReconcilePlan({
      targetId: task.target.id,
      desired: task.desired,
      current,
      skippedSecrets: skippedProtected,
    });
    return {
      kind: 'vercel',
      target: task.target,
      scope: task.scope,
      plan,
      records,
      deps: task.deps,
    };
  }

  const state = await readEasPlainVars(task.scope, task.deps);
  const plan = computeReconcilePlan({
    targetId: task.target.id,
    desired: task.desired,
    current: state.current,
    skippedSecrets: state.skippedProtected,
  });
  return { kind: 'eas', scope: task.scope, plan, state, deps: task.deps };
}

const DEFAULT_READ_CONCURRENCY = 4;

/**
 * Plans (and optionally applies) reconciliation for remote hosted targets (`github-repo`,
 * `github-env`, `vercel`, `eas`).
 *
 * Two-phase execution: reads live state (with bounded read concurrency), computes ALL plans,
 * validates ALL credentials, and checks ALL protected-key conflicts across EVERY selected target
 * BEFORE executing ANY remote mutation.
 */
export async function reconcileRemoteTargets(options: {
  manifest: LoadedManifest;
  repoRoot: string;
  apply: boolean;
  auth: RemoteAuthConfig;
  targetFilter?: ReadonlySet<string>;
  kindFilter?: ReadonlySet<RemoteTargetKind>;
  readConcurrency?: number;
}): Promise<ReconcilePlan[]> {
  const tasks: RemoteReadTask[] = [];

  // Phase 1a: select targets and validate credentials in manifest order BEFORE any remote read.
  for (const target of selectRemoteTargets(options.manifest, {
    targetFilter: options.targetFilter,
    kindFilter: options.kindFilter,
  })) {
    const def = target.definition;
    if (!isRemoteTargetDefinition(def)) continue;
    const desired = desiredProductionMap(target);

    if (def.kind === 'github-repo' || def.kind === 'github-env') {
      const token = options.auth.githubToken;
      if (!token) {
        throw new Error(`GITHUB_TOKEN is required to reconcile target '${target.id}'`);
      }
      tasks.push({
        kind: 'github',
        target,
        desired,
        scope: def,
        deps: {
          token,
          apiBase: options.auth.githubApiBase,
          retry: options.auth.retry,
        },
      });
      continue;
    }

    if (def.kind === 'vercel') {
      const token = options.auth.vercelToken;
      if (!token) {
        throw new Error(`VERCEL_TOKEN is required to reconcile target '${target.id}'`);
      }
      tasks.push({
        kind: 'vercel',
        target,
        desired,
        scope: def,
        deps: {
          token,
          apiBase: options.auth.vercelApiBase,
          retry: options.auth.retry,
        },
      });
      continue;
    }

    if (def.kind === 'eas') {
      const expoToken = options.auth.expoToken;
      if (!expoToken) {
        throw new Error(`EXPO_TOKEN is required to reconcile target '${target.id}'`);
      }
      tasks.push({
        kind: 'eas',
        target,
        desired,
        scope: def,
        deps: {
          expoToken,
          apiUrl: options.auth.expoApiUrl,
          allowDelete: options.auth.allowEasPrune,
          retry: options.auth.retry,
        },
      });
    }
  }

  if (tasks.length === 0) return [];

  // Phase 1b: read live state concurrently with a bounded worker pool, preserving manifest order.
  const requested = options.readConcurrency ?? DEFAULT_READ_CONCURRENCY;
  const concurrency = Number.isFinite(requested)
    ? Math.max(1, Math.floor(requested))
    : DEFAULT_READ_CONCURRENCY;
  const results: Array<PreparedRemoteTarget | undefined> = Array.from(
    { length: tasks.length },
    () => undefined
  );
  let nextTaskIndex = 0;
  let earliestFailureIndex = Number.POSITIVE_INFINITY;
  let earliestFailure: unknown;

  const runWorker = async (): Promise<void> => {
    while (earliestFailureIndex === Number.POSITIVE_INFINITY) {
      const index = nextTaskIndex;
      const task = tasks[index];
      if (task === undefined) return;
      nextTaskIndex += 1;
      try {
        results[index] = await readRemoteTask(task);
      } catch (error) {
        if (index < earliestFailureIndex) {
          earliestFailureIndex = index;
          earliestFailure = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => runWorker()));

  if (earliestFailureIndex !== Number.POSITIVE_INFINITY) {
    throw earliestFailure;
  }

  const prepared = results as PreparedRemoteTarget[];

  // Command-wide conflict and quota gate BEFORE any mutation runs.
  if (options.apply) {
    for (const item of prepared) {
      if (item.plan.conflicts.length > 0) {
        throw new ProtectedVarConflictError(item.plan.targetId, item.plan.conflicts);
      }
      if (item.kind === 'github') {
        validateGithubPlan(item.scope, item.plan);
      }
      if (item.kind === 'eas' && item.plan.deletes.length > 0 && item.deps.allowDelete !== true) {
        throw new Error(
          `Refusing automatic EAS pruning on '${item.plan.targetId}' for ${item.plan.deletes.map(d => `'${d.key}'`).join(', ')}: pass --allow-eas-prune in an exclusive window`
        );
      }
    }

    // Phase 2: apply plans now that all selected targets passed preflight.
    for (const item of prepared) {
      if (!item.plan.hasChanges) continue;
      if (item.kind === 'github') {
        await applyGithubPlan(item.scope, item.plan, item.deps);
      } else if (item.kind === 'vercel') {
        await applyVercelPlan(item.scope, item.plan, item.records, item.deps);
      } else {
        await applyEasPlan(item.scope, item.plan, item.state, item.deps);
      }
    }
  }

  return prepared.map(item => item.plan);
}
