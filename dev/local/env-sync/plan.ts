import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  exportLocalTargetVars,
  loadManifest,
  type LocalVarExport,
} from '../../../packages/env-config/src/index';
import { localWorkers } from '../auth/worker';
import { detectLanIp } from '../lan-ip';
import { services } from '../services';
import { mapWithConcurrency, resolveEnvSyncConcurrency } from './concurrency';
import type {
  Annotation,
  DevVarsFileChange,
  EnvDevLocalChange,
  EnvSyncPlan,
  ExampleEntry,
  ExecWarning,
  KeyChange,
  SecretStoreBinding,
  SecretStoreWarning,
  SecretStoreAutoCreate,
  ConsistencyWarning,
  EnvLocalAutoCreate,
  ResolvedValueSource,
} from './types';
import {
  parseEnvFile,
  readEnvFile,
  parseExampleFile,
  resolveAnnotatedValue,
  parseJsonc,
  generateDevVars,
} from './parse';

const FLY_TOKEN_ENV_KEY = 'FLY_API_TOKEN';
const FLY_ORG_SLUG_ENV_KEY = 'FLY_ORG_SLUG';
const DEFAULT_FLY_ORG_SLUG = 'kilo-dev';
const KILOCLAW_PROVIDER_KEY = 'KILOCLAW_DEFAULT_PROVIDER';
const GENERATED_LOCAL_SECRET_KEYS = new Set([
  'NEXTAUTH_SECRET',
  'INTERNAL_API_SECRET',
  'CALLBACK_TOKEN_SECRET',
  'BYOK_ENCRYPTION_KEY',
  'SESSION_SYNC_SECRET',
  'CRON_SECRET',
]);
const PUBLIC_SANDBOX_TUNNEL_HOST = /\.trycloudflare\.com(?:\/|$)/i;

function createFlyTokenAutoCreate(flyOrgSlug: string): EnvLocalAutoCreate {
  return {
    key: FLY_TOKEN_ENV_KEY,
    command: 'fly',
    args: ['tokens', 'create', 'org', flyOrgSlug],
  };
}

function createGeneratedLocalSecretAutoCreate(key: string): EnvLocalAutoCreate {
  return {
    key,
    command: 'openssl',
    args: ['rand', '-base64', '32'],
  };
}

function maybeAddEnvLocalAutoCreate(
  creates: EnvLocalAutoCreate[],
  create: EnvLocalAutoCreate
): void {
  if (!creates.some(existing => existing.key === create.key)) {
    creates.push(create);
  }
}

function getEnvLocalSourceKey(key: string, annotation: Annotation): string | undefined {
  switch (annotation.type) {
    case 'from':
      return annotation.envLocalKey;
    case 'url':
    case 'override':
      return undefined;
    case 'pkcs8':
      return key;
    case 'passthrough':
      return key;
    case 'exec':
      return undefined;
  }
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.kilo',
  'dev',
  '.next',
  '.turbo',
  'cloud-agent',
]);

function findDevVarsExamples(repoRoot: string): string[] {
  const results: string[] = [];

  function walk(dir: string, relPath: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), relPath ? `${relPath}/${entry.name}` : entry.name);
      } else if (entry.name === '.dev.vars.example') {
        results.push(relPath);
      }
    }
  }

  walk(repoRoot, '');
  return results.sort();
}

function detectWranglerEnv(repoRoot: string, workerDir: string): string | undefined {
  const pkgPath = path.join(repoRoot, workerDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const devScript = pkg?.scripts?.dev;
    if (typeof devScript !== 'string') return undefined;
    const match = devScript.match(/--env\s+['"]?(\w+)/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readWranglerConfig(repoRoot: string, workerDir: string): JsonObject | undefined {
  const wranglerPath = path.join(repoRoot, workerDir, 'wrangler.jsonc');
  if (!fs.existsSync(wranglerPath)) return undefined;

  try {
    const config = parseJsonc(fs.readFileSync(wranglerPath, 'utf-8'));
    return isJsonObject(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

function getWranglerEnvConfig(
  config: JsonObject,
  envName: string | undefined
): JsonObject | undefined {
  if (!envName) return undefined;
  const envSection = config.env;
  if (!isJsonObject(envSection)) return undefined;
  const envConfig = envSection[envName];
  return isJsonObject(envConfig) ? envConfig : undefined;
}

function toEnvSyncAnnotation(entry: LocalVarExport): Annotation {
  const derivation = entry.localDerivation;
  if (!derivation) return { type: 'passthrough' };
  switch (derivation.kind) {
    case 'url':
      return {
        type: 'url',
        services: [{ name: derivation.service, path: derivation.path }],
      };
    case 'override':
      return { type: 'override' };
    case 'from':
      return { type: 'from', envLocalKey: derivation.sourceKey };
    case 'exec':
      return { type: 'exec', command: derivation.command, args: [...derivation.args] };
  }
}

function loadManifestLocalEntries(repoRoot: string, targetId: string): ExampleEntry[] {
  const manifestDir = path.join(repoRoot, 'config/env');
  if (!fs.existsSync(manifestDir)) return [];
  const manifest = loadManifest(manifestDir);
  if (!manifest.targets.has(targetId)) return [];
  return exportLocalTargetVars(manifest, targetId).map(entry => ({
    key: entry.key,
    defaultValue: entry.value,
    annotation: toEnvSyncAnnotation(entry),
  }));
}

function hasOwnKey(obj: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getWranglerSection(config: JsonObject, envName: string | undefined, key: string): unknown {
  const envConfig = getWranglerEnvConfig(config, envName);
  if (envConfig && hasOwnKey(envConfig, key)) return envConfig[key];
  return config[key];
}

function extractWranglerVars(repoRoot: string, workerDir: string): Map<string, string> {
  const config = readWranglerConfig(repoRoot, workerDir);
  if (!config) return new Map();

  const envName = detectWranglerEnv(repoRoot, workerDir);
  const varsSection = getWranglerSection(config, envName, 'vars');
  if (!isJsonObject(varsSection)) return new Map();

  const vars = new Map<string, string>();
  for (const [key, value] of Object.entries(varsSection)) {
    if (typeof value === 'string') {
      vars.set(key, value);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      vars.set(key, String(value));
    }
  }
  return vars;
}

/**
 * A passthrough entry is "already provided" by wrangler.jsonc vars only when
 * the example has no dev-specific default. If the example supplies a default
 * that differs from the wrangler var, the example is asserting a dev override
 * and the key must land in .dev.vars to take effect.
 */
function isProvidedByWranglerVars(
  entry: ExampleEntry,
  envLocal: Map<string, string>,
  wranglerVars: Map<string, string>
): boolean {
  if (entry.annotation.type !== 'passthrough') return false;
  if (envLocal.has(entry.key)) return false;
  const wranglerValue = wranglerVars.get(entry.key);
  if (wranglerValue === undefined) return false;
  if (!entry.defaultValue) return true;
  return entry.defaultValue === wranglerValue;
}

const DEV_GENERATED_BASE64_BYTES_FIELD_PREFIX = '__kilo_dev_generated_base64_bytes_';
const MAX_DEV_GENERATED_SECRET_BYTES = 1024;

function injectDevSecretGenerationMetadata(content: string): string {
  let directiveIndex = 0;
  const transformed = content.replace(
    /^(\s*)\/\/\s*@dev-generate([^\r\n]*)$/gm,
    (_line, indent, args: string) => {
      const directive = args.trim().match(/^base64\s+(\d+)$/);
      if (!directive) {
        throw new Error(
          'Invalid @dev-generate directive; expected `// @dev-generate base64 <bytes>`'
        );
      }

      const bytes = Number(directive[1]);
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_DEV_GENERATED_SECRET_BYTES) {
        throw new Error(
          `@dev-generate bytes must be between 1 and ${MAX_DEV_GENERATED_SECRET_BYTES}`
        );
      }

      return `${indent}"${DEV_GENERATED_BASE64_BYTES_FIELD_PREFIX}${directiveIndex++}": ${bytes},`;
    }
  );

  if (/\/\/\s*@dev-generate/.test(transformed)) {
    throw new Error('@dev-generate must be a standalone comment inside a Secrets Store binding');
  }
  return transformed;
}

function rejectReservedDevSecretGenerationMetadata(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectReservedDevSecretGenerationMetadata(item);
    return;
  }
  if (!isJsonObject(value)) return;

  if (Object.keys(value).some(key => key.startsWith(DEV_GENERATED_BASE64_BYTES_FIELD_PREFIX))) {
    throw new Error('@dev-generate field prefix is reserved for generated-secret metadata');
  }
  for (const nestedValue of Object.values(value))
    rejectReservedDevSecretGenerationMetadata(nestedValue);
}

function getDevGeneratedBase64Bytes(value: JsonObject): number | undefined {
  const metadata = Object.entries(value).filter(([key]) =>
    key.startsWith(DEV_GENERATED_BASE64_BYTES_FIELD_PREFIX)
  );
  if (metadata.length === 0) return undefined;
  if (metadata.length > 1) {
    throw new Error('A Secrets Store binding can have only one @dev-generate directive');
  }

  const bytes = metadata[0]?.[1];
  if (
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > MAX_DEV_GENERATED_SECRET_BYTES
  ) {
    throw new Error('Invalid @dev-generate metadata');
  }
  return bytes;
}

function validateDevSecretGenerationMetadata(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) validateDevSecretGenerationMetadata(item);
    return;
  }
  if (!isJsonObject(value)) return;

  if (getDevGeneratedBase64Bytes(value) !== undefined) {
    if (
      typeof value.binding !== 'string' ||
      typeof value.store_id !== 'string' ||
      typeof value.secret_name !== 'string'
    ) {
      throw new Error('@dev-generate must annotate a Secrets Store binding object');
    }
  }
  for (const nestedValue of Object.values(value)) validateDevSecretGenerationMetadata(nestedValue);
}

function extractSecretsStoreBindings(repoRoot: string, workerDir: string): SecretStoreBinding[] {
  const wranglerPath = path.join(repoRoot, workerDir, 'wrangler.jsonc');
  if (!fs.existsSync(wranglerPath)) return [];

  const content = fs.readFileSync(wranglerPath, 'utf-8');
  try {
    const originalConfig = parseJsonc(content);
    if (!isJsonObject(originalConfig)) return [];
    rejectReservedDevSecretGenerationMetadata(originalConfig);
  } catch (error) {
    if (error instanceof Error && error.message.includes('@dev-generate')) throw error;
    return [];
  }

  let annotatedConfig: JsonObject;
  try {
    const parsed = parseJsonc(injectDevSecretGenerationMetadata(content));
    if (!isJsonObject(parsed)) return [];
    validateDevSecretGenerationMetadata(parsed);
    annotatedConfig = parsed;
  } catch (error) {
    if (error instanceof Error && error.message.includes('@dev-generate')) throw error;
    if (content.includes('@dev-generate')) {
      throw new Error('@dev-generate must annotate a Secrets Store binding object', {
        cause: error,
      });
    }
    return [];
  }

  const envName = detectWranglerEnv(repoRoot, workerDir);
  const secretsSection = getWranglerSection(annotatedConfig, envName, 'secrets_store_secrets');
  if (!Array.isArray(secretsSection)) return [];

  const bindings: SecretStoreBinding[] = [];
  for (const secret of secretsSection) {
    if (!isJsonObject(secret)) continue;
    const binding = secret.binding;
    const storeId = secret.store_id;
    const secretName = secret.secret_name;
    if (
      typeof binding !== 'string' ||
      typeof storeId !== 'string' ||
      typeof secretName !== 'string'
    ) {
      continue;
    }
    const generatedBytes = getDevGeneratedBase64Bytes(secret);
    bindings.push({
      binding,
      store_id: storeId,
      secret_name: secretName,
      ...(typeof generatedBytes === 'number' ? { devGeneratedBase64Bytes: generatedBytes } : {}),
    });
  }
  return bindings;
}

const execFileAsync = promisify(execFile);

type SecretsStoreQuery = {
  cacheKey: string;
  persistenceDir: string;
  storeId: string;
  workerDir: string;
};

type AsyncPlanOptions = {
  concurrency?: number;
  listSecrets?: (repoRoot: string, workerDir: string, storeId: string) => Promise<string>;
};

function listLocalStoreSecrets(repoRoot: string, workerDir: string, storeId: string): string {
  const result = spawnSync('pnpm', ['wrangler', 'secrets-store', 'secret', 'list', storeId], {
    cwd: path.join(repoRoot, workerDir),
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return result.status === 0 ? result.stdout : '';
}

async function listLocalStoreSecretsAsync(
  repoRoot: string,
  workerDir: string,
  storeId: string
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'pnpm',
      ['wrangler', 'secrets-store', 'secret', 'list', storeId],
      {
        cwd: path.join(repoRoot, workerDir),
        encoding: 'utf-8',
      }
    );
    return stdout;
  } catch {
    return '';
  }
}

function getSecretsStoreQueries(
  repoRoot: string,
  serviceFilter?: Set<string>
): SecretsStoreQuery[] {
  const queries = new Map<string, SecretsStoreQuery>();
  for (const [name, svc] of services) {
    if (svc.type !== 'worker' || Object.hasOwn(localWorkers, path.basename(svc.dir))) continue;
    if (serviceFilter && !serviceFilter.has(name)) continue;

    const bindings = extractSecretsStoreBindings(repoRoot, svc.dir);
    for (const binding of bindings) {
      const cacheKey = `${svc.dir}:${binding.store_id}`;
      if (queries.has(cacheKey)) continue;
      const wranglerDir = path.join(repoRoot, svc.dir, '.wrangler');
      let persistenceDir = wranglerDir;
      try {
        persistenceDir = fs.realpathSync(wranglerDir);
      } catch {
        // Wrangler will create this service-local persistence directory on demand.
      }
      queries.set(cacheKey, {
        cacheKey,
        persistenceDir,
        storeId: binding.store_id,
        workerDir: svc.dir,
      });
    }
  }
  return [...queries.values()];
}

async function loadLocalStoreSecrets(
  repoRoot: string,
  serviceFilter?: Set<string>,
  options: AsyncPlanOptions = {}
): Promise<Map<string, string>> {
  const groups = new Map<string, SecretsStoreQuery[]>();
  for (const query of getSecretsStoreQueries(repoRoot, serviceFilter)) {
    const group = groups.get(query.persistenceDir) ?? [];
    group.push(query);
    groups.set(query.persistenceDir, group);
  }

  const listSecrets = options.listSecrets ?? listLocalStoreSecretsAsync;
  const groupedResults = await mapWithConcurrency(
    [...groups.values()],
    options.concurrency ?? resolveEnvSyncConcurrency(),
    async queries => {
      const results: [string, string][] = [];
      // Store IDs sharing one Wrangler persistence directory use the same local SQLite state.
      for (const query of queries) {
        results.push([query.cacheKey, await listSecrets(repoRoot, query.workerDir, query.storeId)]);
      }
      return results;
    }
  );
  return new Map(groupedResults.flat());
}

function resolveSecretStoreSource(
  secretName: string,
  envLocal: Map<string, string>,
  localSecretSources: Map<string, { sourceKey: string; value: string }>
): { sourceKey: string; value: string } | undefined {
  const baseKey = secretName.replace(/_(PROD|DEV)$/, '');
  const exactLocalSource = localSecretSources.get(secretName);
  if (exactLocalSource) {
    return exactLocalSource;
  }

  const exactEnvLocalValue = envLocal.get(secretName);
  if (exactEnvLocalValue) {
    return { sourceKey: secretName, value: exactEnvLocalValue };
  }

  const baseEnvLocalValue = envLocal.get(baseKey);
  if (baseEnvLocalValue) {
    return { sourceKey: baseKey, value: baseEnvLocalValue };
  }

  return localSecretSources.get(baseKey);
}

function collectLocalSecretSources(
  repoRoot: string,
  workerDirs: string[],
  envLocal: Map<string, string>,
  lanIp: string | undefined,
  dirUsesLanIp: Map<string, boolean>
): Map<string, { sourceKey: string; value: string }> {
  const sources = new Map<string, { sourceKey: string; value: string }>();

  for (const workerDir of workerDirs) {
    const devVarsPath = path.join(repoRoot, workerDir, '.dev.vars');
    const localVars = readEnvFile(devVarsPath);
    for (const [key, value] of localVars) {
      if (value) {
        sources.set(key, {
          sourceKey: `${workerDir}/.dev.vars:${key}`,
          value,
        });
      }
    }

    const examplePath = path.join(repoRoot, workerDir, '.dev.vars.example');
    const serviceUsesLanIp = dirUsesLanIp.get(workerDir) ?? false;
    if (fs.existsSync(examplePath)) {
      const entries = parseExampleFile(fs.readFileSync(examplePath, 'utf-8'));
      for (const entry of entries) {
        if (entry.annotation.type === 'exec') {
          continue;
        }
        const { value } = resolveAnnotatedValue(
          entry.key,
          entry,
          envLocal,
          lanIp,
          serviceUsesLanIp
        );
        if (value && !sources.has(entry.key)) {
          sources.set(entry.key, {
            sourceKey: `${workerDir}/.dev.vars.example:${entry.key}`,
            value,
          });
        }
      }
    }
  }

  return sources;
}

function computePlan(
  repoRoot: string,
  serviceFilter?: Set<string>,
  refreshSourceBackedSecrets = true,
  prefetchedStoreOutputs?: ReadonlyMap<string, string>
): EnvSyncPlan {
  const envLocalPath = path.join(repoRoot, '.env.local');
  if (!fs.existsSync(envLocalPath)) {
    return {
      lanIp: undefined,
      devVarsChanges: [],
      envDevLocalChanges: [],
      envLocalAutoCreates: [],
      secretStoreWarnings: [],
      secretStoreAutoCreates: [],
      consistencyWarnings: [],
      execWarnings: [],
      missingEnvLocal: true,
    };
  }

  const lanIp = detectLanIp();
  const envLocal = parseEnvFile(fs.readFileSync(envLocalPath, 'utf-8'));
  const allWorkerDirs = findDevVarsExamples(repoRoot).filter(dir => {
    const local = localWorkers[path.basename(dir)];
    return local === undefined || local.useDevVars === true;
  });

  // Build dir→useLanIp lookup
  const dirUsesLanIp = new Map<string, boolean>();
  for (const [, svc] of services) {
    if (svc.useLanIp) {
      dirUsesLanIp.set(svc.dir, true);
    }
  }

  const localSecretSources = collectLocalSecretSources(
    repoRoot,
    allWorkerDirs,
    envLocal,
    lanIp,
    dirUsesLanIp
  );

  // When filtering by service, only process dirs belonging to targeted services
  let workerDirs: string[];
  if (serviceFilter) {
    const allowedDirs = new Set<string>();
    for (const name of serviceFilter) {
      const svc = services.get(name);
      if (svc) allowedDirs.add(svc.dir);
    }
    workerDirs = allWorkerDirs.filter(d => allowedDirs.has(d));
  } else {
    workerDirs = allWorkerDirs;
  }

  // --- .dev.vars changes ---
  const devVarsChanges: DevVarsFileChange[] = [];
  const envLocalAutoCreates: EnvLocalAutoCreate[] = [];
  const execWarnings: ExecWarning[] = [];
  const allResolvedEntries = new Map<
    string,
    { vars: Map<string, string>; entries: ExampleEntry[] }
  >();

  for (const workerDir of workerDirs) {
    const examplePath = path.join(repoRoot, workerDir, '.dev.vars.example');
    const exampleContent = fs.readFileSync(examplePath, 'utf-8');
    const entries = parseExampleFile(exampleContent);
    const serviceUsesLanIp = dirUsesLanIp.get(workerDir) ?? false;
    const wranglerVars = extractWranglerVars(repoRoot, workerDir);
    const devVarsPath = path.join(repoRoot, workerDir, '.dev.vars');

    let existingContent: string | null = null;
    try {
      existingContent = fs.readFileSync(devVarsPath, 'utf-8');
    } catch {
      // File doesn't exist yet
    }
    const oldVars =
      existingContent !== null ? parseEnvFile(existingContent) : new Map<string, string>();

    const resolvedVars = new Map<string, string>();
    const resolvedSources = new Map<string, ResolvedValueSource>();
    const unresolvedKeys: string[] = [];
    let shouldCreateFlyToken = false;

    for (const entry of entries) {
      if (isProvidedByWranglerVars(entry, envLocal, wranglerVars)) {
        continue;
      }

      const envLocalSourceKey = getEnvLocalSourceKey(entry.key, entry.annotation);
      if (
        envLocalSourceKey &&
        GENERATED_LOCAL_SECRET_KEYS.has(envLocalSourceKey) &&
        !envLocal.get(envLocalSourceKey)
      ) {
        maybeAddEnvLocalAutoCreate(
          envLocalAutoCreates,
          createGeneratedLocalSecretAutoCreate(envLocalSourceKey)
        );
        continue;
      }

      const { value, resolved, source } = resolveAnnotatedValue(
        entry.key,
        entry,
        envLocal,
        lanIp,
        serviceUsesLanIp
      );

      resolvedVars.set(entry.key, value);
      resolvedSources.set(entry.key, source);

      const autoCreatesFlyToken =
        entry.key === FLY_TOKEN_ENV_KEY && !envLocal.get(FLY_TOKEN_ENV_KEY);
      if (autoCreatesFlyToken) {
        shouldCreateFlyToken = true;
      }

      if (!resolved && !autoCreatesFlyToken) {
        unresolvedKeys.push(entry.key);
        if (entry.annotation.type === 'exec') {
          execWarnings.push({
            workerDir,
            key: entry.key,
            command: entry.annotation.command,
            args: entry.annotation.args,
          });
        }
      }
    }

    // Only auto-create FLY_API_TOKEN when the effective provider is "fly".
    // When KILOCLAW_DEFAULT_PROVIDER is "docker-local" (the default), Fly access
    // isn't required and the token creation (which needs the kilo-dev Fly org) is skipped.
    const effectiveProvider =
      oldVars.get(KILOCLAW_PROVIDER_KEY) || resolvedVars.get(KILOCLAW_PROVIDER_KEY);
    const providerNeedsFly = !effectiveProvider || effectiveProvider === 'fly';

    if (
      shouldCreateFlyToken &&
      providerNeedsFly &&
      !envLocalAutoCreates.some(create => create.key === FLY_TOKEN_ENV_KEY)
    ) {
      const flyOrgSlug =
        oldVars.get(FLY_ORG_SLUG_ENV_KEY) ||
        resolvedVars.get(FLY_ORG_SLUG_ENV_KEY) ||
        DEFAULT_FLY_ORG_SLUG;
      envLocalAutoCreates.push(createFlyTokenAutoCreate(flyOrgSlug));
    }

    allResolvedEntries.set(workerDir, { vars: resolvedVars, entries });

    const isNew = existingContent === null;
    const keyChanges: KeyChange[] = [];
    let missingValues: string[];

    if (existingContent !== null) {
      // Only report keys as missing if the existing .dev.vars also lacks a value.
      // Keys that couldn't be resolved but already have a value in .dev.vars are
      // kept as-is — skip them from both missing warnings and key change diffs.
      const unresolvedSet = new Set(unresolvedKeys);
      missingValues = unresolvedKeys.filter(key => !oldVars.get(key));
      for (const [key, newVal] of resolvedVars) {
        if (unresolvedSet.has(key)) continue;
        const oldVal = oldVars.get(key);
        const source = resolvedSources.get(key);
        if (key === FLY_TOKEN_ENV_KEY && shouldCreateFlyToken) continue;
        if (oldVal && source === 'default') continue;
        if (oldVal && PUBLIC_SANDBOX_TUNNEL_HOST.test(oldVal)) continue;
        if (oldVal !== newVal) {
          keyChanges.push({ key, oldValue: oldVal, newValue: newVal });
        }
      }
    } else {
      missingValues = unresolvedKeys;
    }

    const shouldCreateFile = isNew && resolvedVars.size > 0;
    if (shouldCreateFile || keyChanges.length > 0 || missingValues.length > 0) {
      devVarsChanges.push({
        workerDir,
        isNew: shouldCreateFile,
        keyChanges,
        missingValues,
        newFileContent: shouldCreateFile ? generateDevVars(resolvedVars) : undefined,
      });
    }
  }

  // --- .env.development.local changes ---
  const envDevLocalChanges: EnvDevLocalChange[] = [];
  // apps/ai-gateway runs with the web app's env files (see its scripts/dev.sh).
  const processEnvDevLocal =
    !serviceFilter || serviceFilter.has('nextjs') || serviceFilter.has('ai-gateway');

  const envDevLocalExamplePath = path.join(repoRoot, 'apps/web/.env.development.local.example');
  const manifestWebEntries = processEnvDevLocal
    ? loadManifestLocalEntries(repoRoot, 'local:web')
    : [];
  if (
    processEnvDevLocal &&
    (manifestWebEntries.length > 0 || fs.existsSync(envDevLocalExamplePath))
  ) {
    const envDevLocalPath = path.join(repoRoot, 'apps/web/.env.development.local');
    const envDevLocal = readEnvFile(envDevLocalPath);
    const exampleEntries = fs.existsSync(envDevLocalExamplePath)
      ? parseExampleFile(fs.readFileSync(envDevLocalExamplePath, 'utf-8'))
      : [];
    const seenKeys = new Set(manifestWebEntries.map(e => e.key));
    const entries = [...manifestWebEntries, ...exampleEntries.filter(e => !seenKeys.has(e.key))];

    for (const entry of entries) {
      const envLocalSourceKey = getEnvLocalSourceKey(entry.key, entry.annotation);
      if (
        envLocalSourceKey &&
        GENERATED_LOCAL_SECRET_KEYS.has(envLocalSourceKey) &&
        !envLocal.get(envLocalSourceKey)
      ) {
        maybeAddEnvLocalAutoCreate(
          envLocalAutoCreates,
          createGeneratedLocalSecretAutoCreate(envLocalSourceKey)
        );
        continue;
      }

      const { value: expectedValue, resolved } = resolveAnnotatedValue(
        entry.key,
        entry,
        envLocal,
        lanIp,
        false // Next.js doesn't use LAN IP
      );

      if (!resolved) continue;

      // Effective value: .env.development.local overrides .env.local
      const effectiveValue = envDevLocal.get(entry.key) ?? envLocal.get(entry.key);
      const isMissing = !envDevLocal.has(entry.key);

      // Add change if: (1) key is missing from file, or (2) value differs from expected
      if (isMissing || effectiveValue !== expectedValue) {
        envDevLocalChanges.push({
          key: entry.key,
          oldValue: isMissing ? undefined : effectiveValue,
          newValue: expectedValue,
        });
      }
    }
  }

  // --- Secrets store warnings ---
  const secretStoreWarnings: SecretStoreWarning[] = [];
  const secretStoreAutoCreates: SecretStoreAutoCreate[] = [];
  // Cache keyed by workerDir+storeId — wrangler scopes secret visibility per worker locally
  const storeOutputCache = new Map(prefetchedStoreOutputs);

  for (const [name, svc] of services) {
    if (svc.type !== 'worker' || Object.hasOwn(localWorkers, path.basename(svc.dir))) continue;
    if (serviceFilter && !serviceFilter.has(name)) continue;
    const bindings = extractSecretsStoreBindings(repoRoot, svc.dir);
    if (bindings.length === 0) continue;

    const missingBindings: SecretStoreBinding[] = [];

    for (const b of bindings) {
      const cacheKey = `${svc.dir}:${b.store_id}`;
      let output = storeOutputCache.get(cacheKey);
      if (output === undefined) {
        output = listLocalStoreSecrets(repoRoot, svc.dir, b.store_id);
        storeOutputCache.set(cacheKey, output);
      }

      if (b.devGeneratedBase64Bytes) {
        if (output.includes(b.secret_name)) continue;
        secretStoreAutoCreates.push({
          workerDir: svc.dir,
          binding: b,
          sourceKey: `@dev-generate base64 ${b.devGeneratedBase64Bytes}`,
          value: randomBytes(b.devGeneratedBase64Bytes).toString('base64'),
        });
        continue;
      }

      const source = resolveSecretStoreSource(b.secret_name, envLocal, localSecretSources);
      if (source) {
        if (!refreshSourceBackedSecrets && output.includes(b.secret_name)) continue;
        // Recreate source-backed secrets so metadata-only entries and stale values self-heal.
        secretStoreAutoCreates.push({
          workerDir: svc.dir,
          binding: b,
          sourceKey: source.sourceKey,
          value: source.value,
        });
      } else if (!output.includes(b.secret_name)) {
        // Missing and no source value - warn
        missingBindings.push(b);
      }
    }

    if (missingBindings.length > 0) {
      secretStoreWarnings.push({ workerDir: svc.dir, bindings: missingBindings });
    }
  }

  // --- Cross-worker shared secret consistency ---
  const sharedSecretMap = new Map<
    string,
    { workerDir: string; workerKey: string; value: string }[]
  >();

  for (const [workerDir, { vars, entries }] of allResolvedEntries) {
    for (const entry of entries) {
      const value = vars.get(entry.key);
      if (!value) continue;
      const sourceKey = getEnvLocalSourceKey(entry.key, entry.annotation);
      if (!sourceKey) continue;
      const existing = sharedSecretMap.get(sourceKey) ?? [];
      existing.push({ workerDir, workerKey: entry.key, value });
      sharedSecretMap.set(sourceKey, existing);
    }
  }

  const consistencyWarnings: ConsistencyWarning[] = [];
  for (const [sourceKey, entries] of sharedSecretMap) {
    if (entries.length <= 1) continue;
    const distinctValues = new Set(entries.map(e => e.value));
    if (distinctValues.size > 1) {
      consistencyWarnings.push({ sourceKey, entries });
    }
  }

  return {
    lanIp,
    devVarsChanges,
    envDevLocalChanges,
    envLocalAutoCreates,
    secretStoreWarnings,
    secretStoreAutoCreates,
    consistencyWarnings,
    execWarnings,
    missingEnvLocal: false,
  };
}

async function computePlanAsync(
  repoRoot: string,
  serviceFilter?: Set<string>,
  refreshSourceBackedSecrets = true,
  options: AsyncPlanOptions = {}
): Promise<EnvSyncPlan> {
  if (!fs.existsSync(path.join(repoRoot, '.env.local'))) {
    return computePlan(repoRoot, serviceFilter, refreshSourceBackedSecrets);
  }
  const storeOutputs = await loadLocalStoreSecrets(repoRoot, serviceFilter, options);
  return computePlan(repoRoot, serviceFilter, refreshSourceBackedSecrets, storeOutputs);
}

export { computePlan, computePlanAsync, findDevVarsExamples };
