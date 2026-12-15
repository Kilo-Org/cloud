import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  ManifestFileSchema,
  normalizeTargetBinding,
  type EnvName,
  type LocalDerivation,
  type ManifestFile,
  type RepoVisibility,
  type TargetDefinition,
  type TargetId,
} from './schema';

export type ResolvedTargetVar = {
  /** Key name on the target platform (after optional `as:` rename). */
  key: string;
  /** Canonical variable name in the manifest. */
  canonicalKey: string;
  /** Manifest file (repo-relative or basename) that defined this variable. */
  sourceFile: string;
  description: string;
  value: string;
  allowPublicName?: string;
  localDerivation?: LocalDerivation;
};

export type ResolvedManualVar = {
  key: string;
  canonicalKey: string;
  sourceFile: string;
  description: string;
};

export type ResolvedTarget = {
  id: TargetId;
  definition: TargetDefinition;
  dev: Map<string, ResolvedTargetVar>;
  production: Map<string, ResolvedTargetVar>;
  manual: Map<string, ResolvedManualVar>;
};

export type CatalogEntry = {
  canonicalKey: string;
  sourceFile: string;
  description: string;
  manual: boolean;
  dev?: string;
  production?: string;
  bindings: Array<{
    target: TargetId;
    key: string;
    only?: EnvName[];
  }>;
};

export type LoadedManifest = {
  rootPath: string;
  visibility: RepoVisibility;
  targets: Map<TargetId, ResolvedTarget>;
  catalog: CatalogEntry[];
};

export class ManifestLoadError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid env-config manifest:\n${issues.map(issue => `  - ${issue}`).join('\n')}`);
    this.name = 'ManifestLoadError';
    this.issues = issues;
  }
}

function collectYamlFiles(rootPath: string): string[] {
  const stat = fs.statSync(rootPath);
  if (stat.isFile()) {
    return [rootPath];
  }
  if (!stat.isDirectory()) {
    throw new ManifestLoadError([`Manifest path is neither a file nor a directory: ${rootPath}`]);
  }

  const results: string[] = [];
  function walk(dir: string): void {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml'))) {
        results.push(fullPath);
      }
    }
  }
  walk(rootPath);
  return results;
}

type ParsedFile = {
  relPath: string;
  data: ManifestFile;
};

/**
 * Loads either a single `env.yaml` file or a directory tree of `*.yaml` files (e.g. `config/env/`),
 * validates every schema and cross-file collision invariant, and returns per-target resolved maps.
 */
export function loadManifest(manifestPath: string): LoadedManifest {
  if (!fs.existsSync(manifestPath)) {
    throw new ManifestLoadError([`Manifest path does not exist: ${manifestPath}`]);
  }

  const files = collectYamlFiles(manifestPath);
  if (files.length === 0) {
    throw new ManifestLoadError([`No .yaml or .yml manifest files found under: ${manifestPath}`]);
  }

  const baseDir = fs.statSync(manifestPath).isDirectory()
    ? manifestPath
    : path.dirname(manifestPath);

  const issues: string[] = [];
  const parsedFiles: ParsedFile[] = [];

  for (const filePath of files) {
    const relPath = path.relative(baseDir, filePath).split(path.sep).join('/');
    let raw: unknown;
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      raw = parseYaml(text);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      issues.push(`${relPath}: YAML parse error: ${msg}`);
      continue;
    }

    if (raw === null || raw === undefined) {
      continue;
    }

    const result = ManifestFileSchema.safeParse(raw);
    if (!result.success) {
      for (const zodIssue of result.error.issues) {
        const loc = zodIssue.path.length > 0 ? zodIssue.path.join('.') : '<root>';
        issues.push(`${relPath} (${loc}): ${zodIssue.message}`);
      }
      continue;
    }
    parsedFiles.push({ relPath, data: result.data });
  }

  if (issues.length > 0) {
    throw new ManifestLoadError(issues);
  }

  let visibility: RepoVisibility | undefined;
  const targets = new Map<TargetId, ResolvedTarget>();
  const targetSources = new Map<TargetId, string>();

  // Pass 1: register visibility and target declarations across all files.
  for (const { relPath, data } of parsedFiles) {
    if (data.visibility !== undefined) {
      if (visibility !== undefined && visibility !== data.visibility) {
        issues.push(
          `${relPath}: conflicting visibility '${data.visibility}' (already declared as '${visibility}')`
        );
      } else {
        visibility = data.visibility;
      }
    }

    if (data.targets) {
      for (const [id, definition] of Object.entries(data.targets)) {
        const existingSource = targetSources.get(id);
        if (existingSource !== undefined) {
          issues.push(
            `${relPath}: duplicate target '${id}' (already declared in ${existingSource})`
          );
          continue;
        }
        targetSources.set(id, relPath);
        targets.set(id, {
          id,
          definition,
          dev: new Map(),
          production: new Map(),
          manual: new Map(),
        });
      }
    }
  }

  if (targets.size === 0) {
    issues.push('Manifest declares no targets');
  }

  // Pass 2: resolve variable entries onto targets and check collisions.
  const catalog: CatalogEntry[] = [];
  const seenCanonicalKeys = new Map<string, string>();

  for (const { relPath, data } of parsedFiles) {
    if (data.defaultTarget !== undefined && !targets.has(data.defaultTarget)) {
      issues.push(`${relPath}: unknown defaultTarget '${data.defaultTarget}'`);
    }

    if (!data.vars) continue;

    for (const [canonicalKey, entry] of Object.entries(data.vars)) {
      const priorFile = seenCanonicalKeys.get(canonicalKey);
      if (priorFile !== undefined && priorFile !== relPath) {
        // Canonical keys may repeat across separate single-target files (e.g. two workers each defining
        // ENVIRONMENT), so collision checking is enforced per (target, env, resolvedKey) below.
      } else {
        seenCanonicalKeys.set(canonicalKey, relPath);
      }

      const rawBindings =
        entry.targets ?? (data.defaultTarget !== undefined ? [data.defaultTarget] : undefined);
      if (!rawBindings || rawBindings.length === 0) {
        issues.push(
          `${relPath}: variable '${canonicalKey}' must declare \`targets\` or sit in a file with \`defaultTarget\``
        );
        continue;
      }

      const normalizedBindings = rawBindings.map(normalizeTargetBinding);
      const catalogBindings: CatalogEntry['bindings'] = [];

      if (entry.manual === true) {
        for (const binding of normalizedBindings) {
          const target = targets.get(binding.target);
          if (!target) {
            issues.push(
              `${relPath}: variable '${canonicalKey}' references unknown target '${binding.target}'`
            );
            continue;
          }
          if (binding.localDerivation !== undefined) {
            issues.push(
              `${relPath}: manual variable '${canonicalKey}' cannot declare localDerivation`
            );
            continue;
          }
          const key = binding.as ?? canonicalKey;
          if (target.manual.has(key) || target.dev.has(key) || target.production.has(key)) {
            issues.push(
              `${relPath}: target '${binding.target}' already defines key '${key}' (from '${canonicalKey}')`
            );
            continue;
          }
          target.manual.set(key, {
            key,
            canonicalKey,
            sourceFile: relPath,
            description: entry.description,
          });
          catalogBindings.push({ target: binding.target, key, only: binding.only });
        }

        catalog.push({
          canonicalKey,
          sourceFile: relPath,
          description: entry.description,
          manual: true,
          bindings: catalogBindings,
        });
        continue;
      }

      const devVal = entry.value !== undefined ? entry.value : entry.dev;
      const prodVal = entry.value !== undefined ? entry.value : entry.production;

      for (const binding of normalizedBindings) {
        const target = targets.get(binding.target);
        if (!target) {
          issues.push(
            `${relPath}: variable '${canonicalKey}' references unknown target '${binding.target}'`
          );
          continue;
        }
        if (binding.localDerivation !== undefined && target.definition.kind !== 'local') {
          issues.push(
            `${relPath}: variable '${canonicalKey}' sets localDerivation on non-local target '${binding.target}'`
          );
          continue;
        }

        const key = binding.as ?? canonicalKey;
        const allowedEnvs: EnvName[] = binding.only ?? ['dev', 'production'];

        if (target.manual.has(key)) {
          issues.push(
            `${relPath}: target '${binding.target}' key '${key}' collides with a manual variable`
          );
          continue;
        }

        const assignEnv = (env: EnvName, value: string | undefined): void => {
          if (value === undefined || !allowedEnvs.includes(env)) return;
          const bucket = env === 'dev' ? target.dev : target.production;
          const existing = bucket.get(key);
          if (existing) {
            issues.push(
              `${relPath}: duplicate ${env} key '${key}' on target '${binding.target}' (already defined by '${existing.canonicalKey}' in ${existing.sourceFile})`
            );
            return;
          }
          if (
            (target.definition.kind === 'github-repo' || target.definition.kind === 'github-env') &&
            value.length === 0
          ) {
            issues.push(
              `${relPath}: GitHub Actions variable '${key}' on '${binding.target}' cannot have an empty string value`
            );
            return;
          }
          bucket.set(key, {
            key,
            canonicalKey,
            sourceFile: relPath,
            description: entry.description,
            value,
            allowPublicName: entry.allowPublicName,
            localDerivation: binding.localDerivation,
          });
        };

        assignEnv('dev', devVal);
        assignEnv('production', prodVal);
        catalogBindings.push({ target: binding.target, key, only: binding.only });
      }

      catalog.push({
        canonicalKey,
        sourceFile: relPath,
        description: entry.description,
        manual: false,
        dev: devVal,
        production: prodVal,
        bindings: catalogBindings,
      });
    }
  }

  if (issues.length > 0) {
    throw new ManifestLoadError(issues);
  }

  return {
    rootPath: manifestPath,
    visibility: visibility ?? 'public',
    targets,
    catalog: catalog.sort((a, b) =>
      a.canonicalKey < b.canonicalKey ? -1 : a.canonicalKey > b.canonicalKey ? 1 : 0
    ),
  };
}
