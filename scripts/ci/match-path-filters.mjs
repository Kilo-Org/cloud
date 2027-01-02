#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';

import { isDependencyInput, isNeutral } from '../affected-workspaces.mjs';

import {
  CAN_POSTGRES_TEST_RE,
  CAN_TARGETED_TEST_PATTERNS,
  CAN_UNIT_TEST_RE,
  CAN_WORKERS_TEST_RE,
  CAN_WRAPPER_TEST_RE,
} from './cloud-agent-plan.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;

const FULL_WEB_TEST_PATTERNS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'patches/**',
  'apps/web/package.json',
  'apps/web/jest.config.ts',
  'apps/web/tsconfig*.json',
  'apps/web/.env*',
  'apps/web/src/tests/setup/**',
  // Runtime-invisible DB migrations, partition provisioners, email templates, and
  // ultra-high-fanout core hubs (>1,000 related suites) must run all 96 shards.
  'apps/web/src/lib/kfactory/migrations/**',
  'apps/web/src/lib/usage-partitions.ts',
  'apps/web/src/lib/integrations/db/webhook-event-partitions.ts',
  'packages/web-shared/package.json',
  'packages/web-shared/src/emails/**',
  'packages/web-shared/src/lib/drizzle.ts',
  'packages/web-shared/src/lib/config.server.ts',
  'packages/web-shared/src/lib/redis.ts',
  'packages/db/**',
  'packages/encryption/**',
  'packages/worker-utils/**',
  'packages/app-shared/**',
  'packages/trpc/**',
  '.github/workflows/ci.yml',
];

const RELATED_WEB_ROOTS = [
  /^apps\/web\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
  /^packages\/web-shared\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
  /^apps\/ai-gateway\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
];

// Whether changing this file alone would select the web-test job through the
// same path filter evaluation the workflow uses for that gate (kilocode_backend).
// A neutral file that alone starts web tests must not be ignored beside a web
// source file, or the batch would narrow to related mode and skip its readers.
const selectsWebTestsAlone = (file, filters) =>
  (filters.kilocode_backend ?? []).some(pattern => matchesFilterPattern(file, pattern));

// Roots whose tests import through shared hubs (the root tRPC router imports
// every router), so one changed file can pull in the whole router-test set.
// Used only by the conservative fallback when the static reverse-import graph
// cannot be built from the checkout (sparse policy checkout, missing roots, or
// a tsconfig path mapping the graph cannot follow).
const HIGH_FANOUT_RELATED_WEB_PATTERNS = [
  'apps/web/src/lib/**',
  'apps/web/src/routers/**',
  'packages/web-shared/src/**',
];
// Stays <= WEB_SOURCE_GUARD_TESTS.length (21) so every related shard runs at
// least one test file even if --findRelatedTests adds zero extra files.
export const MAX_RELATED_WEB_SHARDS = 20;
// Native web-test shards run Jest with 6 workers in the 8-vCPU container. Shard
// wall fits 11 + 1.06 * (summed file seconds) / 6 workers, with the longest
// shard about 1.5x the balanced mean. Estimator inputs, in summed related-file
// seconds: the guard tests below, a saturated high-fanout set (about 220 files)
// plus a smaller increment per extra high-fanout file, and a per-file increment
// for every other changed web file. One job must stay at or under a 30 s test
// step; above that, add shards until the longest predicted shard fits, then
// double that count so the measured related job stays well under the 50 s CI
// budget instead of landing near 30 s.
const RELATED_WEB_WORKERS = 6;
const RELATED_WEB_TARGET_SECONDS = 30;
const RELATED_WEB_FIXED_SECONDS = 11;
const RELATED_WEB_GUARD_SECONDS = 133;
const RELATED_WEB_HIGH_FANOUT_SECONDS = 1300;
const RELATED_WEB_EXTRA_HIGH_FANOUT_SECONDS = 150;
const RELATED_WEB_PER_SOURCE_SECONDS = 25;
const RELATED_WEB_IMBALANCE = 1.5;
// A single `.tsx` component leaf is a proven low-risk selection (excluding
// `.ts` hooks, helpers, and shared state under `components/`): it runs the 21
// guards across two shards instead of collapsing them onto one runner.
const RELATED_WEB_LOW_RISK_LEAF_RE = /^apps\/web\/src\/components\/.*\.tsx$/;
const RELATED_WEB_SMALL_TEST_BATCH_MAX = 3;
// Test-only batches fan out once they are large or span heavy DB or
// integration suites. Path categories mirror web-test-timing-shards.cjs, except
// lib/kfactory/**, lib/providers/**, and lib/trpc/** test paths are treated as
// heavy conservatively here; that sequencer weights them as heavy only when DB
// or own-Postgres use is detected.
const RELATED_WEB_HEAVY_TEST_RE =
  /(?:\.integration(?:\.test)?\.[cm]?[jt]sx?$|(?:^|\/)(?:app\/api|routers)\/|(?:^|\/)lib\/(?:deletion-queue|integrations|kilo-pass(?:-org)?|providers|trpc|stripe|auto-routing-analytics|kfactory)\/)/;
// Heavy integration/router/stripe/kfactory suites cost several fast unit files;
// weight them in the graph-derived effective count so a source change reaching
// only heavy tests does not collapse to two shards. Source-guard tests keep
// weight 1 because they are deliberately fast guard rail tests.
const RELATED_WEB_HEAVY_TEST_WEIGHT = 3;

// Test files have no importers, so --findRelatedTests returns the file itself
// and they never saturate a high-fanout root. Extension set matches
// `RELATED_WEB_HEAVY_TEST_RE` so `.test.{ts,tsx,mts,cts,js,jsx,mjs,cjs}` stay
// classified consistently as test files.
const RELATED_WEB_TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;

// Strip real comments while skipping string, template, and regex literals so a
// `/*` or `//` inside a literal cannot hide a later import. JSX text apostrophes
// end their string scan at the newline; template `${...}` expressions are
// cleaned recursively; all non-comment text is preserved for extraction.
const stripRelatedWebComments = text => {
  const identifierChar = code =>
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36;
  const regexPrefixKeywords = new Set([
    'return',
    'case',
    'throw',
    'yield',
    'await',
    'typeof',
    'void',
    'delete',
    'in',
    'of',
    'else',
    'do',
  ]);
  const regexPrefixTokens = new Set([
    'start',
    '=',
    '(',
    '[',
    ',',
    ':',
    ';',
    '!',
    '&',
    '|',
    '?',
    '{',
    '}',
    '~',
    '^',
    '+',
    '-',
    '*',
    '%',
    '<',
    '>',
  ]);
  const canStartRegex = token => regexPrefixTokens.has(token) || regexPrefixKeywords.has(token);
  const clean = (start, stopAtBrace) => {
    let output = '';
    let segmentStart = start;
    let index = start;
    let braceDepth = 0;
    let lastToken = 'start';
    while (index < text.length) {
      const char = text[index];
      if (stopAtBrace && char === '}' && braceDepth === 0) {
        output += text.slice(segmentStart, index);
        return { text: output, next: index + 1 };
      }
      if (char === "'" || char === '"') {
        const quote = char;
        index += 1;
        while (index < text.length) {
          const inner = text[index];
          if (inner === '\\') {
            index += 2;
            continue;
          }
          // Valid '...' / "..." strings cannot span an unescaped newline; a
          // JSX text apostrophe stops here instead of swallowing later lines.
          if (inner === '\n') break;
          if (inner === quote) {
            index += 1;
            break;
          }
          index += 1;
        }
        lastToken = 'value';
        continue;
      }
      if (char === '`') {
        index += 1;
        while (index < text.length) {
          const inner = text[index];
          if (inner === '\\') {
            index += 2;
            continue;
          }
          if (inner === '`') {
            index += 1;
            break;
          }
          if (inner === '$' && text[index + 1] === '{') {
            const nested = clean(index + 2, true);
            output += `${text.slice(segmentStart, index + 2)}${nested.text}}`;
            index = nested.next;
            segmentStart = index;
            continue;
          }
          index += 1;
        }
        lastToken = 'value';
        continue;
      }
      if (char === '/') {
        const next = text[index + 1];
        if (next === '/') {
          output += `${text.slice(segmentStart, index)} `;
          index += 2;
          while (index < text.length && text[index] !== '\n') index += 1;
          segmentStart = index;
          continue;
        }
        if (next === '*') {
          output += `${text.slice(segmentStart, index)} `;
          index += 2;
          while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
            index += 1;
          }
          index = Math.min(index + 2, text.length);
          segmentStart = index;
          continue;
        }
        if (canStartRegex(lastToken)) {
          let cursor = index + 1;
          let inClass = false;
          let closed = false;
          while (cursor < text.length && text[cursor] !== '\n') {
            const inner = text[cursor];
            if (inner === '\\') {
              if (text[cursor + 1] === '\n') break;
              cursor += 2;
              continue;
            }
            if (inner === '[') inClass = true;
            else if (inner === ']') inClass = false;
            else if (inner === '/' && !inClass) {
              cursor += 1;
              closed = true;
              break;
            }
            cursor += 1;
          }
          if (closed) {
            index = cursor;
            lastToken = 'value';
            continue;
          }
        }
        index += 1;
        lastToken = '/';
        continue;
      }
      if (identifierChar(text.charCodeAt(index))) {
        let cursor = index;
        while (cursor < text.length && identifierChar(text.charCodeAt(cursor))) cursor += 1;
        const word = text.slice(index, cursor);
        lastToken = regexPrefixKeywords.has(word) ? word : 'value';
        index = cursor;
        continue;
      }
      if (
        char === ' ' ||
        char === '\n' ||
        char === '\r' ||
        char === '\t' ||
        char === '\f' ||
        char === '\v'
      ) {
        index += 1;
        continue;
      }
      if (stopAtBrace) {
        if (char === '{') braceDepth += 1;
        else if (char === '}') braceDepth -= 1;
      }
      lastToken = char;
      index += 1;
    }
    output += text.slice(segmentStart, index);
    return { text: output, next: index };
  };
  return clean(0, false).text;
};
// Literal specifiers matching jest-haste-map's default dependency extractor.
const RELATED_WEB_DEPENDENCY_RE = new RegExp(
  [
    '\\b(?:import|export)\\s+(?!type(?:of)?\\s+)(?:[^\'"]+\\s+from\\s+)?([\'"\\x60])([^\'"\\x60]*?)\\1',
    '(?<!\\.\\s*)\\b(?:require|import)\\s*\\(\\s*([\'"\\x60])([^\'"\\x60]*?)\\3\\s*(?:,\\s*)?\\)',
    '(?<!\\.\\s*)\\bjest\\s*\\.\\s*(?:requireActual|requireMock|createMockFromModule)\\s*\\(\\s*([\'"\\x60])([^\'"\\x60]*?)\\5\\s*(?:,\\s*)?\\)',
  ].join('|'),
  'g'
);
const RELATED_WEB_GRAPH_ROOTS = ['apps/web/src', 'packages/web-shared/src', 'apps/ai-gateway/src'];
const RELATED_WEB_CODE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const RELATED_WEB_CODE_EXTENSION_SET = new Set(RELATED_WEB_CODE_EXTENSIONS);
const RELATED_WEB_JS_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs']);
const RELATED_WEB_ASSET_EXTENSION_RE =
  /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|txt|md|snap|wasm|html|sse|json|jsonc|sql)$/;
// The apps/web Jest mapper redirects a few literals away from the source tree.
// Keep these in sync with apps/web/jest.config.ts moduleNameMapper.
const RELATED_WEB_JEST_EXACT_MAPPINGS = new Map([
  ['posthog-js/react', ['apps/web/src/lib/posthog-react.tsx']],
  [
    '@/lib/integrations/platforms/github/adapter',
    ['apps/web/src/tests/setup/__mocks__/lib/integrations/platforms/github/adapter'],
  ],
  ['server-only', ['apps/web/src/tests/setup/__mocks__/server-only']],
  ['node:test', ['apps/web/src/tests/setup/__mocks__/node-test']],
]);
// Jest config explicitly adds these node:test files to testMatch.
const RELATED_WEB_NODE_TEST_FILES = new Set([
  'apps/web/src/components/cloud-agent-next/worktree-review-persistence.test.mts',
  'apps/web/src/components/cloud-agent-next/worktree-review-state.test.mts',
  'apps/web/src/components/cloud-agent-next/worktree-review.test.mts',
]);
const RELATED_WEB_WORKSPACE_TSCONFIGS = [
  ['apps/web', 'apps/web/tsconfig.json'],
  ['packages/web-shared', 'packages/web-shared/tsconfig.json'],
  ['apps/ai-gateway', 'apps/ai-gateway/tsconfig.json'],
];
const RELATED_WEB_REQUIRED_TSCONFIG_PATHS = new Map([
  [
    'apps/web',
    new Map([
      ['@/*', 'apps/web/src'],
      ['@kilocode/web-shared/*', 'packages/web-shared/src'],
    ]),
  ],
  ['packages/web-shared', new Map([['@kilocode/web-shared/*', 'packages/web-shared/src']])],
  [
    'apps/ai-gateway',
    new Map([
      ['@/*', 'apps/ai-gateway/src'],
      ['@kilocode/web-shared/*', 'packages/web-shared/src'],
    ]),
  ],
]);
// Reachable related-test count (including the source-guard tests) to shard count.
// Shards only parallelize the same `--findRelatedTests` selection; a small
// reachable set runs on fewer runners, and anything larger or unquantified
// keeps the 20-shard ceiling.
const relatedWebShardsForTestCount = testCount => {
  if (testCount <= 30) return 2;
  if (testCount <= 60) return 4;
  if (testCount <= 120) return 8;
  if (testCount <= 200) return 14;
  return MAX_RELATED_WEB_SHARDS;
};

const relatedWebWorkspaceOf = file => {
  if (file.startsWith('apps/web/')) return 'apps/web';
  if (file.startsWith('packages/web-shared/')) return 'packages/web-shared';
  if (file.startsWith('apps/ai-gateway/')) return 'apps/ai-gateway';
  return null;
};

const relatedWebIsInsideGraphRoots = file =>
  RELATED_WEB_GRAPH_ROOTS.some(root => file === root || file.startsWith(`${root}/`));

const parseJsonc = text => {
  let output = '';
  for (let index = 0; index < text.length;) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length) {
        if (text[end] === '\\') end += 2;
        else if (text[end] === '"') {
          end += 1;
          break;
        } else end += 1;
      }
      if (end > text.length) return null;
      output += text.slice(index, end);
      index = end;
    } else if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
    } else if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end === -1) return null;
      index = end + 2;
    } else {
      output += char;
      index += 1;
    }
  }
  try {
    return JSON.parse(output);
  } catch {
    try {
      return JSON.parse(output.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
};

const relatedWebPathRules = (workspace, tsconfigText) => {
  const parsed = parseJsonc(tsconfigText);
  const paths = parsed?.compilerOptions?.paths;
  if (typeof paths !== 'object' || paths === null || Array.isArray(paths)) return null;
  const rules = [];
  for (const [key, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets) || targets.length === 0) return null;
    if (targets.some(target => typeof target !== 'string')) return null;
    const keyStars = (key.match(/\*/g) ?? []).length;
    if (keyStars > 1) return null;
    if (keyStars === 1) {
      if (!key.endsWith('/*')) return null;
      const bases = [];
      for (const target of targets) {
        if ((target.match(/\*/g) ?? []).length !== 1 || !target.endsWith('/*')) return null;
        bases.push(posix.normalize(posix.join(workspace, target.slice(0, -2))));
      }
      rules.push({ prefix: key.slice(0, -1), bases });
    } else {
      const bases = targets.map(target => {
        if ((target.match(/\*/g) ?? []).length > 0) return null;
        return posix.normalize(posix.join(workspace, target));
      });
      if (bases.some(base => base === null)) return null;
      rules.push({ exact: key, bases });
    }
  }
  const required = RELATED_WEB_REQUIRED_TSCONFIG_PATHS.get(workspace) ?? new Map();
  for (const [key, expectedBase] of required) {
    const targets = paths[key];
    if (!Array.isArray(targets) || targets.length === 0) return null;
    const matchesExpected = targets.some(
      target =>
        typeof target === 'string' &&
        target.endsWith('/*') &&
        posix.normalize(posix.join(workspace, target.slice(0, -2))) === expectedBase
    );
    if (!matchesExpected) return null;
  }
  // Longest alias prefix wins, matching TypeScript's path pattern selection.
  rules.sort(
    (left, right) =>
      (right.exact?.length ?? right.prefix.length) - (left.exact?.length ?? left.prefix.length)
  );
  return rules;
};

const resolveRelatedWebFile = (codeFiles, base) => {
  if (codeFiles.has(base)) return base;
  const extension = posix.extname(base);
  const bases = [];
  if (RELATED_WEB_JS_EXTENSIONS.has(extension)) {
    const stripped = base.slice(0, -extension.length);
    bases.push(stripped);
    for (const candidateExtension of RELATED_WEB_CODE_EXTENSIONS) {
      const candidate = `${stripped}${candidateExtension}`;
      if (codeFiles.has(candidate)) return candidate;
    }
    for (const candidateExtension of RELATED_WEB_CODE_EXTENSIONS) {
      const candidate = `${stripped}/index${candidateExtension}`;
      if (codeFiles.has(candidate)) return candidate;
    }
  } else if (RELATED_WEB_CODE_EXTENSION_SET.has(extension)) {
    return null;
  } else {
    bases.push(base);
  }
  for (const candidateBase of bases) {
    for (const candidateExtension of RELATED_WEB_CODE_EXTENSIONS) {
      const candidate = `${candidateBase}${candidateExtension}`;
      if (codeFiles.has(candidate)) return candidate;
    }
    for (const candidateExtension of RELATED_WEB_CODE_EXTENSIONS) {
      const candidate = `${candidateBase}/index${candidateExtension}`;
      if (codeFiles.has(candidate)) return candidate;
    }
  }
  return null;
};

const relatedWebSpecBases = (rules, spec) => {
  for (const rule of rules) {
    if (rule.exact !== undefined) {
      if (rule.exact === spec) return rule.bases;
      continue;
    }
    if (spec.startsWith(rule.prefix)) {
      const remainder = spec.slice(rule.prefix.length);
      return rule.bases.map(base => posix.normalize(posix.join(base, remainder)));
    }
  }
  return null;
};

// Resolve every dependency of every code source under the web Jest roots and
// invert it into importer edges. Returns null on any shape the graph cannot
// model with certainty so the caller falls back to the high-fanout heuristic.
function relatedWebReverseGraph(repoDir) {
  const allFiles = new Set();
  const codeFiles = new Set();
  const walk = directory => {
    let entries;
    try {
      entries = readdirSync(posix.join(repoDir, directory), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!walk(file)) return false;
      } else if (entry.isFile()) {
        allFiles.add(file);
        if (RELATED_WEB_CODE_EXTENSION_SET.has(posix.extname(file))) codeFiles.add(file);
      }
    }
    return true;
  };
  for (const root of RELATED_WEB_GRAPH_ROOTS) {
    if (!walk(root)) return null;
  }
  const rulesByWorkspace = new Map();
  for (const [workspace, tsconfig] of RELATED_WEB_WORKSPACE_TSCONFIGS) {
    let text;
    try {
      text = readFileSync(posix.join(repoDir, tsconfig), 'utf8');
    } catch {
      return null;
    }
    const rules = relatedWebPathRules(workspace, text);
    if (rules === null) return null;
    rulesByWorkspace.set(workspace, rules);
  }
  const dependencies = new Map();
  for (const file of codeFiles) {
    let source;
    try {
      source = readFileSync(posix.join(repoDir, file), 'utf8');
    } catch {
      return null;
    }
    const specs = new Set();
    for (const match of stripRelatedWebComments(source).matchAll(RELATED_WEB_DEPENDENCY_RE)) {
      const spec = match[2] ?? match[4] ?? match[6];
      if (spec !== undefined && spec !== '') specs.add(spec);
    }
    dependencies.set(file, specs);
  }
  const reverse = new Map();
  for (const [file, specs] of dependencies) {
    const workspace = relatedWebWorkspaceOf(file);
    for (const spec of specs) {
      let bases = null;
      if (spec.startsWith('.')) {
        bases = [posix.normalize(posix.join(posix.dirname(file), spec))];
      } else if (workspace === 'apps/web' && RELATED_WEB_JEST_EXACT_MAPPINGS.has(spec)) {
        bases = RELATED_WEB_JEST_EXACT_MAPPINGS.get(spec);
      } else {
        bases = relatedWebSpecBases(rulesByWorkspace.get(workspace) ?? [], spec);
      }
      if (bases === null || bases.length === 0) continue;
      let resolved = null;
      let anyInsideRoots = false;
      for (const base of bases) {
        if (!relatedWebIsInsideGraphRoots(base)) continue;
        anyInsideRoots = true;
        resolved = resolveRelatedWebFile(codeFiles, base);
        if (resolved !== null) break;
      }
      if (resolved === null) {
        if (!spec.startsWith('.') && anyInsideRoots) {
          const asset = bases.every(
            base =>
              !relatedWebIsInsideGraphRoots(base) ||
              allFiles.has(base) ||
              RELATED_WEB_ASSET_EXTENSION_RE.test(base)
          );
          if (!asset) return null;
        }
        continue;
      }
      const importers = reverse.get(resolved);
      if (importers === undefined) reverse.set(resolved, [file]);
      else importers.push(file);
    }
  }
  return { reverse, codeFiles };
}

const isRelatedWebJestTest = file => {
  if (file.startsWith('apps/web/src/')) {
    return WEB_JEST_TEST_RE.test(file) || RELATED_WEB_NODE_TEST_FILES.has(file);
  }
  return /^(?:packages\/web-shared|apps\/ai-gateway)\/src\/.+\.test\.tsx?$/.test(file);
};

const relatedWebReachableEffectiveTestCount = (repoDir, webSourceFiles) => {
  try {
    const graph = relatedWebReverseGraph(repoDir);
    if (graph === null) return null;
    const { reverse, codeFiles } = graph;
    for (const file of webSourceFiles) {
      if (!relatedWebIsInsideGraphRoots(file)) return null;
      // A deleted file (or one missing from the scanned checkout) has no
      // static reverse edges; fail closed instead of undercounting its readers.
      if (!codeFiles.has(file)) return null;
    }
    const visited = new Set(webSourceFiles);
    const tests = new Set();
    const queue = [...webSourceFiles];
    for (const file of webSourceFiles) {
      if (isRelatedWebJestTest(file)) tests.add(file);
    }
    while (queue.length > 0) {
      const current = queue.pop();
      for (const importer of reverse.get(current) ?? []) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        if (isRelatedWebJestTest(importer)) tests.add(importer);
        queue.push(importer);
      }
    }
    const guards = new Set(WEB_SOURCE_GUARD_TESTS);
    let effectiveCount = guards.size;
    for (const test of tests) {
      if (guards.has(test)) continue;
      effectiveCount += RELATED_WEB_HEAVY_TEST_RE.test(test) ? RELATED_WEB_HEAVY_TEST_WEIGHT : 1;
    }
    return effectiveCount;
  } catch {
    return null;
  }
};

const relatedWebCalculatedShards = summedSeconds => {
  const singleJobSeconds = RELATED_WEB_FIXED_SECONDS + (1.06 * summedSeconds) / RELATED_WEB_WORKERS;
  const baseShards =
    singleJobSeconds <= RELATED_WEB_TARGET_SECONDS
      ? 1
      : Math.min(
          MAX_RELATED_WEB_SHARDS,
          Math.max(
            2,
            Math.ceil(
              (RELATED_WEB_IMBALANCE * (singleJobSeconds - RELATED_WEB_FIXED_SECONDS)) /
                (RELATED_WEB_TARGET_SECONDS - RELATED_WEB_FIXED_SECONDS)
            )
          )
        );
  return Math.min(MAX_RELATED_WEB_SHARDS, baseShards * 2);
};

const relatedWebHeuristicShardCount = webSourceFiles => {
  const testFiles = webSourceFiles.filter(file => RELATED_WEB_TEST_FILE_RE.test(file));
  const sourceFiles = webSourceFiles.filter(file => !RELATED_WEB_TEST_FILE_RE.test(file));
  const highFanout = sourceFiles.filter(file =>
    HIGH_FANOUT_RELATED_WEB_PATTERNS.some(pattern => matchesFilterPattern(file, pattern))
  ).length;
  if (sourceFiles.length === 0) {
    const heavyTests = testFiles.filter(file => RELATED_WEB_HEAVY_TEST_RE.test(file)).length;
    if (
      testFiles.length >= 1 &&
      testFiles.length <= RELATED_WEB_SMALL_TEST_BATCH_MAX &&
      heavyTests === 0
    ) {
      return 2;
    }
  } else if (
    sourceFiles.length === 1 &&
    testFiles.length === 0 &&
    highFanout === 0 &&
    RELATED_WEB_LOW_RISK_LEAF_RE.test(sourceFiles[0])
  ) {
    return 2;
  }
  const summedSeconds =
    RELATED_WEB_GUARD_SECONDS +
    (highFanout > 0
      ? RELATED_WEB_HIGH_FANOUT_SECONDS + (highFanout - 1) * RELATED_WEB_EXTRA_HIGH_FANOUT_SECONDS
      : 0) +
    (webSourceFiles.length - highFanout) * RELATED_WEB_PER_SOURCE_SECONDS;
  return Math.max(1, Math.min(MAX_RELATED_WEB_SHARDS, relatedWebCalculatedShards(summedSeconds)));
};

const relatedWebShardCount = (webSourceFiles, reachableTestCount) => {
  const heuristicShards = relatedWebHeuristicShardCount(webSourceFiles);
  if (reachableTestCount === null) return heuristicShards;
  // Pure test-only batches keep the tuned heavy-integration heuristics;
  // source selections size shards from the exact reachable related-test count.
  const hasSourceChange = webSourceFiles.some(file => !RELATED_WEB_TEST_FILE_RE.test(file));
  if (!hasSourceChange) return heuristicShards;
  return relatedWebShardsForTestCount(reachableTestCount);
};

const shardList = count => Array.from({ length: count }, (_, index) => index + 1);

// Source-scanning guardrail tests read repository files via readdirSync/readFileSync
// rather than static imports, so Jest --findRelatedTests cannot discover them from a
// changed source file. Appending them explicitly guarantees they run in related-sharded mode.
export const WEB_SOURCE_GUARD_TESTS = [
  'apps/ai-gateway/src/app/api/openapi.json/route.test.ts',
  'apps/ai-gateway/src/app/api/v1/openapi.json/route.test.ts',
  'apps/web/src/runtime-secrets.test.ts',
  'apps/web/src/app/(app-shell)/app-shell/shell-boundary.test.ts',
  'apps/web/src/app/(app-shell)/app-shell/shell-procedures.test.ts',
  'apps/web/src/app/api/organizations/[id]/route.test.ts',
  'apps/web/src/lib/cloud-agent-next/websocket-manager.test.ts',
  'apps/web/src/lib/cron-auth.test.ts',
  'apps/web/src/lib/email-literal-guardrail.test.ts',
  'apps/web/src/lib/kfactory/route-layout.test.ts',
  'apps/web/src/lib/spend-writer-audit.test.ts',
  'apps/web/src/lib/auth/kilo-token-signing-boundary.test.ts',
  'apps/web/src/middleware/withAuthenticatedAdminApiRoutes.test.ts',
  'apps/web/src/routers/auto-routing-analytics-savings.test.ts',
  'apps/web/src/routers/privileged-inventory.test.ts',
  'apps/web/src/routers/privileged-inventory-source-guards.test.ts',
  'apps/web/src/routers/privileged-inventory-audit-sites.test.ts',
  'apps/web/src/routers/admin/support-access-router.test.ts',
  'apps/web/src/routers/trpc-parity-manifest.test.ts',
  'packages/web-shared/src/lib/ai-gateway/providers/provider-api-key-header.test.ts',
  'packages/web-shared/src/lib/auth/openai/config.test.ts',
];
// Fallback changed-web-file ceiling when the static reverse-import graph is
// unavailable (sparse checkout, deleted file, unmodelled tsconfig).
const MAX_RELATED_FILES = 30;
// Bounded related mode when the graph has exact reachable-test counts: the
// changed-file ceiling keeps argv and task payloads bounded, and the weighted
// reachable-test ceiling keeps every related batch cheaper than 96 full shards.
const MAX_GRAPH_RELATED_FILES = 120;
const MAX_RELATED_WEIGHTED_TESTS = 240;
// Upper bound on files emitted to --findRelatedTests: changed web files plus
// the appended source-guard tests.
export const MAX_RELATED_WEB_FILES = MAX_GRAPH_RELATED_FILES + WEB_SOURCE_GUARD_TESTS.length;
export const FULL_WEB_SHARDS = Array.from({ length: 96 }, (_, index) => index + 1);

// Workspaces proven disjoint from Jest `web-test` (apps/web/src, packages/web-shared/src,
// apps/ai-gateway/src). Enforced against the live workspace + relativeReferences graph
// by scripts/ci/match-path-filters.test.mjs so any new cross-workspace import fails CI.
// services/ai-attribution/src/** and services/git-token-service/src/** are excluded because
// web Jest suites mock/import them (resource-delegation.test.ts, git-token-service-wire.test.ts).
export const WEB_DISJOINT_PREFIXES = [
  'apps/mobile/',
  'apps/extension/',
  'apps/storybook/',
  'apps/ai-gateway-secure-proxy/',
  'services/audit-relay/',
  'services/auto-routing/',
  'services/auto-routing-benchmark/',
  'services/code-review-infra/',
  'services/container-usage-meter/',
  'services/event-service/',
  'services/github-app-relay/',
  'services/github-egress/',
  'services/gmail-push/',
  'services/internal-read-proxy/',
  'services/kilo-chat/',
  // Exclude services/kilo-mcp/catalog.json, which 4 web Jest suites read at runtime.
  'services/kilo-mcp/src/',
  'services/kiloclaw/src/',
  'services/kiloclaw/plugins/',
  'services/kiloclaw-inbound-email/',
  'services/latency-ingest/',
  'services/model-eval-ingest/',
  'services/models-health-check/',
  'services/notifications/',
  'services/o11y/',
  'services/pages/',
  'services/pages-output/',
  'services/pages-prod/',
  'services/sandbox-egress/',
  'services/scim-sync/',
  'services/security-auto-analysis/',
  'services/security-sync/',
  'services/session-ingest/',
  'services/session-sync/',
  // Exclude services/sts/sql/restrict-usage-view.sql, which apps/web/src/lib/usage-partitions.test.ts reads.
  'services/sts/src/',
  'services/user-data-export/',
  'services/uts/',
  'services/web-health-check/',
  'services/webhook-agent-ingest/',
];

// Workspaces proven disjoint from services/cloud-agent-next tests (excludes apps/web,
// services/uts-feed, services/git-token-service, and all packages/*). Enforced by
// match-path-filters.test.mjs.
export const CAN_DISJOINT_PREFIXES = [
  'apps/mobile/',
  'apps/extension/',
  'apps/storybook/',
  'apps/ai-gateway/',
  'apps/ai-gateway-secure-proxy/',
  'services/ai-attribution/',
  'services/audit-relay/',
  'services/auto-routing/',
  'services/auto-routing-benchmark/',
  'services/code-review-infra/',
  'services/container-usage-meter/',
  'services/event-service/',
  'services/github-app-relay/',
  'services/github-egress/',
  'services/gmail-push/',
  'services/internal-read-proxy/',
  'services/kilo-chat/',
  'services/kilo-mcp/',
  'services/kiloclaw/',
  'services/kiloclaw-billing/',
  'services/kiloclaw-inbound-email/',
  'services/latency-ingest/',
  'services/model-eval-ingest/',
  'services/models-health-check/',
  'services/o11y/',
  'services/pages/',
  'services/pages-output/',
  'services/pages-prod/',
  'services/scim-sync/',
  'services/security-auto-analysis/',
  'services/security-sync/',
  'services/session-sync/',
  'services/sts/',
  'services/usage-ingest/',
  'services/user-data-export/',
  'services/uts/',
  'services/web-health-check/',
  'services/webhook-agent-ingest/',
];

const NESTED_MANIFEST_RE =
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|wrangler(?:\.[^/]+)?\.jsonc?)$/;

const isDisjointFor = (file, prefixes) =>
  !isDependencyInput(file) &&
  !NESTED_MANIFEST_RE.test(file) &&
  prefixes.some(prefix => file.startsWith(prefix));

// dorny/paths-filter matched with picomatch `{ dot: true }`; path.matchesGlob
// has no dot option, so rewrite leading dots on both sides before matching.
const undot = value => value.replace(/(^|\/)\./g, '$1\uE000');

export function matchesFilterPattern(file, pattern) {
  const target = undot(file);
  const glob = undot(pattern);
  if (posix.matchesGlob(target, glob)) return true;
  // Leading `**/` also matches root-level files (e.g. `**/package.json` matches `package.json`).
  if (glob.startsWith('**/') && posix.matchesGlob(target, glob.slice(3))) return true;
  return false;
}

export function loadFilters() {
  return JSON.parse(readFileSync(new URL('./ci-path-filters.json', import.meta.url), 'utf8'));
}

// Jest test files apps/web/jest.config.ts can run: `**/src/**/*.test.ts(x)` under
// apps/web, minus the ignored `src/scripts/**` tree. These script-test exceptions
// mirror apps/web/jest.config.ts testPathIgnorePatterns one-for-one. Playwright
// specs under apps/web/tests never run in Jest.
export const WEB_JEST_TEST_RE =
  /^apps\/web\/src\/(?!scripts\/(?!mcp-catalog\/|openrouter\/test-inference\.test\.ts$|ai-attribution\/test-admin-attributions\.test\.ts$|lib\/dry-run\.test\.ts$|lib\/script-outcome\.test\.ts$|lib\/script-entry-guard\.test\.ts$|lib\/expire-credits-script-utils\.test\.ts$|d2026-03-18_expire-free-credits-revert\.test\.ts$|managed-indexing\/(?:smoke|garbage-collect)\.test\.ts$|d2025-07-15_fix-failed-top-ups\.test\.ts$|d2026-12-02_backfill-organization-stripe-trust-metadata\.test\.ts$|d2026-11-21_remove-unreadable-slack-integration\.test\.ts$|orgs\/link-workos\.test\.ts$|email\/test-transactional\.test\.ts$)).+\.test\.tsx?$/;

// Whether a Jest `web-test` file is among the test-only files the affected
// detector attributed to the web workspace. A change outside apps/web (for
// example a mobile change) that a Playwright spec under apps/web/tests reads as
// data selects `web` in test_only_packages with no Jest file, so the package
// name alone must not fan out all 96 web-test shards. When the detector names
// web with no apps/web test file at all, fail closed so a new attribution rule
// cannot silently skip web-test.
export function webTestFromTestOnly(affected) {
  if (!(affected.test_only_packages ?? []).includes('web')) return 'false';
  const webFiles = (affected.test_only_files ?? []).filter(file => file.startsWith('apps/web/'));
  if (webFiles.length === 0) return 'true';
  return webFiles.some(file => WEB_JEST_TEST_RE.test(file)) ? 'true' : 'false';
}

// The uts-postgres matrix rows for this run. The five identity-store and
// issuance rows follow the `uts` filter; the migration-gate row follows the
// narrower `uts_migration_gate` filter (its inputs include install and
// selection files outside `uts`), and on a push to main it also runs
// whenever `uts` matched, keeping its pre-filter behaviour as a post-merge
// safety net. Row order matches the static matrix this replaced.
export const utsPostgresSuites = ({ uts, gate, eventName }) =>
  JSON.stringify([
    ...(uts
      ? ['identity-store-1', 'identity-store-2', 'identity-store-3', 'identity-store-4']
      : []),
    ...(gate || (uts && eventName === 'push') ? ['migration-gate'] : []),
    ...(uts ? ['issuance-receipts'] : []),
  ]);

export function evaluateFilters({
  changedFiles,
  baseValid,
  mainReused = false,
  full = false,
  eventName = '',
  filters = loadFilters(),
  repoDir,
}) {
  const outputs = {};
  if (full) {
    for (const name of Object.keys(filters)) outputs[name] = 'true';
    outputs.uts_postgres_suites = utsPostgresSuites({ uts: true, gate: true, eventName });
    outputs.manifests = 'true';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }
  if (mainReused) {
    for (const name of Object.keys(filters)) outputs[name] = 'false';
    outputs.uts_postgres_suites = '[]';
    outputs.manifests = 'false';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }

  if (!baseValid) {
    for (const name of Object.keys(filters)) outputs[name] = 'true';
    outputs.uts_postgres_suites = utsPostgresSuites({ uts: true, gate: true, eventName });
    outputs.manifests = 'true';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }

  for (const [name, patterns] of Object.entries(filters)) {
    const hit = changedFiles.some(file =>
      patterns.some(pattern => matchesFilterPattern(file, pattern))
    );
    outputs[name] = hit ? 'true' : 'false';
  }
  outputs.manifests = changedFiles.some(isDependencyInput) ? 'true' : 'false';
  outputs.uts_postgres_suites = utsPostgresSuites({
    uts: outputs.uts === 'true',
    gate: outputs.uts_migration_gate === 'true',
    eventName,
  });

  // PRs and merge-queue entries with a valid base may narrow to related tests when every
  // web-relevant changed file is a web/web-shared/ai-gateway source file and no shared input
  // changed. Files in graph-verified disjoint workspaces (e.g. apps/mobile in a multi-PR
  // merge_group batch) do not force a 96-shard full web-test fallback.
  const canRunRelated = eventName === 'pull_request' || eventName === 'merge_group';
  const webSourceFiles = changedFiles.filter(file =>
    RELATED_WEB_ROOTS.some(pattern => pattern.test(file))
  );
  const forceFullWebTrigger =
    !canRunRelated ||
    changedFiles.length === 0 ||
    changedFiles.some(file =>
      FULL_WEB_TEST_PATTERNS.some(pattern => matchesFilterPattern(file, pattern))
    );

  // Only narrow web-test to --findRelatedTests when every non-neutral, non-disjoint
  // changed file is a web/web-shared/ai-gateway source file (prevents skipping tests
  // that read @cloud-agent-shared/*, other workspace packages, or data files).
  const onlyWebSourcesChanged =
    webSourceFiles.length > 0 &&
    changedFiles.every(
      file =>
        RELATED_WEB_ROOTS.some(pattern => pattern.test(file)) ||
        (isNeutral(file) && !selectsWebTestsAlone(file, filters)) ||
        isDisjointFor(file, WEB_DISJOINT_PREFIXES)
    );
  const hasWebSourceChange = webSourceFiles.some(file => !RELATED_WEB_TEST_FILE_RE.test(file));
  // Skip the graph for small test-only batches (their tuned heuristic cannot
  // exceed the weighted ceiling); otherwise the exact reachable weighted test
  // count bounds related mode and its shard count.
  const graphReachableTestCount =
    !forceFullWebTrigger &&
    onlyWebSourcesChanged &&
    repoDir !== undefined &&
    repoDir !== null &&
    webSourceFiles.length <= MAX_GRAPH_RELATED_FILES &&
    (hasWebSourceChange || webSourceFiles.length > MAX_RELATED_FILES)
      ? relatedWebReachableEffectiveTestCount(repoDir, webSourceFiles)
      : null;
  const forceFullWeb =
    forceFullWebTrigger ||
    webSourceFiles.length >
      (graphReachableTestCount === null ? MAX_RELATED_FILES : MAX_GRAPH_RELATED_FILES) ||
    (webSourceFiles.length > MAX_RELATED_FILES &&
      graphReachableTestCount !== null &&
      graphReachableTestCount > MAX_RELATED_WEIGHTED_TESTS);

  if (!forceFullWeb && onlyWebSourcesChanged) {
    const shardCount = relatedWebShardCount(webSourceFiles, graphReachableTestCount);
    outputs.web_test_mode = shardCount > 1 ? 'related-sharded' : 'related';
    outputs.web_test_shards = JSON.stringify(shardList(shardCount));
    outputs.web_test_shard_count = String(shardCount);
    outputs.web_test_files = JSON.stringify([
      ...new Set([...webSourceFiles, ...WEB_SOURCE_GUARD_TESTS]),
    ]);
  } else {
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
  }

  // On PRs and merge-queue entries where every cloud-agent-next-relevant changed
  // file is a leaf cloud-agent-next test file (with any sibling files strictly in
  // graph-verified disjoint workspaces), run only those exact test files instead
  // of fanning out all parts. push: main, dependency inputs, and any other
  // file (including workflow/dev/script/apps/web/packages files) fail closed to all parts.
  const canTestFiles = changedFiles.filter(file =>
    CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(file))
  );
  const onlyCanTestFiles =
    canRunRelated &&
    canTestFiles.length > 0 &&
    canTestFiles.length <= MAX_RELATED_FILES &&
    changedFiles.every(
      file =>
        CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(file)) ||
        isDisjointFor(file, CAN_DISJOINT_PREFIXES)
    );
  if (onlyCanTestFiles) {
    const parts = [];
    if (canTestFiles.some(file => CAN_UNIT_TEST_RE.test(file))) parts.push('unit-targeted');
    if (canTestFiles.some(file => CAN_WORKERS_TEST_RE.test(file))) parts.push('workers-targeted');
    if (canTestFiles.some(file => CAN_WRAPPER_TEST_RE.test(file))) parts.push('wrapper-targeted');
    if (canTestFiles.some(file => CAN_POSTGRES_TEST_RE.test(file)))
      parts.push('other-pg-1', 'other-pg-2', 'other-pg-3');
    outputs.cloud_agent_next_targeted_parts = JSON.stringify(parts);
    outputs.cloud_agent_next_targeted_files = JSON.stringify(canTestFiles);
  } else {
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
  }
  return outputs;
}

if (import.meta.main && process.argv.includes('--web-test-from-test-only')) {
  process.stdout.write(webTestFromTestOnly(JSON.parse(readFileSync(0, 'utf8'))));
} else if (import.meta.main) {
  const baseSha = process.env.BASE_SHA ?? '';
  const full = process.argv.includes('--full');
  const mainReused =
    !full && (process.env.MAIN_REUSED === 'true' || process.env.SKIP_HEAVY === 'true');
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';

  let baseValid = false;
  let changedFiles = [];
  if (!full && !mainReused && SHA_RE.test(baseSha)) {
    try {
      execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { stdio: 'ignore' });
      baseValid = true;
      changedFiles = execFileSync(
        'git',
        ['diff', '-z', '--no-renames', '--name-only', baseSha, 'HEAD'],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        }
      )
        .split('\0')
        .filter(Boolean);
    } catch {
      baseValid = false;
    }
  }

  const outputs = evaluateFilters({
    changedFiles,
    baseValid,
    mainReused,
    full,
    eventName,
    repoDir: process.cwd(),
  });
  for (const [key, value] of Object.entries(outputs)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}
