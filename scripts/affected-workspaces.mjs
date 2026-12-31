#!/usr/bin/env node
// Select the workspaces whose typecheck and lint results a change can alter.
//
// Usage: node scripts/affected-workspaces.mjs <base-sha> [--worktree]
//        node scripts/affected-workspaces.mjs <base-sha> --omit-reader-edge <reader>:<workspace>
//        node scripts/affected-workspaces.mjs <base-sha> --also-omit-reader-edge <reader>:<workspace>
//        node scripts/affected-workspaces.mjs --groups
// With --omit-reader-edge the named direct manifest edge is removed from the
// reader maps before the reader closure runs; every other edge, reference and
// fallback stays. Default selection is unchanged. With --also-omit-reader-edge
// the same projection runs in memory over the already-read diff, dependency
// graph, references and closures, and the document carries it as
// `without_reader_edge` (the complete selection document for that projection).
// Prints JSON: { base, base_valid, full, reasons, full_checks, dirs,
// deploy_dirs, packages, test_only_dirs, test_only_packages, test_only_files,
// own_test_only_dirs, config_test_dirs, without_reader_edge? },
// where `base` is the
// revision the selection was computed for and `base_valid` is false when the
// checkout could not read it, so the selection widened to every workspace
// instead of attributing the change. `dirs` is also the selection the test
// matrix consumes (scripts/changed-workspaces.sh), and `full`, `full_checks` and
// `packages` are the selection scripts/typecheck-all.sh checks, so a consumer
// reads this document instead of selecting a second time: changed-workspaces.sh
// reuses it within one CI run, and typecheck-all.sh's incremental run and its CI
// groups both decide from it. With `--worktree` the comparison covers the
// working tree instead of the committed head, so a local run selects edits that
// are not committed yet. `own_test_only_dirs` names the workspaces whose own
// change is test files alone and that no reader closure reached: a consumer that
// builds those workspaces can skip them, while `dirs` still lists them for the
// checks that run their tests. `config_test_dirs` names readers an
// unattributed test-runner config reference selected.
// The diff runs with `--no-renames`, so both sides of a move count: a file
// moved out of a workspace still changed that workspace.
// With --groups it instead prints the CI matrix groups for the selection JSON on
// standard input.
//
// A workspace is affected when one of its files changed, or when it reads an
// affected workspace. A workspace reads another through a workspace:* entry in
// its package.json, or through a relative path (an import, a tsconfig `paths`
// or `include` entry, a config alias) that reaches into the other workspace. A
// workspace also reads every workspace nested inside it. A change that this
// script cannot attribute to a workspace selects everything (`full: true`).
//
// A test file that reads another workspace's files as data (a relative path
// that is not a module specifier) does not make its workspace affected: the
// data cannot change its types, lint results or exports. When the exact data
// the test reads changes, only the reader's tests need to run
// (`test_only_*`), and nothing that reads the reader follows. A data-file
// target scopes by the changed file reaching the target path. Code,
// directory, and extensionless-module targets also scope by their collected
// module closure, and stay
// workspace-wide when no closure proves the change is outside it, because a
// test can execute a code target through a variable (`import(url)`, a spawned
// script) that the module-specifier classifier cannot see.
//
// The other direction narrows the same way: a change whose files in a workspace
// are all test files selects that workspace, so its own typecheck, lint and test
// row still run, but not the workspaces that read it, because a test file cannot
// change the types the workspace exports. The narrow holds only when the
// workspace's own test script runs those files, which the test matrix requires
// before it keeps a row: a workspace without a `test` script keeps the full
// reader selection, because another workspace's runner may be the only one that
// runs its tests (a nested workspace whose parent's suite reaches into it). A
// non-test file in the same workspace, an EXTRA_INPUTS match or a dependency
// consumer keeps the full reader selection as well. A test that reads data from
// the workspace runs only when its reference reaches the changed file, because a
// changed test file is not the data it reads.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

// Root paths that change how every workspace is checked. A dependency patch is
// not one of them: its content enters the resolved closure of the workspaces
// that carry the patched selector, so it is a dependency input
// (DEPENDENCY_INPUTS below). An action is global by default: it changes the job
// that runs it rather than one workspace's sources, and a new action must not
// skip every check until a table attributes it. The single-package actions and
// their key scripts are attributed in OWNED, which is consulted first.
export const GLOBAL = [
  /^(package\.json|\.npmrc|\.pnpmfile\.cjs|\.nvmrc|tsconfig[^/]*\.json)$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^\.github\/actions\//,
  /^scripts\/(affected-workspaces\.mjs|changed-dependencies\.mjs|build-key-inputs\.mjs|ttsc-plugin-key\.mjs)$/,
];

// Root paths that change one check for every workspace, and nothing else: the
// scripts that run a check, and the inputs only one check reads. A lint config
// or an oxlint plugin cannot change a type program, so it selects the lint rows
// alone; every workspace is still linted. A workspace that runs its own lint
// with these inputs keeps that check: kilo-app CI names tools/oxlint in its own
// change detection, because the app's oxlint configs load those plugins.
const CHECK_INPUTS = [
  [/^scripts\/typecheck-all\.sh$/, 'typecheck'],
  [/^scripts\/lint-all\.sh$/, 'lint'],
  [/^(\.oxlintrc\.json|oxlint-plugin-drizzle\.js)$/, 'lint'],
  [/^tools\/oxlint\//, 'lint'],
];

// Root paths whose effect belongs to one workspace. Every entry here is
// consulted before GLOBAL, so it attributes a path even when a broad GLOBAL
// pattern also covers it.
const OWNED = [
  // `dev/tsconfig.json` is one of the programs the web typecheck group runs, and
  // a change to the program or to a file it includes selects the group that
  // checks it. The subdirectories stay neutral: no program covers them.
  [/^dev\/([^/]+\.ts|tsconfig\.json)$/, 'apps/web'],
  [/^tools\/(i18n|nativewind)\//, 'apps/mobile'],
  // The shared source walk, syntax tree and catalog helpers every tool above
  // reads: a change there is read by the app's own catalog and class checks,
  // which `i18n-leftover` runs and whose tests the same job carries.
  [/^tools\/lib\//, 'apps/mobile'],
  // A build action for one package, and the script that decides its cache key,
  // change that package's dist and nothing else. Either one is an input of the
  // dist key, so a change to it forces a rebuild; the package's readers follow
  // through the reader closure.
  [/^\.github\/actions\/harness-sdk-build\//, 'packages/harness-sdk'],
  [/^scripts\/harness-sdk-build-key\.mjs$/, 'packages/harness-sdk'],
  [/^\.github\/actions\/trpc-declarations\//, 'packages/trpc'],
  [/^scripts\/trpc-declaration-key\.mjs$/, 'packages/trpc'],
  // Centralized non-secret env manifests belong to packages/env-config for CI validation;
  // Vercel app rebuilds are decided per-app from resolved target digests in vercel-app-decision.mjs.
  [/^config\/env\//, 'packages/env-config'],
];

// [pattern, workspace]: files whose change affects a workspace's build and
// checks beyond the workspace that owns the file.
const EXTRA_INPUTS = [
  // The ai-gateway build copies these web app files (the build-ai-gateway job
  // in ci.yml).
  [/^apps\/web\/\.env(\.test)?$/, 'apps/ai-gateway'],
];

// [pattern, workspace]: files whose change affects only a workspace's checks
// (not its deployed bundle), beyond the workspace that owns the file.
const EXTRA_CHECK_INPUTS = [
  // services/sts/test/repo/issuer-defaults.test.ts pins github-egress's AWS deploy template and
  // built-bundle verifier to the canonical production STS issuer.
  [
    /^services\/github-egress\/deploy\/aws\/(template\.egress\.json|verify-bundle\.mjs)$/,
    'services/sts',
  ],
  // services/sts/test/repo/policy-files.test.ts and worker/cloud-workflow-files.ts
  // inspect kilo-app-ci.yml without needing a repo-wide full check or STS redeploy.
  [/^\.github\/workflows\/kilo-app-ci\.yml$/, 'services/sts'],
  // The mobile app config and its unit tests read the canonical EAS project ID
  // from this manifest, so a manifest change must run the app's checks even
  // when the env-config ownership table is the only other attribution.
  [/^config\/env\/targets\.yaml$/, 'apps/mobile'],
];

// [pattern, workspace, test files]: files whose change affects only tests in a
// workspace, beyond the workspace that owns the file.
export const EXTRA_TEST_INPUTS = [
  // The STS and UTS repository suites (services/sts/test/repo,
  // services/uts/test/repo) read every Worker config to check how each one
  // reaches STS, the audit relay and UTS, so a config change in any workspace
  // runs only those repository suites in CI.
  [
    /(^|\/)wrangler[^/]*\.(json|jsonc|toml)$/,
    'services/sts',
    [
      'services/sts/test/repo/issuer-defaults.test.ts',
      'services/sts/test/repo/policy-reader-names.test.ts',
      'services/sts/test/repo/secrets-copier-batch-d.test.ts',
      'services/sts/test/repo/secrets-copier-cloud-agent-next.test.ts',
      'services/sts/test/repo/secrets-copier.test.ts',
      'services/sts/test/repo/worker-configs.test.ts',
    ],
  ],
  [
    /(^|\/)wrangler[^/]*\.(json|jsonc|toml)$/,
    'services/uts',
    ['services/uts/test/repo/worker-configs.test.ts'],
  ],
  // services/cloud-agent-next/src/shared/environment-build-status.test.ts
  // readdir-scans every apps/web/src source file for @cloud-agent-shared
  // imports and reads apps/web/tsconfig.json path mappings, so any web
  // source change runs that one suite alone.
  [
    /^apps\/web\/src\/.*(?<!\.(?:test|spec))\.[cm]?[tj]sx?$/,
    'services/cloud-agent-next',
    ['services/cloud-agent-next/src/shared/environment-build-status.test.ts'],
  ],
  [
    /^apps\/web\/tsconfig\.json$/,
    'services/cloud-agent-next',
    ['services/cloud-agent-next/src/shared/environment-build-status.test.ts'],
  ],
];

// Root paths that no typecheck or lint reads. OWNED is consulted first, so a
// file inside one of these roots that a check does read is attributed there (the
// top-level `dev/` scripts). The formatter config belongs here: the ci.yml
// format-check job runs on every run, so a change to it needs no workspace
// selection.
const NEUTRAL = [
  /\.md$/,
  /^(\.specs|\.plans|docs|dev|\.kilo|\.agents|\.vscode|\.husky|\.cursor|script|\.github|scripts)\//,
  /^(LICENSE|skills-lock\.json|kilo\.json|flake\.nix|flake\.lock|\.syft\.yaml|\.gitignore|\.gitattributes|\.envrc|\.kilocodeignore|\.prettierignore|\.oxfmtrc\.json|\.env\.local\.example)$/,
];

// Paths that no check reads on its own: documents, and the root locations above
// that hold no workspace input. A suite that reads a document as data selects
// itself through `test_only_*` instead.
export function isNeutral(file) {
  return NEUTRAL.some(pattern => pattern.test(file));
}

// Dependency inputs whose effect reaches one workspace at a time through its
// resolved dependency graph (scripts/changed-dependencies.mjs): the manifests,
// and the patch content those closures carry. They select the workspaces whose
// graph moved, and everything only when the graph cannot attribute the change:
// a root or unscoped dependency, a workspace glob, an installation-policy key
// that can change the installed tree, a patch that the root importer or no
// importer resolves, or an unreadable manifest. A workspace test that reads one
// of these files as data runs that workspace's tests alone (`test_only_*`).
export const DEPENDENCY_MANIFESTS = new Set(['pnpm-lock.yaml', 'pnpm-workspace.yaml']);

// The patch content those closures carry. A patch reaches a workspace only when
// that workspace resolves the patched selector, so it is not a global input.
export const PATCH_DIR = 'patches/';

// Every path whose diff makes the detector parse a dependency with
// scripts/changed-dependencies.mjs, in the paths-filter glob syntax the ci.yml
// install gate lists.
export const DEPENDENCY_INPUTS = [...DEPENDENCY_MANIFESTS, `${PATCH_DIR}**`];

const isPatchFile = file => file.startsWith(PATCH_DIR);

export const isDependencyInput = file => DEPENDENCY_MANIFESTS.has(file) || isPatchFile(file);

const SOURCE_GLOBS = ['ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json', 'jsonc'];
const SOURCE_FILE = new RegExp(`\\.(?:${SOURCE_GLOBS.join('|')})$`);

const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[^/]+$/;
const TEST_CONFIG = /(^|\/)(vitest|jest)(\.[^/]+)?\.config\.[^/]+$/;
const isTestPath = file => TEST_FILE.test(file) || TEST_CONFIG.test(file);

// Whether a relative reference to `target` reaches `file`. A reference names a
// path that may be a directory or omit the extension, so a file under the target
// or the same path with an extension counts.
const reaches = (target, file) =>
  file === target || file.startsWith(`${target}/`) || file.startsWith(`${target}.`);

// Extensions a test can execute when it loads a target through a variable
// instead of a module specifier. A target with one of these extensions (or an
// extensionless regular file, such as a shell script) is code, not data.
const CODE_TARGET_EXTENSION = /\.[cm]?[tj]sx?$/;
const SCRIPT_TARGET_EXTENSION = /\.(?:sh|bash|zsh|py)$/;
const statKind = (target, root = process.cwd()) => {
  try {
    const stat = statSync(join(root, target));
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
  } catch {
    return 'none';
  }
};

// Calls whose first argument is a module specifier.
const MODULE_CALLS = new Set([
  'import',
  'require',
  'mock',
  'doMock',
  'unmock',
  'doUnmock',
  'importActual',
  'importMock',
  'requireActual',
  'requireMock',
]);

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function validateWorkspacePattern(pattern) {
  const negated = pattern.startsWith('!');
  const body = negated ? pattern.slice(1) : pattern;
  if (!body || body.startsWith('!')) throw new Error(`invalid workspace pattern: ${pattern}`);
  if (body.includes('**')) throw new Error(`unsupported workspace glob: ${pattern}`);
  for (const token of ['{', '}', '[', ']', '?', '\\']) {
    if (body.includes(token)) throw new Error(`unsupported workspace glob: ${pattern}`);
  }
}

export function parseWorkspacePatterns(text) {
  const patterns = [];
  let sawPackages = false;
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (!inPackages) {
      const key = line.match(/^packages:(.*)$/);
      if (!key) continue;
      sawPackages = true;
      const rest = key[1].replace(/#.*$/, '').trim();
      if (rest) throw new Error(`unsupported packages value: ${rest}`);
      inPackages = true;
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    if (!line.trim()) continue;
    if (/^\S/.test(line)) break;
    const item = line.match(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/);
    if (!item) throw new Error(`unsupported workspace pattern: ${line.trim()}`);
    validateWorkspacePattern(item[1]);
    patterns.push(item[1]);
  }
  if (!sawPackages) throw new Error('pnpm-workspace.yaml has no packages list');
  return patterns;
}

export function expandWorkspacePattern(root, pattern) {
  if (pattern.startsWith('!'))
    throw new Error(`negated workspace pattern requires workspace discovery: ${pattern}`);
  validateWorkspacePattern(pattern);
  const segments = pattern.replace(/^\.\//, '').split('/').filter(Boolean);
  let current = [''];
  for (const segment of segments) {
    const next = [];
    if (!segment.includes('*')) {
      for (const base of current) next.push(base ? `${base}/${segment}` : segment);
    } else {
      const escaped = segment
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
      const matcher = new RegExp(`^${escaped}$`);
      for (const base of current) {
        let entries;
        try {
          entries = readdirSync(join(root, base), { withFileTypes: true });
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw error;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.'))
            continue;
          if (matcher.test(entry.name)) next.push(base ? `${base}/${entry.name}` : entry.name);
        }
      }
    }
    current = next;
  }
  return current.filter(relative => existsSync(join(root, relative, 'package.json')));
}

export function workspaceDirectories(root) {
  const patterns = parseWorkspacePatterns(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'));
  const dirs = new Set();
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    for (const dir of expandWorkspacePattern(root, pattern)) dirs.add(dir);
  }
  for (const pattern of patterns) {
    if (!pattern.startsWith('!')) continue;
    for (const dir of expandWorkspacePattern(root, pattern.slice(1))) dirs.delete(dir);
  }
  return [...dirs].sort();
}

// Every workspace directory from pnpm-workspace.yaml, expanded against the
// checkout without asking pnpm to resolve the workspace graph. The detector,
// scripts/lint-all.sh and scripts/ci/check-cache-key.mjs all read this one list,
// so a workspace glob change applies to every consumer at once.
export function workspaceDirs(root = process.cwd()) {
  const result = workspaceDirectories(root);
  if (result.length === 0) {
    throw new Error('pnpm-workspace.yaml resolves no workspace directories');
  }
  return result;
}
function workspaces() {
  const root = process.cwd();
  return workspaceDirectories(root).map(dir => {
    const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    return { name: manifest.name, dir, manifest };
  });
}

const TRIVIA_TOKENS = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*.*?\*\/|\/\/.*/g;

function ownerLookup(dirs) {
  const sortedDirs = [...dirs].sort((a, b) => b.length - a.length);
  const cache = new Map();
  return file => {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    let best = null;
    for (const dir of sortedDirs) {
      if (file === dir || file.startsWith(`${dir}/`)) {
        best = dir;
        break;
      }
    }
    cache.set(file, best);
    return best;
  };
}

// Whether the quoted literal at `index` is a module specifier: it follows
// `from` or `import`, or it is the first argument of a MODULE_CALLS call, with
// optional comments and a type argument (`importActual<typeof import('x')>('x')`).
export function isModuleSpecifier(text, index) {
  let i = index - 1;
  const skipTrivia = () => {
    while (i >= 0) {
      if (/\s/.test(text[i])) {
        i--;
      } else if (text[i] === '/' && text[i - 1] === '*') {
        const start = text.lastIndexOf('/*', i - 2);
        if (start < 0) break;
        i = start - 1;
      } else {
        let lineStart = i;
        while (lineStart >= 0) {
          const code = text.charCodeAt(lineStart);
          if (code === 10 || code === 13) break;
          lineStart--;
        }
        const start = lineStart + 1;
        const line = text.slice(start, i + 1);
        if (!line.includes('//')) break;
        const comment = [...line.matchAll(TRIVIA_TOKENS)].find(token => token[0].startsWith('//'));
        if (!comment) break;
        i = start + comment.index - 1;
      }
    }
  };
  skipTrivia();
  const call = text[i] === '(';
  if (call) {
    i--;
    skipTrivia();
    if (text[i] === '>' && text[i - 1] !== '=') {
      for (let depth = 0; i >= 0; i--) {
        if (text[i] === '>' && text[i - 1] !== '=') depth++;
        else if (text[i] === '<' && --depth === 0) break;
      }
      i--;
      skipTrivia();
    }
  }
  const end = i + 1;
  while (i >= 0 && /[\w$]/.test(text[i])) i--;
  const word = text.slice(i + 1, end);
  return call ? MODULE_CALLS.has(word) : word === 'from' || word === 'import';
}

// [file, repository path, read as a path] for every quoted relative path in
// workspace sources. The last item is false for a module specifier.
const IGNORE_CONFIG_KEYS = new Set(['testPathIgnorePatterns', 'modulePathIgnorePatterns']);

function ignoredTestConfigRanges(text) {
  const ranges = [];
  const skipWsAndComments = idx => {
    let i = idx;
    while (i < text.length) {
      if (/\s/.test(text[i])) i++;
      else if (text[i] === '/' && text[i + 1] === '/') {
        i += 2;
        while (i < text.length && text[i] !== '\n') i++;
      } else if (text[i] === '/' && text[i + 1] === '*') {
        i += 2;
        while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
        i += 2;
      } else break;
    }
    return i;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === q) {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < text.length && /[\w$]/.test(text[i])) i++;
      const ident = text.slice(start, i);
      if (!IGNORE_CONFIG_KEYS.has(ident)) continue;
      let j = skipWsAndComments(i);
      if (text[j] !== ':') continue;
      j = skipWsAndComments(j + 1);
      if (text[j] !== '[') continue;
      const open = j;
      let depth = 0;
      let quote = null;
      for (; j < text.length; j++) {
        const ch = text[j];
        if (quote) {
          if (ch === '\\') j++;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
          continue;
        }
        if (ch === '/' && text[j + 1] === '/') {
          j += 2;
          while (j < text.length && text[j] !== '\n') j++;
          continue;
        }
        if (ch === '/' && text[j + 1] === '*') {
          j += 2;
          while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j++;
          j++;
          continue;
        }
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) {
            ranges.push([open, j]);
            i = j + 1;
            break;
          }
        }
      }
      continue;
    }
    i++;
  }
  return ranges;
}

// Map from a value string's opening quote to its key for a test config's
// `blacksmith({ dependencies: { '<test file>': [...], '**': [...] } })` call.
// The keyed values are data dependencies of that one test file, so the
// detector attributes them to it instead of to the whole config; '**' values
// keep the config as their reader. Test configs without that call shape
// map nothing.
function blacksmithDependencyKeys(text) {
  const keys = new Map();
  const call = /\bblacksmith\s*\(/.exec(text);
  if (!call) return keys;
  let i = text.indexOf('dependencies', call.index);
  if (i < 0) return keys;
  i = skipWsAndCommentsAt(text, i + 'dependencies'.length);
  if (text[i] !== ':') return keys;
  i = skipWsAndCommentsAt(text, i + 1);
  if (text[i] !== '{') return keys;
  i++;
  while (i < text.length) {
    i = skipWsAndCommentsAt(text, i);
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') break;
    // Skip spread elements (for example `...buildFsReadingDependencies(root)`)
    // so explicit single-file keys placed after a spread still attribute their
    // cross-workspace data globs to that one test file instead of the config.
    if (text[i] === '.' && text[i + 1] === '.' && text[i + 2] === '.') {
      i += 3;
      let paren = 0;
      let brace = 0;
      let bracket = 0;
      while (i < text.length) {
        i = skipWsAndCommentsAt(text, i);
        const ch = text[i];
        if (!ch) break;
        if (ch === "'" || ch === '"' || ch === '`') {
          const q = ch;
          i++;
          while (i < text.length && text[i] !== q) {
            if (text[i] === '\\') i++;
            i++;
          }
          i++;
          continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') {
          if (paren === 0 && brace === 0 && bracket === 0) break;
          brace--;
        } else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    const quote = text[i];
    if (quote !== "'" && quote !== '"') break;
    const end = text.indexOf(quote, i + 1);
    if (end < 0) break;
    const key = text.slice(i + 1, end);
    i = skipWsAndCommentsAt(text, end + 1);
    if (text[i] !== ':') break;
    i = skipWsAndCommentsAt(text, i + 1);
    if (text[i] !== '[') break;
    i++;
    while (i < text.length) {
      i = skipWsAndCommentsAt(text, i);
      if (text[i] === ']') {
        i++;
        break;
      }
      if (text[i] === "'" || text[i] === '"') {
        const start = i;
        const valueQuote = text[i];
        keys.set(start, key);
        i++;
        while (i < text.length && text[i] !== valueQuote) {
          if (text[i] === '\\') i++;
          i++;
        }
        i++;
      } else i++;
    }
  }
  return keys;
}

export function relativeReferences(dirs) {
  const uniqueDirs = [];
  const seenDirs = new Set();
  for (const value of dirs) {
    let dir = value;
    while (dir.startsWith('./')) dir = dir.slice(2);
    dir = dir.replace(/\/+$/, '');
    if (dir === '') dir = '.';
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    uniqueDirs.push(dir);
  }
  if (uniqueDirs.length === 0) return [];
  const ownerOf = ownerLookup(uniqueDirs);
  const rootScan = uniqueDirs.includes('.');
  let out = '';
  try {
    out = rootScan
      ? git('grep', '-I', '-l', '-z', '-F', '../', '--', ...SOURCE_GLOBS.map(ext => `*.${ext}`))
      : git(
          'grep',
          '-I',
          '-l',
          '-z',
          '-F',
          '../',
          '--',
          ...uniqueDirs.map(dir => `:(literal)${dir}`)
        );
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  const references = [];
  for (const file of out.split('\0').filter(Boolean)) {
    if (!rootScan && (!SOURCE_FILE.test(file) || !ownerOf(file))) continue;
    const text = readFileSync(file, 'utf8');
    const ignored = TEST_CONFIG.test(file) ? ignoredTestConfigRanges(text) : [];
    const blacksmithKeys = TEST_CONFIG.test(file) ? blacksmithDependencyKeys(text) : null;
    for (const match of text.matchAll(/['"]((?:\.\.\/)+[^'"`$ \n]*)['"]/g)) {
      const isPath = !isModuleSpecifier(text, match.index);
      // Skip only direct static string elements inside testPathIgnorePatterns /
      // modulePathIgnorePatterns (`['../a', '../b']`); preserve any expression
      // (e.g. `require?.('../../provider/ignore').pattern` or `path.join(...)`).
      if (isPath && ignored.some(([start, end]) => match.index >= start && match.index <= end)) {
        let p = match.index - 1;
        while (p >= 0 && /\s/.test(text[p])) p--;
        const after = skipWsAndCommentsAt(text, match.index + match[0].length);
        if ((text[p] === '[' || text[p] === ',') && (text[after] === ',' || text[after] === ']')) {
          continue;
        }
      }
      const literal = match[1].split('*')[0];
      const target = posix.normalize(posix.join(posix.dirname(file), literal)).replace(/\/$/, '');
      // Installed dependencies under node_modules are not tracked repository
      // sources, so a mock path there is not a reference to a workspace input.
      if (target.startsWith('..') || target.split('/').includes('node_modules')) continue;
      const blacksmithKey = blacksmithKeys?.get(match.index);
      // A glob key names many test files, not one: keep those references on
      // the config so they fail closed instead of attributing to a pattern.
      const reader =
        blacksmithKey && blacksmithKey !== '**' && !/[*?[{]/.test(blacksmithKey)
          ? posix.normalize(posix.join(posix.dirname(file), blacksmithKey))
          : file;
      references.push([reader, target, isPath]);
    }
  }
  return references;
}

const MODULE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.d.ts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
];
const SOURCE_EXTENSIONS = new Set([...SOURCE_GLOBS, 'jsx'].map(ext => `.${ext}`));
const PARSE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const EXTENSION_REPLACEMENTS = {
  '.js': ['.ts', '.tsx', '.d.ts', '.jsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};
const MAX_CLOSURE_FILES = 1000;
const STRING_LITERAL = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g;
const WS_OR_COMMENT = '(?:\\s|\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*\\n)*';
const MODULE_CALL = new RegExp(
  `\\b(?:import|require${WS_OR_COMMENT}(?:\\?\\.|\\.)${WS_OR_COMMENT}resolve|require)${WS_OR_COMMENT}(?:\\?\\.${WS_OR_COMMENT})?\\(`,
  'g'
);

function statKindOf(path, statCache) {
  if (statCache) {
    const cached = statCache.get(path);
    if (cached !== undefined) return cached;
  }
  let kind = 'none';
  try {
    const st = statSync(path);
    if (st.isFile()) kind = 'file';
    else if (st.isDirectory()) kind = 'dir';
  } catch {
    kind = 'none';
  }
  statCache?.set(path, kind);
  return kind;
}

function isFile(path, statCache) {
  return statKindOf(path, statCache) === 'file';
}

function isDirectory(path, statCache) {
  return statKindOf(path, statCache) === 'dir';
}

function directoryEntries(dir, dirCache) {
  if (dirCache.has(dir)) return dirCache.get(dir);
  let entries = null;
  try {
    entries = new Map();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) entries.set(entry.name, 'file');
      else if (entry.isDirectory()) entries.set(entry.name, 'dir');
      else entries.set(entry.name, 'other');
    }
  } catch {
    entries = null;
  }
  dirCache.set(dir, entries);
  return entries;
}

function entryKindOf(path, name, entries, statCache) {
  if (entries === null) return statKindOf(path, statCache);
  const kind = entries.get(name);
  if (kind === 'file' || kind === 'dir') return kind;
  if (kind === 'other') return statKindOf(path, statCache);
  return 'none';
}

function resolveModuleFiles(base, statCache, moduleCache, dirCache) {
  if (moduleCache) {
    const cached = moduleCache.get(base);
    if (cached !== undefined) return cached;
  }
  const hits = new Set();
  const dir = posix.dirname(base);
  const name = posix.basename(base);
  const special = name === '.' || name === '..' || name === '' || base.endsWith('/');
  const entries = special ? null : directoryEntries(dir, dirCache);
  const baseKind = special
    ? statKindOf(base, statCache)
    : entryKindOf(base, name, entries, statCache);
  if (baseKind === 'file') hits.add(base);
  const extension = posix.extname(name);
  const replacements = extension ? EXTENSION_REPLACEMENTS[extension] : undefined;
  if (replacements) {
    const stemName = name.slice(0, -extension.length);
    const stemBase = base.slice(0, -extension.length);
    for (const replacement of replacements) {
      const fileName = `${stemName}${replacement}`;
      if (entryKindOf(`${stemBase}${replacement}`, fileName, entries, statCache) === 'file') {
        hits.add(`${stemBase}${replacement}`);
      }
    }
  }
  for (const extensionCandidate of MODULE_EXTENSIONS) {
    const fileName = `${name}${extensionCandidate}`;
    if (entryKindOf(`${base}${extensionCandidate}`, fileName, entries, statCache) === 'file') {
      hits.add(`${base}${extensionCandidate}`);
    }
  }
  if (baseKind === 'dir') {
    const entriesInside = directoryEntries(base, dirCache);
    // A directory with its own package.json can redirect require('./dir') via
    // `main`/`exports`; fail closed rather than guessing index.*.
    if (entryKindOf(`${base}/package.json`, 'package.json', entriesInside, statCache) === 'file') {
      moduleCache?.set(base, null);
      return null;
    }
    for (const extensionCandidate of MODULE_EXTENSIONS) {
      const fileName = `index${extensionCandidate}`;
      if (entryKindOf(`${base}/${fileName}`, fileName, entriesInside, statCache) === 'file') {
        hits.add(`${base}/${fileName}`);
      }
    }
  }
  const result = hits.size > 0 ? [...hits] : null;
  moduleCache?.set(base, result);
  return result;
}

function skipWsAndCommentsAt(text, idx) {
  let i = idx;
  while (i < text.length) {
    if (/\s/.test(text[i])) i++;
    else if (text[i] === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
    } else if (text[i] === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
    } else break;
  }
  return i;
}

function moduleSpecifiers(text) {
  const specifiers = [];
  for (const match of text.matchAll(STRING_LITERAL)) {
    if (isModuleSpecifier(text, match.index)) specifiers.push(match[0].slice(1, -1));
  }
  for (const match of text.matchAll(MODULE_CALL)) {
    if (match[0].includes('?.') || match[0].includes('resolve')) return null;
    const j = skipWsAndCommentsAt(text, match.index + match[0].length);
    const q = text[j];
    if (q !== "'" && q !== '"') return null;
    // Scan to closing quote and verify the argument is a standalone literal
    // (followed by `)` or `,`, not `+` or another computed expression).
    let k = j + 1;
    while (k < text.length && text[k] !== q) {
      if (text[k] === '\\') k += 2;
      else if (text[k] === '\n') return null;
      else k++;
    }
    if (text[k] !== q) return null;
    const after = skipWsAndCommentsAt(text, k + 1);
    if (text[after] !== ')' && text[after] !== ',') return null;
  }
  return specifiers;
}

function stripJsonc(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '"') {
      out += c;
      i++;
      while (i < raw.length) {
        if (raw[i] === '\\' && i + 1 < raw.length) {
          out += raw[i] + raw[i + 1];
          i += 2;
        } else if (raw[i] === '"') {
          out += '"';
          i++;
          break;
        } else {
          out += raw[i++];
        }
      }
    } else if (c === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
    } else if (c === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
    } else {
      out += raw[i++];
    }
  }
  let clean = '';
  let j = 0;
  while (j < out.length) {
    const c = out[j];
    if (c === '"') {
      clean += c;
      j++;
      while (j < out.length) {
        if (out[j] === '\\' && j + 1 < out.length) {
          clean += out[j] + out[j + 1];
          j += 2;
        } else if (out[j] === '"') {
          clean += '"';
          j++;
          break;
        } else {
          clean += out[j++];
        }
      }
    } else if (c === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') j++;
      else {
        clean += c;
        j++;
      }
    } else {
      clean += out[j++];
    }
  }
  return clean;
}

// Non-relative `extends` targets verified to carry no `compilerOptions.paths`,
// `compilerOptions.baseUrl`, or further `extends`. When `node_modules/` is not
// installed (the CI `changes` job), these are skipped instead of failing
// closed to a workspace-wide closure. When installed, they are still parsed
// so any future aliases are honored; the CI-enforced contract test in
// `apps/mobile/src/lib/expo-tsconfig-contract.test.ts` fails loudly if this
// stops holding.
const ALIAS_FREE_EXTERNAL_TSCONFIGS = new Set(['expo/tsconfig.base.json']);

// Collect path aliases and their targets from a workspace's tsconfig.json and
// any extended configs by parsing JSONC. Returns null (fail closed) if any
// config cannot be read or parsed, so inherited/commented aliases are never
// skipped.
function workspaceAliases(dir, statCache) {
  const start = posix.join(dir, 'tsconfig.json');
  if (!isFile(start, statCache)) return [];
  const aliases = [];
  const visited = new Set();
  const queue = [start];
  while (queue.length) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    let parsed;
    try {
      parsed = JSON.parse(stripJsonc(readFileSync(file, 'utf8')));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const compilerOptions = parsed.compilerOptions;
    if (
      compilerOptions !== undefined &&
      (!compilerOptions || typeof compilerOptions !== 'object')
    ) {
      return null;
    }
    const configDir = posix.dirname(file);
    let base = configDir;
    if (compilerOptions?.baseUrl !== undefined) {
      if (typeof compilerOptions.baseUrl !== 'string') return null;
      base = posix.normalize(posix.join(configDir, compilerOptions.baseUrl));
      aliases.push({ pattern: '*', base, targets: null });
    }
    const paths = compilerOptions?.paths;
    if (paths !== undefined) {
      if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return null;
      for (const [pattern, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets) || targets.some(target => typeof target !== 'string')) {
          return null;
        }
        aliases.push({ pattern, base, targets });
      }
    }
    const extList = Array.isArray(parsed.extends)
      ? parsed.extends
      : typeof parsed.extends === 'string'
        ? [parsed.extends]
        : [];
    for (const ref of extList) {
      if (typeof ref !== 'string') return null;
      if (!ref.startsWith('.')) {
        let cur = posix.dirname(file);
        let found = null;
        while (true) {
          const base =
            cur === '.' ? posix.join('node_modules', ref) : posix.join(cur, 'node_modules', ref);
          const candidates = [
            ref.endsWith('.json') ? base : `${base}.json`,
            base,
            posix.join(base, 'tsconfig.json'),
          ];
          found = candidates.find(candidate => isFile(candidate, statCache)) ?? null;
          if (found || cur === '.' || cur === '') break;
          cur = posix.dirname(cur);
        }
        if (!found) {
          if (ALIAS_FREE_EXTERNAL_TSCONFIGS.has(ref)) continue;
          return null;
        }
        queue.push(found);
        continue;
      }
      const raw = posix.normalize(posix.join(posix.dirname(file), ref));
      const resolved = isFile(raw, statCache)
        ? raw
        : isFile(`${raw}.json`, statCache)
          ? `${raw}.json`
          : isFile(posix.join(raw, 'tsconfig.json'), statCache)
            ? posix.join(raw, 'tsconfig.json')
            : null;
      if (!resolved) return null;
      queue.push(resolved);
    }
  }
  return aliases;
}

function matchesAlias(specifier, pattern) {
  const star = pattern.indexOf('*');
  if (star < 0) return specifier === pattern;
  return (
    specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1))
  );
}

function collectTargetClosures(items, dirs, references, dirtyWorkspaces = new Set()) {
  const ownerOf = ownerLookup(dirs);
  const statCache = new Map();
  const moduleCache = new Map();
  const dirCache = new Map();
  const nameToDir = new Map(items.map(item => [item.name, item.dir]));
  const packageNames = [...nameToDir.keys()].sort((a, b) => b.length - a.length);
  const aliasCache = new Map();
  const aliasesFor = dir => {
    if (!dir) return [];
    if (!aliasCache.has(dir)) aliasCache.set(dir, workspaceAliases(dir, statCache));
    return aliasCache.get(dir);
  };
  const specifierCache = new Map();
  const specifiersFor = file => {
    if (!specifierCache.has(file)) {
      specifierCache.set(file, moduleSpecifiers(readFileSync(file, 'utf8')));
    }
    return specifierCache.get(file);
  };
  const resolveSpecifier = (specifier, file, to) => {
    if (!specifier) return null;
    if (/^(?:node|bun|cloudflare|virtual):/.test(specifier)) return { kind: 'none' };
    const clean = specifier.split(/[?#]/)[0];
    if (!clean) return null;
    if (clean.startsWith('.')) {
      const base = posix.normalize(posix.join(posix.dirname(file), clean));
      if (base.startsWith('..') || base.startsWith('/')) return null;
      const resolved = resolveModuleFiles(base, statCache, moduleCache, dirCache);
      if (!resolved) return null;
      return { kind: 'resolved', files: resolved };
    }
    const aliases = aliasesFor(ownerOf(file));
    if (aliases === null) return null;
    const matchedAliases = aliases.filter(alias => matchesAlias(clean, alias.pattern));
    if (matchedAliases.length > 0) {
      const files = new Set();
      for (const alias of matchedAliases) {
        if (alias.targets === null) return null;
        const star = alias.pattern.indexOf('*');
        const capture =
          star < 0 ? '' : clean.slice(star, clean.length - (alias.pattern.length - star - 1));
        let resolvedAny = false;
        for (const target of alias.targets) {
          const mapped = star < 0 ? target : target.replace('*', () => capture);
          const base = posix.normalize(posix.join(alias.base, mapped));
          if (base.startsWith('..') || base.startsWith('/')) return null;
          const resolved = resolveModuleFiles(base, statCache, moduleCache, dirCache);
          if (!resolved) continue;
          resolvedAny = true;
          for (const candidate of resolved) files.add(candidate);
        }
        if (!resolvedAny) return null;
      }
      if (files.size === 0) return null;
      return { kind: 'resolved', files: [...files] };
    }
    if (
      clean.startsWith('/') ||
      clean.startsWith('#') ||
      clean.startsWith('~/') ||
      clean === '~' ||
      clean.startsWith('@/')
    ) {
      return null;
    }
    for (const name of packageNames) {
      if (clean === name || clean.startsWith(`${name}/`)) {
        const depDir = nameToDir.get(name);
        if (!depDir || depDir === to) return null;
        return { kind: 'dep', dir: depDir };
      }
    }
    return { kind: 'none' };
  };
  const listSourceFiles = dir => {
    const files = [];
    const pending = [dir];
    while (pending.length) {
      const current = pending.pop();
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const path = posix.join(current, entry.name);
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && SOURCE_EXTENSIONS.has(posix.extname(entry.name))) {
          if (files.length >= MAX_CLOSURE_FILES) return null;
          files.push(path);
        }
      }
    }
    return files;
  };
  const computeClosure = target => {
    const to = ownerOf(target);
    if (!to || target === to) return null;
    let starts;
    if (isDirectory(target, statCache)) {
      if (isFile(`${target}/package.json`, statCache)) return null;
      const listed = listSourceFiles(target);
      if (!listed) return null;
      const siblings = resolveModuleFiles(target, statCache, moduleCache, dirCache) ?? [];
      const nonTest = listed.filter(file => !TEST_FILE.test(file));
      starts = [...new Set([...(nonTest.length > 0 ? nonTest : listed), ...siblings])];
    } else {
      const resolved = resolveModuleFiles(target, statCache, moduleCache, dirCache);
      if (!resolved) return null;
      starts = resolved;
    }
    if (starts.length === 0) return null;
    const files = new Set();
    const workspaces = new Set();
    // Resolved files in other workspaces, traversed transitively (a
    // dependency file's own intra-workspace imports are part of the closure),
    // and bare package dependencies whose files the closure could not
    // resolve. Test-only readers scope by these exact files instead of the
    // whole dependency workspace where known.
    const depFiles = new Set();
    const depWorkspaces = new Set();
    const pending = [];
    const addFile = file => {
      if (files.has(file) || depFiles.has(file)) return;
      if (files.size + depFiles.size >= MAX_CLOSURE_FILES) return false;
      const owner = ownerOf(file);
      if (owner && owner !== to) depFiles.add(file);
      else files.add(file);
      pending.push(file);
    };
    for (const file of starts) if (addFile(file) === false) return null;
    while (pending.length) {
      const file = pending.pop();
      if (!PARSE_EXTENSIONS.has(posix.extname(file))) continue;
      let specifiers;
      try {
        specifiers = specifiersFor(file);
      } catch {
        return null;
      }
      if (specifiers === null) return null;
      for (const specifier of specifiers) {
        const resolution = resolveSpecifier(specifier, file, to);
        if (!resolution) return null;
        if (resolution.kind === 'dep') {
          workspaces.add(resolution.dir);
          depWorkspaces.add(resolution.dir);
        } else if (resolution.kind === 'resolved') {
          for (const candidate of resolution.files) {
            const resolvedOwner = ownerOf(candidate);
            if (resolvedOwner && resolvedOwner !== to) workspaces.add(resolvedOwner);
            if (addFile(candidate) === false) return null;
          }
        }
      }
    }
    return {
      files: [...files].sort(),
      workspaces: [...workspaces].sort(),
      depFiles: [...depFiles].sort(),
      depWorkspaces: [...depWorkspaces].sort(),
    };
  };
  const closures = {};
  const seen = new Set();
  for (const [file, target] of references) {
    const from = ownerOf(file);
    const to = ownerOf(target);
    // Test data reads collect closures too: a code target a test executes
    // through a variable scopes by the files its closure covers.
    if (!to || from === to) continue;
    if (dirtyWorkspaces.has(to)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    const closure = computeClosure(target);
    if (closure) closures[target] = closure;
  }
  return closures;
}

export function selectAffected({
  items,
  changedFiles,
  dependencyDirs,
  references,
  targetClosures,
  deletedFiles = [],
  root = process.cwd(),
  omitReaderEdges = [],
}) {
  const omittedReaderEdges = new Set(omitReaderEdges.map(([reader, dir]) => `${reader}\0${dir}`));
  const dirs = items.map(item => item.dir);
  const ownerOf = ownerLookup(dirs);
  const sortedDirs = [...dirs].sort((a, b) => b.length - a.length);
  const parentOf = dir => {
    for (const candidate of sortedDirs) {
      if (candidate !== dir && dir.startsWith(`${candidate}/`)) return candidate;
    }
    return null;
  };
  const dirOf = new Map(items.map(item => [item.name, item.dir]));
  const nameOf = new Map(items.map(item => [item.dir, item.name]));
  const scoped = targetClosures !== undefined;
  const lookupClosure = target => {
    if (!scoped) return null;
    return targetClosures instanceof Map ? targetClosures.get(target) : targetClosures[target];
  };
  // Workspaces whose own test script runs their tests. The narrow below needs
  // it: without a test script no matrix row runs the workspace, so a reader's
  // runner may be the only one that does.
  const testScripted = new Set(
    items.filter(item => item.manifest?.scripts?.test).map(item => item.dir)
  );
  // readers.get(x): workspaces that read workspace x (CI checks).
  // runtimeReaders.get(x): workspaces whose non-test files or manifest depend
  // on workspace x (deployments).
  const readers = new Map(dirs.map(dir => [dir, new Set()]));
  const runtimeReaders = new Map(dirs.map(dir => [dir, new Set()]));
  const read = (reader, dir) => {
    if (reader && dir && reader !== dir) readers.get(dir).add(reader);
  };
  const readRuntime = (reader, dir) => {
    if (reader && dir && reader !== dir) runtimeReaders.get(dir).add(reader);
  };
  for (const { dir, manifest } of items) {
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        if (String(version).startsWith('workspace:')) {
          const targetDir = dirOf.get(name);
          if (targetDir && omittedReaderEdges.has(`${dir}\0${targetDir}`)) continue;
          read(dir, targetDir);
          readRuntime(dir, targetDir);
        }
      }
    }
    const parent = parentOf(dir);
    read(parent, dir);
    readRuntime(parent, dir);
  }
  // Root paths (outside every workspace) that a workspace reads, with the test
  // file that reads it as data (if one does) and whether the reader is a test.
  const rootReads = [];
  // [reader, workspace, test file, target]: the test file reads `target` in the
  // workspace as data.
  const testReads = [];
  // References whose effect depends on the concrete target files: a change
  // reaches the reader only when it touches the target closure or a workspace
  // dependency the closure imports.
  const conditionalRefs = [];
  for (const [file, target, asPath] of references) {
    const from = ownerOf(file);
    const to = ownerOf(target);
    const isTest = TEST_FILE.test(file);
    const testFile = asPath && isTest ? file : null;
    if (to && testFile) testReads.push([from, to, file, target]);
    else if (to) {
      if (!scoped) {
        read(from, to);
        if (!isTest) readRuntime(from, to);
        continue;
      }
      const testOnlyRef = isTest || TEST_CONFIG.test(file);
      const closure = target === to ? null : lookupClosure(target);
      if (!closure) {
        if (testOnlyRef) {
          conditionalRefs.push({
            from,
            to,
            testOnly: true,
            testFile: isTest ? file : null,
            depDirect: false,
            checkDeps: new Set([to]),
            deployDeps: new Set(),
            checkDirect: false,
            deployDirect: false,
            checkTriggered: false,
            deployTriggered: false,
          });
        } else {
          read(from, to);
          readRuntime(from, to);
          const anyInTarget =
            from !== to &&
            changedFiles.some(changed => ownerOf(changed) === to && !changed.endsWith('.md'));
          if (anyInTarget) {
            conditionalRefs.push({
              from,
              testOnly: false,
              checkDeps: new Set(),
              deployDeps: new Set(),
              checkDirect: true,
              deployDirect: true,
              checkTriggered: false,
              deployTriggered: false,
            });
          }
        }
        continue;
      }
      const files = new Set(closure.files ?? []);
      const deps = new Set(closure.workspaces ?? []);
      // Test-only readers trigger on the exact dependency files their closure
      // resolved; workspaces whose files stay unresolved (bare package
      // specifiers, or a closure that recorded none) keep the workspace-wide
      // trigger. Runtime readers keep the workspace-wide trigger either way.
      const depFiles = new Set(closure.depFiles ?? []);
      const unknownDeps = new Set(
        testOnlyRef ? (closure.depWorkspaces ?? closure.workspaces ?? []) : deps
      );
      // A manifest or tsconfig change in a resolved dependency workspace can
      // re-resolve exports and path aliases for files the closure imports, so
      // it counts with the target workspace's own resolution change.
      const depDirs = new Set([...depFiles].map(file => ownerOf(file)).filter(Boolean));
      const resolutionChanged =
        deletedFiles.some(file => ownerOf(file) === to) ||
        [...depDirs].some(depDir => deletedFiles.some(file => ownerOf(file) === depDir)) ||
        changedFiles.some(
          file =>
            file === `${to}/package.json` ||
            (file.startsWith(`${to}/tsconfig`) && file.endsWith('.json')) ||
            [...depDirs].some(
              depDir =>
                file === `${depDir}/package.json` ||
                (file.startsWith(`${depDir}/tsconfig`) && file.endsWith('.json'))
            )
        );
      const direct =
        dependencyDirs.includes(to) ||
        resolutionChanged ||
        changedFiles.some(changed => reaches(target, changed) || files.has(changed));
      conditionalRefs.push({
        from,
        to,
        testOnly: testOnlyRef,
        testFile: isTest ? file : null,
        depDirect: testOnlyRef && changedFiles.some(changed => depFiles.has(changed)),
        checkDeps: testOnlyRef ? unknownDeps : deps,
        deployDeps: testOnlyRef ? new Set() : deps,
        checkDirect: direct,
        deployDirect: !testOnlyRef && direct,
        checkTriggered: false,
        deployTriggered: false,
      });
    } else if (from) rootReads.push([target, from, testFile, isTest]);
  }
  // One entry per reading test file and changed file: the test reads `changed`
  // through `target`, in `workspace`.
  const tested = [];

  // The workspaces that read a root path: a test that reads it as data runs the
  // reader's tests alone, and any other reader is a normal reader.
  const readRootPath = file => {
    const reading = rootReads.filter(
      ([target]) => file === target || file.startsWith(`${target}/`)
    );
    for (const [target, reader, testFile, isTest] of reading) {
      if (testFile) {
        tested.push({ reader, readerFile: testFile, target, workspace: null, changed: file });
      } else {
        changed.add(reader);
        if (!isTest) runtimeChanged.add(reader);
      }
    }
    return reading.length > 0;
  };

  const reasons = [];
  const fullChecks = new Set();
  const changed = new Set();
  const runtimeChanged = new Set();
  const extraTestReaders = new Map();
  // Workspaces whose own changed files are all test files. They join the
  // selection without their readers, unless something else adds them to
  // `changed`.
  const testOnlyChanged = new Set();
  for (const file of changedFiles) {
    const dir = ownerOf(file);
    if (dir) {
      if (!file.endsWith('.md')) {
        if (isTestPath(file)) testOnlyChanged.add(dir);
        else {
          changed.add(dir);
          runtimeChanged.add(dir);
        }
      }
      for (const [reader, workspace, testFile, target] of testReads) {
        if (file.startsWith(`${workspace}/`)) {
          tested.push({ reader, readerFile: testFile, target, workspace: dir, changed: file });
        }
      }
      for (const [pattern, reader] of EXTRA_INPUTS) {
        if (pattern.test(file) && readers.has(reader)) {
          changed.add(reader);
          runtimeChanged.add(reader);
        }
      }
      for (const [pattern, reader] of EXTRA_CHECK_INPUTS) {
        if (pattern.test(file) && readers.has(reader)) changed.add(reader);
      }
      for (const [pattern, reader, testFiles] of EXTRA_TEST_INPUTS) {
        if (pattern.test(file) && readers.has(reader)) {
          const files = extraTestReaders.get(reader) ?? new Set();
          for (const testFile of testFiles) files.add(testFile);
          extraTestReaders.set(reader, files);
        }
      }
      continue;
    }
    // A table entry wins over a broad rule: it attributes a root path to one
    // workspace even when a GLOBAL pattern also covers it.
    const owned = OWNED.find(([pattern]) => pattern.test(file));
    if (!owned && GLOBAL.some(pattern => pattern.test(file))) {
      reasons.push(`${file} changes how every workspace is checked`);
      continue;
    }
    const input = CHECK_INPUTS.find(([pattern]) => pattern.test(file));
    if (input) {
      fullChecks.add(input[1]);
      continue;
    }
    if (isDependencyInput(file)) {
      // The closure names workspaces alone, so a test that reads the file as
      // data still needs its own workspace's tests.
      readRootPath(file);
      if (dependencyDirs.includes('*') || dependencyDirs.includes('.')) {
        reasons.push(`${file} changes root or unscoped dependencies`);
        continue;
      }
      const consumers = dependencyDirs.filter(dependencyDir => readers.has(dependencyDir));
      // A patch that no workspace resolves cannot be attributed: widen rather
      // than check no workspace at all.
      if (consumers.length === 0 && isPatchFile(file)) {
        reasons.push(`${file} changes a dependency patch that no workspace resolves`);
        continue;
      }
      for (const consumer of consumers) {
        changed.add(consumer);
        runtimeChanged.add(consumer);
      }
      continue;
    }
    const rootRead = readRootPath(file);
    if (owned) {
      changed.add(owned[1]);
      runtimeChanged.add(owned[1]);
    }
    let extraChecked = false;
    for (const [pattern, reader] of EXTRA_CHECK_INPUTS) {
      if (pattern.test(file) && readers.has(reader)) {
        changed.add(reader);
        extraChecked = true;
      }
    }
    if (owned || rootRead || extraChecked || isNeutral(file)) continue;
    reasons.push(`${file} is outside every workspace`);
  }

  const full = reasons.length > 0;
  // A test-only change that cannot narrow keeps the fan-out of a source change:
  // a workspace whose own test script does not run these files has no matrix row
  // of its own, so a reader may be their only runner.
  for (const dir of testOnlyChanged) {
    if (!testScripted.has(dir)) changed.add(dir);
  }
  // A workspace that `changed` also names keeps the fan-out: the mixed,
  // EXTRA_INPUTS and dependency cases.
  const narrowed = full ? [] : [...testOnlyChanged].filter(dir => !changed.has(dir));
  const checkRefsByDep = new Map();
  const deployRefsByDep = new Map();
  for (const ref of conditionalRefs) {
    for (const dep of ref.checkDeps) {
      if (!checkRefsByDep.has(dep)) checkRefsByDep.set(dep, []);
      checkRefsByDep.get(dep).push(ref);
    }
    for (const dep of ref.deployDeps) {
      if (!deployRefsByDep.has(dep)) deployRefsByDep.set(dep, []);
      deployRefsByDep.get(dep).push(ref);
    }
  }
  const affected = new Set(full ? dirs : []);
  const deployAffected = new Set(full ? dirs : []);
  const queue = full ? [] : [...changed];
  const deployQueue = full ? [] : [...runtimeChanged];
  const narrowedRefSelected = new Set();
  // Test files whose test-only reference reached a changed file.
  const conditionalTestFiles = new Map();
  // Readers selected only by an unattributed test-only reference (a
  // test-runner config naming no single reading test): consumers that fan
  // out a reader's whole suite for attributed triggers can tell these apart
  // from purely attributed ones without losing the check selection above.
  const configTestDirs = new Set();
  const triggerCheck = ref => {
    if (full || ref.checkTriggered) return;
    ref.checkTriggered = true;
    // Same-workspace references attribute nothing: the reader's own change
    // already selects it, and naming every own test file would inflate the
    // selection document with files it runs anyway.
    if (ref.testFile && ref.from !== ref.to) {
      const files = conditionalTestFiles.get(ref.from) ?? new Set();
      files.add(ref.testFile);
      conditionalTestFiles.set(ref.from, files);
    }
    if (ref.testOnly && !ref.testFile) configTestDirs.add(ref.from);
    if (ref.testOnly && testScripted.has(ref.from)) narrowedRefSelected.add(ref.from);
    else queue.push(ref.from);
  };
  const triggerDeploy = ref => {
    if (full || ref.deployTriggered) return;
    ref.deployTriggered = true;
    deployQueue.push(ref.from);
    queue.push(ref.from);
  };
  for (const ref of conditionalRefs) {
    if (ref.checkDirect || ref.depDirect) triggerCheck(ref);
    if (ref.deployDirect) triggerDeploy(ref);
  }
  while (queue.length || deployQueue.length) {
    if (queue.length) {
      const dir = queue.pop();
      if (!affected.has(dir)) {
        affected.add(dir);
        queue.push(...(readers.get(dir) ?? []));
        for (const ref of checkRefsByDep.get(dir) ?? []) triggerCheck(ref);
      }
      continue;
    }
    const dir = deployQueue.pop();
    if (!deployAffected.has(dir)) {
      deployAffected.add(dir);
      deployQueue.push(...(runtimeReaders.get(dir) ?? []));
      for (const ref of deployRefsByDep.get(dir) ?? []) triggerDeploy(ref);
    }
  }
  // A narrowed workspace that the reader closure reached anyway already fans
  // out: it reads another changed workspace, so its readers see that change
  // through it. One the closure did not reach changed nothing but its own test
  // files: its built output is unchanged, so a build consumer may skip it.
  const ownTestOnly = narrowed.filter(dir => !affected.has(dir));
  for (const dir of narrowed) affected.add(dir);
  for (const dir of narrowedRefSelected) affected.add(dir);
  // Workspaces that only need their tests run, with the test files that read
  // changed data.
  const testOnly = new Map();
  for (const [reader, files] of extraTestReaders) {
    if (!readers.has(reader)) continue;
    testOnly.set(reader, new Set(files));
  }
  for (const [reader, files] of conditionalTestFiles) {
    // A deploy-affected reader runs its full matrix anyway; naming its test
    // files would only inflate the selection document.
    if (!readers.has(reader) || deployAffected.has(reader)) continue;
    const existing = testOnly.get(reader) ?? new Set();
    for (const file of files) existing.add(file);
    testOnly.set(reader, existing);
  }
  // Whether a changed file in the target workspace can change what a test
  // data read observes. A data-extension target covers only files the target
  // path reaches. Code, directory, and extensionless-module targets also
  // cover their collected closure (including its dependency workspaces), and
  // cover every change when no closure proves otherwise: an unscoped or
  // uncollectable target, a deleted file in the target's owning workspace, or
  // a manifest change in that workspace that can re-resolve the closure.
  // Shell/Python scripts and extensionless regular files always cover: the
  // module closure cannot see the siblings they may source or run.
  const testReadCovers = (target, workspace, file) => {
    if (reaches(target, file)) return true;
    const kind = statKind(target, root);
    const extensionless = !target.slice(target.lastIndexOf('/') + 1).includes('.');
    if (SCRIPT_TARGET_EXTENSION.test(target)) return true;
    if (kind === 'file' && extensionless) return true;
    const codeLike = CODE_TARGET_EXTENSION.test(target) || kind === 'dir' || extensionless;
    if (!codeLike) return false;
    const targetOwner = ownerOf(target) ?? workspace;
    if (
      deletedFiles.some(deleted => ownerOf(deleted) === targetOwner) ||
      changedFiles.some(
        changed =>
          changed === `${targetOwner}/package.json` ||
          (changed.startsWith(`${targetOwner}/tsconfig`) && changed.endsWith('.json'))
      )
    ) {
      return true;
    }
    const closure = lookupClosure(target);
    if (!closure) return true;
    if (closure.files.includes(file)) return true;
    const fileOwner = ownerOf(file);
    return fileOwner !== null && (closure.workspaces ?? []).includes(fileOwner);
  };
  for (const { reader, readerFile, target, workspace, changed: file } of tested) {
    if (!reader || affected.has(reader)) continue;
    // The reader's tests run only when the changed file can reach the data
    // (or the executed closure) the reference names. Root reads keep the
    // workspace-wide rule: no closure is collected for a root target.
    if (workspace && !testReadCovers(target, workspace, file)) continue;
    testOnly.set(reader, (testOnly.get(reader) ?? new Set()).add(readerFile));
  }
  return {
    full,
    reasons,
    // Checks that must cover every workspace, even when `full` is false.
    full_checks: full ? ['lint', 'typecheck'] : [...fullChecks].sort(),
    dirs: [...affected].sort(),
    // Runtime-only workspaces whose deployed output can change: excludes
    // test-file cross-workspace imports, test-only inputs, and test-only
    // workspace changes.
    deploy_dirs: [...deployAffected].sort(),
    packages: [...affected].map(dir => nameOf.get(dir)).sort(),
    // A reader already in `dirs` runs its full matrix row; `test_only_dirs`
    // names only the workspaces that need their tests alone, while
    // `test_only_files` still attributes the exact files they must run.
    test_only_dirs: [...testOnly.keys()].filter(dir => !affected.has(dir)).sort(),
    test_only_packages: [...testOnly.keys()].map(dir => nameOf.get(dir)).sort(),
    test_only_files: [...testOnly.values()].flatMap(files => [...files]).sort(),
    // Workspaces whose own change is test files alone and that no reader
    // closure reached: a consumer that builds the workspace, rather than
    // typechecking or linting it, can skip them.
    own_test_only_dirs: ownTestOnly.sort(),
    config_test_dirs: [...configTestDirs].sort(),
  };
}

// Workspaces whose typecheck runs beside apps/web.
const TYPECHECK_WEB_PACKAGES = ['web'];

// Workspaces that another check owns: the web and trpc groups, kilo-app CI and
// extension CI. The packages groups cover everything else.
export const PACKAGES_GROUP_EXCLUDED = [
  'web',
  '@kilocode/trpc',
  '@kilocode/storybook',
  'kilo-app',
  'kilo-extension',
];

// The four parallel typecheck groups that split the remaining workspaces. The
// partition is the sorted package names dealt round-robin, one rule shared by
// this detector, scripts/typecheck-all.sh and scripts/ci/check-cache-key.mjs.
export const PACKAGE_TYPECHECK_GROUPS = ['packages-1', 'packages-2', 'packages-3', 'packages-4'];

const scriptRoot = posix.dirname(posix.dirname(fileURLToPath(import.meta.url)));

// Every workspace package name from the repository manifests, without asking
// pnpm to resolve the workspace graph.
function workspacePackageNames() {
  return workspaceDirs(scriptRoot)
    .map(dir => JSON.parse(readFileSync(`${scriptRoot}/${dir}/package.json`, 'utf8')).name)
    .filter(Boolean);
}

export function packageTypecheckGroups(names) {
  const sorted = [...new Set(names)].filter(name => !PACKAGES_GROUP_EXCLUDED.includes(name)).sort();
  return Object.fromEntries(
    PACKAGE_TYPECHECK_GROUPS.map((group, slot) => [
      group,
      sorted.filter((_, index) => index % PACKAGE_TYPECHECK_GROUPS.length === slot),
    ])
  );
}

let cachedPackageGroups;
export function packageTypecheckGroupsForRepository() {
  if (!cachedPackageGroups) {
    cachedPackageGroups = packageTypecheckGroups(workspacePackageNames());
  }
  return cachedPackageGroups;
}

// The lint groups that partition every workspace. apps/extension and
// apps/mobile belong to trpc on a full lint; their own CI lints them on pull
// requests, so a partial selection starts no row for them. The remaining
// workspaces split into packages (non-services/*), services-1 (services/* <
// services/h), and services-2 (services/* >= services/h). apps/web is one
// workspace but splits across web-1 and web-2 top-level src subdir groups in
// scripts/lint-all.sh.
export const LINT_GROUPS = ['trpc', 'web-1', 'web-2', 'packages', 'services-1', 'services-2'];
export const WEB_LINT_GROUPS = ['web-1', 'web-2'];

const LINT_TRPC_ONLY_DIRS = ['apps/extension', 'apps/mobile'];

// The lint group a workspace belongs to on a full lint. The groups cover every
// workspace, splitting services/* roughly 50/50 by file count. apps/web splits
// into WEB_LINT_GROUPS by src subdir, so its canonical workspace group is web-1.
export function lintGroupForWorkspace(dir) {
  if (LINT_TRPC_ONLY_DIRS.includes(dir)) return 'trpc';
  if (dir === 'apps/web') return 'web-1';
  if (dir.startsWith('services/')) return dir < 'services/h' ? 'services-1' : 'services-2';
  return 'packages';
}

// The CI matrix groups that a selection pays for (the ci.yml `changes` job).
// The trpc rows repeat the extension's own typecheck and lint against the built
// tRPC declarations, and extension-ci.yml runs both for the same selection:
// `scripts/changed-workspaces.sh` reads this detector's `dirs`, so a pull
// request whose selection reaches the extension also runs its `verify` job. The
// rows therefore run only when the selection is a full check of that check.
// `scripts/typecheck-all.sh` then decides per event whether the typecheck row
// still needs the extension: a merge queue entry has no extension workflow to
// defer to, so the leg keeps the extension's gate there. A full lint also
// covers apps/mobile here, because kilo-app CI lints the app only when the app
// is affected.
export function selectGroups({ full_checks: fullChecks = [], dirs = [], packages = [] }) {
  const everyTypecheck = fullChecks.includes('typecheck');
  const everyLint = fullChecks.includes('lint');
  const typecheck_groups = [];
  if (everyTypecheck || TYPECHECK_WEB_PACKAGES.some(name => packages.includes(name))) {
    typecheck_groups.push('web');
  }
  if (everyTypecheck || packages.includes('@kilocode/storybook')) {
    typecheck_groups.push('storybook');
  }
  if (everyTypecheck) typecheck_groups.push('trpc');
  const packageGroups = packageTypecheckGroupsForRepository();
  const affectedPackages = packages.filter(name => !PACKAGES_GROUP_EXCLUDED.includes(name));
  if (everyTypecheck) {
    typecheck_groups.push(...PACKAGE_TYPECHECK_GROUPS);
  } else {
    for (const group of PACKAGE_TYPECHECK_GROUPS) {
      if (affectedPackages.some(name => packageGroups[group].includes(name))) {
        typecheck_groups.push(group);
      }
    }
    const known = new Set(PACKAGE_TYPECHECK_GROUPS.flatMap(group => packageGroups[group]));
    if (affectedPackages.some(name => !known.has(name))) {
      for (const group of PACKAGE_TYPECHECK_GROUPS) {
        if (!typecheck_groups.includes(group)) typecheck_groups.push(group);
      }
    }
  }
  const lint_groups = [];
  if (everyLint) lint_groups.push('trpc');
  if (everyLint || dirs.includes('apps/web')) lint_groups.push(...WEB_LINT_GROUPS);
  const lintableDirs = dirs.filter(dir => !LINT_TRPC_ONLY_DIRS.includes(dir) && dir !== 'apps/web');
  if (everyLint || lintableDirs.some(dir => lintGroupForWorkspace(dir) === 'packages'))
    lint_groups.push('packages');
  if (everyLint || lintableDirs.some(dir => lintGroupForWorkspace(dir) === 'services-1'))
    lint_groups.push('services-1');
  if (everyLint || lintableDirs.some(dir => lintGroupForWorkspace(dir) === 'services-2'))
    lint_groups.push('services-2');
  return { typecheck_groups, lint_groups };
}

function detect(base, worktree, omitReaderEdges = [], alsoOmitReaderEdges = []) {
  const items = workspaces();
  const valid =
    /^[0-9a-f]{40}$/.test(base) &&
    (() => {
      try {
        git('cat-file', '-e', `${base}^{commit}`);
        return true;
      } catch {
        return false;
      }
    })();
  const changedFiles = valid
    ? git('diff', '-z', '--no-renames', '--name-only', ...(worktree ? [base] : [base, 'HEAD']))
        .split('\0')
        .filter(Boolean)
    : ['<no base revision>'];
  const dependencyDirs = changedFiles.some(isDependencyInput)
    ? execFileSync('node', ['scripts/changed-dependencies.mjs', base], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
    : [];
  const dirs = items.map(item => item.dir);
  const deletedFiles = valid
    ? git(
        'diff',
        '-z',
        '--no-renames',
        '--diff-filter=D',
        '--name-only',
        ...(worktree ? [base] : [base, 'HEAD'])
      )
        .split('\0')
        .filter(Boolean)
    : [];
  // In commit mode, closures are read from disk; fail closed for any target
  // workspace with uncommitted working-tree edits so disk state cannot hide a
  // HEAD dependency.
  const dirtyWorkspaces = new Set();
  if (valid && !worktree) {
    let dirty = '';
    try {
      git('diff', '--quiet', 'HEAD');
    } catch (error) {
      if (error.status !== 1) throw error;
      dirty = git('diff', '-z', '--no-renames', '--name-only', 'HEAD');
    }
    const ownerOf = ownerLookup(dirs);
    for (const file of dirty.split('\0').filter(Boolean)) {
      const dir = ownerOf(file);
      if (dir) dirtyWorkspaces.add(dir);
    }
  }
  const hitsGlobal =
    !valid ||
    changedFiles.some(
      file =>
        !OWNED.some(([pattern]) => pattern.test(file)) && GLOBAL.some(pattern => pattern.test(file))
    );
  const references = hitsGlobal ? [] : relativeReferences(dirs);
  const targetClosures = hitsGlobal
    ? {}
    : collectTargetClosures(items, dirs, references, dirtyWorkspaces);
  let repoRoot = process.cwd();
  try {
    repoRoot = git('rev-parse', '--show-toplevel').trim() || process.cwd();
  } catch {
    repoRoot = process.cwd();
  }
  const selection = selectAffected({
    items,
    changedFiles,
    dependencyDirs,
    references,
    targetClosures,
    deletedFiles,
    root: repoRoot,
    omitReaderEdges,
  });
  const result = {
    base,
    // A base the checkout cannot read selects every workspace instead of
    // attributing the change, so a consumer that compares this document with
    // another workflow's selection must not read that widening as an answer.
    base_valid: valid,
    ...selection,
  };
  if (alsoOmitReaderEdges.length > 0) {
    result.without_reader_edge = {
      base,
      base_valid: valid,
      ...selectAffected({
        items,
        changedFiles,
        dependencyDirs,
        references,
        targetClosures,
        deletedFiles,
        root: repoRoot,
        omitReaderEdges: [...omitReaderEdges, ...alsoOmitReaderEdges],
      }),
    };
  }
  console.log(JSON.stringify(result));
}

export function fullSelection({ base = '', baseValid = true, items = workspaces() } = {}) {
  const dirs = items.map(item => item.dir).sort();
  const nameOf = new Map(items.map(item => [item.dir, item.name]));
  return {
    base,
    base_valid: baseValid,
    full: true,
    reasons: ['explicit-full'],
    full_checks: ['lint', 'typecheck'],
    dirs,
    deploy_dirs: dirs,
    packages: dirs.map(dir => nameOf.get(dir)).sort(),
    test_only_dirs: [],
    test_only_packages: [],
    test_only_files: [],
    own_test_only_dirs: [],
    config_test_dirs: [],
  };
}

// Print the CI matrix groups for the selection JSON on standard input.
function printGroups() {
  console.log(JSON.stringify(selectGroups(JSON.parse(readFileSync(0, 'utf8')))));
}

// Print the package names one packages typecheck group covers, one per line.
function printPackageGroup() {
  const group = process.argv[3];
  if (!PACKAGE_TYPECHECK_GROUPS.includes(group)) {
    console.error(`unknown typecheck group: ${group ?? ''}`);
    process.exit(1);
  }
  for (const name of packageTypecheckGroups(workspacePackageNames())[group]) console.log(name);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] !== '--groups' && args[0] !== '--package-group' && args.includes('--full')) {
    const base = args.filter(arg => arg !== '--full' && arg !== '--worktree')[0] ?? '';
    let baseValid = false;
    if (/^[0-9a-f]{40}$/.test(base)) {
      try {
        execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { stdio: 'ignore' });
        baseValid = true;
      } catch {
        baseValid = false;
      }
    }
    console.log(JSON.stringify(fullSelection({ base, baseValid })));
  } else if (args[0] === '--groups') printGroups();
  else if (args[0] === '--package-group') printPackageGroup();
  else {
    const omitReaderEdges = [];
    const alsoOmitReaderEdges = [];
    for (let index = 1; index < args.length; index++) {
      const flag = args[index];
      if (flag !== '--omit-reader-edge' && flag !== '--also-omit-reader-edge') continue;
      const spec = args[++index] ?? '';
      const separator = spec.indexOf(':');
      if (separator <= 0 || separator === spec.length - 1) {
        console.error(`${flag} needs <reader>:<workspace>, got: ${spec}`);
        process.exit(1);
      }
      const edge = [spec.slice(0, separator), spec.slice(separator + 1)];
      if (flag === '--omit-reader-edge') omitReaderEdges.push(edge);
      else alsoOmitReaderEdges.push(edge);
    }
    detect(args[0] ?? '', args.includes('--worktree'), omitReaderEdges, alsoOmitReaderEdges);
  }
}
