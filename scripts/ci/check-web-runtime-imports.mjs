#!/usr/bin/env node
// Reject a reachable relative `.js` runtime import whose `.js` file is absent
// while the same stem has a `.ts` or `.tsx` implementation.
//
// This is a narrow, resolve-only pre-merge guard for the Next web app. It uses
// esbuild only to discover runtime import edges from the web app's production
// entry points through workspace packages, with the app's own tsconfig paths
// and workspace package exports. It does not trust esbuild's TypeScript-style
// `.js` -> `.ts` substitution: every runtime relative `.js` request from a
// repository-owned module is checked independently against the filesystem.
// Turbopack does not map such a request to the `.ts` file, the type checker and
// tests accept it, and PR #22943 made one reachable from the web app that way.
//
// WHAT IT DOES NOT CATCH: this is not a production build. It does not catch
// missing modules other than reachable relative `.js` requests (for example an
// extensionless missing import), missing or invalid exports, server/client
// boundary violations, CSS or MDX compilation errors, prerender or runtime
// failures, environment-dependent errors, webpack-only resolution (the app's
// webpack callback is not run), computed dynamic imports, or any import request
// in a module that no production entry reaches. It also does not implement
// Turbopack's per-layer condition resolution; esbuild supplies the runtime
// graph and the original relative `.js` request is the predicate.
//
// esbuild is resolved from apps/web/package.json because that workspace declares
// it and the build job installs the web closure; keeping it there leaves other
// workspaces' esbuild resolution and the root lockfile inputs unchanged.
//
// Usage: node scripts/ci/check-web-runtime-imports.mjs
// The inspected repository is the current working directory, so a checkout of
// this script can inspect another checkout by running from that directory.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { workspaceDirs } from '../affected-workspaces.mjs';
import { jsoncToJson } from '../jsonc.mjs';
import { isMainModule } from '../validate.mjs';

const DEFAULT_PAGE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js'];
const APP_ENTRY_BASENAMES = new Set([
  'page',
  'layout',
  'route',
  'template',
  'loading',
  'error',
  'global-error',
  'not-found',
  'default',
  'opengraph-image',
  'twitter-image',
  'icon',
  'apple-icon',
  'sitemap',
  'robots',
  'manifest',
]);
// Next resolves these root modules and the app router conventions from the same
// page extensions. `middleware` is kept for trees that still use the pre-proxy
// naming.
const ROOT_ENTRY_BASENAMES = ['proxy', 'middleware', 'instrumentation', 'instrumentation-client'];
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
// Non-code imports are externalized: they carry no runtime import edges for
// this predicate, and externalizing keeps next.config, CSS and asset handling
// out of the graph build.
const ASSET_EXTENSIONS = new Set([
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.mp4',
  '.webm',
  '.wasm',
  '.node',
  '.txt',
  '.md',
  '.mdx',
  '.html',
  '.json',
  '.jsonc',
  '.graphql',
  '.gql',
  '.yaml',
  '.yml',
  '.sql',
]);
const UNSUPPORTED_TURBOPACK_KEYS = ['resolveAlias', 'resolveExtensions', 'resolveModules'];
const VIRTUAL_ENTRY = 'virtual:web-runtime-entry';
const VIRTUAL_NAMESPACE = 'web-runtime-guard';
const TRANSIENT_ERROR_CODES = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'EBUSY', 'ENOMEM']);
const NOT_CHECKED =
  'Not checked: any other Next build failure (missing modules other than reachable relative .js requests, invalid exports, server/client boundary violations, CSS/MDX errors, prerender, runtime or environment-dependent errors, or webpack-only resolution).';

class GuardConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GuardConfigError';
    this.code = code;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isTransient(error) {
  if (!error || typeof error !== 'object') return false;
  if (TRANSIENT_ERROR_CODES.has(error.code)) return true;
  const text = `${error.code ?? ''} ${errorMessage(error)}`;
  return /EAGAIN|EMFILE|ENFILE|EBUSY|ENOMEM|service was stopped|spawn .* ENOENT/i.test(text);
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

function toPosix(path) {
  return path.split(sep).join('/');
}

function relativeToRoot(root, path) {
  return toPosix(resolve(path).slice(root.length + 1));
}

function isInsideRoot(path, root) {
  const resolved = resolve(path);
  return resolved === root || resolved.startsWith(`${root}${sep}`);
}

function isRepositoryOwned(path, root) {
  const resolved = resolve(path);
  if (!resolved.startsWith(`${root}${sep}`)) return false;
  const parts = resolved.slice(root.length + 1).split(sep);
  return !parts.includes('node_modules') && !parts.includes('.next');
}

function stripQueryAndHash(specifier) {
  const index = specifier.search(/[?#]/);
  return index === -1 ? specifier : specifier.slice(0, index);
}

function packageNameOf(specifier) {
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  return parts[0];
}

function parsePathAliases(tsconfigPath) {
  let text;
  try {
    text = readFileSync(tsconfigPath, 'utf8');
  } catch (error) {
    throw new GuardConfigError(
      'tsconfig_read_failed',
      `cannot read ${tsconfigPath}: ${errorMessage(error)}`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(jsoncToJson(text));
  } catch (error) {
    throw new GuardConfigError(
      'tsconfig_invalid',
      `cannot parse ${tsconfigPath}: ${errorMessage(error)}`
    );
  }
  const compilerOptions = parsed?.compilerOptions;
  if (
    compilerOptions !== undefined &&
    (typeof compilerOptions !== 'object' || compilerOptions === null)
  ) {
    throw new GuardConfigError(
      'tsconfig_invalid',
      `${tsconfigPath} compilerOptions is not an object`
    );
  }
  const paths = compilerOptions?.paths;
  if (paths === undefined) return [];
  if (typeof paths !== 'object' || paths === null || Array.isArray(paths)) {
    throw new GuardConfigError(
      'tsconfig_invalid',
      `${tsconfigPath} compilerOptions.paths is not an object`
    );
  }
  for (const [key, targets] of Object.entries(paths)) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      !Array.isArray(targets) ||
      targets.some(target => typeof target !== 'string' || target.length === 0)
    ) {
      throw new GuardConfigError(
        'tsconfig_invalid',
        `${tsconfigPath} compilerOptions.paths entry ${JSON.stringify(key)} must map to string targets`
      );
    }
  }
  return Object.keys(paths);
}

function matchesPathAlias(specifier, pathKeys) {
  for (const key of pathKeys) {
    const star = key.indexOf('*');
    if (star === -1) {
      if (specifier === key) return true;
      continue;
    }
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      return true;
    }
  }
  return false;
}

function loadWorkspaceNames(root) {
  let dirs;
  try {
    dirs = workspaceDirs(root);
  } catch (error) {
    throw new GuardConfigError(
      'workspace_list_failed',
      `cannot enumerate workspaces from pnpm-workspace.yaml: ${errorMessage(error)}`
    );
  }
  const names = new Set();
  for (const dir of dirs) {
    const manifestPath = join(root, dir, 'package.json');
    let text;
    try {
      text = readFileSync(manifestPath, 'utf8');
    } catch (error) {
      throw new GuardConfigError(
        'workspace_manifest_invalid',
        `cannot read ${dir}/package.json: ${errorMessage(error)}`
      );
    }
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch (error) {
      throw new GuardConfigError(
        'workspace_manifest_invalid',
        `cannot parse ${dir}/package.json: ${errorMessage(error)}`
      );
    }
    if (!manifest || typeof manifest.name !== 'string' || manifest.name.length === 0) {
      throw new GuardConfigError(
        'workspace_manifest_invalid',
        `${dir}/package.json must declare a string name`
      );
    }
    names.add(manifest.name);
  }
  return names;
}

export async function loadWebNextConfig(root) {
  const configPath = join(root, 'apps', 'web', 'next.config.mjs');
  if (!isFile(configPath)) {
    throw new GuardConfigError('next_config_missing', `cannot find ${configPath}`);
  }
  let loaded;
  try {
    loaded = await import(pathToFileURL(configPath).href);
  } catch (error) {
    throw new GuardConfigError(
      'next_config_load_failed',
      `cannot load ${configPath}: ${errorMessage(error)}`
    );
  }
  const config = loaded.default;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new GuardConfigError('next_config_invalid', `${configPath} has no default config object`);
  }
  const pageExtensions = config.pageExtensions ?? DEFAULT_PAGE_EXTENSIONS;
  if (
    !Array.isArray(pageExtensions) ||
    pageExtensions.length === 0 ||
    pageExtensions.some(
      extension => typeof extension !== 'string' || !/^[A-Za-z0-9]+$/.test(extension)
    )
  ) {
    throw new GuardConfigError(
      'next_config_invalid',
      `${configPath} pageExtensions must be a non-empty array of bare extensions`
    );
  }

  for (const [source, turbopack] of [
    ['turbopack', config.turbopack],
    ['experimental.turbo', config.experimental?.turbo],
  ]) {
    if (turbopack === undefined) continue;
    if (!turbopack || typeof turbopack !== 'object' || Array.isArray(turbopack)) {
      throw new GuardConfigError(
        'next_config_invalid',
        `${configPath} ${source} must be an object`
      );
    }
    for (const key of UNSUPPORTED_TURBOPACK_KEYS) {
      if (turbopack[key] !== undefined) {
        throw new GuardConfigError(
          'unsupported_resolution_config',
          `${configPath} sets ${source}.${key}, which this guard's esbuild graph cannot model`
        );
      }
    }
    if (turbopack.root !== undefined) {
      if (typeof turbopack.root !== 'string') {
        throw new GuardConfigError(
          'next_config_invalid',
          `${configPath} ${source}.root must be a string`
        );
      }
      const configuredRoot = resolve(turbopack.root);
      if (configuredRoot !== root) {
        throw new GuardConfigError(
          'unsupported_resolution_config',
          `${configPath} ${source}.root resolves to ${configuredRoot}, not the inspected root ${root}`
        );
      }
    }
  }
  return { pageExtensions };
}

export function discoverWebEntries({ root, pageExtensions }) {
  const appDir = join(root, 'apps', 'web', 'src', 'app');
  if (!isDirectory(appDir)) {
    throw new GuardConfigError('app_dir_missing', `cannot find the app router directory ${appDir}`);
  }
  const extensions = new Set(pageExtensions);
  const entries = [];
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.next') continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        // App router private folders are not routes; components they hold are
        // still reached through imports.
        if (entry.name.startsWith('_')) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = extname(entry.name).slice(1);
      if (!extensions.has(extension)) continue;
      const basename = entry.name.slice(0, -(extension.length + 1));
      if (APP_ENTRY_BASENAMES.has(basename)) entries.push(full);
    }
  };
  walk(appDir);
  const srcDir = join(root, 'apps', 'web', 'src');
  for (const basename of ROOT_ENTRY_BASENAMES) {
    for (const extension of pageExtensions) {
      const candidate = join(srcDir, `${basename}.${extension}`);
      if (isFile(candidate)) entries.push(candidate);
    }
  }
  return [...new Set(entries)].sort();
}

function formatEsbuildError(error) {
  if (error && Array.isArray(error.errors) && error.errors.length > 0) {
    const shown = error.errors.slice(0, 8).map(item => {
      const location = item.location
        ? `${item.location.file}:${item.location.line}:${item.location.column}: `
        : '';
      return `${location}${item.text}`;
    });
    const extra =
      error.errors.length > shown.length ? ` (+${error.errors.length - shown.length} more)` : '';
    return `${shown.join('; ')}${extra}`;
  }
  return errorMessage(error);
}

function graphResult(status, fields) {
  return {
    status,
    entryCount: fields.entryCount ?? 0,
    moduleCount: fields.moduleCount ?? 0,
    checkedRequestCount: fields.checkedRequestCount ?? 0,
    violations: fields.violations ?? [],
    missingTargets: fields.missingTargets ?? [],
    code: fields.code,
    message: fields.message,
  };
}

function buildWitnessGraph(metafile, root) {
  const inputs = metafile?.inputs ?? {};
  const normalized = new Map();
  for (const key of Object.keys(inputs)) {
    const normalizedKey = key.startsWith(VIRTUAL_NAMESPACE)
      ? key
      : key.startsWith(root)
        ? toPosix(resolve(key).slice(root.length + 1))
        : toPosix(key);
    normalized.set(normalizedKey, inputs[key]);
  }
  const adjacency = new Map();
  for (const [key, info] of normalized) {
    if (key.startsWith(`${VIRTUAL_NAMESPACE}:`)) {
      adjacency.set(key, []);
      continue;
    }
    const next = [];
    for (const imported of info.imports ?? []) {
      if (imported.external) continue;
      const candidate = imported.path.startsWith(root)
        ? toPosix(resolve(imported.path).slice(root.length + 1))
        : toPosix(imported.path);
      if (normalized.has(candidate)) next.push(candidate);
    }
    next.sort();
    adjacency.set(key, [...new Set(next)]);
  }
  return { keys: [...normalized.keys()], adjacency };
}

function witnessesFromEntries(root, metafile, entryPoints, violationImporters) {
  const { keys, adjacency } = buildWitnessGraph(metafile, root);
  const entryKeys = [...new Set(entryPoints.map(entry => relativeToRoot(root, entry)))]
    .filter(key => keys.includes(key) || adjacency.has(key))
    .sort();
  const parent = new Map();
  const queue = [];
  for (const entry of entryKeys) {
    if (parent.has(entry)) continue;
    parent.set(entry, null);
    queue.push(entry);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    for (const next of adjacency.get(current) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, current);
      queue.push(next);
    }
  }
  const witness = importer => {
    if (!parent.has(importer)) return [];
    const path = [];
    let current = importer;
    while (current !== null && current !== undefined) {
      path.push(current);
      current = parent.get(current);
    }
    return path.reverse();
  };
  return new Map(violationImporters.map(importer => [importer, witness(importer)]));
}

export async function checkWebRuntimeImports({
  root: rootInput,
  entryPoints,
  tsconfigPath = join(rootInput, 'apps', 'web', 'tsconfig.json'),
}) {
  const root = resolve(rootInput);
  if (!Array.isArray(entryPoints) || entryPoints.length === 0) {
    return graphResult('incomplete', {
      code: 'no_entries',
      message: 'no web production entry points were discovered',
    });
  }
  const normalizedEntries = [...new Set(entryPoints.map(entry => resolve(root, entry)))].sort();
  for (const entry of normalizedEntries) {
    if (!isInsideRoot(entry, root)) {
      return graphResult('incomplete', {
        code: 'entry_outside_root',
        message: `entry point ${entry} is outside the inspected root ${root}`,
      });
    }
    if (!isFile(entry)) {
      return graphResult('incomplete', {
        code: 'entry_missing',
        message: `entry point ${entry} does not exist or is not a file`,
      });
    }
    const extension = extname(entry);
    if (!CODE_EXTENSIONS.has(extension)) {
      return graphResult('incomplete', {
        code: 'unsupported_entry',
        message: `entry point ${relativeToRoot(root, entry)} has extension ${extension}, which the import graph guard does not parse`,
      });
    }
  }

  const webManifest = join(root, 'apps', 'web', 'package.json');
  let esbuild;
  try {
    const requireFromWeb = createRequire(webManifest);
    esbuild = requireFromWeb('esbuild');
  } catch (error) {
    return graphResult('retryable', {
      code: 'esbuild_unavailable',
      message: `cannot resolve esbuild from ${webManifest}: ${errorMessage(error)}; install the web workspace dependencies with pnpm install --frozen-lockfile --filter 'web...' and rerun`,
    });
  }
  if (!esbuild || typeof esbuild.build !== 'function') {
    return graphResult('retryable', {
      code: 'esbuild_unavailable',
      message: `${webManifest} resolved esbuild without a build() function; reinstall the web workspace dependencies and rerun`,
    });
  }

  let pathKeys;
  let workspaceNames;
  try {
    pathKeys = parsePathAliases(resolve(tsconfigPath));
    workspaceNames = loadWorkspaceNames(root);
  } catch (error) {
    if (error instanceof GuardConfigError) {
      return graphResult('incomplete', { code: error.code, message: error.message });
    }
    if (isTransient(error)) {
      return graphResult('retryable', {
        code: 'config_read_transient',
        message: `transient error reading configuration (${errorMessage(error)}); rerun the job`,
      });
    }
    return graphResult('incomplete', {
      code: 'config_read_failed',
      message: `cannot read configuration: ${errorMessage(error)}`,
    });
  }

  const violations = new Map();
  const missingTargets = new Map();
  const checkedRequests = new Set();
  const plugin = {
    name: 'web-runtime-import-guard',
    setup(build) {
      build.onResolve({ filter: /^virtual:web-runtime-entry$/ }, () => ({
        path: join(root, '__web_runtime_entry__.ts'),
        namespace: VIRTUAL_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: VIRTUAL_NAMESPACE }, () => ({
        contents: normalizedEntries.map(entry => `import ${JSON.stringify(entry)};`).join('\n'),
        loader: 'ts',
        resolveDir: root,
      }));
      build.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point' || args.namespace === VIRTUAL_NAMESPACE) return undefined;
        const raw = args.path;
        if (args.importer && !isRepositoryOwned(args.importer, root)) {
          return { path: raw, external: true };
        }
        const clean = stripQueryAndHash(raw);
        if (clean !== raw) return { path: raw, external: true };
        if (clean.length === 0) return undefined;
        if (clean.startsWith('node:') || isBuiltin(clean)) {
          return { path: raw, external: true };
        }
        const extension = extname(clean);
        if (ASSET_EXTENSIONS.has(extension) && !CODE_EXTENSIONS.has(extension)) {
          return { path: raw, external: true };
        }
        const isRelative = clean.startsWith('./') || clean.startsWith('../');
        if (isRelative || clean.startsWith('/')) {
          const requested = resolve(args.resolveDir, clean);
          if (!isRepositoryOwned(requested, root)) return { path: raw, external: true };
          if (isRelative && clean.endsWith('.js')) {
            checkedRequests.add(`${args.importer}\0${clean}`);
            if (!isFile(requested)) {
              const stem = requested.slice(0, -3);
              const candidates = [`${stem}.ts`, `${stem}.tsx`].filter(candidate =>
                isFile(candidate)
              );
              if (candidates.length > 0) {
                const importer = relativeToRoot(root, args.importer);
                const specifier = clean;
                const key = `${importer}\0${specifier}`;
                if (!violations.has(key)) {
                  violations.set(key, {
                    importer,
                    specifier,
                    typescriptCandidate: relativeToRoot(root, candidates[0]),
                  });
                }
                return { path: candidates[0] };
              }
              const importer = relativeToRoot(root, args.importer);
              const key = `${importer}\0${clean}`;
              if (!missingTargets.has(key)) {
                missingTargets.set(key, { importer, specifier: clean });
              }
              return { path: raw, external: true };
            }
          }
          return undefined;
        }
        if (clean.startsWith('#')) return undefined;
        const packageName = packageNameOf(clean);
        if (workspaceNames.has(packageName) || matchesPathAlias(clean, pathKeys)) {
          return undefined;
        }
        return { path: raw, external: true };
      });
    },
  };

  let result;
  try {
    result = await esbuild.build({
      absWorkingDir: root,
      entryPoints: [VIRTUAL_ENTRY],
      outfile: join(root, '.web-runtime-import-guard.out.js'),
      bundle: true,
      write: false,
      tsconfig: resolve(tsconfigPath),
      logLevel: 'silent',
      metafile: true,
      platform: 'browser',
      plugins: [plugin],
    });
  } catch (error) {
    if (isTransient(error)) {
      return graphResult('retryable', {
        entryCount: normalizedEntries.length,
        code: 'graph_build_transient',
        message: `transient failure building the runtime import graph (${formatEsbuildError(error)}); rerun the job`,
      });
    }
    return graphResult('incomplete', {
      entryCount: normalizedEntries.length,
      code: 'graph_build_failed',
      message: `the runtime import graph could not be built: ${formatEsbuildError(error)}`,
    });
  }

  const moduleCount = Object.keys(result.metafile?.inputs ?? {}).filter(
    key => !key.startsWith(`${VIRTUAL_NAMESPACE}:`)
  ).length;
  const compareImporterSpecifier = (left, right) =>
    left.importer === right.importer
      ? left.specifier < right.specifier
        ? -1
        : left.specifier > right.specifier
          ? 1
          : 0
      : left.importer < right.importer
        ? -1
        : 1;
  const violationList = [...violations.values()].sort(compareImporterSpecifier);
  const missingTargetList = [...missingTargets.values()].sort(compareImporterSpecifier);
  if (violationList.length === 0 && missingTargetList.length === 0) {
    return graphResult('pass', {
      entryCount: normalizedEntries.length,
      moduleCount,
      checkedRequestCount: checkedRequests.size,
    });
  }
  const importers = [
    ...new Set([
      ...violationList.map(violation => violation.importer),
      ...missingTargetList.map(missing => missing.importer),
    ]),
  ];
  const witnessByImporter = witnessesFromEntries(
    root,
    result.metafile,
    normalizedEntries,
    importers
  );
  for (const violation of violationList) {
    violation.pathFromEntry = witnessByImporter.get(violation.importer) ?? [violation.importer];
  }
  for (const missing of missingTargetList) {
    missing.pathFromEntry = witnessByImporter.get(missing.importer) ?? [missing.importer];
  }
  return graphResult(violationList.length > 0 ? 'defect' : 'missing_target', {
    entryCount: normalizedEntries.length,
    moduleCount,
    checkedRequestCount: checkedRequests.size,
    violations: violationList,
    missingTargets: missingTargetList,
  });
}

function printMissingTargets(missingTargets) {
  missingTargets.forEach((missing, index) => {
    console.error(`missing target ${index + 1}:`);
    console.error(`  importer: ${missing.importer}`);
    console.error(`  specifier: ${missing.specifier}`);
    console.error(`  path from entry: ${missing.pathFromEntry.join(' -> ')}`);
  });
}

function printResult(result) {
  if (result.status === 'pass') {
    console.log(
      `PASS web runtime import guard: ${result.entryCount} entries, ${result.moduleCount} modules, ${result.checkedRequestCount} relative .js requests checked, 0 defects`
    );
    console.log(NOT_CHECKED);
    return;
  }
  if (result.status === 'defect') {
    console.error(
      `FAIL web runtime import guard: ${result.violations.length} reachable relative .js import defect(s) detected`
    );
    result.violations.forEach((violation, index) => {
      console.error(`defect ${index + 1}:`);
      console.error(`  importer: ${violation.importer}`);
      console.error(`  specifier: ${violation.specifier}`);
      console.error(`  typescript candidate: ${violation.typescriptCandidate}`);
      console.error(`  path from entry: ${violation.pathFromEntry.join(' -> ')}`);
    });
    printMissingTargets(result.missingTargets);
    console.error(
      'Fix: remove the .js extension to resolve the TypeScript source, or add the real .js file, then rerun.'
    );
    console.error(NOT_CHECKED);
    return;
  }
  if (result.status === 'missing_target') {
    console.error(
      `FAIL web runtime import guard: ${result.missingTargets.length} reachable relative .js import target(s) do not exist`
    );
    printMissingTargets(result.missingTargets);
    console.error(
      'No .js or .ts/.tsx file exists at that path; the production build would fail too.'
    );
    console.error('Fix: create the missing file or correct the import specifier, then rerun.');
    console.error(NOT_CHECKED);
    return;
  }
  if (result.status === 'retryable') {
    console.error(`RETRYABLE ERROR web runtime import guard: ${result.message}`);
    console.error('Rerun the job after resolving the transient failure.');
    console.error(NOT_CHECKED);
    return;
  }
  console.error(`INCOMPLETE CHECK web runtime import guard: ${result.message}`);
  console.error(
    'This is an incomplete check, not a detected import defect; fix the configuration or graph failure and rerun.'
  );
  console.error(NOT_CHECKED);
}

function exitCodeFor(status) {
  if (status === 'pass') return 0;
  if (status === 'defect' || status === 'missing_target') return 1;
  if (status === 'retryable') return 3;
  return 2;
}

async function main() {
  const root = resolve(process.cwd());
  let config;
  try {
    config = await loadWebNextConfig(root);
  } catch (error) {
    const result = graphResult('incomplete', {
      code: error instanceof GuardConfigError ? error.code : 'next_config_failed',
      message: errorMessage(error),
    });
    printResult(result);
    return exitCodeFor(result.status);
  }
  let entries;
  try {
    entries = discoverWebEntries({ root, pageExtensions: config.pageExtensions });
  } catch (error) {
    const result = graphResult('incomplete', {
      code: error instanceof GuardConfigError ? error.code : 'entry_discovery_failed',
      message: errorMessage(error),
    });
    printResult(result);
    return exitCodeFor(result.status);
  }
  const result = await checkWebRuntimeImports({
    root,
    entryPoints: entries,
    tsconfigPath: join(root, 'apps', 'web', 'tsconfig.json'),
  });
  printResult(result);
  return exitCodeFor(result.status);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().then(
    code => {
      process.exitCode = code;
    },
    error => {
      console.error(`INCOMPLETE CHECK web runtime import guard: ${errorMessage(error)}`);
      console.error(NOT_CHECKED);
      process.exitCode = 2;
    }
  );
}
