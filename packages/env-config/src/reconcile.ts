import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { computeReconcilePlan, ProtectedVarConflictError, type ReconcilePlan } from './diff';
import { loadManifest, type LoadedManifest, type ResolvedTarget } from './load';
import { loadStsSecretNames, runSecretGuard, type SecretGuardViolation } from './guard';
import { spliceEnvironmentCatalog } from './adapters/docs';
import { applyEasPlan, readEasProductionPlainVars, type EasManagedRecord } from './adapters/eas';
import { applyGithubPlan, readGithubVariables, validateGithubPlan } from './adapters/github';
import type { HttpRetryOptions } from './adapters/http';
import {
  applyVercelPlan,
  readVercelProductionPlainVars,
  type VercelManagedRecord,
} from './adapters/vercel';
import { readWranglerVarEntries, updateWranglerVars } from './adapters/wrangler';
import type { RepoVisibility, TargetId } from './schema';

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
  stsPolicyDir?: string;
  requireStsPolicyDir?: boolean;
  enforcedVisibility?: RepoVisibility;
}): ValidateResult {
  const manifest = loadManifest(options.manifestPath);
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

function canonicalJson(value: string): string {
  const sortValue = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sortValue);
    if (item !== null && typeof item === 'object') {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map(key => [key, sortValue((item as Record<string, unknown>)[key])])
      );
    }
    return item;
  };
  return JSON.stringify(sortValue(JSON.parse(value)));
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

  for (const target of options.manifest.targets.values()) {
    if (target.definition.kind !== 'worker') continue;
    if (options.targetFilter && !options.targetFilter.has(target.id)) continue;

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

    const entries = readWranglerVarEntries(buffer.current, target.definition.wranglerEnv);
    const current = new Map<string, string>();
    const nonStringKeys = new Set<string>();
    for (const [key, entry] of entries.entries()) {
      if (jsonKeys.has(key)) {
        try {
          current.set(key, canonicalJson(entry.value));
        } catch {
          current.set(key, entry.value);
        }
        if (entry.isStringLiteral) {
          nonStringKeys.add(key);
        }
      } else {
        current.set(key, entry.value);
        if (!entry.isStringLiteral) {
          nonStringKeys.add(key);
        }
      }
    }

    const rawDesired = desiredProductionMap(target);
    const desired = new Map<string, string>();
    for (const [key, value] of rawDesired.entries()) {
      desired.set(key, jsonKeys.has(key) ? canonicalJson(value) : value);
    }
    const plan = computeReconcilePlan({
      targetId: target.id,
      desired,
      current,
      forceUpdateKeys: nonStringKeys,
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
      target: ResolvedTarget;
      scope: { projectId: string };
      plan: ReconcilePlan;
      records: Map<string, EasManagedRecord>;
      deps: { expoToken: string; apiUrl?: string; allowDelete?: boolean; retry?: HttpRetryOptions };
    };

/**
 * Plans (and optionally applies) reconciliation for remote hosted targets (`github-repo`,
 * `github-env`, `vercel`, `eas`).
 *
 * Two-phase execution: reads live state, computes ALL plans, validates ALL credentials, and checks
 * ALL protected-key conflicts across EVERY selected target BEFORE executing ANY remote mutation.
 */
export async function reconcileRemoteTargets(options: {
  manifest: LoadedManifest;
  repoRoot: string;
  apply: boolean;
  auth: RemoteAuthConfig;
  targetFilter?: ReadonlySet<string>;
  kindFilter?: ReadonlySet<'github-repo' | 'github-env' | 'vercel' | 'eas'>;
}): Promise<ReconcilePlan[]> {
  const prepared: PreparedRemoteTarget[] = [];

  // Phase 1: preflight every selected target before any write occurs.
  for (const target of options.manifest.targets.values()) {
    const def = target.definition;
    if (def.kind === 'worker' || def.kind === 'local') continue;
    if (options.targetFilter && !options.targetFilter.has(target.id)) continue;
    if (options.kindFilter && !options.kindFilter.has(def.kind)) continue;

    const desired = desiredProductionMap(target);

    if (def.kind === 'github-repo' || def.kind === 'github-env') {
      const token = options.auth.githubToken;
      if (!token) {
        throw new Error(`GITHUB_TOKEN is required to reconcile target '${target.id}'`);
      }
      const deps = {
        token,
        apiBase: options.auth.githubApiBase,
        retry: options.auth.retry,
      };
      const current = await readGithubVariables(def, deps);
      const plan = computeReconcilePlan({
        targetId: target.id,
        desired,
        current,
      });
      prepared.push({ kind: 'github', target, scope: def, plan, deps });
      continue;
    }

    if (def.kind === 'vercel') {
      const token = options.auth.vercelToken;
      if (!token) {
        throw new Error(`VERCEL_TOKEN is required to reconcile target '${target.id}'`);
      }
      const deps = {
        token,
        apiBase: options.auth.vercelApiBase,
        retry: options.auth.retry,
      };
      const { current, records, skippedProtected } = await readVercelProductionPlainVars(def, deps);
      const plan = computeReconcilePlan({
        targetId: target.id,
        desired,
        current,
        skippedSecrets: skippedProtected,
      });
      prepared.push({ kind: 'vercel', target, scope: def, plan, records, deps });
      continue;
    }

    if (def.kind === 'eas') {
      const expoToken = options.auth.expoToken;
      if (!expoToken) {
        throw new Error(`EXPO_TOKEN is required to reconcile target '${target.id}'`);
      }
      const deps = {
        expoToken,
        apiUrl: options.auth.expoApiUrl,
        allowDelete: options.auth.allowEasPrune,
        retry: options.auth.retry,
      };
      const { current, records, skippedProtected } = await readEasProductionPlainVars(def, deps);
      const plan = computeReconcilePlan({
        targetId: target.id,
        desired,
        current,
        skippedSecrets: skippedProtected,
      });
      prepared.push({ kind: 'eas', target, scope: def, plan, records, deps });
    }
  }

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
        await applyEasPlan(item.scope, item.plan, item.records, item.deps);
      }
    }
  }

  return prepared.map(item => item.plan);
}
