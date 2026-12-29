#!/usr/bin/env node
// Static runtime import-cycle check for apps/web.
//
// Parses every source file once with oxc-parser, resolves relative imports
// and tsconfig path aliases, and reports each directed cycle found by DFS.
// Type-only imports and exports are erased before runtime, so they are not
// edges (matching madge --ts-config and TypeScript's runtime output).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { parseSync } from 'oxc-parser';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_WEB_DIR = join(REPO_ROOT, 'apps/web');
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const JS_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'];
const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const IGNORED_DIRS = new Set(['node_modules', '.next', '.git']);

function stripJsonComments(text) {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      output += '\n';
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    output += char;
  }
  return stripTrailingCommas(output);
}

function stripTrailingCommas(text) {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === ',') {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === '}' || text[next] === ']') continue;
    }
    output += char;
  }
  return output;
}

function readTsconfig(configPath) {
  return JSON.parse(stripJsonComments(readFileSync(configPath, 'utf8')));
}

function resolveExtendsPath(configPath, specifier) {
  if (typeof specifier !== 'string' || !specifier) {
    throw new Error(`invalid tsconfig extends ${JSON.stringify(specifier)} from ${configPath}`);
  }
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    throw new Error(`unsupported tsconfig extends package ${specifier} from ${configPath}`);
  }
  const base = resolve(dirname(configPath), specifier);
  for (const candidate of [base, `${base}.json`, join(base, 'tsconfig.json')]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate name.
    }
  }
  throw new Error(`cannot resolve tsconfig extends ${specifier} from ${configPath}`);
}

function loadTsconfigPaths(configPath, stack = new Set(), cache = new Map()) {
  if (cache.has(configPath)) return cache.get(configPath);
  if (stack.has(configPath)) throw new Error(`circular tsconfig extends at ${configPath}`);
  stack.add(configPath);
  const config = readTsconfig(configPath);
  let pathsByPattern = new Map();
  let hasPaths = false;
  let inheritedBaseUrl;
  const extendsList = Array.isArray(config.extends)
    ? config.extends
    : config.extends
      ? [config.extends]
      : [];
  for (const extended of extendsList) {
    const loaded = loadTsconfigPaths(resolveExtendsPath(configPath, extended), stack, cache);
    if (loaded.hasPaths) {
      pathsByPattern = new Map(loaded.pathsByPattern);
      hasPaths = true;
    }
    inheritedBaseUrl = loaded.baseUrl ?? inheritedBaseUrl;
  }
  const compilerOptions = config.compilerOptions ?? {};
  const ownBaseUrl =
    typeof compilerOptions.baseUrl === 'string'
      ? resolve(dirname(configPath), compilerOptions.baseUrl)
      : undefined;
  const baseUrl = ownBaseUrl ?? inheritedBaseUrl;
  const pathsBaseDir = ownBaseUrl ?? inheritedBaseUrl ?? dirname(configPath);
  if (compilerOptions.paths !== undefined) {
    pathsByPattern = new Map();
    hasPaths = true;
    for (const [pattern, targets] of Object.entries(compilerOptions.paths ?? {})) {
      if (!Array.isArray(targets)) continue;
      pathsByPattern.set(pattern, {
        baseDir: pathsBaseDir,
        targets: targets.filter(target => typeof target === 'string'),
      });
    }
  }
  const loaded = { pathsByPattern, hasPaths, baseUrl };
  stack.delete(configPath);
  cache.set(configPath, loaded);
  return loaded;
}

function loadTsconfigAliases(tsconfigPath) {
  const { pathsByPattern } = loadTsconfigPaths(tsconfigPath);
  const aliases = [];
  for (const [pattern, { baseDir, targets }] of pathsByPattern) {
    const wildcard = pattern.indexOf('*');
    const prefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
    const suffix = wildcard === -1 ? '' : pattern.slice(wildcard + 1);
    for (const target of targets) aliases.push({ pattern, prefix, suffix, target, baseDir });
  }
  // TypeScript prefers the pattern with the longest literal prefix; equal
  // patterns keep their declared target order so path fallbacks stay ordered.
  return aliases.sort(
    (a, b) =>
      b.prefix.length - a.prefix.length ||
      (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0)
  );
}

function existingFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) return null;
    return CODE_EXTENSIONS.has(extname(candidate)) ? candidate : null;
  } catch {
    return null;
  }
}

function resolveAsFile(candidate) {
  const direct = existingFile(candidate);
  if (direct) return direct;
  for (const extension of CODE_EXTENSIONS) {
    const match = existingFile(`${candidate}${extension}`);
    if (match) return match;
  }
  const extension = extname(candidate);
  if (JS_EXTENSIONS.includes(extension)) {
    const base = candidate.slice(0, -extension.length);
    for (const tsExtension of TS_EXTENSIONS) {
      const match = existingFile(`${base}${tsExtension}`);
      if (match) return match;
    }
  }
  try {
    if (statSync(candidate).isDirectory()) {
      for (const extension of CODE_EXTENSIONS) {
        const match = existingFile(join(candidate, `index${extension}`));
        if (match) return match;
      }
    }
  } catch {
    // Not a directory.
  }
  return null;
}

export function resolveImport(specifier, importer, aliases) {
  if (!specifier) return null;
  const clean = specifier.trim();
  if (!clean) return null;
  if (
    clean === '.' ||
    clean === '..' ||
    clean.startsWith('./') ||
    clean.startsWith('../') ||
    clean.startsWith('/')
  ) {
    return resolveAsFile(resolve(dirname(importer), clean));
  }
  for (const alias of aliases) {
    if (!clean.startsWith(alias.prefix) || !clean.endsWith(alias.suffix)) continue;
    if (clean.length < alias.prefix.length + alias.suffix.length) continue;
    const wildcard = clean.slice(alias.prefix.length, clean.length - alias.suffix.length);
    if (!alias.pattern.includes('*') && wildcard !== '') continue;
    const target = alias.target.replace('*', wildcard);
    const match = resolveAsFile(resolve(alias.baseDir, target));
    if (match) return match;
  }
  // External package: a leaf that cannot participate in a web cycle.
  return null;
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const value = node[key];
    if (value && typeof value === 'object') walk(value, visit);
  }
}

function stringLiteral(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

function unquote(raw) {
  if (!raw) return '';
  const quote = raw[0];
  if (quote === '"' || quote === "'" || quote === '`') {
    if (raw[raw.length - 1] === quote) return raw.slice(1, -1);
  }
  return raw;
}

export function extractValueImports(filename, source) {
  const { program, module, errors } = parseSync(filename, source);
  if (errors.length > 0) {
    return {
      specifiers: [],
      errors: errors.map(error => `${filename}: ${error.message}`),
    };
  }
  const specifiers = new Set();
  for (const statement of module.staticImports) {
    const entries = statement.entries;
    if (entries.length > 0 && entries.every(entry => entry.isType)) continue;
    specifiers.add(statement.moduleRequest.value);
  }
  for (const statement of module.staticExports) {
    for (const entry of statement.entries) {
      if (!entry.moduleRequest || entry.isType) continue;
      specifiers.add(entry.moduleRequest.value);
    }
  }
  for (const dynamic of module.dynamicImports) {
    const specifier = unquote(source.slice(dynamic.moduleRequest.start, dynamic.moduleRequest.end));
    if (specifier) specifiers.add(specifier);
  }
  if (source.includes('require(') || source.includes('require (')) {
    walk(program, node => {
      if (
        node.type === 'CallExpression' &&
        node.callee?.type === 'Identifier' &&
        node.callee.name === 'require' &&
        node.arguments?.length === 1
      ) {
        const specifier = stringLiteral(node.arguments[0]);
        if (specifier) specifiers.add(specifier);
      } else if (
        node.type === 'TSImportEqualsDeclaration' &&
        node.moduleReference?.type === 'TSExternalModuleReference'
      ) {
        const specifier = stringLiteral(node.moduleReference.expression);
        if (specifier) specifiers.add(specifier);
      }
    });
  }
  return { specifiers: [...specifiers].sort(), errors: [] };
}

function parseSourceFile(file, aliases) {
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    return { file, targets: [], errors: [`${file}: ${error.message}`] };
  }
  // Files with no import/export/require keyword cannot add graph edges.
  if (!/\b(?:import|export|require)\b/.test(source)) {
    return { file, targets: [], errors: [] };
  }
  const extracted = extractValueImports(file, source);
  const targets = new Set();
  for (const specifier of extracted.specifiers) {
    const target = resolveImport(specifier, file, aliases);
    if (target) targets.add(target);
  }
  return { file, targets: [...targets].sort(), errors: extracted.errors };
}

function collectSourceFiles(directory, files) {
  const entries = readdirSync(directory, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) collectSourceFiles(full, files);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
      files.add(resolve(full));
    }
  }
}

function canonicalCycle(cycle) {
  let best = 0;
  for (let i = 1; i < cycle.length; i++) {
    if (cycle[i] < cycle[best]) best = i;
  }
  const normalized = [];
  for (let i = 0; i < cycle.length; i++) normalized.push(cycle[(best + i) % cycle.length]);
  return JSON.stringify(normalized);
}

function findCycles(edges) {
  const nodes = [...edges.keys()].sort();
  const color = new Map();
  const stack = [];
  const stackIndex = new Map();
  const cycles = new Map();
  const visit = node => {
    color.set(node, 1);
    stackIndex.set(node, stack.length);
    stack.push(node);
    for (const next of [...(edges.get(node) ?? [])].sort()) {
      const state = color.get(next) ?? 0;
      if (state === 0) {
        visit(next);
      } else if (state === 1) {
        const cycle = stack.slice(stackIndex.get(next));
        cycles.set(canonicalCycle(cycle), cycle);
      }
    }
    stack.pop();
    stackIndex.delete(node);
    color.set(node, 2);
  };
  for (const node of nodes) {
    if ((color.get(node) ?? 0) === 0) visit(node);
  }
  return [...cycles.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, cycle]) => cycle);
}

const WORKER_ROLE = 'check-web-dependency-cycles-parser';

if (!isMainThread && workerData?.role === WORKER_ROLE) {
  parentPort.on('message', file => {
    parentPort.postMessage(parseSourceFile(file, workerData.aliases));
  });
}

function createParserPool(size, aliases) {
  const workers = Array.from(
    { length: size },
    () =>
      new Worker(fileURLToPath(import.meta.url), {
        workerData: { role: WORKER_ROLE, aliases },
      })
  );
  let closing = false;
  const parse = files =>
    new Promise((resolveBatch, rejectBatch) => {
      if (files.length === 0) {
        resolveBatch(new Map());
        return;
      }
      const results = new Map();
      let next = 0;
      let completed = 0;
      let settled = false;
      const resolveOnce = value => {
        if (settled) return;
        settled = true;
        resolveBatch(value);
      };
      const rejectOnce = error => {
        if (settled) return;
        settled = true;
        rejectBatch(error);
      };
      const fail = error => {
        for (const worker of workers) worker.removeAllListeners();
        rejectOnce(error);
      };
      const dispatch = worker => {
        if (next >= files.length) return;
        worker.postMessage(files[next++]);
      };
      for (const worker of workers) {
        worker.removeAllListeners();
        worker.on('message', result => {
          results.set(result.file, result);
          completed += 1;
          if (completed === files.length) resolveOnce(results);
          else dispatch(worker);
        });
        worker.on('error', fail);
        worker.on('exit', code => {
          if (!closing && !settled) fail(new Error(`parser worker exited with code ${code}`));
        });
        dispatch(worker);
      }
    });
  const close = async () => {
    closing = true;
    for (const worker of workers) worker.removeAllListeners();
    await Promise.all(workers.map(worker => worker.terminate()));
  };
  return { parse, close };
}

export async function findDependencyCycles({ webDir = DEFAULT_WEB_DIR } = {}) {
  const absWebDir = resolve(webDir);
  const sourceDir = join(absWebDir, 'src');
  const aliases = loadTsconfigAliases(join(absWebDir, 'tsconfig.json'));
  const files = new Set();
  const edges = new Map();
  const parseErrors = [];
  let frontier = [];
  collectSourceFiles(sourceDir, files);
  frontier = [...files].sort();
  const workerCount = Math.max(1, Math.min(12, availableParallelism()));
  const pool = createParserPool(Math.min(workerCount, Math.max(1, files.size)), aliases);
  try {
    while (frontier.length > 0) {
      const results = await pool.parse(frontier);
      const discovered = [];
      for (const file of frontier) {
        const result = results.get(file);
        if (!result) continue;
        parseErrors.push(...result.errors);
        for (const target of result.targets) {
          if (!files.has(target)) {
            files.add(target);
            discovered.push(target);
          }
        }
        edges.set(file, result.targets);
      }
      frontier = discovered.sort();
    }
  } finally {
    await pool.close();
  }
  for (const file of files) {
    if (!edges.has(file)) edges.set(file, []);
  }
  const cycles = findCycles(edges).map(cycle =>
    cycle.map(file => relative(absWebDir, file).split('\\').join('/'))
  );
  return { files: files.size, cycles, parseErrors };
}

if (isMainThread && process.argv[1] === fileURLToPath(import.meta.url)) {
  const webDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_WEB_DIR;
  try {
    const { files, cycles, parseErrors } = await findDependencyCycles({ webDir });
    for (const error of parseErrors) {
      console.error(`::error::check-web-dependency-cycles: ${error}`);
    }
    for (const cycle of cycles) {
      console.error(`::error::circular dependency: ${cycle.join(' -> ')} -> ${cycle[0]}`);
    }
    if (parseErrors.length > 0 || cycles.length > 0) {
      process.exitCode = 1;
    } else {
      console.log(`check-web-dependency-cycles: ${files} files, 0 cycles`);
    }
  } catch (error) {
    console.error(`::error::check-web-dependency-cycles: ${error.message}`);
    process.exitCode = 1;
  }
}
