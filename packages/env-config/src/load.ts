import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import {
  githubVariableQuotaViolation,
  validateEasVariableValue,
  validateGithubVariable,
} from './provider-limits';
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
  json: boolean;
};

export type ResolvedTarget = {
  id: TargetId;
  definition: TargetDefinition;
  dev: Map<string, ResolvedTargetVar>;
  production: Map<string, ResolvedTargetVar>;
};

export type CatalogEntry = {
  canonicalKey: string;
  sourceFile: string;
  description: string;
  allowPublicName?: string;
  dev?: string;
  production?: string;
  json?: boolean;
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

function normalizePosixPath(relPath: string): string {
  return path.posix.normalize(relPath.replaceAll('\\', '/'));
}

function easOwnerKey(def: Extract<TargetDefinition, { kind: 'eas' }>): string {
  const owner = def.scope === 'shared' ? def.accountName : def.projectId;
  return `eas:${def.scope}:${owner?.toLowerCase()}`;
}

/**
 * Canonical physical destination key for a target definition so two logical target IDs can never
 * authoritatively reconcile (and mutually prune) the same destination.
 */
function physicalDestinationKey(def: TargetDefinition): string {
  switch (def.kind) {
    case 'vercel':
      return `vercel:${def.projectId}`;
    case 'github-repo':
      return `github-repo:${def.repository.toLowerCase()}`;
    case 'github-env':
      return `github-env:${def.repository.toLowerCase()}::${def.environment.toLowerCase()}`;
    case 'eas':
      return `${easOwnerKey(def)}::${[...def.environments].sort().join(',')}`;
    case 'worker':
      return `worker:${normalizePosixPath(def.wranglerPath)}::${def.wranglerEnv ?? '<root>'}`;
    case 'local':
      return `local:${normalizePosixPath(def.file)}`;
  }
}

function formatSafeYamlError(error: unknown): string {
  if (error instanceof YAMLParseError) {
    const pos = error.linePos?.[0];
    const loc = pos ? `line ${String(pos.line)}, col ${String(pos.col)}` : 'unknown position';
    return `${error.code} at ${loc}`;
  }
  return 'invalid YAML syntax';
}

type ParsedFile = {
  relPath: string;
  data: ManifestFile;
};

function findRepoRoot(startDir: string): string {
  let cursor = path.resolve(startDir);
  for (;;) {
    if (
      fs.existsSync(path.join(cursor, 'pnpm-workspace.yaml')) ||
      fs.existsSync(path.join(cursor, '.git'))
    ) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (path.basename(startDir) === 'env' && path.basename(path.dirname(startDir)) === 'config') {
    return path.resolve(startDir, '../..');
  }
  return path.resolve(startDir);
}

function isContainedRelativePath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function readProductionFile(repoRoot: string, relPath: string): string {
  const canonicalRoot = fs.realpathSync(repoRoot);
  const candidate = path.resolve(canonicalRoot, relPath);
  if (!isContainedRelativePath(canonicalRoot, candidate)) {
    throw new Error(`productionFile '${relPath}' escapes repository root`);
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    throw new Error(`productionFile '${relPath}' does not exist or cannot be read`);
  }
  if (!isContainedRelativePath(canonicalRoot, realPath)) {
    throw new Error(`productionFile '${relPath}' resolves outside repository root`);
  }
  if (!fs.statSync(realPath).isFile()) {
    throw new Error(`productionFile '${relPath}' is not a regular file`);
  }
  return fs.readFileSync(realPath, 'utf8').replace(/\r?\n$/, '');
}

/**
 * Loads either a single `env.yaml` file or a directory tree of `*.yaml` files (e.g. `config/env/`),
 * validates every schema, physical destination uniqueness, and cross-file collision invariant, and
 * returns per-target resolved maps.
 */
export function loadManifest(
  manifestPath: string,
  options: { repoRoot?: string } = {}
): LoadedManifest {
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
  const repoRoot =
    options.repoRoot !== undefined ? path.resolve(options.repoRoot) : findRepoRoot(baseDir);

  const issues: string[] = [];
  const parsedFiles: ParsedFile[] = [];

  for (const filePath of files) {
    const relPath = path.relative(baseDir, filePath).split(path.sep).join('/');
    let raw: unknown;
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      raw = parseYaml(text);
    } catch (error) {
      // Report file, line/col, and error code only — never raw source excerpts.
      issues.push(`${relPath}: YAML parse error (${formatSafeYamlError(error)})`);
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
  const physicalDestinations = new Map<string, { id: TargetId; source: string }>();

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
        const physKey = physicalDestinationKey(definition);
        const existingDest = physicalDestinations.get(physKey);
        if (existingDest !== undefined) {
          issues.push(
            `${relPath}: target '${id}' shares physical destination '${physKey}' with target '${existingDest.id}' (declared in ${existingDest.source})`
          );
          continue;
        }
        targetSources.set(id, relPath);
        physicalDestinations.set(physKey, { id, source: relPath });
        targets.set(id, {
          id,
          definition,
          dev: new Map(),
          production: new Map(),
        });
      }
    }
  }

  if (targets.size === 0) {
    issues.push('Manifest declares no targets');
  }

  // Pass 2: resolve variable entries onto targets and check collisions.
  const catalog: CatalogEntry[] = [];

  for (const { relPath, data } of parsedFiles) {
    if (data.defaultTarget !== undefined && !targets.has(data.defaultTarget)) {
      issues.push(`${relPath}: unknown defaultTarget '${data.defaultTarget}'`);
    }

    if (!data.vars) continue;

    for (const [canonicalKey, entry] of Object.entries(data.vars)) {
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

      const devVal = entry.value !== undefined ? entry.value : entry.dev;
      let fileProdVal: string | undefined;
      if (entry.productionFile !== undefined) {
        try {
          fileProdVal = readProductionFile(repoRoot, entry.productionFile);
        } catch (error) {
          issues.push(
            `${relPath}: variable '${canonicalKey}' ${error instanceof Error ? error.message : String(error)}`
          );
          continue;
        }
      }
      const prodVal = entry.value !== undefined ? entry.value : (entry.production ?? fileProdVal);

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
        if (entry.json === true && target.definition.kind !== 'worker') {
          issues.push(
            `${relPath}: variable '${canonicalKey}' sets json: true on non-worker target '${binding.target}'`
          );
          continue;
        }

        const key = binding.as ?? canonicalKey;
        const allowedEnvs: EnvName[] = binding.only ?? ['dev', 'production'];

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
          if (target.definition.kind === 'github-repo' || target.definition.kind === 'github-env') {
            const violation = validateGithubVariable(key, value);
            if (violation !== undefined) {
              issues.push(`${relPath}: ${violation} (target '${binding.target}')`);
              return;
            }
          }
          if (target.definition.kind === 'eas' && env === 'production') {
            const violation = validateEasVariableValue(value);
            if (violation !== undefined) {
              issues.push(`${relPath}: EAS variable '${key}' on '${binding.target}' ${violation}`);
              return;
            }
          }
          bucket.set(key, {
            key,
            canonicalKey,
            sourceFile: relPath,
            description: entry.description,
            value,
            allowPublicName: entry.allowPublicName,
            localDerivation: binding.localDerivation,
            json: entry.json === true,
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
        allowPublicName: entry.allowPublicName,
        dev: devVal,
        production: prodVal,
        json: entry.json === true,
        bindings: catalogBindings,
      });
    }
  }

  for (const { id, definition, production } of targets.values()) {
    if (definition.kind !== 'github-repo' && definition.kind !== 'github-env') continue;
    const violation = githubVariableQuotaViolation(definition.kind, production.size);
    if (violation !== undefined) {
      issues.push(`${targetSources.get(id) ?? manifestPath}: GitHub target '${id}' ${violation}`);
    }
  }

  const easBindings = new Map<string, TargetId>();
  for (const { id, definition, production } of targets.values()) {
    if (definition.kind !== 'eas' || production.size === 0) continue;
    const owner = easOwnerKey(definition);
    for (const environment of definition.environments) {
      for (const [key, variable] of production) {
        const bindingKey = `${owner}::${environment}::${key}`;
        const existingTarget = easBindings.get(bindingKey);
        if (existingTarget !== undefined) {
          issues.push(
            `${variable.sourceFile}: EAS key '${key}' on '${id}' overlaps '${existingTarget}' in '${environment}'`
          );
        } else {
          easBindings.set(bindingKey, id);
        }
      }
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
