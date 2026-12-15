import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { computeReconcilePlan, type ReconcilePlan } from './diff';
import { loadManifest, type LoadedManifest, type ResolvedTarget } from './load';
import { loadStsSecretNames, runSecretGuard, type SecretGuardViolation } from './secret-guard';
import { spliceEnvironmentCatalog } from './adapters/docs';
import { applyEasPlan, readEasProductionPlainVars, type EasCommandRunner } from './adapters/eas';
import { applyGithubPlan, readGithubVariables } from './adapters/github';
import type { HttpRetryOptions } from './adapters/http';
import { applyVercelPlan, readVercelProductionPlainVars } from './adapters/vercel';
import { readWranglerVars, updateWranglerVars } from './adapters/wrangler';
import type { TargetId } from './schema';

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
  easBin?: string;
  easRun?: EasCommandRunner;
  retry?: HttpRetryOptions;
};

export type ValidateResult =
  | { ok: true; manifest: LoadedManifest }
  | { ok: false; violations: SecretGuardViolation[] };

/**
 * Loads a manifest and runs the full secret-leak guard against STS policies and value patterns.
 */
export function loadAndValidateManifest(options: {
  manifestPath: string;
  stsPolicyDir?: string;
}): ValidateResult {
  const manifest = loadManifest(options.manifestPath);
  const stsSecretNames =
    options.stsPolicyDir !== undefined
      ? loadStsSecretNames(options.stsPolicyDir)
      : new Set<string>();
  const violations = runSecretGuard(manifest, { stsSecretNames });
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
  return createHash('sha256').update(JSON.stringify(sortedEntries)).digest('hex');
}

/**
 * Synchronizes (or checks in dry-run mode) all Git-tracked generated targets:
 * - Cloudflare Worker `wrangler.jsonc` `"vars"` blocks (comment-preserving)
 * - Optional `ENVIRONMENT.md` generated non-secret catalog
 */
export function syncTrackedFiles(options: {
  manifest: LoadedManifest;
  repoRoot: string;
  write: boolean;
  docsPath?: string;
  targetFilter?: ReadonlySet<string>;
}): FileSyncChange[] {
  const changes: FileSyncChange[] = [];

  for (const target of options.manifest.targets.values()) {
    if (target.definition.kind !== 'worker') continue;
    if (options.targetFilter && !options.targetFilter.has(target.id)) continue;

    const absPath = path.resolve(options.repoRoot, target.definition.wranglerPath);
    const original = fs.readFileSync(absPath, 'utf8');
    const current = readWranglerVars(original, target.definition.wranglerEnv);
    const desired = desiredProductionMap(target);
    const plan = computeReconcilePlan({
      targetId: target.id,
      desired,
      current,
      manualKeys: new Set(target.manual.keys()),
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

    // Preserve manual keys that already exist in wrangler.jsonc when writing.
    const desiredWithManual = new Map(desired);
    for (const manualKey of target.manual.keys()) {
      const existing = current.get(manualKey);
      if (existing !== undefined) {
        desiredWithManual.set(manualKey, existing);
      }
    }

    const updated = updateWranglerVars(original, desiredWithManual, target.definition.wranglerEnv);
    if (options.write && updated !== original) {
      fs.writeFileSync(absPath, updated, 'utf8');
    }
    changes.push({
      targetId: target.id,
      filePath: target.definition.wranglerPath,
      changed: updated !== original,
      plan,
    });
  }

  if (options.docsPath !== undefined) {
    const absDocs = path.resolve(options.repoRoot, options.docsPath);
    const original = fs.existsSync(absDocs) ? fs.readFileSync(absDocs, 'utf8') : '';
    const updated = spliceEnvironmentCatalog(original, options.manifest);
    const changed = updated !== original;
    if (options.write && changed) {
      fs.writeFileSync(absDocs, updated, 'utf8');
    }
    changes.push({
      targetId: 'docs:environment-md',
      filePath: options.docsPath,
      changed,
    });
  }

  return changes;
}

/**
 * Plans (and optionally applies) reconciliation for remote hosted targets (`github-repo`,
 * `github-env`, `vercel`, `eas`).
 */
export async function reconcileRemoteTargets(options: {
  manifest: LoadedManifest;
  repoRoot: string;
  apply: boolean;
  auth: RemoteAuthConfig;
  targetFilter?: ReadonlySet<string>;
  kindFilter?: ReadonlySet<'github-repo' | 'github-env' | 'vercel' | 'eas'>;
}): Promise<ReconcilePlan[]> {
  const plans: ReconcilePlan[] = [];

  for (const target of options.manifest.targets.values()) {
    const def = target.definition;
    if (def.kind === 'worker' || def.kind === 'local') continue;
    if (options.targetFilter && !options.targetFilter.has(target.id)) continue;
    if (options.kindFilter && !options.kindFilter.has(def.kind)) continue;

    const desired = desiredProductionMap(target);
    const manualKeys = new Set(target.manual.keys());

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
        manualKeys,
      });
      if (options.apply && plan.hasChanges) {
        await applyGithubPlan(def, plan, deps);
      }
      plans.push(plan);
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
        manualKeys,
        skippedSecrets: skippedProtected,
      });
      if (options.apply && plan.hasChanges) {
        await applyVercelPlan(def, plan, records, deps);
      }
      plans.push(plan);
      continue;
    }

    if (def.kind === 'eas') {
      const expoToken = options.auth.expoToken;
      if (!expoToken) {
        throw new Error(`EXPO_TOKEN is required to reconcile target '${target.id}'`);
      }
      const deps = {
        expoToken,
        projectDir: path.resolve(options.repoRoot, def.projectDir),
        easBin: options.auth.easBin,
        run: options.auth.easRun,
      };
      const { current, skippedProtected } = await readEasProductionPlainVars(deps);
      const plan = computeReconcilePlan({
        targetId: target.id,
        desired,
        current,
        manualKeys,
        skippedSecrets: skippedProtected,
      });
      if (options.apply && plan.hasChanges) {
        await applyEasPlan(plan, deps);
      }
      plans.push(plan);
    }
  }

  return plans;
}
