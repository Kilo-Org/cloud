import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { matchesFilterPattern } from './match-path-filters.mjs';
import {
  buildSelectedObligations,
  rowsByFamily,
  validateSelectedObligations,
} from './selected-obligations.mjs';

const scriptPath = fileURLToPath(new URL('./selected-obligations.mjs', import.meta.url));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRepo = rel => readFileSync(join(repoRoot, rel), 'utf8');
const CI_TEXT = readRepo('.github/workflows/ci.yml');
const MOB_TEXT = readRepo('.github/workflows/kilo-app-ci.yml');
const EXT_TEXT = readRepo('.github/workflows/extension-ci.yml');

// ---------------------------------------------------------------------------
// Reading the workflows mechanically: job blocks, job `if:` expressions,
// matrix shard lists and step `run:` blocks. Every extractor asserts instead
// of guessing, so a workflow restructure fails here loudly.
// ---------------------------------------------------------------------------

function jobBlock(text, job) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line === `  ${job}:`);
  assert.notEqual(start, -1, `job ${job} not found in workflow`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function jobIf(text, job) {
  const block = jobBlock(text, job).split('\n');
  const idx = block.findIndex(line => /^ {4}if:/.test(line));
  assert.notEqual(idx, -1, `job ${job} has no if`);
  const first = block[idx].replace(/^ {4}if:\s*/, '');
  if (/^[>|]/.test(first)) {
    const parts = [];
    for (let i = idx + 1; i < block.length; i++) {
      if (!/^ {6,}\S/.test(block[i])) break;
      parts.push(block[i].trim());
    }
    return parts.join(' ');
  }
  return first.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
}

function jobMatrixShards(text, job) {
  const match = jobBlock(text, job).match(/^\s+shard: \[([0-9, ]+)\]/m);
  assert.ok(match, `matrix shard list for ${job} not found`);
  return match[1].split(',').map(entry => Number(entry.trim()));
}

function jobShardDenominator(text, job) {
  const match = jobBlock(text, job).match(/matrix\.shard\s*\}\}\/(\d+)/);
  assert.ok(match, `shard denominator in ${job} name not found`);
  return match[1];
}

function stepRunBlock(text, stepId) {
  const lines = text.split('\n');
  const idIdx = lines.findIndex(line => line.trim() === `id: ${stepId}`);
  assert.notEqual(idIdx, -1, `step ${stepId} not found`);
  let runIdx = -1;
  for (let i = idIdx + 1; i < lines.length; i++) {
    if (/^ {6}- /.test(lines[i])) break;
    if (/^\s+run: \|/.test(lines[i])) {
      runIdx = i;
      break;
    }
    assert.doesNotMatch(lines[i], /^\s+run: >/, `step ${stepId} run block is folded, not literal`);
  }
  assert.notEqual(runIdx, -1, `step ${stepId} has no run block`);
  const runIndent = lines[runIdx].match(/^\s*/)[0].length;
  const block = [];
  let contentIndent = -1;
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      block.push('');
      continue;
    }
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= runIndent) break;
    if (contentIndent === -1) contentIndent = indent;
    block.push(line.slice(contentIndent));
  }
  assert.ok(block.length > 0, `step ${stepId} run block is empty`);
  return `${block.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// A small evaluator for the subset of GitHub expression syntax the job `if:`
// lines in these three workflows use: dotted context paths, string/number/
// boolean literals, &&, ||, !, ==, !=, parentheses, and the contains(),
// fromJSON() and startsWith() functions. Anything else throws.
// ---------------------------------------------------------------------------

function tokenizeExpression(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '==' || two === '!=') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('()!,$.'.includes(ch) && ch !== '$') {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (ch === "'") {
      let value = '';
      i += 1;
      let closed = false;
      while (i < expr.length) {
        if (expr[i] === "'") {
          if (expr[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        value += expr[i];
        i += 1;
      }
      assert.ok(closed, `unterminated string in expression: ${expr}`);
      tokens.push({ type: 'string', value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const match = expr.slice(i).match(/^[0-9]+(?:\.[0-9]+)?/);
      tokens.push({ type: 'number', value: Number(match[0]) });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = expr.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
      tokens.push({ type: 'ident', value: match[0] });
      i += match[0].length;
      continue;
    }
    throw new Error(`unsupported character ${JSON.stringify(ch)} in expression: ${expr}`);
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

function expressionTruthy(value) {
  if (value === true) return true;
  if (typeof value === 'string') return value !== '';
  if (typeof value === 'number') return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && value !== undefined && value !== false;
}

function expressionEqual(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

function evaluateExpression(expr, ctx) {
  const tokens = tokenizeExpression(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const expect = type => {
    const tok = next();
    assert.equal(tok.type, type, `expected ${type} in expression: ${expr}`);
    return tok;
  };

  function resolvePath(path) {
    const [root, ...rest] = path;
    assert.ok(root in ctx, `unknown context ${root} in expression: ${expr}`);
    let current = ctx[root];
    for (const segment of rest) {
      if (current === null || current === undefined) return '';
      current = current[segment] ?? '';
    }
    return current;
  }

  function applyFunction(name, args) {
    if (name === 'contains') {
      assert.equal(args.length, 2, `contains() arity in: ${expr}`);
      const [container, item] = args;
      if (Array.isArray(container)) return container.some(entry => expressionEqual(entry, item));
      if (typeof container === 'string') return container.includes(String(item));
      throw new Error(`contains() over ${typeof container} in expression: ${expr}`);
    }
    if (name === 'fromJSON') {
      assert.equal(args.length, 1, `fromJSON() arity in: ${expr}`);
      return typeof args[0] === 'string' ? JSON.parse(args[0]) : args[0];
    }
    if (name === 'startsWith') {
      assert.equal(args.length, 2, `startsWith() arity in: ${expr}`);
      return String(args[0]).startsWith(String(args[1]));
    }
    throw new Error(`unsupported function ${name}() in expression: ${expr}`);
  }

  function parsePrimary() {
    const tok = next();
    let value;
    if (tok.type === '(') {
      value = parseOr();
      expect(')');
    } else if (tok.type === 'string' || tok.type === 'number') {
      value = tok.value;
    } else if (tok.type === 'ident') {
      if (peek().type === '(') {
        next();
        const args = [];
        if (peek().type !== ')') {
          args.push(parseOr());
          while (peek().type === ',') {
            next();
            args.push(parseOr());
          }
        }
        expect(')');
        value = applyFunction(tok.value, args);
      } else if (tok.value === 'true' || tok.value === 'false') {
        value = tok.value === 'true';
      } else {
        const path = [tok.value];
        while (peek().type === '.') {
          next();
          path.push(expect('ident').value);
        }
        value = resolvePath(path);
      }
    } else {
      throw new Error(`unsupported token ${JSON.stringify(tok.value)} in expression: ${expr}`);
    }
    while (peek().type === '.') {
      next();
      const segment = expect('ident').value;
      value = value === null || value === undefined ? '' : (value[segment] ?? '');
    }
    return value;
  }

  function parseUnary() {
    if (peek().type === '!') {
      next();
      return !expressionTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parseEquality() {
    let left = parseUnary();
    while (peek().type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = next().value;
      const right = parseUnary();
      left = op === '==' ? expressionEqual(left, right) : !expressionEqual(left, right);
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek().type === 'op' && peek().value === '&&') {
      next();
      const right = parseEquality();
      left = expressionTruthy(left) && expressionTruthy(right);
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek().type === 'op' && peek().value === '||') {
      next();
      const right = parseAnd();
      left = expressionTruthy(left) || expressionTruthy(right);
    }
    return left;
  }

  const result = parseOr();
  assert.equal(peek().type, 'eof', `trailing tokens in expression: ${expr}`);
  return result;
}

const evalJobIf = (text, job, ctx) => expressionTruthy(evaluateExpression(jobIf(text, job), ctx));

// ---------------------------------------------------------------------------
// The one reviewed table: rules that cannot be read mechanically from a job
// `if:` or a step's `run:` block. Each entry asserts the workflow text it
// mirrors, so editing that text without updating this table (and the script)
// fails here.
// ---------------------------------------------------------------------------

const REVIEWED_RULES = [
  {
    rule: 'format-check and repo-guards have no if and no needs, so they run on every run',
    check: () => {
      for (const job of ['format-check', 'repo-guards']) {
        const block = jobBlock(CI_TEXT, job);
        assert.doesNotMatch(block, /^ {4}if:/m, `${job} gained an if`);
        assert.doesNotMatch(block, /^ {4}needs:/m, `${job} gained needs`);
      }
    },
  },
  {
    rule: 'build-firefox is a step inside the extension verify job, so it gates on extension',
    check: () => {
      assert.match(jobBlock(EXT_TEXT, 'verify'), /- name: Build \(Firefox MV3\)/);
    },
  },
  {
    rule: 'kilo-extension workspace rows run tests only on merge_group (ci.yml Run kilo-extension tests step)',
    check: () => {
      const block = jobBlock(CI_TEXT, 'workspace-tests');
      assert.match(block, /- name: Run kilo-extension tests/);
      assert.match(block, /matrix\.workspace\.name == 'kilo-extension' &&/);
      assert.match(block, /github\.event_name == 'merge_group' &&/);
      assert.match(block, /matrix\.workspace\.name != 'kilo-extension' &&/);
    },
  },
  {
    rule: 'workspace step excludes: cloud-agent-next, web and mobile always; extension in full mode; harness-sdk when selected',
    check: () => {
      assert.ok(
        CI_TEXT.includes(
          'excludes=(--exclude services/cloud-agent-next --exclude apps/web --exclude apps/mobile)'
        )
      );
      assert.ok(CI_TEXT.includes('excludes+=(--exclude apps/extension)'));
      assert.ok(CI_TEXT.includes('excludes+=(--exclude packages/harness-sdk)'));
    },
  },
  {
    rule: 'STS and UTS repository-only narrowing prefixes in the workspace step jq filter',
    check: () => {
      assert.ok(CI_TEXT.includes('startswith("services/sts/test/repo/")'));
      assert.ok(CI_TEXT.includes('startswith("services/uts/test/repo/")'));
    },
  },
  {
    rule: 'trpc plan cache hits are treated as misses: obligations are the logical checks selected',
    check: () => {
      assert.ok(CI_TEXT.includes('TYPECHECK_HIT:'));
      assert.ok(CI_TEXT.includes('steps.typecheck_cache.outputs.cache-hit'));
      assert.ok(CI_TEXT.includes('steps.lint_cache.outputs.cache-hit'));
    },
  },
  {
    rule: 'firewall job assumes the canonical repository; the harness context sets it',
    check: () => {
      assert.ok(
        jobIf(CI_TEXT, 'vercel-firewall-rules').includes("github.repository == 'Kilo-Org/cloud'")
      );
      assert.ok(
        jobIf(CI_TEXT, 'vercel-firewall-rules').includes(
          "vars.VERCEL_FIREWALL_PR_OIDC_POLICY_ID != ''"
        )
      );
    },
  },
  {
    rule: 'mobile types_changed is the prepare-trpc job output, supplied per case',
    check: () => {
      assert.ok(MOB_TEXT.includes('needs.prepare-trpc.outputs.types_changed'));
    },
  },
  {
    rule: 'extension_e2e also fires on a merge_group whose resolved base is empty',
    check: () => {
      assert.ok(
        EXT_TEXT.includes(
          "(github.event_name == 'merge_group' && steps.base.outputs.base_sha == '')"
        )
      );
    },
  },
  {
    rule: 'the workspace step jq marks only cloudflare-latency-ingest fast',
    check: () => {
      assert.ok(CI_TEXT.includes('$n == "cloudflare-latency-ingest"'));
      assert.ok(CI_TEXT.includes('(. + {runner:$default, fast:true})'));
    },
  },
  {
    rule: 'extension-ci.yml has a merge_group trigger (the stale ci.yml comment corrected)',
    check: () => {
      assert.match(EXT_TEXT, /^ {2}merge_group:$/m);
    },
  },
];

test('reviewed rules still match the workflow text they mirror', () => {
  for (const { rule, check } of REVIEWED_RULES) {
    try {
      check();
    } catch (error) {
      assert.fail(`reviewed rule broken (${rule}): ${error.message}`);
    }
  }
});

test('expression evaluator fails loudly on syntax outside the supported subset', () => {
  assert.throws(() => evaluateExpression("foo('x')", {}), /unsupported function/);
  assert.throws(
    () => evaluateExpression('github.event_name === true', { github: {} }),
    /unsupported character/
  );
  assert.throws(() => evaluateExpression('unknown.thing == true', {}), /unknown context/);
});

// ---------------------------------------------------------------------------
// Fixture repository: real scripts copied from this checkout, a small
// workspace graph, real git commits per case. The workflow steps' own run:
// blocks execute here; the jobs' own if: text decides the oracle rows.
// ---------------------------------------------------------------------------

const FIXTURE_WORKSPACES = [
  ['apps/web', 'web', ['@kilocode/shared', '@kilocode/db', '@kilocode/web-shared']],
  ['apps/mobile', 'kilo-app', ['@kilocode/app-shared', '@kilocode/trpc']],
  ['apps/extension', 'kilo-extension', ['@kilocode/app-shared']],
  ['apps/ai-gateway', 'ai-gateway', []],
  ['apps/ai-gateway-secure-proxy', 'ai-gateway-secure-proxy', []],
  ['packages/shared', '@kilocode/shared', []],
  ['packages/web-shared', '@kilocode/web-shared', ['@kilocode/shared']],
  ['packages/db', '@kilocode/db', ['@kilocode/shared']],
  ['packages/app-shared', '@kilocode/app-shared', []],
  ['packages/worker-utils', '@kilocode/worker-utils', []],
  ['packages/trpc', '@kilocode/trpc', []],
  ['packages/harness-sdk', '@kilocode/harness-sdk', []],
  ['services/cloud-agent-next', 'cloud-agent-next', ['@kilocode/worker-utils']],
  ['services/sts', 'cloudflare-sts', []],
  ['services/uts', 'cloudflare-uts', []],
  [
    'services/container-usage-meter',
    'container-usage-meter',
    ['@kilocode/worker-utils', '@kilocode/shared'],
  ],
  ['services/session-ingest', 'cloudflare-session-ingest', ['@kilocode/shared']],
  ['services/web-health-check', 'web-health-check', []],
  ['services/latency-ingest', 'cloudflare-latency-ingest', []],
  ['services/leaf', 'leaf', []],
  ['services/session-sync', 'cloudflare-session-sync', []],
  ['services/auto-routing', 'auto-routing', []],
];

const COPIED_SCRIPTS = [
  'scripts/affected-workspaces.mjs',
  'scripts/validate.mjs',
  'scripts/changed-dependencies.mjs',
  'scripts/changed-workspaces.sh',
  'scripts/ci-wiring-suites.mjs',
  'scripts/ci/match-path-filters.mjs',
  'scripts/ci/ci-path-filters.json',
  'scripts/ci/cloud-agent-plan.mjs',
  'scripts/ci/resolve-base-sha.mjs',
  'scripts/ci/pack-selected-tests.mjs',
  'scripts/ci/full-inventory.mjs',
  'scripts/ci/selected-obligations.mjs',
];

function makeFixtureRepo(root) {
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  const write = (rel, body) => {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  for (const rel of COPIED_SCRIPTS) {
    write(rel, readRepo(rel));
  }
  chmodSync(join(dir, 'scripts/changed-workspaces.sh'), 0o755);
  const checkoutModules = join(repoRoot, 'node_modules');
  if (existsSync(checkoutModules)) {
    symlinkSync(checkoutModules, join(dir, 'node_modules'), 'dir');
  }
  write('.gitignore', 'node_modules\n');
  write(
    'package.json',
    `${JSON.stringify({ name: 'kilocode-monorepo', private: true, scripts: {} }, null, 2)}\n`
  );
  write(
    'pnpm-workspace.yaml',
    `packages:\n${FIXTURE_WORKSPACES.map(([ws]) => `  - '${ws}'`).join('\n')}\n`
  );
  write(
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      'settings:',
      '  autoInstallPeers: true',
      '  excludeLinksFromLockfile: false',
      'importers:',
      '  .: {}',
      'packages:',
      '  fake-package@1.0.0:',
      '    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}',
      '',
    ].join('\n')
  );
  write('tsconfig.json', `${JSON.stringify({ files: [] })}\n`);
  for (const [wsDir, name, deps] of FIXTURE_WORKSPACES) {
    const manifest = {
      name,
      version: '0.0.0',
      scripts: { test: 'echo fixture-test' },
      ...(deps.length > 0
        ? { dependencies: Object.fromEntries(deps.map(dep => [dep, 'workspace:*'])) }
        : {}),
    };
    write(`${wsDir}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`);
    write(`${wsDir}/src/index.ts`, `export const value = ${JSON.stringify(name)};\n`);
    write(
      `${wsDir}/src/index.test.ts`,
      `import { value } from './index';\nif (value !== ${JSON.stringify(name)}) throw new Error('name');\n`
    );
    write(`${wsDir}/tsconfig.json`, `${JSON.stringify({ files: [] })}\n`);
  }
  // Case-specific fixture files.
  write('apps/web/AGENTS.md', '# agents\n');
  write(
    'apps/web/src/agents.test.ts',
    `import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');\n`
  );
  write('docs/api.md', '# api\n');
  write(
    'apps/web/src/read-api.test.ts',
    `import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../../../docs/api.md', import.meta.url), 'utf8');\n`
  );
  write('apps/web/src/main.ts', `export const main = 'main';\n`);
  write('services/sts/test/repo/external-workloads.json', '{}\n');
  write(
    'services/sts/test/repo/example.test.ts',
    "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../../../../packages/trpc/src/data.json', import.meta.url), 'utf8');\n"
  );
  write(
    'services/uts/test/repo/example.test.ts',
    "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../../../../packages/trpc/src/data.json', import.meta.url), 'utf8');\n"
  );
  write('packages/trpc/src/data.json', '{}\n');
  write('services/sts/sql/browser-acl/check.sql', 'select 1;\n');
  write('services/cloud-agent-next/src/unit/example.test.ts', `export const unit = true;\n`);
  write(
    'services/cloud-agent-next/test/integration/example.test.ts',
    `export const workers = true;\n`
  );
  write('services/cloud-agent-next/wrapper/src/example.test.ts', `export const wrapper = true;\n`);
  write('services/cloud-agent-next/test/postgres/example.test.ts', `export const pg = true;\n`);
  write('tools/oxlint/plugin.mjs', 'export default {};\n');
  write('packages/web-shared/src/lib/vercel-firewall-rules.json', '{}\n');
  write('apps/mobile/modules/kilo-ssh/rust/build.rs', 'fn main() {}\n');
  write(
    'apps/mobile/src/components/agents/markdown-mermaid.tsx',
    'export const Mermaid = () => null;\n'
  );
  write('.github/workflows/ci.yml', '# fixture ci\n');
  write('.github/workflows/kilo-app-ci.yml', '# fixture mobile ci\n');
  write('.github/workflows/extension-ci.yml', '# fixture extension ci\n');

  const git = args =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  git(['remote', 'add', 'origin', dir]);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']).trim();
  return { dir, base, git, write };
}

function parseOutputFile(file) {
  const outputs = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `malformed GITHUB_OUTPUT line: ${line}`);
    outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
}

function runStepBlock(blockText, { cwd, env, scratchDir }) {
  const stepFile = join(scratchDir, 'step.sh');
  writeFileSync(stepFile, blockText);
  const outFile = join(scratchDir, 'github-output.txt');
  writeFileSync(outFile, '');
  execFileSync('bash', [stepFile], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: outFile, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseOutputFile(outFile);
}

function parseExtensionFilterPatterns() {
  const lines = EXT_TEXT.split('\n');
  const stepIdx = lines.findIndex(line => line.trim() === 'id: filter');
  assert.notEqual(stepIdx, -1, 'extension filter step not found');
  const filtersIdx = lines.findIndex(
    (line, index) => index > stepIdx && /^\s+filters: \|/.test(line)
  );
  assert.notEqual(filtersIdx, -1, 'extension filters block not found');
  const filtersIndent = lines[filtersIdx].match(/^\s*/)[0].length;
  const patterns = {};
  let current = null;
  for (let i = filtersIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= filtersIndent) break;
    if (line.trim().startsWith('#')) continue;
    const key = line.match(/^\s+([a-z0-9_]+):\s*$/);
    if (key) {
      current = key[1];
      patterns[current] = [];
      continue;
    }
    const item = line.trim().match(/^- '([^']+)'$/);
    assert.ok(item && current, `unparsed extension filter line: ${line}`);
    patterns[current].push(item[1]);
  }
  assert.ok(patterns.extension?.length > 0, 'extension filter patterns missing');
  assert.ok(patterns.extension_e2e?.length > 0, 'extension_e2e filter patterns missing');
  return patterns;
}

const EXT_FILTER_PATTERNS = parseExtensionFilterPatterns();

function parseStepExcludes() {
  const match = CI_TEXT.match(/excludes=\(([^)]*)\)/);
  assert.ok(match, 'workspace step excludes not found');
  const dirs = [...match[1].matchAll(/--exclude\s+(\S+)/g)].map(entry => entry[1]);
  assert.ok(dirs.length > 0, 'workspace step excludes empty');
  return dirs;
}

const WORKSPACE_STEP_EXCLUDES = parseStepExcludes();

const stepBlocks = {
  ciAffected: stepRunBlock(CI_TEXT, 'affected'),
  ciWorkspaces: stepRunBlock(CI_TEXT, 'workspaces'),
  ciAgentPlan: stepRunBlock(CI_TEXT, 'cloud_agent'),
  trpcPlan: stepRunBlock(CI_TEXT, 'plan'),
  mobileDetect: stepRunBlock(MOB_TEXT, 'detect'),
  extensionRuntime: stepRunBlock(EXT_TEXT, 'cloud_agent_sdk_runtime'),
};

// Run one case end to end: execute the real selection steps on the fixture
// repository, evaluate the jobs' own if: text for the oracle rows, then
// compare against buildSelectedObligations fed the same real outputs.
function runCase(fixture, scratchDir, caseDef) {
  const { dir, base, git, write } = fixture;
  const opts = {
    full: false,
    fork: false,
    policy: true,
    mainReused: false,
    kwfReceipt: false,
    scopes: [],
    typesChanged: true,
    labels: [],
    ttscMissing: false,
    invalidBase: false,
    ...caseDef.opts,
  };
  const event = caseDef.event;
  git(['reset', '--quiet', '--hard', base]);
  git(['clean', '--quiet', '-f']);
  caseDef.mutate({ write, dir, git });
  git(['add', '-A']);
  git(['commit', '--quiet', '--allow-empty', '-m', caseDef.name]);
  const headSha = git(['rev-parse', 'HEAD']).trim();
  const changedFiles = git(['diff', '--no-renames', '--name-only', '-z', base, headSha])
    .split('\0')
    .filter(Boolean);
  const effectiveBase = opts.invalidBase ? '' : base;
  const reuse = (opts.mainReused || opts.kwfReceipt) && !opts.full;
  const skipHeavy = reuse ? 'true' : 'false';

  const runInRepo = (args, env = {}) =>
    execFileSync(args[0], args.slice(1), {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });

  // Path filters: run the real CLI in the fixture repository.
  const filtersText = runInRepo(
    ['node', 'scripts/ci/match-path-filters.mjs', ...(opts.full ? ['--full'] : [])],
    {
      BASE_SHA: effectiveBase,
      MAIN_REUSED: opts.mainReused && !opts.full ? 'true' : 'false',
      SKIP_HEAVY: skipHeavy,
      GITHUB_EVENT_NAME: event,
    }
  );
  const filters = {};
  for (const line of filtersText.split('\n')) {
    if (!line) continue;
    const eq = line.indexOf('=');
    filters[line.slice(0, eq)] = line.slice(eq + 1);
  }

  // Affected step: execute the extracted run: block.
  const affectedOut = runStepBlock(stepBlocks.ciAffected, {
    cwd: dir,
    scratchDir,
    env: {
      BASE_SHA: effectiveBase,
      SKIP_HEAVY: skipHeavy,
      TEST_SCRIPTS_DB: filters.test_scripts_db ?? 'false',
      KWF_VERIFIED_SCOPES: JSON.stringify(opts.scopes),
      FORCE_FULL: opts.full ? 'true' : 'false',
      GITHUB_EVENT_NAME: event,
    },
  });
  const affected = JSON.parse(affectedOut.affected);
  filters.web_test_from_test_only = affectedOut.web_test_from_test_only;
  const affectedJson = affectedOut.affected;

  // Workspace step (oracle matrix) and the raw changed-workspaces.sh rows
  // (script input), with the excludes/includes the step itself passes.
  const harnessSdkFlag = filters.harness_sdk === 'true' || (event === 'push' && opts.ttscMissing);
  const workspacesOut = runStepBlock(stepBlocks.ciWorkspaces, {
    cwd: dir,
    scratchDir,
    env: {
      BASE_SHA: effectiveBase,
      AFFECTED: affectedJson,
      SKIP_HEAVY: skipHeavy,
      HARNESS_SDK: harnessSdkFlag ? 'true' : 'false',
      RUNNER_DEFAULT: 'blacksmith-2vcpu-ubuntu-2404',
      RUNNER_MEDIUM: 'blacksmith-4vcpu-ubuntu-2404',
      CI_PACK_TESTS: '',
      TEST_SCRIPTS_DB: filters.test_scripts_db ?? 'false',
      DATA_SESSION_INGEST:
        affected.full !== true && affected.packages.includes('cloudflare-session-ingest')
          ? 'true'
          : 'false',
      FORCE_FULL: opts.full ? 'true' : 'false',
      GITHUB_EVENT_NAME: event,
    },
  });
  const oracleMatrix = JSON.parse(workspacesOut.matrix);
  let rawWorkspaceRows = [];
  if (!reuse) {
    const args = ['bash', 'scripts/changed-workspaces.sh'];
    if (opts.full) args.push('--all');
    for (const excluded of WORKSPACE_STEP_EXCLUDES) args.push('--exclude', excluded);
    if (opts.full) args.push('--exclude', 'apps/extension');
    if (harnessSdkFlag) args.push('--exclude', 'packages/harness-sdk');
    for (const included of affected.test_only_dirs) args.push('--include', included);
    rawWorkspaceRows = JSON.parse(
      runInRepo(args, {
        AFFECTED: affectedJson,
        BASE_SHA: effectiveBase,
        GITHUB_EVENT_NAME: event,
      })
    );
  }

  // Cloud Agent plan step.
  const agentOut = runStepBlock(stepBlocks.ciAgentPlan, {
    cwd: dir,
    scratchDir,
    env: {
      AFFECTED: affectedJson,
      CLOUD_AGENT_OWN: filters.cloud_agent_own ?? 'false',
      CLOUD_AGENT_NEXT_CHANGED: filters.cloud_agent_next ?? 'false',
      CLOUD_AGENT_TARGETED_PARTS: filters.cloud_agent_next_targeted_parts ?? '[]',
      CLOUD_AGENT_TARGETED_FILES: filters.cloud_agent_next_targeted_files ?? '[]',
      CLOUD_AGENT_LABELS: JSON.stringify(opts.labels),
      FORCE_FULL: opts.full ? 'true' : 'false',
      GITHUB_EVENT_NAME: event,
    },
  });

  // Mobile detection step.
  const mobileDetectOut = runStepBlock(stepBlocks.mobileDetect, {
    cwd: dir,
    scratchDir,
    env: {
      GITHUB_EVENT_NAME: event,
      PR_BASE_SHA: event === 'pull_request' ? effectiveBase : '',
      PUSH_BEFORE_SHA: event === 'push' ? effectiveBase : '',
      MERGE_GROUP_BASE_SHA: event === 'merge_group' ? effectiveBase : '',
      MERGE_GROUP_BASE_REF: event === 'merge_group' ? 'refs/heads/main' : '',
      MERGE_GROUP_FETCH_FILTER: '',
      MERGE_GROUP_FETCH_DEPTH: '',
      MAIN_REUSED: opts.mainReused && !opts.full ? 'true' : 'false',
      FORCE_FULL: opts.full ? 'true' : 'false',
    },
  });
  const mobileInput = {
    mobile: mobileDetectOut.mobile === 'true',
    lintOnly: mobileDetectOut.lint_only === 'true',
    trpcOnly: mobileDetectOut.trpc_only === 'true',
    catalogs: mobileDetectOut.catalogs === 'true',
    forceFull: opts.full,
    typesChanged: opts.typesChanged,
  };

  // Extension selection: path-filter patterns from the workflow evaluated
  // with the repository matcher, the runtime step block, and the real
  // changed-workspaces.sh for the workspaces output.
  const filterHit = name =>
    changedFiles.some(file =>
      EXT_FILTER_PATTERNS[name].some(pattern => matchesFilterPattern(file, pattern))
    );
  let extensionOutFlag = false;
  let extensionE2eFlag = false;
  if (opts.full) {
    extensionOutFlag = true;
    extensionE2eFlag = true;
  } else if (!opts.mainReused) {
    extensionOutFlag = filterHit('extension');
    extensionE2eFlag = filterHit('extension_e2e');
    if (!extensionE2eFlag) {
      const runtimeOut = runStepBlock(stepBlocks.extensionRuntime, {
        cwd: dir,
        scratchDir,
        env: { BASE_SHA: effectiveBase },
      });
      extensionE2eFlag = runtimeOut.runtime === 'true';
    }
    if (event === 'merge_group' && effectiveBase === '') extensionE2eFlag = true;
    const extWorkspaceRows = JSON.parse(
      runInRepo(['bash', 'scripts/changed-workspaces.sh'], {
        AFFECTED: affectedJson,
        BASE_SHA: effectiveBase,
        GITHUB_EVENT_NAME: event,
      })
    );
    if (extWorkspaceRows.some(row => row.dir === 'apps/extension')) {
      extensionOutFlag = true;
    }
  }
  const extensionInput = {
    extension: extensionOutFlag,
    extensionE2e: extensionE2eFlag,
    forceFull: opts.full,
  };

  // Oracle contexts.
  const ref = event === 'push' || event === 'merge_group' ? 'refs/heads/main' : 'refs/pull/1/merge';
  const changesOutputs = {
    ...filters,
    affected: affectedJson,
    full: affectedOut.full,
    typecheck_groups: affectedOut.typecheck_groups,
    typecheck_groups_non_trpc: affectedOut.typecheck_groups_non_trpc,
    lint_groups: affectedOut.lint_groups,
    lint_groups_non_trpc: affectedOut.lint_groups_non_trpc,
    test_scripts_db_suites: affectedOut.test_scripts_db_suites,
    kwf_verified_scopes: JSON.stringify(opts.scopes),
    main_reused: opts.mainReused && !opts.full ? 'true' : 'false',
    force_full: opts.full ? 'true' : 'false',
    ttsc_plugin_missing: opts.ttscMissing ? 'true' : 'false',
    workspace_matrix: workspacesOut.matrix,
    cloud_agent_next_rows: agentOut.rows,
  };
  const ciCtx = {
    github: {
      event_name: event,
      repository: 'Kilo-Org/cloud',
      ref,
      event: {
        pull_request: {
          head: { repo: { full_name: opts.fork ? 'someone/fork' : 'Kilo-Org/cloud' } },
        },
      },
    },
    vars: { VERCEL_FIREWALL_PR_OIDC_POLICY_ID: opts.policy ? 'policy-id' : '' },
    needs: { changes: { outputs: changesOutputs } },
  };
  const mobileCtx = {
    github: ciCtx.github,
    vars: ciCtx.vars,
    inputs: { force_full: opts.full },
    needs: {
      'mobile-changes': {
        outputs: {
          mobile: mobileDetectOut.mobile ?? '',
          lint_only: mobileDetectOut.lint_only ?? '',
          trpc_only: mobileDetectOut.trpc_only ?? '',
          catalogs: mobileDetectOut.catalogs ?? '',
        },
      },
      'prepare-trpc': { outputs: { types_changed: String(opts.typesChanged) } },
    },
  };
  // GitHub booleans reach expressions as booleans for inputs.force_full;
  // outputs are strings. Mirror that split.
  mobileCtx.inputs.force_full = opts.full;
  const extCtx = {
    github: ciCtx.github,
    vars: ciCtx.vars,
    needs: {
      changes: {
        outputs: {
          extension: String(extensionOutFlag),
          extension_e2e: String(extensionE2eFlag),
        },
      },
    },
  };

  // Oracle rows per family, from the jobs' own if: text.
  const oracle = {};
  const oracleAdd = (family, id, extra = {}) => {
    (oracle[family] ??= new Map()).set(id, extra);
  };

  // format-check and repo-guards run unconditionally (reviewed table).
  oracleAdd('dedicated', 'dedicated/format-check');
  oracleAdd('dedicated', 'dedicated/repo-guards');

  const dedicatedIfJobs = [
    ['browser-acl', 'browser-acl'],
    ['vercel-firewall-rules', 'vercel-firewall-rules'],
    ['drizzle-check', 'drizzle-check'],
    ['build', 'build'],
    ['build-ai-gateway', 'build-ai-gateway'],
    ['build-ai-gateway-secure-proxy', 'build-ai-gateway-secure-proxy'],
    ['dependency-cycle-check', 'dependency-cycle-check'],
    ['harness-sdk', 'harness-sdk'],
    ['mobile-diagram-host', 'mobile-diagram-host'],
    ['session-sync-postgres', 'session-sync-postgres'],
    ['mobile-ssh-rust', 'mobile-ssh-rust'],
    ['mobile-ssh-rust-integration', 'mobile-ssh-rust-integration'],
    ['sts-db-lease-postgres', 'sts-db-lease-postgres'],
    ['webhook-execution-callbacks', 'webhook-execution-callbacks'],
  ];
  for (const [job, rowId] of dedicatedIfJobs) {
    if (evalJobIf(CI_TEXT, job, ciCtx)) oracleAdd('dedicated', `dedicated/${rowId}`);
  }
  if (evalJobIf(CI_TEXT, 'ci-wiring', ciCtx)) {
    const denominator = jobShardDenominator(CI_TEXT, 'ci-wiring');
    for (const shard of jobMatrixShards(CI_TEXT, 'ci-wiring')) {
      oracleAdd('dedicated', `dedicated/ci-wiring:ci-wiring (${shard}/${denominator})`);
    }
  }

  if (evalJobIf(CI_TEXT, 'web-test', ciCtx)) {
    if (filters.web_test_mode === 'related' || filters.web_test_mode === 'related-sharded') {
      for (const file of JSON.parse(filters.web_test_files)) {
        oracleAdd('web-test', `web-test/file:${file}`, { files: [file] });
      }
    } else {
      for (const shard of JSON.parse(filters.web_test_shards)) {
        oracleAdd('web-test', `web-test/shard-${shard}`);
      }
    }
  }

  if (evalJobIf(CI_TEXT, 'cloud-agent-next', ciCtx)) {
    const targetedFiles = JSON.parse(agentOut.targeted_files);
    for (const part of JSON.parse(agentOut.parts)) {
      oracleAdd(
        'cloud-agent-next',
        `cloud-agent-next/${part}`,
        targetedFiles.length > 0 && part.endsWith('-targeted') ? { files: targetedFiles } : {}
      );
    }
  }

  if (evalJobIf(CI_TEXT, 'typecheck-groups', ciCtx)) {
    for (const group of JSON.parse(affectedOut.typecheck_groups_non_trpc)) {
      oracleAdd('typecheck', `typecheck/${group}`);
    }
  }
  if (evalJobIf(CI_TEXT, 'lint-groups', ciCtx)) {
    for (const group of JSON.parse(affectedOut.lint_groups_non_trpc)) {
      oracleAdd('lint', `lint/${group}`);
    }
  }
  if (evalJobIf(CI_TEXT, 'trpc-checks', ciCtx)) {
    const planOut = runStepBlock(stepBlocks.trpcPlan, {
      cwd: dir,
      scratchDir,
      env: {
        TYPECHECK_GROUPS: affectedOut.typecheck_groups,
        LINT_GROUPS: affectedOut.lint_groups,
        TYPECHECK_HIT: '',
        LINT_HIT: '',
      },
    });
    if (planOut.typecheck === 'true') oracleAdd('typecheck', 'typecheck/trpc');
    if (planOut.lint === 'true') oracleAdd('lint', 'lint/trpc');
  }

  if (evalJobIf(CI_TEXT, 'test-scripts', ciCtx)) {
    const denominator = jobShardDenominator(CI_TEXT, 'test-scripts');
    for (const shard of jobMatrixShards(CI_TEXT, 'test-scripts')) {
      oracleAdd('test-scripts', `test-scripts/${shard}/${denominator}`);
    }
  }
  if (evalJobIf(CI_TEXT, 'test-scripts-db', ciCtx)) {
    for (const suite of JSON.parse(affectedOut.test_scripts_db_suites)) {
      oracleAdd('test-scripts-db', `test-scripts-db/${suite}`);
    }
  }
  if (evalJobIf(CI_TEXT, 'uts-postgres', ciCtx)) {
    for (const suite of JSON.parse(filters.uts_postgres_suites)) {
      oracleAdd('uts-postgres', `uts-postgres/${suite}`);
    }
  }

  if (evalJobIf(CI_TEXT, 'workspace-tests', ciCtx)) {
    for (const row of oracleMatrix) {
      oracleAdd(
        'workspace-tests',
        `workspace-tests/${row.name}${row.suite ? `#${row.suite}` : ''}`
      );
    }
  }

  const mobileJobRows = [
    ['prepare-harness-sdk', 'prepare-harness-sdk'],
    ['prepare-trpc', 'prepare-trpc'],
    ['mobile-typecheck', 'mobile-typecheck'],
    ['mobile-lint', 'mobile-lint'],
    ['i18n-leftover', 'i18n-leftover'],
    ['i18n-catalogs', 'i18n-catalogs'],
    ['check-unused', 'check-unused'],
  ];
  for (const [job, rowId] of mobileJobRows) {
    if (evalJobIf(MOB_TEXT, job, mobileCtx)) oracleAdd('mobile', `mobile/${rowId}`);
  }
  if (evalJobIf(MOB_TEXT, 'mobile-test', mobileCtx)) {
    const denominator = jobShardDenominator(MOB_TEXT, 'mobile-test');
    for (const shard of jobMatrixShards(MOB_TEXT, 'mobile-test')) {
      oracleAdd('mobile', `mobile/mobile-test-${shard}/${denominator}`);
    }
  }

  if (evalJobIf(EXT_TEXT, 'verify', extCtx)) {
    oracleAdd('extension', 'extension/build-firefox');
    oracleAdd('extension', 'extension/verify');
  }
  if (evalJobIf(EXT_TEXT, 'e2e-chrome-shard', extCtx)) {
    const denominator = jobShardDenominator(EXT_TEXT, 'e2e-chrome-shard');
    for (const shard of jobMatrixShards(EXT_TEXT, 'e2e-chrome-shard')) {
      oracleAdd('extension', `extension/e2e-chrome-${shard}/${denominator}`);
    }
  }

  // The document under test, fed the same real outputs.
  const docInput = {
    eventName: event,
    baseSha: effectiveBase,
    headSha,
    baseValid: !opts.invalidBase,
    full: opts.full,
    mainReused: opts.mainReused,
    kwfReceiptReused: opts.kwfReceipt,
    fork: opts.fork,
    firewallPolicyConfigured: opts.policy,
    changedFiles,
    affected,
    filters,
    kwfVerifiedScopes: opts.scopes,
    labels: opts.labels,
    ttscPluginMissing: opts.ttscMissing,
    workspaceRows: rawWorkspaceRows,
    mobile: mobileInput,
    extension: extensionInput,
  };
  // selectGroups reads the workspace inventory beside the module that
  // exports it, so the document under test runs from the fixture copy with
  // the fixture as cwd — the same inventory the steps just executed read.
  const runner = join(scratchDir, 'run-obligations.mjs');
  writeFileSync(
    runner,
    [
      "import { readFileSync } from 'node:fs';",
      'const mod = await import(process.argv[2]);',
      "const input = JSON.parse(readFileSync(0, 'utf8'));",
      'process.stdout.write(JSON.stringify(mod.buildSelectedObligations(input)));',
      '',
    ].join('\n')
  );
  const doc = JSON.parse(
    execFileSync('node', [runner, join(dir, 'scripts/ci/selected-obligations.mjs')], {
      cwd: dir,
      encoding: 'utf8',
      input: JSON.stringify(docInput),
    })
  );
  assert.deepEqual(
    validateSelectedObligations(doc),
    { ok: true, problems: [] },
    `${caseDef.name}: document must validate`
  );

  const families = [
    'workspace-tests',
    'web-test',
    'cloud-agent-next',
    'typecheck',
    'lint',
    'test-scripts',
    'test-scripts-db',
    'uts-postgres',
    'dedicated',
    'mobile',
    'extension',
  ];
  for (const family of families) {
    const expected = new Set((oracle[family] ?? new Map()).keys());
    const actual = new Set(rowsByFamily(doc, family));
    assert.deepEqual(
      actual,
      expected,
      `${caseDef.name} (${event}): ${family} parity\n` +
        `  only in document: ${[...actual].filter(id => !expected.has(id)).join(', ')}\n` +
        `  only in workflow: ${[...expected].filter(id => !actual.has(id)).join(', ')}`
    );
    // File lists on targeted rows must match the step outputs exactly.
    for (const row of doc.obligations.filter(entry => entry.family === family)) {
      const oracleExtra = oracle[family]?.get(row.id);
      if (oracleExtra?.files) {
        assert.deepEqual(
          [...(row.files ?? [])].sort(),
          [...oracleExtra.files].sort(),
          `${caseDef.name} (${event}): files for ${row.id}`
        );
      }
    }
  }
  return { doc, oracle, opts };
}

const mutateText =
  (file, append) =>
  ({ dir }) => {
    const target = join(dir, file);
    writeFileSync(target, `${readFileSync(target, 'utf8')}${append}`);
  };

const CASES = [
  {
    name: 'lockfile comment only',
    event: 'pull_request',
    mutate: mutateText('pnpm-lock.yaml', '# comment\n'),
    spot: ({ doc }) => {
      assert.ok(rowsByFamily(doc, 'dedicated').includes('dedicated/vercel-firewall-rules'));
      assert.ok(rowsByFamily(doc, 'extension').includes('extension/e2e-chrome-1/4'));
    },
  },
  {
    name: 'lockfile comment only',
    event: 'merge_group',
    mutate: mutateText('pnpm-lock.yaml', '# comment\n'),
  },
  {
    name: 'lockfile comment only',
    event: 'push',
    mutate: mutateText('pnpm-lock.yaml', '# comment\n'),
  },
  {
    name: 'lockfile integrity value',
    event: 'pull_request',
    mutate: ({ dir }) => {
      const target = join(dir, 'pnpm-lock.yaml');
      writeFileSync(target, readFileSync(target, 'utf8').replace('sha512-AAAA', 'sha512-BBBB'));
    },
  },
  {
    name: 'ci.yml only',
    event: 'pull_request',
    mutate: mutateText('.github/workflows/ci.yml', '# touched\n'),
  },
  {
    name: 'ci.yml only',
    event: 'merge_group',
    mutate: mutateText('.github/workflows/ci.yml', '# touched\n'),
  },
  { name: 'root package.json', event: 'pull_request', mutate: mutateText('package.json', '\n') },
  { name: 'root package.json', event: 'merge_group', mutate: mutateText('package.json', '\n') },
  { name: 'root tsconfig', event: 'pull_request', mutate: mutateText('tsconfig.json', '\n') },
  {
    name: 'packages/db source',
    event: 'pull_request',
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 2;\n'),
  },
  {
    name: 'packages/db source',
    event: 'merge_group',
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 2;\n'),
  },
  {
    name: 'packages/db source',
    event: 'push',
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 2;\n'),
  },
  {
    name: 'one web source',
    event: 'pull_request',
    mutate: mutateText('apps/web/src/main.ts', 'export const main2 = 2;\n'),
  },
  {
    name: 'one web source',
    event: 'merge_group',
    mutate: mutateText('apps/web/src/main.ts', 'export const main2 = 2;\n'),
  },
  {
    name: 'one web source',
    event: 'push',
    mutate: mutateText('apps/web/src/main.ts', 'export const main2 = 2;\n'),
  },
  {
    name: '31 web sources',
    event: 'pull_request',
    mutate: ({ write }) => {
      for (let i = 1; i <= 31; i++)
        write(`apps/web/src/gen-${i}.ts`, `export const gen${i} = ${i};\n`);
    },
  },
  {
    name: '31 web sources',
    event: 'merge_group',
    mutate: ({ write }) => {
      for (let i = 1; i <= 31; i++)
        write(`apps/web/src/gen-${i}.ts`, `export const gen${i} = ${i};\n`);
    },
  },
  {
    name: 'agent test plus worker-utils',
    event: 'pull_request',
    mutate: ({ dir }) => {
      writeFileSync(
        join(dir, 'services/cloud-agent-next/src/unit/example.test.ts'),
        'export const unit = 2;\n'
      );
      writeFileSync(join(dir, 'packages/worker-utils/src/index.ts'), 'export const wu = 2;\n');
    },
  },
  {
    name: 'agent unit test only',
    event: 'pull_request',
    mutate: mutateText(
      'services/cloud-agent-next/src/unit/example.test.ts',
      'export const unit2 = 2;\n'
    ),
    spot: ({ doc }) => {
      const row = doc.obligations.find(entry => entry.id === 'cloud-agent-next/unit-targeted');
      assert.ok(row, 'unit-targeted row present');
      assert.deepEqual(row.files, ['services/cloud-agent-next/src/unit/example.test.ts']);
    },
  },
  {
    name: 'agent unit test only',
    event: 'merge_group',
    mutate: mutateText(
      'services/cloud-agent-next/src/unit/example.test.ts',
      'export const unit2 = 2;\n'
    ),
  },
  {
    name: 'agent workers test only',
    event: 'pull_request',
    mutate: mutateText(
      'services/cloud-agent-next/test/integration/example.test.ts',
      'export const w2 = 2;\n'
    ),
  },
  {
    name: 'deleted web-health-check',
    event: 'pull_request',
    mutate: ({ dir }) =>
      rmSync(join(dir, 'services/web-health-check'), { recursive: true, force: true }),
  },
  {
    name: 'deleted web-health-check',
    event: 'merge_group',
    mutate: ({ dir }) =>
      rmSync(join(dir, 'services/web-health-check'), { recursive: true, force: true }),
  },
  {
    name: 'renamed web file',
    event: 'merge_group',
    mutate: ({ write, dir }) => {
      write('apps/web/src/main-renamed.ts', "export const main = 'main';\n");
      rmSync(join(dir, 'apps/web/src/main.ts'));
    },
  },
  {
    name: 'web test file only',
    event: 'pull_request',
    mutate: mutateText('apps/web/src/index.test.ts', '// touched\n'),
  },
  {
    name: 'web test file only',
    event: 'merge_group',
    mutate: mutateText('apps/web/src/index.test.ts', '// touched\n'),
  },
  {
    name: 'docs read by a web test',
    event: 'pull_request',
    mutate: mutateText('docs/api.md', 'more api\n'),
  },
  {
    name: 'docs read by a web test',
    event: 'merge_group',
    mutate: mutateText('docs/api.md', 'more api\n'),
  },
  {
    name: 'web AGENTS.md read by a web test',
    event: 'merge_group',
    mutate: mutateText('apps/web/AGENTS.md', 'more agents\n'),
    spot: ({ doc }) => {
      const dedicated = rowsByFamily(doc, 'dedicated');
      assert.ok(!dedicated.includes('dedicated/build'), 'build must not run');
      assert.ok(
        !dedicated.includes('dedicated/dependency-cycle-check'),
        'cycle check must not run'
      );
    },
  },
  {
    name: 'web AGENTS.md read by a web test',
    event: 'pull_request',
    mutate: mutateText('apps/web/AGENTS.md', 'more agents\n'),
  },
  {
    name: 'unresolvable base',
    event: 'pull_request',
    opts: { invalidBase: true },
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 3;\n'),
  },
  {
    name: 'unresolvable base',
    event: 'merge_group',
    opts: { invalidBase: true },
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 3;\n'),
  },
  {
    name: 'full mode push',
    event: 'push',
    opts: { full: true },
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 4;\n'),
  },
  {
    name: 'oxlint probe',
    event: 'pull_request',
    mutate: mutateText('tools/oxlint/plugin.mjs', '// touched\n'),
  },
  {
    name: 'oxlint probe',
    event: 'merge_group',
    mutate: mutateText('tools/oxlint/plugin.mjs', '// touched\n'),
  },
  {
    name: 'scripts/validate.mjs',
    event: 'pull_request',
    mutate: mutateText('scripts/validate.mjs', '// touched\n'),
  },
  {
    name: 'kilo-app-ci.yml',
    event: 'pull_request',
    mutate: mutateText('.github/workflows/kilo-app-ci.yml', '# touched\n'),
  },
  {
    name: 'leaf service source',
    event: 'pull_request',
    mutate: mutateText('services/leaf/src/index.ts', 'export const leaf = 2;\n'),
  },
  {
    name: 'leaf service source',
    event: 'merge_group',
    mutate: mutateText('services/leaf/src/index.ts', 'export const leaf = 2;\n'),
  },
  {
    name: 'trpc package source',
    event: 'pull_request',
    mutate: mutateText('packages/trpc/src/index.ts', 'export const trpc = 2;\n'),
  },
  {
    name: 'trpc package source, types unchanged',
    event: 'pull_request',
    opts: { typesChanged: false },
    mutate: mutateText('packages/trpc/src/index.ts', 'export const trpc = 2;\n'),
  },
  {
    name: 'mobile source',
    event: 'pull_request',
    mutate: mutateText('apps/mobile/src/index.ts', 'export const mobile = 2;\n'),
  },
  {
    name: 'extension source',
    event: 'pull_request',
    mutate: mutateText('apps/extension/src/index.ts', 'export const ext = 2;\n'),
  },
  {
    name: 'extension source',
    event: 'merge_group',
    mutate: mutateText('apps/extension/src/index.ts', 'export const ext = 2;\n'),
    spot: ({ doc }) => {
      const extension = rowsByFamily(doc, 'extension');
      assert.ok(extension.includes('extension/verify'), 'verify runs on merge_group');
      assert.ok(extension.includes('extension/build-firefox'), 'build-firefox runs on merge_group');
      assert.equal(extension.filter(id => id.startsWith('extension/e2e-chrome-')).length, 4);
    },
  },
  {
    name: 'extension source',
    event: 'push',
    mutate: mutateText('apps/extension/src/index.ts', 'export const ext = 2;\n'),
  },
  {
    name: 'app-shared source',
    event: 'merge_group',
    mutate: mutateText('packages/app-shared/src/index.ts', 'export const shared = 2;\n'),
  },
  {
    name: 'app-shared source',
    event: 'pull_request',
    mutate: mutateText('packages/app-shared/src/index.ts', 'export const shared = 2;\n'),
  },
  {
    name: 'sts source',
    event: 'pull_request',
    mutate: mutateText('services/sts/src/index.ts', 'export const sts = 2;\n'),
  },
  {
    name: 'sts repository test only',
    event: 'pull_request',
    mutate: mutateText('packages/trpc/src/data.json', '\n'),
    spot: ({ doc }) => {
      assert.deepEqual(
        rowsByFamily(doc, 'workspace-tests')
          .filter(id => id.startsWith('workspace-tests/cloudflare-sts'))
          .sort(),
        ['workspace-tests/cloudflare-sts#node-1', 'workspace-tests/cloudflare-sts#node-2']
      );
    },
  },
  {
    name: 'uts repository test only',
    event: 'merge_group',
    mutate: mutateText('packages/trpc/src/data.json', '\n'),
    spot: ({ doc }) => {
      assert.deepEqual(
        rowsByFamily(doc, 'workspace-tests')
          .filter(id => id.startsWith('workspace-tests/cloudflare-uts'))
          .sort(),
        ['workspace-tests/cloudflare-uts#repo-script']
      );
    },
  },
  {
    name: 'shared package source',
    event: 'pull_request',
    mutate: mutateText('packages/shared/src/index.ts', 'export const shared2 = 2;\n'),
    spot: ({ doc }) => {
      const db = rowsByFamily(doc, 'test-scripts-db').sort();
      assert.deepEqual(db, [
        'test-scripts-db/container-usage',
        'test-scripts-db/session-ingest-do',
        'test-scripts-db/session-ingest-pg',
        'test-scripts-db/worker-utils',
      ]);
    },
  },
  {
    name: 'container-usage-meter source',
    event: 'pull_request',
    mutate: mutateText('services/container-usage-meter/src/index.ts', 'export const meter = 2;\n'),
  },
  {
    name: 'session-ingest source',
    event: 'pull_request',
    mutate: mutateText('services/session-ingest/src/index.ts', 'export const ingest = 2;\n'),
  },
  {
    name: 'ai-gateway source',
    event: 'pull_request',
    mutate: mutateText('apps/ai-gateway/src/index.ts', 'export const gw = 2;\n'),
  },
  {
    name: 'latency-ingest source',
    event: 'pull_request',
    mutate: mutateText('services/latency-ingest/src/index.ts', 'export const latency = 2;\n'),
    spot: ({ doc }) => {
      const row = doc.obligations.find(
        entry => entry.id === 'workspace-tests/cloudflare-latency-ingest'
      );
      assert.ok(row, 'latency-ingest row present');
      assert.equal(row.profile.lane, 'fast');
    },
  },
  {
    name: 'harness-sdk source',
    event: 'pull_request',
    mutate: mutateText('packages/harness-sdk/src/index.ts', 'export const sdk = 2;\n'),
  },
  {
    name: 'browser-acl inputs',
    event: 'pull_request',
    mutate: mutateText('services/sts/sql/browser-acl/check.sql', 'select 2;\n'),
  },
  {
    name: 'firewall rules file',
    event: 'merge_group',
    mutate: mutateText('packages/web-shared/src/lib/vercel-firewall-rules.json', '{}\n'),
  },
  {
    name: 'uts source',
    event: 'push',
    mutate: mutateText('services/uts/src/index.ts', 'export const uts = 2;\n'),
  },
  {
    name: 'session-sync source',
    event: 'pull_request',
    mutate: mutateText('services/session-sync/src/index.ts', 'export const sync = 2;\n'),
  },
  {
    name: 'mobile ssh rust',
    event: 'pull_request',
    mutate: mutateText('apps/mobile/modules/kilo-ssh/rust/build.rs', '// touched\n'),
  },
  {
    name: 'KWF typecheck scope only',
    event: 'pull_request',
    opts: { scopes: ['package.json#typecheck'] },
    mutate: mutateText('.github/workflows/ci.yml', '# kwf scope\n'),
    spot: ({ doc }) => {
      assert.ok(rowsByFamily(doc, 'typecheck').includes('typecheck/trpc'), 'trpc typecheck kept');
      assert.ok(!rowsByFamily(doc, 'typecheck').includes('typecheck/web'), 'web typecheck cleared');
    },
  },
  {
    name: 'KWF both static scopes',
    event: 'pull_request',
    opts: { scopes: ['package.json#typecheck', 'package.json#lint'] },
    mutate: mutateText('apps/web/src/main.ts', 'export const mainKwf = 3;\n'),
    spot: ({ doc }) => {
      assert.equal(rowsByFamily(doc, 'typecheck').length, 0);
      assert.equal(rowsByFamily(doc, 'lint').length, 0);
    },
  },
  {
    name: 'KWF scopes on a merge group are ignored',
    event: 'merge_group',
    opts: { scopes: ['package.json#typecheck', 'package.json#lint'] },
    mutate: mutateText('apps/web/src/main.ts', 'export const mainKwf = 4;\n'),
  },
  {
    name: 'fork pull request',
    event: 'pull_request',
    opts: { fork: true },
    mutate: mutateText('apps/web/src/main.ts', 'export const mainFork = 2;\n'),
    spot: ({ doc }) => {
      assert.ok(!rowsByFamily(doc, 'dedicated').includes('dedicated/vercel-firewall-rules'));
    },
  },
  {
    name: 'firewall policy not configured',
    event: 'pull_request',
    opts: { policy: false },
    mutate: mutateText('apps/web/src/main.ts', 'export const mainPolicy = 2;\n'),
    spot: ({ doc }) => {
      assert.ok(!rowsByFamily(doc, 'dedicated').includes('dedicated/vercel-firewall-rules'));
    },
  },
  {
    name: 'reused main push',
    event: 'push',
    opts: { mainReused: true },
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 5;\n'),
    spot: ({ doc }) => {
      assert.deepEqual(doc.obligations.map(row => row.id).sort(), [
        'dedicated/format-check',
        'dedicated/repo-guards',
      ]);
    },
  },
  {
    name: 'pull request with a KWF receipt',
    event: 'pull_request',
    opts: { kwfReceipt: true },
    mutate: mutateText('packages/db/src/index.ts', 'export const db = 6;\n'),
    spot: ({ doc }) => {
      assert.ok(rowsByFamily(doc, 'dedicated').includes('dedicated/vercel-firewall-rules'));
      assert.equal(rowsByFamily(doc, 'workspace-tests').length, 0);
    },
  },
  {
    name: 'web source plus agent unit test',
    event: 'pull_request',
    mutate: ({ dir }) => {
      writeFileSync(join(dir, 'apps/web/src/main.ts'), 'export const mainCombo = 2;\n');
      writeFileSync(
        join(dir, 'services/cloud-agent-next/src/unit/example.test.ts'),
        'export const unitCombo = 2;\n'
      );
    },
  },
  {
    name: 'ci:full label',
    event: 'pull_request',
    opts: { labels: ['ci:full'] },
    mutate: mutateText(
      'services/cloud-agent-next/src/unit/example.test.ts',
      'export const unitLabel = 2;\n'
    ),
  },
  {
    name: 'ai-gateway secure proxy source',
    event: 'pull_request',
    mutate: mutateText('apps/ai-gateway-secure-proxy/src/index.ts', 'export const proxy = 2;\n'),
  },
];

// One shared fixture repository for the corpus; each case resets it to the
// base commit, applies its change and commits. Per-case tests let a mutant
// run target exactly the cases that cover its rule.
let fixture;
let fixtureRoot;
let scratchDir;
before(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'selected-obligations-'));
  scratchDir = join(fixtureRoot, 'scratch');
  mkdirSync(scratchDir, { recursive: true });
  fixture = makeFixtureRepo(fixtureRoot);
});
after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

for (const caseDef of CASES) {
  test(`parity: ${caseDef.name} (${caseDef.event})`, () => {
    const { doc, opts } = runCase(fixture, scratchDir, caseDef);
    caseDef.spot?.({ doc, opts });
  });
}

test('parity corpus size', () => {
  assert.ok(CASES.length >= 62, `expected at least 62 comparisons, defined ${CASES.length}`);
});

// ---------------------------------------------------------------------------
// Strict-input and union unit tests (no git): malformed or missing inputs
// throw; broad states ignore narrow plans; the union keeps only rows whose
// files still differ from the base.
// ---------------------------------------------------------------------------

const emptyAffected = overrides => ({
  base: 'a'.repeat(40),
  base_valid: true,
  full: false,
  reasons: [],
  full_checks: [],
  dirs: [],
  deploy_dirs: [],
  packages: [],
  test_only_dirs: [],
  test_only_packages: [],
  test_only_files: [],
  own_test_only_dirs: [],
  config_test_dirs: [],
  ...overrides,
});

const baseInput = overrides => ({
  eventName: 'pull_request',
  baseSha: 'a'.repeat(40),
  baseValid: true,
  full: false,
  fork: false,
  firewallPolicyConfigured: true,
  changedFiles: [],
  affected: emptyAffected(),
  workspaceRows: [],
  mobile: { mobile: false, lintOnly: false, trpcOnly: false, catalogs: false, forceFull: false },
  extension: { extension: false, extensionE2e: false, forceFull: false },
  ...overrides,
});

const malformedInputs = [
  ['empty object', {}, /eventName/],
  ['array input', [], /must be an object/],
  ['missing baseSha', baseInput({ baseSha: undefined }), /baseSha/],
  ['missing baseValid', baseInput({ baseValid: undefined }), /baseValid/],
  ['full as string', baseInput({ full: 'true' }), /full must be a boolean/],
  ['affected as JSON string', baseInput({ affected: '{}' }), /affected must be an object/],
  ['affected null', baseInput({ affected: null }), /affected must be an object/],
  [
    'affected missing dirs',
    baseInput({ affected: { ...emptyAffected(), dirs: undefined } }),
    /affected\.dirs/,
  ],
  [
    'affected dirs not strings',
    baseInput({ affected: emptyAffected({ dirs: [1] }) }),
    /affected\.dirs/,
  ],
  ['changedFiles as string', baseInput({ changedFiles: 'x.ts' }), /changedFiles/],
  ['changedFiles missing', baseInput({ changedFiles: undefined }), /changedFiles/],
  ['workspaceRows absent', baseInput({ workspaceRows: undefined }), /workspaceRows is required/],
  [
    'workspaceRows absent in full mode',
    baseInput({ full: true, workspaceRows: undefined }),
    /workspaceRows is required/,
  ],
  ['workspaceRows as string', baseInput({ workspaceRows: '[]' }), /workspaceRows must be an array/],
  [
    'workspaceRows malformed row',
    baseInput({ workspaceRows: [{ dir: 'x' }] }),
    /workspaceRows\[0\]\.name/,
  ],
  ['filters empty object', baseInput({ filters: {} }), /filters\.kilocode_backend is required/],
  ['filters unparseable list', baseInput({ filters: { kilocode_backend: 'true' } }), /required/],
  ['groups empty object', baseInput({ groups: {} }), /groups\.typecheck_groups/],
  ['dbSuites as string', baseInput({ dbSuites: 'x' }), /dbSuites/],
  ['cloudAgentPlan empty object', baseInput({ cloudAgentPlan: {} }), /cloudAgentPlan\.parts/],
  [
    'cloudAgentPlan invalid part',
    baseInput({ cloudAgentPlan: { parts: ['bogus-part'] } }),
    /not valid Cloud Agent parts/,
  ],
  ['mobile flag as string', baseInput({ mobile: { mobile: 'true' } }), /mobile\.mobile/],
  ['extension malformed', baseInput({ extension: { extension: 'true' } }), /extension\.extension/],
  ['priorObligations as string', baseInput({ priorObligations: 'x' }), /priorObligations/],
  [
    'priorObligations member without family',
    baseInput({
      priorObligations: { obligations: [{ id: 'workspace-tests/leaf' }] },
    }),
    /family must be one of/,
  ],
  [
    'priorObligations unknown family',
    baseInput({ priorObligations: [{ id: 'x/y', family: 'bogus' }] }),
    /family must be one of/,
  ],
  ['fork missing', baseInput({ fork: undefined }), /fork must be a boolean/],
  [
    'firewall policy missing',
    baseInput({ firewallPolicyConfigured: undefined }),
    /firewallPolicyConfigured/,
  ],
];

for (const [name, input, pattern] of malformedInputs) {
  test(`strict inputs: ${name} throws`, () => {
    assert.throws(() => buildSelectedObligations(input), pattern);
  });
}

test('strict inputs: affected.base_valid false widens even when baseValid is true', () => {
  const doc = buildSelectedObligations(
    baseInput({ affected: emptyAffected({ base_valid: false }) })
  );
  assert.equal(doc.event.baseValid, false);
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
});

test('full mode ignores caller-supplied narrow plans', () => {
  const doc = buildSelectedObligations(
    baseInput({
      full: true,
      changedFiles: ['services/leaf/src/index.ts'],
      filters: undefined,
      groups: { typecheck_groups: [], lint_groups: [] },
      cloudAgentPlan: { parts: [] },
      dbSuites: [],
      workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
    })
  );
  assert.equal(doc.event.full, true);
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
  assert.equal(rowsByFamily(doc, 'cloud-agent-next').length, 69);
  assert.ok(rowsByFamily(doc, 'typecheck').length > 0);
});

test('unknown event emits the full set and ignores narrow plans', () => {
  const doc = buildSelectedObligations(
    baseInput({
      eventName: 'made-up-event',
      changedFiles: ['services/leaf/src/index.ts'],
      cloudAgentPlan: { parts: [] },
      workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
    })
  );
  assert.equal(doc.event.full, true);
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
  assert.equal(rowsByFamily(doc, 'cloud-agent-next').length, 69);
  assert.deepEqual(validateSelectedObligations(doc), { ok: true, problems: [] });
});

test('invalid base ignores caller-supplied narrow plans', () => {
  const doc = buildSelectedObligations(
    baseInput({
      baseValid: false,
      changedFiles: ['services/leaf/src/index.ts'],
      cloudAgentPlan: { parts: [] },
      workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
    })
  );
  assert.equal(rowsByFamily(doc, 'cloud-agent-next').length, 69);
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
});

test('mobile and extension selections absent emit every identity, including on merge_group', () => {
  const doc = buildSelectedObligations(
    baseInput({ eventName: 'merge_group', mobile: undefined, extension: undefined })
  );
  assert.equal(rowsByFamily(doc, 'mobile').length, 13);
  assert.equal(rowsByFamily(doc, 'extension').length, 6);
});

test('mobile and extension absent with a reused main tree emit nothing', () => {
  const doc = buildSelectedObligations(
    baseInput({
      eventName: 'push',
      mainReused: true,
      mobile: undefined,
      extension: undefined,
      workspaceRows: undefined,
    })
  );
  assert.equal(rowsByFamily(doc, 'mobile').length, 0);
  assert.equal(rowsByFamily(doc, 'extension').length, 0);
  assert.deepEqual(doc.obligations.map(row => row.id).sort(), [
    'dedicated/format-check',
    'dedicated/repo-guards',
  ]);
});

test('extension Chrome shards gate on extensionE2e alone', () => {
  const doc = buildSelectedObligations(
    baseInput({
      extension: { extension: false, extensionE2e: true, forceFull: false },
    })
  );
  assert.deepEqual(rowsByFamily(doc, 'extension').sort(), [
    'extension/e2e-chrome-1/4',
    'extension/e2e-chrome-2/4',
    'extension/e2e-chrome-3/4',
    'extension/e2e-chrome-4/4',
  ]);
});

test('extension rows run on merge_group when selected', () => {
  const doc = buildSelectedObligations(
    baseInput({
      eventName: 'merge_group',
      extension: { extension: true, extensionE2e: false, forceFull: false },
    })
  );
  assert.deepEqual(rowsByFamily(doc, 'extension').sort(), [
    'extension/build-firefox',
    'extension/verify',
  ]);
});

test('firewall check: pull request and main push always, merge group by filter, fork and policy gate', () => {
  const withFilters = overrides =>
    buildSelectedObligations(
      baseInput({
        filters: undefined,
        changedFiles: ['README.md'],
        ...overrides,
      })
    );
  const has = doc => rowsByFamily(doc, 'dedicated').includes('dedicated/vercel-firewall-rules');
  assert.ok(has(withFilters({}))); // same-repo PR, policy configured
  assert.ok(has(withFilters({ eventName: 'push' }))); // main push
  assert.ok(!has(withFilters({ eventName: 'merge_group' }))); // filter false on merge group
  assert.ok(!has(withFilters({ fork: true }))); // fork PR
  assert.ok(!has(withFilters({ firewallPolicyConfigured: false })));
  assert.ok(!has(withFilters({ mainReused: true, workspaceRows: [] })));
  assert.ok(has(withFilters({ kwfReceiptReused: true }))); // KWF receipt does not skip it
});

test('KWF scopes clear non-trpc rows per scope on pull requests only', () => {
  const affected = emptyAffected({
    dirs: ['apps/web'],
    packages: ['web'],
    full_checks: ['typecheck', 'lint'],
  });
  const run = scopes =>
    buildSelectedObligations(
      baseInput({
        changedFiles: ['apps/web/src/main.ts'],
        affected,
        kwfVerifiedScopes: scopes,
      })
    );
  const single = run(['package.json#typecheck']);
  assert.ok(rowsByFamily(single, 'typecheck').includes('typecheck/trpc'));
  assert.ok(!rowsByFamily(single, 'typecheck').includes('typecheck/web'));
  assert.ok(rowsByFamily(single, 'lint').includes('lint/trpc'));
  const both = run(['package.json#typecheck', 'package.json#lint']);
  assert.equal(rowsByFamily(both, 'typecheck').length, 0);
  assert.equal(rowsByFamily(both, 'lint').length, 0);
  const mg = buildSelectedObligations(
    baseInput({
      eventName: 'merge_group',
      changedFiles: ['apps/web/src/main.ts'],
      affected,
      kwfVerifiedScopes: ['package.json#typecheck', 'package.json#lint'],
    })
  );
  assert.ok(rowsByFamily(mg, 'typecheck').includes('typecheck/trpc'));
  assert.ok(rowsByFamily(mg, 'typecheck').includes('typecheck/web'));
});

test('build and dependency-cycle-check do not run for a test-only web reader', () => {
  const affected = emptyAffected({
    test_only_packages: ['web'],
    test_only_files: ['apps/web/src/agents.test.ts'],
  });
  const doc = buildSelectedObligations(
    baseInput({ eventName: 'merge_group', changedFiles: ['apps/web/AGENTS.md'], affected })
  );
  const dedicated = rowsByFamily(doc, 'dedicated');
  assert.ok(!dedicated.includes('dedicated/build'));
  assert.ok(!dedicated.includes('dedicated/dependency-cycle-check'));
  assert.ok(rowsByFamily(doc, 'web-test').length > 0);
});

test('webhook callbacks run for a test-only webhook-ingest reader', () => {
  const doc = buildSelectedObligations(
    baseInput({
      changedFiles: ['services/webhook-agent-ingest/test/integration/x.test.ts'],
      affected: emptyAffected({
        test_only_packages: ['cloudflare-webhook-agent-ingest'],
        test_only_files: ['services/webhook-agent-ingest/test/integration/x.test.ts'],
      }),
    })
  );
  assert.ok(rowsByFamily(doc, 'dedicated').includes('dedicated/webhook-execution-callbacks'));
});

test('auto-routing filter selects the session-sync postgres row', () => {
  const doc = buildSelectedObligations(
    baseInput({
      changedFiles: ['services/auto-routing/src/index.ts'],
      affected: emptyAffected({ dirs: ['services/auto-routing'], packages: ['auto-routing'] }),
    })
  );
  assert.ok(rowsByFamily(doc, 'dedicated').includes('dedicated/session-sync-postgres'));
});

test('a reused main tree publishes no workspace rows even when rows are supplied', () => {
  const doc = buildSelectedObligations(
    baseInput({
      eventName: 'push',
      mainReused: true,
      workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
      mobile: undefined,
      extension: undefined,
    })
  );
  assert.equal(rowsByFamily(doc, 'workspace-tests').length, 0);
});

test('targeted Cloud Agent rows carry their files and unions merge file lists', () => {
  const plan = file => ({
    parts: ['unit-targeted'],
    targetedFiles: [file],
    targetedFromTestOnly: false,
  });
  const first = buildSelectedObligations(
    baseInput({
      changedFiles: ['services/cloud-agent-next/src/a.test.ts'],
      cloudAgentPlan: plan('services/cloud-agent-next/src/a.test.ts'),
    })
  );
  const row = first.obligations.find(entry => entry.id === 'cloud-agent-next/unit-targeted');
  assert.deepEqual(row.files, ['services/cloud-agent-next/src/a.test.ts']);

  const second = buildSelectedObligations(
    baseInput({
      changedFiles: [
        'services/cloud-agent-next/src/b.test.ts',
        'services/cloud-agent-next/src/a.test.ts',
      ],
      cloudAgentPlan: plan('services/cloud-agent-next/src/b.test.ts'),
      priorObligations: first,
    })
  );
  const merged = second.obligations.find(entry => entry.id === 'cloud-agent-next/unit-targeted');
  assert.deepEqual(merged.files, [
    'services/cloud-agent-next/src/a.test.ts',
    'services/cloud-agent-next/src/b.test.ts',
  ]);
});

test('union drops earlier rows whose files no longer differ from the base', () => {
  const first = buildSelectedObligations(
    baseInput({
      eventName: 'merge_group',
      changedFiles: ['services/leaf/src/index.ts'],
      workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
    })
  );
  assert.ok(rowsByFamily(first, 'workspace-tests').includes('workspace-tests/leaf'));
  // Entry two reverts entry one: the cumulative diff is empty.
  const reverted = buildSelectedObligations(
    baseInput({
      eventName: 'merge_group',
      changedFiles: [],
      workspaceRows: [],
      priorObligations: first,
    })
  );
  assert.equal(rowsByFamily(reverted, 'workspace-tests').length, 0);
  // The file still differs: the row survives as an earlier-entry obligation.
  const survived = buildSelectedObligations(
    baseInput({
      eventName: 'merge_group',
      changedFiles: ['services/leaf/src/index.ts', 'docs/other.md'],
      workspaceRows: [],
      priorObligations: first,
    })
  );
  const row = survived.obligations.find(entry => entry.id === 'workspace-tests/leaf');
  assert.ok(row);
  assert.equal(row.reason, 'earlier-queue-entry');
});

test('full mode replaces earlier file rows', () => {
  const related = buildSelectedObligations(
    baseInput({
      changedFiles: ['apps/web/src/main.ts'],
      affected: emptyAffected({ dirs: ['apps/web'], packages: ['web'] }),
    })
  );
  assert.ok(rowsByFamily(related, 'web-test').some(id => id.startsWith('web-test/file:')));
  const full = buildSelectedObligations(
    baseInput({
      full: true,
      changedFiles: ['apps/web/src/main.ts'],
      priorObligations: related,
    })
  );
  const web = rowsByFamily(full, 'web-test');
  assert.equal(web.length, 36);
  assert.ok(web.every(id => id.startsWith('web-test/shard-')));
});

test('lane metadata: fast rows, isolated rows and kilo-extension execution', () => {
  const doc = buildSelectedObligations(
    baseInput({
      workspaceRows: [
        { name: 'cloudflare-latency-ingest', dir: 'services/latency-ingest', fast: true },
        { name: 'kilo-mcp', dir: 'services/kilo-mcp' },
        { name: 'kilo-extension', dir: 'apps/extension' },
        { name: 'leaf', dir: 'services/leaf' },
      ],
    })
  );
  const laneOf = id => doc.obligations.find(row => row.id === id)?.profile;
  assert.equal(laneOf('workspace-tests/cloudflare-latency-ingest').lane, 'fast');
  assert.equal(laneOf('workspace-tests/kilo-mcp').lane, 'isolated');
  assert.equal(laneOf('workspace-tests/kilo-extension#shard-1').lane, 'isolated');
  assert.equal(laneOf('workspace-tests/kilo-extension#shard-1').executesTests, false);
  assert.equal(laneOf('workspace-tests/leaf').lane, 'normal');

  const mg = buildSelectedObligations(
    baseInput({
      eventName: 'merge_group',
      workspaceRows: [{ name: 'kilo-extension', dir: 'apps/extension' }],
    })
  );
  const mgRow = mg.obligations.find(row => row.id === 'workspace-tests/kilo-extension#shard-1');
  assert.equal(mgRow.profile.executesTests, undefined);
});

test('validator rejects malformed files and executesTests metadata', () => {
  const doc = buildSelectedObligations(baseInput({}));
  const tampered = {
    ...doc,
    obligations: doc.obligations.map(row =>
      row.id === 'dedicated/format-check'
        ? { ...row, profile: { ...row.profile, executesTests: 'no' }, files: [1] }
        : row
    ),
  };
  const result = validateSelectedObligations(tampered);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.includes('executesTests')));
  assert.ok(result.problems.some(problem => problem.includes('files must be strings')));
});

test('CLI prints the document, --check validates it, and bad input exits 1', () => {
  const input = baseInput({
    changedFiles: ['services/leaf/src/index.ts'],
    workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
  });
  const printed = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(printed.status, 0, printed.stderr);
  const doc = JSON.parse(printed.stdout);
  assert.deepEqual(validateSelectedObligations(doc), { ok: true, problems: [] });

  const checked = spawnSync(process.execPath, [scriptPath, '--check'], {
    input: printed.stdout,
    encoding: 'utf8',
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout.trim(), 'ok');

  const tampered = {
    ...doc,
    obligations: doc.obligations.map(row =>
      row.id === 'workspace-tests/leaf' ? { ...row, reason: 'bogus' } : row
    ),
  };
  const rejected = spawnSync(process.execPath, [scriptPath, '--check'], {
    input: JSON.stringify(tampered),
    encoding: 'utf8',
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /unknown reason/);

  for (const garbage of ['not json', '{}', '']) {
    const failed = spawnSync(process.execPath, [scriptPath], {
      input: garbage,
      encoding: 'utf8',
    });
    assert.equal(failed.status, 1, `input ${JSON.stringify(garbage)} must fail`);
  }
});

test('the document carries no speculative base and counts match rows', () => {
  const doc = buildSelectedObligations({
    ...baseInput({ eventName: 'merge_group', changedFiles: ['docs/x.md'] }),
    previousSpeculativeBaseSha: 'c'.repeat(40),
    eventBaseSha: 'c'.repeat(40),
  });
  assert.equal(doc.event.baseSha, 'a'.repeat(40));
  assert.ok(!('previousSpeculativeBaseSha' in doc.event));
  assert.equal(doc.summary.total, doc.obligations.length);
  assert.equal(
    Object.values(doc.summary.counts).reduce((sum, n) => sum + n, 0),
    doc.obligations.length
  );
});
