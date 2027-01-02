import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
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

import {
  EXTENSION_IDENTITIES,
  MOBILE_IDENTITIES,
  MOBILE_RELATED_MAX_FILES,
  MOBILE_RELATED_MAX_GUARD_FILES,
  MOBILE_RELATED_SHARD_COUNT,
} from './full-inventory.mjs';
import {
  FULL_WEB_SHARDS,
  MAX_RELATED_WEB_SHARDS,
  WEB_SOURCE_GUARD_TESTS,
  evaluateFilters,
  matchesFilterPattern,
} from './match-path-filters.mjs';
import { discoverMobileFsReadingTestPaths } from './mobile-fs-reading-tests.mjs';
import { isMobileRelatedSourceFile } from './mobile-related-input.mjs';
import { buildSelectedObligations, rowsByFamily } from './selected-obligations.mjs';
import {
  GHA_DELEGATED_CI_OBLIGATIONS,
  POLICY_FILE_RE,
  buildNativePlan,
  validateNativePlan,
} from './kwf-plan.mjs';
import { resolveTaskCommand } from './kwf-task.mjs';
import {
  computeWebShardProfiles,
  discoverWebTestFiles,
  globToRegExp,
  normalizeRootDirTags,
} from './web-test-partition.mjs';
import webTestShards from '../../scripts/ci/web-test-timing-shards.cjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRepo = rel => readFileSync(join(repoRoot, rel), 'utf8');

function addWebShardPartitionFixture(write) {
  write('apps/web/jest.config.ts', readRepo('apps/web/jest.config.ts'));
  write(
    'packages/db/database-backed-suites.json',
    readRepo('packages/db/database-backed-suites.json')
  );
  write('scripts/ci/web-test-timing-shards.cjs', readRepo('scripts/ci/web-test-timing-shards.cjs'));
  write('scripts/ci/web-test-db-detection.cjs', readRepo('scripts/ci/web-test-db-detection.cjs'));
  write(
    'apps/web/src/tests/setup/timing-sequencer.cjs',
    readRepo('apps/web/src/tests/setup/timing-sequencer.cjs')
  );
  write(
    'apps/web/src/tests/setup/db-test-detection.cjs',
    readRepo('apps/web/src/tests/setup/db-test-detection.cjs')
  );
  write('apps/ai-gateway/src/index.test.ts', 'export const test = true;\n');
  write('apps/web/src/integration/db-1.integration.test.ts', 'export const dbTest = true;\n');
  for (let index = 0; index < 12; index++) {
    write(`apps/web/src/lib/pure-${index}.test.ts`, `export const pure = ${index};\n`);
  }
}
const MOB_TEXT = readRepo('.github/workflows/kilo-app-ci.yml');
const EXT_TEXT = readRepo('.github/workflows/extension-ci.yml');

const AFFECTED_SCRIPT = join(repoRoot, 'scripts/affected-workspaces.mjs');
const WORKSPACE_SCRIPT = join(repoRoot, 'scripts/changed-workspaces.sh');

function stepRunBlock(text, id) {
  const lines = text.split('\n');
  const idIdx = lines.findIndex(line => line.trim() === `id: ${id}`);
  assert.notEqual(idIdx, -1, `step ${id} not found`);
  let runIdx = -1;
  for (let i = idIdx + 1; i < lines.length; i++) {
    if (/^ {6}- /.test(lines[i])) break;
    if (/^\s+run: \|/.test(lines[i])) {
      runIdx = i;
      break;
    }
  }
  assert.notEqual(runIdx, -1, `step ${id} has no run block`);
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
  assert.ok(block.length > 0, `step ${id} run block is empty`);
  return `${block.join('\n')}\n`;
}

function parseExtensionPatterns() {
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
  return patterns;
}

const EXT_PATTERNS = parseExtensionPatterns();
const MOB_DETECT_STEP = stepRunBlock(MOB_TEXT, 'detect');

const FIXTURE_WORKSPACES = [
  ['apps/web', 'web', ['@kilocode/shared', '@kilocode/db', '@kilocode/web-shared']],
  ['apps/mobile', 'kilo-app', ['@kilocode/app-shared', '@kilocode/trpc']],
  ['apps/extension', 'kilo-extension', ['@kilocode/app-shared']],
  ['packages/shared', '@kilocode/shared', []],
  ['packages/web-shared', '@kilocode/web-shared', ['@kilocode/shared']],
  ['packages/db', '@kilocode/db', ['@kilocode/shared']],
  ['packages/app-shared', '@kilocode/app-shared', []],
  ['packages/worker-utils', '@kilocode/worker-utils', []],
  ['packages/trpc', '@kilocode/trpc', []],
  ['services/cloud-agent-next', 'cloud-agent-next', ['@kilocode/worker-utils']],
  [
    'services/container-usage-meter',
    'container-usage-meter',
    ['@kilocode/worker-utils', '@kilocode/shared'],
  ],
  ['services/session-ingest', 'cloudflare-session-ingest', ['@kilocode/shared']],
  ['services/web-health-check', 'web-health-check', []],
  ['services/latency-ingest', 'cloudflare-latency-ingest', []],
  ['services/session-sync', 'cloudflare-session-sync', []],
  ['services/sts', 'cloudflare-sts', []],
  ['services/uts', 'cloudflare-uts', []],
  ['services/kilo-mcp', 'kilo-mcp', []],
  ['services/github-egress', '@kilocode/github-egress', []],
  ['services/auto-routing-benchmark', 'auto-routing-benchmark', []],
];

const COPIED_SCRIPTS = [
  'scripts/affected-workspaces.mjs',
  'scripts/validate.mjs',
  'scripts/changed-dependencies.mjs',
  'scripts/changed-workspaces.sh',
  'scripts/ci/resolve-base-sha.mjs',
];

const MOBILE_FS_GUARD_TESTS = [
  'apps/mobile/scripts/babel-plugin-lucide-icons.test.ts',
  'apps/mobile/src/lib/case-guard.test.ts',
  'apps/mobile/src/lib/form-sheet-contract.test.ts',
  'apps/mobile/src/lib/vitest-project-coverage.test.ts',
];

function makeFixture(root, { linkNodeModules = true, withLockfile = false } = {}) {
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  const write = (rel, body) => {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  for (const rel of COPIED_SCRIPTS) write(rel, readRepo(rel));
  const modules = join(repoRoot, 'node_modules');
  if (linkNodeModules && existsSync(modules)) {
    symlinkSync(modules, join(dir, 'node_modules'), 'dir');
  }
  write('.gitignore', 'node_modules\n');
  write(
    'package.json',
    `${JSON.stringify(
      {
        name: 'kilocode-monorepo',
        private: true,
        packageManager: 'pnpm@11.1.2',
        scripts: {},
      },
      null,
      2
    )}\n`
  );
  if (withLockfile) {
    write(
      'pnpm-lock.yaml',
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/harness-sdk: {}\nsnapshots: {}\npackages: {}\n"
    );
  }
  write(
    'pnpm-workspace.yaml',
    `packages:\n${FIXTURE_WORKSPACES.map(([ws]) => `  - '${ws}'`).join('\n')}\n`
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
    write(`${wsDir}/src/index.test.ts`, `export const test = ${JSON.stringify(name)};\n`);
    write(`${wsDir}/tsconfig.json`, `${JSON.stringify({ files: [] })}\n`);
  }
  for (const rel of MOBILE_FS_GUARD_TESTS) {
    write(
      rel,
      "import { readFileSync } from 'node:fs';\nconst source = readFileSync('src/index.ts', 'utf8');\n"
    );
  }
  write('apps/web/src/main.ts', "export const main = 'main';\n");
  write('docs/note.md', '# note\n');
  write('packages/db/src/index.ts', "export const db = 'db';\n");
  write('services/cloud-agent-next/src/unit/example.test.ts', 'export const unit = true;\n');
  write('.github/workflows/ci.yml', '# fixture ci\n');
  write('scripts/ci/kwf-plan.mjs', '// fixture planner\n');

  const git = args =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const originDir = join(root, 'origin.git');
  git(['init', '--bare', '--quiet', originDir]);
  execFileSync('git', ['-C', originDir, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
  git(['remote', 'add', 'origin', originDir]);
  git(['push', '--quiet', 'origin', 'main']);
  git(['fetch', '--quiet', 'origin']);
  const base = git(['rev-parse', 'HEAD']).trim();
  return { dir, base, git };
}

function runAffected(dir, base, full) {
  const args = full ? ['--full', base] : [base];
  const out = execFileSync(process.execPath, [AFFECTED_SCRIPT, ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

function runWorkspaceRows(dir, base, affected, filters, event, effectiveFull, ttscMissing) {
  const args = [];
  if (effectiveFull) args.push('--all');
  for (const workspaceDir of affected.test_only_dirs ?? []) {
    args.push('--include', workspaceDir);
  }
  args.push('--exclude', 'services/cloud-agent-next');
  args.push('--exclude', 'apps/web');
  args.push('--exclude', 'apps/mobile');
  if (event !== 'merge_group') args.push('--exclude', 'apps/extension');
  if (filters.harness_sdk === 'true' || ttscMissing) {
    args.push('--exclude', 'packages/harness-sdk');
  }
  const out = execFileSync('bash', [WORKSPACE_SCRIPT, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'merge_group',
      BASE_SHA: base,
      AFFECTED: JSON.stringify(affected),
    },
  });
  return JSON.parse(out || '[]');
}

function parseOutputFile(file) {
  const outputs = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const eq = line.indexOf('=');
    outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
}

function runMobileDetect(dir, scratchDir, { event, base, headSha, forceFull }) {
  const stepFile = join(scratchDir, 'mobile-detect.sh');
  writeFileSync(stepFile, MOB_DETECT_STEP);
  const outFile = join(scratchDir, 'mobile-output.txt');
  writeFileSync(outFile, '');
  const eventPath = join(scratchDir, 'mobile-event.json');
  writeFileSync(
    eventPath,
    JSON.stringify({
      before: base,
      pull_request: { base: { sha: base }, head: { sha: headSha } },
    })
  );
  execFileSync('bash', ['-e', stepFile], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: outFile,
      GITHUB_EVENT_NAME: event,
      GITHUB_EVENT_PATH: eventPath,
      PR_BASE_SHA: event === 'pull_request' ? base : '',
      PUSH_BEFORE_SHA: event === 'push' ? base : '',
      MERGE_GROUP_BASE_SHA: event === 'merge_group' ? base : '',
      MERGE_GROUP_BASE_REF: event === 'merge_group' ? 'refs/heads/main' : '',
      MERGE_GROUP_FETCH_FILTER: '',
      MAIN_REUSED: 'false',
      FORCE_FULL: forceFull ? 'true' : 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseOutputFile(outFile);
}

function extensionSelection(changedFiles, event, forceFull) {
  if (forceFull) return { extension: true, extensionE2e: true, forceFull: true };
  const hit = name =>
    changedFiles.some(file =>
      EXT_PATTERNS[name].some(pattern => matchesFilterPattern(file, pattern))
    );
  const runtime = changedFiles.some(
    file =>
      file.startsWith('packages/cloud-agent-sdk/src/') &&
      !file.startsWith('packages/cloud-agent-sdk/src/__fixtures__/') &&
      file !== 'packages/cloud-agent-sdk/src/test-helpers.ts' &&
      !file.endsWith('.test.ts')
  );
  return {
    extension: hit('extension'),
    extensionE2e: hit('extension_e2e') || runtime,
    forceFull: false,
  };
}

function normalizeSuites(plan) {
  return Object.fromEntries(plan.suites.map(suite => [suite.name, suite]));
}

function suiteTaskObligations(plan, suiteName) {
  return [
    ...new Set(
      plan.tasks.filter(task => task.suite === suiteName).flatMap(task => task.obligations)
    ),
  ].sort();
}

function expectedCiObligations(doc, filters) {
  const ids = doc.obligations
    .filter(row => row.family !== 'mobile' && row.family !== 'extension')
    .map(row => row.id)
    .filter(id => !GHA_DELEGATED_CI_OBLIGATIONS.includes(id) && !id.startsWith('web-test/file:'));
  const relatedFiles = doc.obligations
    .filter(row => row.family === 'web-test' && row.id.startsWith('web-test/file:'))
    .map(row => row.id.slice('web-test/file:'.length));
  if (relatedFiles.length > 0) {
    const parsed = Number.parseInt(filters?.web_test_shard_count ?? '', 10);
    const requested =
      Number.isInteger(parsed) && parsed >= 1 ? Math.min(MAX_RELATED_WEB_SHARDS, parsed) : 1;
    for (let shard = 1; shard <= requested; shard++) {
      ids.push(`web-test/related-shard-${shard}/${requested}`);
    }
  }
  return ids.sort();
}

const CASES = [
  {
    name: 'docs-only pull request',
    event: 'pull_request',
    mutate: { 'docs/note.md': '# changed\n' },
  },
  {
    name: 'apps/web pull request',
    event: 'pull_request',
    mutate: { 'apps/web/src/main.ts': 'export const main = 2;\n' },
  },
  {
    name: 'apps/mobile pull request',
    event: 'pull_request',
    mutate: { 'apps/mobile/src/index.ts': 'export const mobile = 2;\n' },
    spot: plan => {
      const typecheck = plan.tasks.find(task => task.input.kind === 'mobile-typecheck');
      assert.equal(typecheck.input.trpcOnly, false);
      for (const kind of ['mobile-typecheck', 'mobile-lint', 'mobile-check-unused']) {
        const task = plan.tasks.find(entry => entry.input.kind === kind);
        assert.equal(
          Object.hasOwn(task.input, 'probeBase'),
          false,
          `${kind} runs the full check for a direct app change`
        );
      }
    },
  },
  {
    name: 'apps/extension pull request',
    event: 'pull_request',
    mutate: { 'apps/extension/src/index.ts': 'export const ext = 2;\n' },
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.equal(suites['extension-ci'].disposition, 'unsupported');
      const hosted = plan.tasks.filter(
        task => task.suite === 'extension-ci' && task.profile === 'hosted'
      );
      assert.equal(hosted.length, 4, 'all four Chrome e2e shards are explicit hosted tasks');
      for (const task of hosted) {
        assert.equal(task.input.kind, 'extension-e2e-shard');
      }
      const buildFirefox = plan.tasks.find(
        task => task.key === 'extension-ci/extension/build-firefox'
      );
      const verify = plan.tasks.find(task => task.key === 'extension-ci/extension/verify');
      assert.ok(buildFirefox, 'Firefox build is its own task');
      assert.ok(verify, 'verify is its own task');
      assert.deepEqual(buildFirefox.obligations, ['extension/build-firefox']);
      assert.deepEqual(verify.obligations, ['extension/verify']);
      assert.equal(buildFirefox.input.kind, 'extension-build-firefox');
      assert.equal(verify.input.kind, 'extension-verify');
      assert.equal(buildFirefox.profile, 'normal');
      assert.equal(verify.profile, 'normal');
      assert.deepEqual(buildFirefox.requires, []);
      assert.deepEqual(verify.requires, []);
    },
  },
  {
    name: 'packages/db and cloud-agent merge group',
    event: 'merge_group',
    mutate: {
      'packages/db/src/index.ts': 'export const db = 2;\n',
      'services/cloud-agent-next/src/unit/example.test.ts': 'export const unit = 2;\n',
    },
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.equal(suites['kilo-mcp-catalog'].disposition, 'not_applicable');
      assert.deepEqual(suites['kilo-mcp-catalog'].obligations, []);
      const agentTasks = plan.tasks.filter(
        task => task.suite === 'ci' && task.input.kind === 'cloud-agent-row'
      );
      assert.ok(agentTasks.length > 0, 'Cloud Agent obligations map to cloud-agent-row tasks');
      for (const task of agentTasks) {
        assert.ok(task.input.row.length > 0);
      }
    },
  },
  {
    name: 'mobile tRPC-only pull request',
    event: 'pull_request',
    mutate: { 'packages/trpc/src/index.ts': 'export const trpc = 2;\n' },
    spot: plan => {
      const obligations = normalizeSuites(plan)['kilo-app-ci'].obligations;
      assert.ok(obligations.includes('mobile/mobile-typecheck'));
      assert.ok(obligations.includes('mobile/mobile-lint'));
      assert.ok(obligations.includes('mobile/check-unused'));
      assert.ok(!obligations.some(id => id.startsWith('mobile/mobile-test-')));
      assert.ok(!obligations.includes('mobile/i18n-leftover'));
      const typecheck = plan.tasks.find(task => task.input.kind === 'mobile-typecheck');
      assert.equal(typecheck.input.trpcOnly, true);
      for (const kind of ['mobile-typecheck', 'mobile-lint', 'mobile-check-unused']) {
        const task = plan.tasks.find(entry => entry.input.kind === kind);
        assert.equal(
          task.input.probeBase,
          plan.baseSha,
          `${kind} probes the declaration program against the base`
        );
      }
    },
  },
  {
    name: 'CI planner self-modification pull request',
    event: 'pull_request',
    mutate: { 'scripts/ci/kwf-plan.mjs': '// touched planner\n' },
    catalog: ['catalog/pr'],
    spot: plan => {
      const suites = normalizeSuites(plan);
      for (const identity of MOBILE_IDENTITIES) {
        assert.ok(
          suites['kilo-app-ci'].obligations.includes(`mobile/${identity}`),
          `conservative full mobile obligation ${identity}`
        );
      }
      assert.deepEqual(
        suites['extension-ci'].obligations,
        [],
        'planner policy changes without extension inputs do not select hosted e2e'
      );
      for (let shard = 1; shard <= FULL_WEB_SHARDS.length; shard++) {
        assert.ok(
          suites.ci.obligations.includes(`web-test/shard-${shard}`),
          `conservative full web shard ${shard}`
        );
      }
      for (const obligation of GHA_DELEGATED_CI_OBLIGATIONS) {
        assert.ok(
          !suites.ci.obligations.includes(obligation),
          `delegated obligation ${obligation} stays enforced by GHA`
        );
      }
      assert.ok(suites.ci.obligations.includes('uts-postgres/identity-store-1'));
      assert.equal(suites.ci.disposition, 'execute');
      assert.equal(suites['extension-ci'].disposition, 'not_applicable');
      assert.equal(suites['kilo-mcp-catalog'].disposition, 'execute');
      assert.deepEqual(suites['kilo-mcp-catalog'].obligations, ['catalog/pr']);
    },
  },
  {
    name: 'changed-workspaces policy file pull request',
    event: 'pull_request',
    mutate: { 'scripts/changed-workspaces.sh': '#!/usr/bin/env bash\n# touched\n' },
    catalog: ['catalog/pr'],
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.equal(suites['kilo-app-ci'].obligations.length, MOBILE_IDENTITIES.length);
      assert.deepEqual(suites['extension-ci'].obligations, []);
      assert.equal(
        suites.ci.obligations.filter(id => id.startsWith('web-test/shard-')).length,
        FULL_WEB_SHARDS.length
      );
    },
  },
  {
    name: 'forceFull merge group has no catalog PR obligation',
    event: 'merge_group',
    forceFull: true,
    mutate: { 'packages/db/src/index.ts': 'export const db = 3;\n' },
    catalog: [],
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.equal(suites['kilo-mcp-catalog'].disposition, 'not_applicable');
      assert.deepEqual(suites['kilo-mcp-catalog'].obligations, []);
      assert.ok(!plan.tasks.some(task => task.suite === 'kilo-mcp-catalog'));
    },
  },
  {
    name: 'forceFull main push',
    event: 'push',
    forceFull: true,
    mutate: { 'packages/db/src/index.ts': 'export const db = 3;\n' },
    catalog: [],
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.equal(suites['kilo-app-ci'].obligations.length, MOBILE_IDENTITIES.length);
      assert.equal(suites['extension-ci'].obligations.length, EXTENSION_IDENTITIES.length);
      assert.equal(
        suites.ci.obligations.filter(id => id.startsWith('web-test/shard-')).length,
        FULL_WEB_SHARDS.length
      );
      assert.equal(suites['kilo-mcp-catalog'].disposition, 'not_applicable');
      assert.deepEqual(suites['kilo-mcp-catalog'].obligations, []);
      const packedBins = plan.tasks.filter(
        task => task.input.kind === 'workspace-packed-bin' && task.input.bin
      );
      assert.ok(packedBins.length > 0, 'full plan packs workspace rows into bins');
      for (const task of packedBins) {
        for (const member of task.input.members) {
          assert.ok(
            member.lane === 0 || member.lane === 1,
            `${task.key} preserves lane for ${member.name}`
          );
        }
      }
      assert.ok(
        packedBins.some(task => task.input.members.some(member => member.lane === 1)),
        'two-lane bins keep their second lane'
      );
    },
  },
  {
    name: 'session-named app file stays incremental',
    event: 'pull_request',
    mutate: { 'apps/mobile/src/components/session-list.tsx': 'export const sessionList = [];\n' },
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.ok(
        !MOBILE_IDENTITIES.every(id => suites['kilo-app-ci'].obligations.includes(`mobile/${id}`)),
        'session-named mobile component does not force full mobile planning'
      );
      assert.equal(
        suites.ci.obligations.filter(id => id.startsWith('web-test/shard-')).length,
        0,
        'session-named mobile component does not force full web planning'
      );
      assert.deepEqual(suites['kilo-mcp-catalog'].obligations, []);
    },
  },
  {
    name: 'catalog PR',
    event: 'pull_request',
    mutate: { 'apps/web/src/routers/example.ts': 'export const router = {};\n' },
    catalog: ['catalog/pr'],
    spot: plan => {
      const suites = normalizeSuites(plan);
      assert.equal(suites['kilo-mcp-catalog'].disposition, 'execute');
      const task = plan.tasks.find(entry => entry.suite === 'kilo-mcp-catalog');
      assert.deepEqual(task.input, { kind: 'catalog-pr', catalog: true, tooling: false });
    },
  },
];

let fixture;
let scratchDir;

before(() => {
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-'));
  scratchDir = join(root, 'scratch');
  mkdirSync(scratchDir, { recursive: true });
  fixture = makeFixture(root);
});

after(() => {
  if (fixture) rmSync(dirname(fixture.dir), { recursive: true, force: true });
});

for (const caseDef of CASES) {
  test(`plan parity: ${caseDef.name}`, () => {
    const { dir, base, git } = fixture;
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    for (const [rel, body] of Object.entries(caseDef.mutate)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', caseDef.name]);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    git(['push', '--quiet', 'origin', '+HEAD:refs/heads/case-head']);
    const changedFiles = git(['diff', '--no-renames', '--name-only', '-z', base, headSha])
      .split('\0')
      .filter(Boolean);

    const policyChanged = changedFiles.some(file => POLICY_FILE_RE.test(file));
    const effectiveFull = caseDef.forceFull === true || policyChanged;
    const input = {
      version: 1,
      event: caseDef.event,
      repo: 'Kilo-Org/cloud',
      testedSha: headSha,
      baseSha: base,
      policySha: base,
      ...(caseDef.event === 'pull_request' ? { prNumber: 1 } : {}),
      ...(caseDef.event === 'merge_group' ? { mergeGroupBaseSha: 'c'.repeat(40) } : {}),
      ...(caseDef.forceFull ? { forceFull: true } : {}),
    };
    const plan = buildNativePlan(input, { cwd: dir, policyRoot: repoRoot });
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    assert.equal(plan.version, 1);
    assert.equal(plan.testedSha, headSha);
    assert.equal(plan.baseSha, base);
    assert.equal(plan.policySha, base);

    // Independent oracle: run the workflow change-detection pieces and feed
    // their outputs to buildSelectedObligations().
    const affected = runAffected(dir, base, effectiveFull);
    const filters = evaluateFilters({
      changedFiles,
      baseValid: effectiveFull ? false : true,
      mainReused: false,
      full: effectiveFull,
      eventName: caseDef.event,
    });
    const ttscMissing = caseDef.event === 'push';
    const workspaceRows = runWorkspaceRows(
      dir,
      base,
      affected,
      filters,
      caseDef.event,
      effectiveFull,
      ttscMissing
    );
    const mobileOut = runMobileDetect(dir, scratchDir, {
      event: caseDef.event,
      base,
      headSha,
      forceFull: caseDef.forceFull === true,
    });
    const mobileInput = {
      mobile: mobileOut.mobile === 'true',
      lintOnly: mobileOut.lint_only === 'true',
      trpcOnly: mobileOut.trpc_only === 'true',
      catalogs: mobileOut.catalogs === 'true',
      forceFull: effectiveFull,
    };
    if (
      !effectiveFull &&
      caseDef.event === 'pull_request' &&
      mobileInput.mobile &&
      !mobileInput.lintOnly &&
      !mobileInput.trpcOnly &&
      changedFiles.length > 0 &&
      changedFiles.length <= MOBILE_RELATED_MAX_FILES &&
      changedFiles.every(file => isMobileRelatedSourceFile(file) && existsSync(join(dir, file)))
    ) {
      let guardFiles = null;
      try {
        guardFiles = discoverMobileFsReadingTestPaths(join(dir, 'apps', 'mobile')).map(
          file => `apps/mobile/${file}`
        );
      } catch {
        guardFiles = null;
      }
      if (guardFiles && guardFiles.length <= MOBILE_RELATED_MAX_GUARD_FILES) {
        mobileInput.testMode = 'related';
        mobileInput.testFiles = [...changedFiles].sort();
        mobileInput.testGuardFiles = guardFiles;
      }
    }
    const extensionInput = extensionSelection(
      changedFiles,
      caseDef.event,
      caseDef.forceFull === true
    );
    const expectedDoc = buildSelectedObligations({
      eventName: caseDef.event,
      baseSha: base,
      headSha,
      baseValid: true,
      full: effectiveFull,
      extensionFull: caseDef.forceFull === true,
      mainReused: false,
      kwfReceiptReused: false,
      fork: false,
      firewallPolicyConfigured: true,
      changedFiles,
      affected,
      filters,
      kwfVerifiedScopes: [],
      labels: [],
      ttscPluginMissing: ttscMissing,
      workspaceRows,
      mobile: mobileInput,
      extension: extensionInput,
    });

    const expectedCi = expectedCiObligations(expectedDoc, filters);
    const expectedMobile = rowsByFamily(expectedDoc, 'mobile').sort();
    const expectedExtension = rowsByFamily(expectedDoc, 'extension').sort();
    const expectedCatalog = caseDef.catalog ?? [];
    const suites = normalizeSuites(plan);
    assert.deepEqual(suites.ci.obligations, expectedCi);
    assert.deepEqual(suites['kilo-app-ci'].obligations, expectedMobile);
    assert.deepEqual(suites['extension-ci'].obligations, expectedExtension);
    assert.deepEqual(suites['kilo-mcp-catalog'].obligations, expectedCatalog);

    for (const [suiteName, expected] of [
      ['ci', expectedCi],
      ['kilo-app-ci', expectedMobile],
      ['extension-ci', expectedExtension],
      ['kilo-mcp-catalog', expectedCatalog],
    ]) {
      assert.deepEqual(
        suiteTaskObligations(plan, suiteName),
        [...expected].sort(),
        `${caseDef.name}: task obligations cover suite ${suiteName} exactly`
      );
      const suiteTasks = plan.tasks.filter(task => task.suite === suiteName);
      const expectedDisposition =
        expected.length === 0
          ? 'not_applicable'
          : suiteTasks.some(task => ['isolated', 'hosted'].includes(task.profile))
            ? 'unsupported'
            : 'execute';
      assert.equal(
        suites[suiteName].disposition,
        expectedDisposition,
        `${caseDef.name}: suite ${suiteName} disposition`
      );
    }
    for (const obligation of GHA_DELEGATED_CI_OBLIGATIONS) {
      assert.ok(
        !plan.tasks.some(task => task.obligations.includes(obligation)),
        `${caseDef.name}: delegated obligation ${obligation} has no native task`
      );
    }
    const allTaskObligations = plan.tasks.flatMap(task => task.obligations);
    assert.equal(
      new Set(allTaskObligations).size,
      allTaskObligations.length,
      `${caseDef.name}: no obligation is covered twice`
    );
    assert.equal(
      plan.tasks.length,
      new Set(plan.tasks.map(task => task.key)).size,
      `${caseDef.name}: task keys are unique`
    );
    caseDef.spot?.(plan);
  });
}

test('mobile planning reuses the single affected-workspaces pass for the tRPC projection', () => {
  const { dir, base, git } = fixture;
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-mobile-pass-'));
  const policyRoot = join(root, 'policy');
  const callLog = join(root, 'affected-calls.log');
  try {
    mkdirSync(join(policyRoot, 'scripts'), { recursive: true });
    symlinkSync(join(repoRoot, '.github'), join(policyRoot, '.github'));
    writeFileSync(
      join(policyRoot, 'scripts/affected-workspaces.real.mjs'),
      readRepo('scripts/affected-workspaces.mjs')
    );
    writeFileSync(
      join(policyRoot, 'scripts/changed-workspaces.sh'),
      readRepo('scripts/changed-workspaces.sh')
    );
    writeFileSync(
      join(policyRoot, 'scripts/affected-workspaces.mjs'),
      `import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
execFileSync(
  process.execPath,
  [join(import.meta.dirname, 'affected-workspaces.real.mjs'), ...process.argv.slice(2)],
  { stdio: 'inherit' }
);
`
    );
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, 'packages/trpc/src/index.ts');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const trpc = 2;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'trpc only change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 13,
      },
      { cwd: dir, policyRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const calls = readFileSync(callLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    assert.deepEqual(
      calls,
      [[base, '--also-omit-reader-edge', 'apps/mobile:packages/trpc']],
      'planner runs affected-workspaces exactly once with the projection flag'
    );
    const obligations = normalizeSuites(plan)['kilo-app-ci'].obligations;
    assert.ok(obligations.includes('mobile/mobile-typecheck'));
    assert.ok(obligations.includes('mobile/mobile-lint'));
    assert.ok(obligations.includes('mobile/check-unused'));
    assert.ok(!obligations.some(id => id.startsWith('mobile/mobile-test-')));
    assert.ok(!obligations.includes('mobile/i18n-leftover'));
    const typecheck = plan.tasks.find(task => task.input.kind === 'mobile-typecheck');
    assert.equal(typecheck.input.trpcOnly, true);
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    rmSync(root, { recursive: true, force: true });
  }
});

test('mobile planning keeps full obligations when the tRPC projection is missing or invalid', () => {
  const { dir, base, git } = fixture;
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-mobile-projection-'));
  const policyRoot = join(root, 'policy');
  try {
    mkdirSync(join(policyRoot, 'scripts'), { recursive: true });
    symlinkSync(join(repoRoot, '.github'), join(policyRoot, '.github'));
    writeFileSync(
      join(policyRoot, 'scripts/affected-workspaces.real.mjs'),
      readRepo('scripts/affected-workspaces.mjs')
    );
    writeFileSync(
      join(policyRoot, 'scripts/changed-workspaces.sh'),
      readRepo('scripts/changed-workspaces.sh')
    );
    const writeWrapper = mutation => {
      writeFileSync(
        join(policyRoot, 'scripts/affected-workspaces.mjs'),
        `import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const out = execFileSync(
  process.execPath,
  [join(import.meta.dirname, 'affected-workspaces.real.mjs'), ...process.argv.slice(2)],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
);
const doc = JSON.parse(out);
${mutation}
process.stdout.write(JSON.stringify(doc));
`
      );
    };
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, 'packages/trpc/src/index.ts');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const trpc = 2;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'trpc only change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const buildPlan = () =>
      buildNativePlan(
        {
          version: 1,
          event: 'pull_request',
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          prNumber: 14,
        },
        { cwd: dir, policyRoot }
      );
    for (const [label, mutation] of [
      ['missing', 'delete doc.without_reader_edge;'],
      ['invalid', "doc.without_reader_edge = 'not-an-object';"],
    ]) {
      writeWrapper(mutation);
      const plan = buildPlan();
      assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] }, label);
      const obligations = normalizeSuites(plan)['kilo-app-ci'].obligations;
      assert.ok(obligations.includes('mobile/mobile-typecheck'), `${label} keeps typecheck`);
      assert.ok(obligations.includes('mobile/mobile-lint'), `${label} keeps lint`);
      assert.ok(obligations.includes('mobile/i18n-leftover'), `${label} keeps i18n-leftover`);
      assert.ok(
        obligations.includes('mobile/mobile-test-1/24'),
        `${label} keeps the full mobile test shards`
      );
      const typecheck = plan.tasks.find(task => task.input.kind === 'mobile-typecheck');
      assert.equal(typecheck.input.trpcOnly, false, `${label} falls back to trpcOnly false`);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    rmSync(root, { recursive: true, force: true });
  }
});

test('scoped apps/mobile/src pull request emits four related mobile test shards with fs guards', () => {
  const { dir, base, git } = resetFixture();
  const files = [
    'apps/mobile/src/components/agents/session-list.test.tsx',
    'apps/mobile/src/components/agents/session-list.tsx',
  ];
  try {
    const realGuards = discoverMobileFsReadingTestPaths(join(repoRoot, 'apps/mobile'));
    for (const guard of MOBILE_FS_GUARD_TESTS) {
      const appRelative = guard.slice('apps/mobile/'.length);
      assert.ok(
        realGuards.includes(appRelative),
        `real fs-reading guard discovery includes ${appRelative}`
      );
    }
    for (const rel of files) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'export const sessionList = [];\n');
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'mobile component change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const buildPlan = (event, overrides = {}) =>
      buildNativePlan(
        {
          version: 1,
          event,
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          ...(event === 'merge_group' ? { mergeGroupBaseSha: 'c'.repeat(40) } : { prNumber: 42 }),
          ...overrides,
        },
        { cwd: dir, policyRoot: repoRoot }
      );
    const plan = buildPlan('pull_request');
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const obligations = normalizeSuites(plan)['kilo-app-ci'].obligations;
    const expectedObligations = Array.from(
      { length: MOBILE_RELATED_SHARD_COUNT },
      (_, index) => `mobile/mobile-test-related-${index + 1}/${MOBILE_RELATED_SHARD_COUNT}`
    );
    for (const obligation of expectedObligations) {
      assert.ok(obligations.includes(obligation), `pull_request selects ${obligation}`);
    }
    assert.ok(
      !obligations.some(
        obligation =>
          obligation.startsWith('mobile/mobile-test-') && !obligation.includes('-related-')
      ),
      'pull_request does not fan out full mobile shards'
    );
    const tasks = plan.tasks.filter(task => task.input.kind === 'mobile-test-shard');
    assert.equal(tasks.length, MOBILE_RELATED_SHARD_COUNT, 'pull_request schedules four shards');
    for (const task of tasks) {
      assert.equal(task.input.mode, 'related');
      assert.equal(task.input.total, MOBILE_RELATED_SHARD_COUNT);
      assert.deepEqual(task.input.files, [...files].sort());
      assert.deepEqual(task.input.guardFiles, MOBILE_FS_GUARD_TESTS);
      assert.deepEqual(task.obligations, [
        `mobile/mobile-test-related-${task.input.shard}/${MOBILE_RELATED_SHARD_COUNT}`,
      ]);
      const command = resolveTaskCommand(task, { cwd: '/workspace/repo', runnerTemp: '/tmp' });
      assert.equal(command.supported, true, `${task.key} is supported`);
      const runsAssertAll = command.steps.some(
        step =>
          step.command === 'pnpm' && step.args.join(' ') === '--filter kilo-app run assert:all'
      );
      assert.equal(
        runsAssertAll,
        task.input.shard === 1,
        `${task.key} runs assert:all only on shard 1`
      );
      const testStep = command.steps.at(-1);
      assert.ok(testStep.args.includes('exec'));
      assert.ok(testStep.args.includes('vitest'));
      assert.ok(testStep.args.includes('related'));
      assert.ok(testStep.args.includes('--passWithNoTests'));
      assert.ok(
        testStep.args.includes(`--shard=${task.input.shard}/${MOBILE_RELATED_SHARD_COUNT}`)
      );
      for (const file of [...files, ...MOBILE_FS_GUARD_TESTS]) {
        assert.ok(testStep.args.includes(`/workspace/repo/${file}`), `related runs ${file}`);
      }
      assert.equal(testStep.env.BLACKSMITH_TEST_SELECTION, '0');
    }
    assert.equal(
      plan.tasks.some(
        task => task.input.kind === 'mobile-test-shard' && task.input.mode === 'related'
      ),
      true
    );

    const mergeGroup = buildPlan('merge_group');
    const mergeTasks = mergeGroup.tasks.filter(task => task.input.kind === 'mobile-test-shard');
    assert.equal(mergeTasks.length, 24, 'merge_group keeps the full 24-shard gate');
    assert.equal(
      normalizeSuites(mergeGroup)['kilo-app-ci'].obligations.includes('mobile/mobile-test-1/24'),
      true
    );
    assert.equal(
      normalizeSuites(mergeGroup)['kilo-app-ci'].obligations.some(obligation =>
        obligation.startsWith('mobile/mobile-test-related-')
      ),
      false
    );
    const badRelated = structuredClone(plan);
    const badRelatedTask = badRelated.tasks.find(task => task.input.kind === 'mobile-test-shard');
    badRelatedTask.input.total = 24;
    assert.equal(validateNativePlan(badRelated).ok, false);
    const badFull = structuredClone(mergeGroup);
    const badFullTask = badFull.tasks.find(task => task.input.kind === 'mobile-test-shard');
    badFullTask.input.total = 23;
    assert.equal(validateNativePlan(badFull).ok, false);
    const tooManyGuards = structuredClone(plan);
    tooManyGuards.tasks.find(task => task.input.kind === 'mobile-test-shard').input.guardFiles =
      Array.from(
        { length: MOBILE_RELATED_MAX_GUARD_FILES + 1 },
        (_, index) => `apps/mobile/scripts/guard-${index}.test.ts`
      );
    assert.equal(validateNativePlan(tooManyGuards).ok, false);
    const missingGuards = structuredClone(plan);
    delete missingGuards.tasks.find(task => task.input.kind === 'mobile-test-shard').input
      .guardFiles;
    assert.equal(validateNativePlan(missingGuards).ok, false);

    const twentyFiles = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `apps/mobile/src/components/generated/file-${index}.tsx`,
        `export const value = ${index};\n`,
      ])
    );
    const twentyHead = (() => {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
      for (const [rel, body] of Object.entries(twentyFiles)) {
        const target = join(dir, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, body);
      }
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', 'twenty mobile files plus guards']);
      return git(['rev-parse', 'HEAD']).trim();
    })();
    const twentyPlan = buildPlan('pull_request', { testedSha: twentyHead });
    assert.deepEqual(validateNativePlan(twentyPlan), { ok: true, problems: [] });
    const twentyTasks = twentyPlan.tasks.filter(task => task.input.kind === 'mobile-test-shard');
    assert.equal(twentyTasks.length, MOBILE_RELATED_SHARD_COUNT);
    for (const task of twentyTasks) {
      assert.equal(task.input.mode, 'related');
      assert.equal(task.input.files.length, 20, '20 changed source files stay at the limit');
      assert.deepEqual(task.input.guardFiles, MOBILE_FS_GUARD_TESTS);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('mobile related mode fails closed to full mobile shards', () => {
  const { dir, base, git } = fixture;
  const source = 'apps/mobile/src/components/agents/session-list.tsx';
  const reset = () => {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  };
  const commit = (label, mutate) => {
    reset();
    for (const [rel, body] of Object.entries(mutate)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', label]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  const assertFullShards = (plan, label) => {
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] }, label);
    const obligations = normalizeSuites(plan)['kilo-app-ci'].obligations;
    assert.ok(obligations.includes('mobile/mobile-test-1/24'), `${label} keeps shard 1/24`);
    assert.ok(obligations.includes('mobile/mobile-test-24/24'), `${label} keeps shard 24/24`);
    assert.ok(
      !obligations.some(obligation => obligation.startsWith('mobile/mobile-test-related-')),
      `${label} emits no related mobile shards`
    );
    const tasks = plan.tasks.filter(task => task.input.kind === 'mobile-test-shard');
    assert.equal(tasks.length, 24, `${label} schedules every full shard`);
    for (const task of tasks) {
      assert.equal(task.input.mode, undefined);
      assert.equal(task.input.total, 24);
    }
  };
  const build = (headSha, { event = 'pull_request', ...overrides } = {}) =>
    buildNativePlan(
      {
        version: 1,
        event,
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        ...(event === 'pull_request' ? { prNumber: 43 } : {}),
        ...(event === 'merge_group' ? { mergeGroupBaseSha: 'c'.repeat(40) } : {}),
        ...overrides,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
  try {
    assertFullShards(
      build(commit('vitest config', { 'apps/mobile/vitest.config.ts': 'export default {};\n' })),
      'vitest config change'
    );
    assertFullShards(
      build(
        commit('mobile manifest', {
          'apps/mobile/package.json': '{"name":"kilo-app","version":"0.0.0","scripts":{}}\n',
        })
      ),
      'package.json change'
    );
    assertFullShards(
      build(
        commit('trpc plus mobile source', {
          [source]: 'export const sessionList = [];\n',
          'packages/trpc/src/index.ts': 'export const trpc = 2;\n',
        })
      ),
      'packages/trpc change'
    );
    const manyFiles = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [
        `apps/mobile/src/components/generated/file-${index}.tsx`,
        `export const value = ${index};\n`,
      ])
    );
    assertFullShards(build(commit('twenty-one mobile files', manyFiles)), '>20 changed files');
    const pushHead = commit('mobile source push', { [source]: 'export const sessionList = [];\n' });
    assertFullShards(build(pushHead, { event: 'push' }), 'push event');
    assertFullShards(build(pushHead, { event: 'merge_group' }), 'merge_group event');
    assertFullShards(
      build(pushHead, {
        baseSha: 'f'.repeat(40),
        changedFiles: [source],
      }),
      'invalid base'
    );
    reset();
    git(['rm', '-q', 'apps/mobile/src/index.ts']);
    git(['commit', '--quiet', '-m', 'deleted mobile source']);
    const deletedHead = git(['rev-parse', 'HEAD']).trim();
    assertFullShards(build(deletedHead), 'deleted mobile source');
  } finally {
    reset();
  }
});

test('mobile fs-reading guard discovery matches every mobile test extension', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'mobile-fs-guards-'));
  try {
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    mkdirSync(join(rootDir, 'scripts'), { recursive: true });
    mkdirSync(join(rootDir, 'modules', 'native'), { recursive: true });
    writeFileSync(
      join(rootDir, 'scripts', 'guard.test.tsx'),
      "import { readFileSync } from 'node:fs';\n"
    );
    writeFileSync(join(rootDir, 'modules', 'native', 'guard.test.js'), 'export const x = 1;\n');
    writeFileSync(
      join(rootDir, 'src', 'reader.test.ts'),
      "import { readFileSync } from 'node:fs';\n"
    );
    assert.deepEqual(discoverMobileFsReadingTestPaths(rootDir), [
      'modules/native/guard.test.js',
      'scripts/guard.test.tsx',
      'src/reader.test.ts',
    ]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('related web source files fan out into parallel shard tasks', () => {
  const { dir, base, git } = fixture;
  const rel = 'apps/web/src/lib/auto-routing-custom-routers.ts';
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const router = {};\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'related web source']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 31,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const filters = evaluateFilters({
      changedFiles: [rel],
      baseValid: true,
      mainReused: false,
      full: false,
      eventName: 'pull_request',
    });
    const shardTotal = Number(filters.web_test_shard_count);
    assert.ok(shardTotal > 1, 'source fanout requests multiple shards');
    const ciSuite = plan.suites.find(suite => suite.name === 'ci');
    const expectedFiles = JSON.parse(filters.web_test_files).sort();
    assert.ok(expectedFiles.includes(rel));
    const expectedObligations = Array.from(
      { length: shardTotal },
      (_, index) => `web-test/related-shard-${index + 1}/${shardTotal}`
    );
    const tasks = plan.tasks.filter(task => task.key.startsWith('ci/web-test/related-shard-'));
    assert.equal(tasks.length, shardTotal);
    assert.deepEqual(
      tasks.map(task => task.input.shard).sort((a, b) => a - b),
      Array.from({ length: shardTotal }, (_, index) => index + 1)
    );
    for (const task of tasks) {
      assert.equal(task.suite, 'ci');
      assert.equal(task.profile, 'postgres');
      assert.equal(task.key, `ci/web-test/related-shard-${task.input.shard}/${shardTotal}`);
      assert.equal(task.input.kind, 'web-test-shard');
      assert.equal(task.input.mode, 'related');
      assert.equal(task.input.shardTotal, shardTotal);
      assert.deepEqual(task.input.files, expectedFiles);
      assert.deepEqual(task.obligations, [
        `web-test/related-shard-${task.input.shard}/${shardTotal}`,
      ]);
    }
    const allTaskObligations = plan.tasks.flatMap(task => task.obligations);
    assert.equal(new Set(allTaskObligations).size, allTaskObligations.length);
    assert.deepEqual(
      ciSuite.obligations.filter(id => id.startsWith('web-test/related-shard-')).sort(),
      [...expectedObligations].sort()
    );
    assert.ok(!ciSuite.obligations.some(id => id.startsWith('web-test/file:')));
    const shardTask = tasks.find(task => task.input.shard === 2);
    const command = resolveTaskCommand(shardTask, { cwd: '/workspace/repo', runnerTemp: '/tmp' });
    assert.equal(command.steps.at(-1).command, 'node');
    const args = command.steps.at(-1).args;
    assert.ok(args.includes(`--shard=2/${shardTotal}`));
    assert.ok(args.includes('--findRelatedTests'));
    for (const file of expectedFiles) {
      assert.ok(args.includes(`/workspace/repo/${file}`), `findRelatedTests includes ${file}`);
    }
    assert.ok(args.includes('--passWithNoTests'));
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('redis-keys.ts plans dynamic unioned related shards', () => {
  const { dir, base, git } = fixture;
  const rel = 'packages/web-shared/src/lib/redis-keys.ts';
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const keys = {};\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'redis keys source']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 34,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const filters = evaluateFilters({
      changedFiles: [rel],
      baseValid: true,
      mainReused: false,
      full: false,
      eventName: 'pull_request',
    });
    const shardTotal = Number(filters.web_test_shard_count);
    assert.ok(shardTotal >= 16, `redis-keys fanout requests ${shardTotal} >= 16 shards`);
    const relatedTasks = plan.tasks.filter(task =>
      task.key.startsWith('ci/web-test/related-shard-')
    );
    assert.equal(relatedTasks.length, shardTotal, 'one task per dynamic shard, not 4 per file');
    const ciSuite = plan.suites.find(suite => suite.name === 'ci');
    const expectedObligations = Array.from(
      { length: shardTotal },
      (_, index) => `web-test/related-shard-${index + 1}/${shardTotal}`
    );
    for (const task of relatedTasks) {
      assert.equal(task.key, `ci/web-test/related-shard-${task.input.shard}/${shardTotal}`);
      assert.equal(task.input.kind, 'web-test-shard');
      assert.equal(task.input.mode, 'related');
      assert.equal(task.input.shardTotal, shardTotal);
      assert.ok(task.input.files.includes(rel), 'unioned files include redis-keys.ts');
      assert.ok(task.profile === 'postgres');
      assert.deepEqual(task.obligations, [
        `web-test/related-shard-${task.input.shard}/${shardTotal}`,
      ]);
    }
    const allTaskObligations = plan.tasks.flatMap(task => task.obligations);
    assert.equal(new Set(allTaskObligations).size, allTaskObligations.length);
    assert.deepEqual(
      ciSuite.obligations.filter(id => id.startsWith('web-test/related-shard-')).sort(),
      [...expectedObligations].sort()
    );
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('related web shards keep every requested shard when requested exceeds related rows', () => {
  const { dir, base, git } = fixture;
  const rel = 'apps/web/src/lib/auto-routing-custom-routers.ts';
  const savedGuards = [...WEB_SOURCE_GUARD_TESTS];
  try {
    WEB_SOURCE_GUARD_TESTS.splice(0, WEB_SOURCE_GUARD_TESTS.length);
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const router = {};\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'single high fanout source']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 36,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const filters = evaluateFilters({
      changedFiles: [rel],
      baseValid: true,
      mainReused: false,
      full: false,
      eventName: 'pull_request',
    });
    const requestedShards = Number(filters.web_test_shard_count);
    assert.ok(requestedShards > 1, 'single source row requests multiple shards');
    const relatedTasks = plan.tasks.filter(task =>
      task.key.startsWith('ci/web-test/related-shard-')
    );
    assert.equal(
      relatedTasks.length,
      requestedShards,
      'all requested shards are kept despite fewer related rows'
    );
    for (const task of relatedTasks) {
      assert.equal(task.key, `ci/web-test/related-shard-${task.input.shard}/${requestedShards}`);
      assert.equal(task.input.shardTotal, requestedShards);
      assert.deepEqual(task.input.files, [rel]);
      assert.deepEqual(task.obligations, [
        `web-test/related-shard-${task.input.shard}/${requestedShards}`,
      ]);
    }
    const allTaskObligations = plan.tasks.flatMap(task => task.obligations);
    assert.equal(
      new Set(allTaskObligations).size,
      allTaskObligations.length,
      'every task obligation is strictly unique across the plan'
    );
    const ciSuite = plan.suites.find(suite => suite.name === 'ci');
    assert.deepEqual(
      ciSuite.obligations.filter(id => id.startsWith('web-test/related-shard-')).sort(),
      Array.from(
        { length: requestedShards },
        (_, index) => `web-test/related-shard-${index + 1}/${requestedShards}`
      ).sort()
    );
  } finally {
    WEB_SOURCE_GUARD_TESTS.splice(0, WEB_SOURCE_GUARD_TESTS.length, ...savedGuards);
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('kwf-plan sizes related web shards from the static reverse-import graph when the checkout is complete', () => {
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-related-graph-'));
  try {
    const { dir, git } = makeFixture(root);
    const write = (rel, body) => {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    };
    write(
      'apps/web/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
            '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
          },
        },
      })
    );
    write(
      'packages/web-shared/tsconfig.json',
      JSON.stringify({
        compilerOptions: { paths: { '@kilocode/web-shared/*': ['./src/*'] } },
      })
    );
    write(
      'apps/ai-gateway/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
            '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
          },
        },
      })
    );
    write('apps/ai-gateway/src/index.ts', 'export const gateway = 1;\n');
    write('apps/web/src/lib/leaf.ts', 'export const leaf = 1;\n');
    write(
      'apps/web/src/lib/leaf.test.ts',
      "import { leaf } from './leaf';\nexport const test = leaf;\n"
    );
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'related graph base']);
    const base = git(['rev-parse', 'HEAD']).trim();
    write('apps/web/src/lib/leaf.ts', 'export const leaf = 2;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'leaf source change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 38,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const relatedTasks = plan.tasks.filter(task =>
      task.key.startsWith('ci/web-test/related-shard-')
    );
    assert.equal(relatedTasks.length, 4, 'one related test plus 21 guards sizes to four shards');
    for (const task of relatedTasks) {
      assert.equal(task.input.kind, 'web-test-shard');
      assert.equal(task.input.mode, 'related');
      assert.equal(task.input.shardTotal, 4);
      assert.deepEqual(
        task.input.files,
        [...new Set(['apps/web/src/lib/leaf.ts', ...WEB_SOURCE_GUARD_TESTS])].sort()
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('related web test-only batches honor the filter shard count', () => {
  const { dir, base, git } = fixture;
  const rels = [
    'apps/web/src/components/batch-1.test.tsx',
    'apps/web/src/components/batch-2.test.tsx',
    'apps/web/src/components/batch-3.test.tsx',
    'apps/web/src/components/batch-4.test.tsx',
  ];
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    for (const rel of rels) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'export const test = true;\n');
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'related web test batch']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 35,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const filters = evaluateFilters({
      changedFiles: rels,
      baseValid: true,
      mainReused: false,
      full: false,
      eventName: 'pull_request',
    });
    const shardTotal = Number(filters.web_test_shard_count);
    assert.ok(shardTotal > 1, 'test-only batch requests multiple shards');
    const expectedFiles = JSON.parse(filters.web_test_files).sort();
    const relatedTasks = plan.tasks.filter(task =>
      task.key.startsWith('ci/web-test/related-shard-')
    );
    assert.equal(relatedTasks.length, shardTotal);
    for (const task of relatedTasks) {
      assert.equal(task.key, `ci/web-test/related-shard-${task.input.shard}/${shardTotal}`);
      assert.equal(task.input.kind, 'web-test-shard');
      assert.equal(task.input.mode, 'related');
      assert.equal(task.input.shardTotal, shardTotal);
      assert.deepEqual(task.input.files, expectedFiles);
      for (const rel of rels) assert.ok(task.input.files.includes(rel), rel);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('related web single non-heavy test file shards across two web-test tasks', () => {
  const { dir, base, git } = fixture;
  const rel = 'apps/web/src/components/non-heavy.test.tsx';
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const test = true;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'related web test']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 32,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const relatedTasks = plan.tasks
      .filter(task => task.key.startsWith('ci/web-test/related-shard-'))
      .sort((a, b) => a.input.shard - b.input.shard);
    assert.equal(
      relatedTasks.length,
      2,
      'single non-heavy test file splits 21 guards across 2 tasks'
    );
    const ciSuite = plan.suites.find(suite => suite.name === 'ci');
    for (const [index, task] of relatedTasks.entries()) {
      const shard = index + 1;
      const obligation = `web-test/related-shard-${shard}/2`;
      assert.deepEqual(task.obligations, [obligation]);
      assert.equal(task.key, `ci/web-test/related-shard-${shard}/2`);
      assert.equal(task.suite, 'ci');
      assert.equal(task.profile, 'postgres');
      assert.equal(task.input.kind, 'web-test-shard');
      assert.equal(task.input.mode, 'related');
      assert.ok(task.input.files.includes(rel));
      assert.equal(task.input.shard, shard);
      assert.equal(task.input.shardTotal, 2);
      assert.ok(ciSuite.obligations.includes(obligation));
    }
    assert.ok(!ciSuite.obligations.includes(`web-test/file:${rel}`));
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('related web small fast paths plan two shards', () => {
  const { dir, base, git } = fixture;
  const scenarios = [
    [
      '2-3 non-heavy test files',
      [
        'apps/web/src/components/small-1.test.tsx',
        'apps/web/src/components/small-2.test.tsx',
        'apps/web/src/components/small-3.test.tsx',
      ],
    ],
    ['single component leaf', ['apps/web/src/components/leaf-1.tsx']],
  ];
  try {
    for (const [label, rels] of scenarios) {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
      for (const rel of rels) {
        const target = join(dir, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, 'export const small = true;\n');
      }
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', `related web ${label}`]);
      const headSha = git(['rev-parse', 'HEAD']).trim();
      const plan = buildNativePlan(
        {
          version: 1,
          event: 'pull_request',
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          prNumber: 37,
        },
        { cwd: dir, policyRoot: repoRoot }
      );
      assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] }, label);
      const filters = evaluateFilters({
        changedFiles: rels,
        baseValid: true,
        mainReused: false,
        full: false,
        eventName: 'pull_request',
      });
      assert.equal(filters.web_test_mode, 'related-sharded', label);
      assert.equal(filters.web_test_shard_count, '2', label);
      const expectedFiles = JSON.parse(filters.web_test_files).sort();
      const relatedTasks = plan.tasks.filter(task =>
        task.key.startsWith('ci/web-test/related-shard-')
      );
      assert.equal(relatedTasks.length, 2, label);
      assert.deepEqual(
        relatedTasks.map(task => task.input.shard).sort((a, b) => a - b),
        [1, 2],
        label
      );
      for (const task of relatedTasks) {
        assert.equal(task.input.kind, 'web-test-shard', label);
        assert.equal(task.input.mode, 'related', label);
        assert.equal(task.input.shardTotal, 2, label);
        assert.deepEqual(task.input.files, expectedFiles, label);
      }
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('validateNativePlan rejects duplicate obligations and related shards above the ceiling unconditionally', () => {
  const { dir, base, git } = fixture;
  const rel = 'apps/web/src/lib/auto-routing-custom-routers.ts';
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const router = {};\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'duplicate obligation check']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 33,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const shardTask = plan.tasks.find(task => task.key.startsWith('ci/web-test/related-shard-'));
    assert.ok(shardTask);
    const mutated = {
      ...plan,
      tasks: [...plan.tasks, { ...structuredClone(shardTask), key: 'ci/duplicate-web-test-shard' }],
    };
    const validation = validateNativePlan(mutated);
    assert.equal(validation.ok, false);
    assert.ok(
      validation.problems.includes(
        `obligation ${shardTask.obligations[0]} is covered by multiple tasks`
      )
    );
    const overCeiling = {
      ...plan,
      tasks: plan.tasks.map(task =>
        task.key.startsWith('ci/web-test/related-shard-')
          ? {
              ...structuredClone(task),
              input: { ...task.input, shardTotal: MAX_RELATED_WEB_SHARDS + 1 },
            }
          : task
      ),
    };
    const ceilingValidation = validateNativePlan(overCeiling);
    assert.equal(ceilingValidation.ok, false);
    assert.ok(
      ceilingValidation.problems.some(problem =>
        problem.includes(`invalid web-test-shard shard 1/${MAX_RELATED_WEB_SHARDS + 1}`)
      ),
      'related web shard totals above the ceiling are rejected'
    );
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('sensitive CI policy paths trigger conservative full planning', () => {
  const { dir, base, git } = fixture;
  const policyPaths = [
    '.github/actions/pnpm-store/action.yml',
    '.github/workflows/ci.yml',
    '.github/workflows/extension-ci.yml',
    'scripts/typecheck-all.sh',
    'scripts/lint-all.sh',
    'services/uts/scripts/ci-postgres.ts',
  ];
  try {
    for (const rel of policyPaths) {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, '// touched policy input\n');
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', `touch ${rel}`]);
      const headSha = git(['rev-parse', 'HEAD']).trim();
      const plan = buildNativePlan(
        {
          version: 1,
          event: 'pull_request',
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          prNumber: 1,
        },
        { cwd: dir, policyRoot: repoRoot }
      );
      assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
      const suites = normalizeSuites(plan);
      assert.equal(
        suites['kilo-app-ci'].obligations.length,
        MOBILE_IDENTITIES.length,
        `${rel} triggers full mobile planning`
      );
      const extension = extensionSelection([rel], 'pull_request', false);
      const expectedExtension = [];
      if (extension.extension)
        expectedExtension.push('extension/build-firefox', 'extension/verify');
      if (extension.extensionE2e) {
        for (const shard of [1, 2, 3, 4]) {
          expectedExtension.push(`extension/e2e-chrome-${shard}/4`);
        }
      }
      assert.deepEqual(
        suites['extension-ci'].obligations,
        expectedExtension.sort(),
        `${rel} keeps extension selection on its own path filters`
      );
      const expectedDisposition =
        expectedExtension.length === 0
          ? 'not_applicable'
          : extension.extensionE2e
            ? 'unsupported'
            : 'execute';
      assert.equal(
        suites['extension-ci'].disposition,
        expectedDisposition,
        `${rel} extension suite disposition matches its selected profiles`
      );
      assert.equal(
        suites.ci.obligations.filter(id => id.startsWith('web-test/shard-')).length,
        FULL_WEB_SHARDS.length,
        `${rel} triggers full web shards`
      );
      assert.deepEqual(suites['kilo-mcp-catalog'].obligations, ['catalog/pr']);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('non-CI workflow changes do not force hosted extension e2e planning', () => {
  const { dir, base, git } = fixture;
  const workflowPaths = [
    '.github/workflows/deploy-production.yml',
    '.github/workflows/deploy-workers.yml',
  ];
  try {
    for (const rel of workflowPaths) {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, '// touched deploy workflow\n');
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', `touch ${rel}`]);
      const headSha = git(['rev-parse', 'HEAD']).trim();
      const plan = buildNativePlan(
        {
          version: 1,
          event: 'pull_request',
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          prNumber: 1,
        },
        { cwd: dir, policyRoot: repoRoot }
      );
      assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] }, rel);
      const suites = normalizeSuites(plan);
      assert.equal(
        suites['extension-ci'].disposition,
        'not_applicable',
        `${rel} does not select the hosted extension e2e suite`
      );
      assert.deepEqual(
        suites['extension-ci'].obligations,
        [],
        `${rel} has no extension obligations`
      );
      assert.equal(
        plan.tasks.some(task => task.suite === 'extension-ci'),
        false,
        `${rel} emits no extension tasks`
      );
      assert.ok(
        !MOBILE_IDENTITIES.every(id => suites['kilo-app-ci'].obligations.includes(`mobile/${id}`)),
        `${rel} does not force full mobile planning`
      );
      assert.notEqual(
        suites.ci.obligations.filter(id => id.startsWith('web-test/shard-')).length,
        FULL_WEB_SHARDS.length,
        `${rel} does not force full web planning`
      );
      assert.equal(suites.ci.disposition, 'execute', `${rel} keeps native CI executable`);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('pull request planning diffs from the merge base when the base branch advanced', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs/pr-note.md'), '# pull request change\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'pull request change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();

    git(['reset', '--quiet', '--hard', base]);
    writeFileSync(join(dir, 'apps/extension/src/index.ts'), 'export const ext = 3;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'main extension change']);
    const advancedBase = git(['rev-parse', 'HEAD']).trim();

    git(['reset', '--quiet', '--hard', headSha]);
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: advancedBase,
        policySha: base,
        prNumber: 1,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    assert.equal(
      plan.baseSha,
      base,
      'plan diffs against the branch point, not the advanced base tip'
    );
    const suites = normalizeSuites(plan);
    assert.equal(
      suites['extension-ci'].disposition,
      'not_applicable',
      'main branch commits after the branch point do not select the extension suite'
    );
    assert.deepEqual(suites['extension-ci'].obligations, []);
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('push rewind plans against the supplied before sha instead of merge base', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const original = git(['show', `${base}:apps/extension/src/index.ts`]);
    writeFileSync(join(dir, 'apps/extension/src/index.ts'), 'export const ext = 3;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'extension change']);
    const testedSha = git(['rev-parse', 'HEAD']).trim();
    writeFileSync(join(dir, 'apps/extension/src/index.ts'), original);
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'revert extension change']);
    const previousTip = git(['rev-parse', 'HEAD']).trim();

    git(['reset', '--quiet', '--hard', testedSha]);
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'push',
        repo: 'Kilo-Org/cloud',
        testedSha,
        baseSha: previousTip,
        policySha: base,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    assert.equal(plan.baseSha, previousTip, 'push keeps its supplied before sha as the diff base');
    const suites = normalizeSuites(plan);
    assert.ok(
      suites['extension-ci'].obligations.length > 0,
      'rewinding to a commit with extension changes still selects the extension suite'
    );
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('pull request planning fails closed when the head is the merge base of an advanced base', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs/pr-note.md'), '# pull request change\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'pull request change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();

    writeFileSync(join(dir, 'docs/base-note.md'), '# base advance\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'base advance']);
    const advancedBase = git(['rev-parse', 'HEAD']).trim();

    git(['reset', '--quiet', '--hard', headSha]);
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: advancedBase,
        policySha: base,
        prNumber: 2,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    assert.equal(plan.baseSha, null, 'a self-diff base fails closed instead of skipping changes');
    const suites = normalizeSuites(plan);
    assert.ok(
      suites['extension-ci'].obligations.includes('extension/e2e-chrome-1/4'),
      'invalid base selection keeps conservative extension e2e coverage'
    );
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('unsafe workspace member names fail closed in planning', () => {
  const { dir, base, git } = fixture;
  const workspaceManifest = join(dir, 'packages/shared/package.json');
  try {
    for (const badName of ['../etc', '/abs/pkg', '--flag']) {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
      const manifest = JSON.parse(readFileSync(workspaceManifest, 'utf8'));
      manifest.name = badName;
      writeFileSync(workspaceManifest, `${JSON.stringify(manifest, null, 2)}\n`);
      writeFileSync(join(dir, 'packages/shared/src/index.ts'), 'export const value = 2;\n');
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', `invalid workspace name ${badName}`]);
      const headSha = git(['rev-parse', 'HEAD']).trim();
      assert.throws(
        () =>
          buildNativePlan(
            {
              version: 1,
              event: 'pull_request',
              repo: 'Kilo-Org/cloud',
              testedSha: headSha,
              baseSha: base,
              policySha: base,
              prNumber: 1,
            },
            { cwd: dir, policyRoot: repoRoot }
          ),
        /workspace member name is invalid/,
        `workspace member name ${badName} is rejected`
      );
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('validateNativePlan rejects missing coverage, cycles and duplicate keys', () => {
  const basePlan = {
    version: 1,
    testedSha: 'a'.repeat(40),
    baseSha: null,
    policySha: 'b'.repeat(40),
    suites: [
      { name: 'ci', disposition: 'execute', obligations: ['dedicated/repo-guards'] },
      { name: 'kilo-app-ci', disposition: 'not_applicable', obligations: [] },
      { name: 'extension-ci', disposition: 'not_applicable', obligations: [] },
      { name: 'kilo-mcp-catalog', disposition: 'not_applicable', obligations: [] },
    ],
    tasks: [
      {
        key: 'a',
        suite: 'ci',
        profile: 'fast',
        requires: [],
        obligations: ['dedicated/repo-guards'],
        timeoutSeconds: 60,
        input: { kind: 'repo-guards' },
      },
    ],
  };
  assert.deepEqual(validateNativePlan(basePlan), { ok: true, problems: [] });

  const missing = structuredClone(basePlan);
  missing.tasks = [];
  let result = validateNativePlan(missing);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.includes('has no task')));

  const cyclic = structuredClone(basePlan);
  cyclic.tasks.push({
    key: 'b',
    suite: 'ci',
    profile: 'fast',
    requires: ['a'],
    obligations: ['dedicated/format-check'],
    timeoutSeconds: 60,
    input: { kind: 'format-check' },
  });
  cyclic.suites[0].obligations.push('dedicated/format-check');
  cyclic.tasks[0].requires = ['b'];
  result = validateNativePlan(cyclic);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.includes('cycle')));

  const duplicate = structuredClone(basePlan);
  duplicate.tasks.push(structuredClone(basePlan.tasks[0]));
  result = validateNativePlan(duplicate);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.includes('duplicate task key')));

  const unknownSuite = structuredClone(basePlan);
  unknownSuite.suites.pop();
  result = validateNativePlan(unknownSuite);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.includes('suite kilo-mcp-catalog is missing')));

  for (const key of ['bad key', 'x'.repeat(257)]) {
    const badKey = structuredClone(basePlan);
    badKey.tasks[0].key = key;
    result = validateNativePlan(badKey);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some(problem => problem.includes('invalid key')));
  }

  for (const value of [123, ['a'.repeat(40)], null]) {
    const badSha = structuredClone(basePlan);
    badSha.testedSha = value;
    result = validateNativePlan(badSha);
    assert.equal(result.ok, false, `testedSha ${JSON.stringify(value)} is rejected`);
    assert.ok(result.problems.some(problem => problem.includes('testedSha must be')));
  }

  const malformed = structuredClone(basePlan);
  malformed.tasks.push(null, 'not-a-task', {
    key: 42,
    suite: 'ci',
    profile: 'fast',
    requires: 'not-an-array',
    obligations: 'not-an-array',
    timeoutSeconds: '60',
    input: null,
  });
  assert.doesNotThrow(() => validateNativePlan(malformed));
  result = validateNativePlan(malformed);
  assert.equal(result.ok, false);
  assert.ok(result.problems.length > 0);
});

test('invalid base selection keeps baseValid false and does not force full identities', () => {
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-invalid-base-'));
  try {
    const invalid = makeFixture(root);
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: invalid.base,
        baseSha: 'f'.repeat(40),
        policySha: invalid.base,
        prNumber: 9,
      },
      { cwd: invalid.dir, policyRoot: repoRoot }
    );
    assert.equal(plan.baseSha, null);
    const suites = normalizeSuites(plan);
    assert.ok(suites.ci.obligations.includes('dedicated/format-check'));
    assert.ok(!suites['extension-ci'].obligations.includes('extension/verify'));
    assert.ok(suites['extension-ci'].obligations.includes('extension/e2e-chrome-1/4'));
    for (const task of plan.tasks) {
      assert.equal(
        Object.hasOwn(task.input, 'probeBase'),
        false,
        'a plan without a valid base never asks a task to skip on the probe'
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('standalone workspaces stay native and never poison suite ci', () => {
  const { dir, base, git } = fixture;
  const planFor = (name, mutate) => {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    for (const [rel, body] of Object.entries(mutate)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', name]);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    return buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 11,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
  };
  try {
    const mcpPlan = planFor('kilo-mcp change', {
      'services/kilo-mcp/src/index.ts': 'export const mcp = 2;\n',
    });
    const mcpTask = mcpPlan.tasks.find(task =>
      task.input.members?.some(member => member.name === 'kilo-mcp')
    );
    assert.ok(mcpTask, 'kilo-mcp workspace task exists');
    assert.equal(mcpTask.profile, 'normal');
    const mcpCommand = resolveTaskCommand(mcpTask);
    assert.equal(mcpCommand.supported, true);
    assert.deepEqual(mcpCommand.steps.at(-1), {
      command: 'pnpm',
      args: ['--filter', 'kilo-mcp', 'conformance'],
      env: { VITEST_MAX_WORKERS: '4', BLACKSMITH_TEST_SELECTION: '0' },
    });
    assert.equal(
      normalizeSuites(mcpPlan).ci.disposition,
      'execute',
      'kilo-mcp does not poison suite ci as unsupported'
    );

    const egressPlan = planFor('github-egress change', {
      'services/github-egress/src/index.ts': 'export const egress = 2;\n',
    });
    const egressTask = egressPlan.tasks.find(task =>
      task.input.members?.some(member => member.name === '@kilocode/github-egress')
    );
    assert.ok(egressTask, '@kilocode/github-egress workspace task exists');
    const egressCommand = resolveTaskCommand(egressTask);
    assert.equal(egressCommand.supported, true);
    assert.deepEqual(egressCommand.steps.at(-1), {
      command: 'pnpm',
      args: ['--filter', '@kilocode/github-egress', 'test:aws-templates'],
      env: { VITEST_MAX_WORKERS: '4', BLACKSMITH_TEST_SELECTION: '0' },
    });

    const heartbeatPlan = planFor('root tsconfig change', {
      'tsconfig.json': `${JSON.stringify({ files: [], compilerOptions: { strict: true } })}\n`,
    });
    const heartbeatTask = heartbeatPlan.tasks.find(task =>
      task.input.members?.some(member => member.name === 'cloudflare-session-ingest')
    );
    assert.ok(heartbeatTask, 'heartbeat-responsible session-ingest task exists');
    assert.equal(
      heartbeatTask.input.members.find(member => member.name === 'cloudflare-session-ingest')
        .heartbeatResponsible,
      true
    );
    const heartbeatCommand = resolveTaskCommand(heartbeatTask);
    assert.equal(heartbeatCommand.supported, true);
    assert.deepEqual(heartbeatCommand.steps.at(-1), {
      command: 'pnpm',
      args: [
        '--filter',
        'cloudflare-session-ingest',
        'run',
        'test:integration',
        'test/integration/user-connection-attachment.test.ts',
      ],
      env: { VITEST_MAX_WORKERS: '4', BLACKSMITH_TEST_SELECTION: '0' },
    });

    const noHeartbeatPlan = planFor('session-ingest change', {
      'services/session-ingest/src/index.ts': 'export const ingest = 2;\n',
    });
    const noHeartbeatTask = noHeartbeatPlan.tasks.find(task =>
      task.input.members?.some(member => member.name === 'cloudflare-session-ingest')
    );
    assert.ok(noHeartbeatTask, 'session-ingest task exists');
    assert.equal(
      noHeartbeatTask.input.members.find(member => member.name === 'cloudflare-session-ingest')
        .heartbeatResponsible,
      undefined
    );
    assert.ok(
      !resolveTaskCommand(noHeartbeatTask).steps.some(step =>
        step.args.includes('test/integration/user-connection-attachment.test.ts')
      ),
      'heartbeat integration test is omitted when not heartbeat-responsible'
    );

    const utsPlan = planFor('cloudflare-uts repo-script change', {
      'services/uts/test/repo/example.test.ts': 'export const repo = 2;\n',
    });
    const utsTasks = utsPlan.tasks.filter(task =>
      task.input.members?.some(
        member => member.name === 'cloudflare-uts' && member.suite?.startsWith('repo-script-')
      )
    );
    assert.equal(utsTasks.length, 8, 'all cloudflare-uts repo-script shards exist');
    for (let shard = 1; shard <= 8; shard++) {
      const suite = `repo-script-${shard}`;
      const task = utsTasks.find(entry =>
        entry.input.members.some(
          member => member.name === 'cloudflare-uts' && member.suite === suite
        )
      );
      assert.ok(task, `cloudflare-uts ${suite} task exists`);
      assert.equal(task.profile, 'normal');
      const resolved = resolveTaskCommand(task, { cwd: repoRoot, runnerTemp: '/tmp' });
      assert.equal(resolved.supported, true);
      const step = resolved.steps.slice(1).find(entry => entry.args.includes(`--shard=${shard}/8`));
      assert.ok(step, `${suite} runs --shard=${shard}/8`);
      assert.ok(step.args.includes('vitest.node.config.ts'), `${suite} uses the Node config`);
      assert.equal(step.env.VITEST_MAX_WORKERS, '4', `${suite} keeps the Node worker cap`);
    }
    assert.equal(
      normalizeSuites(utsPlan).ci.disposition,
      'execute',
      'cloudflare-uts repo-script shards do not poison suite ci as unsupported'
    );

    const pythonPlan = planFor('auto-routing-benchmark change', {
      'services/auto-routing-benchmark/src/index.ts': 'export const bench = 2;\n',
    });
    const pythonTask = pythonPlan.tasks.find(task =>
      task.input.members?.some(
        member => member.name === 'auto-routing-benchmark' && member.suite === 'python'
      )
    );
    assert.ok(pythonTask, 'auto-routing-benchmark python task exists');
    assert.equal(pythonTask.profile, 'normal');
    assert.equal(resolveTaskCommand(pythonTask).supported, true);
    assert.equal(
      normalizeSuites(pythonPlan).ci.disposition,
      'execute',
      'the auto-routing-benchmark Python suite no longer poisons suite ci as unsupported'
    );
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('GHA-delegated CI obligations stay on GHA without poisoning suite ci', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const mutate = {
      '.github/workflows/ci.yml': '# delegated workflow change\n',
      'services/uts/migrations/0001_delegated.sql': 'select 1;\n',
      'services/sts/sql/browser-acl/check.sql': 'select 1;\n',
      'apps/mobile/modules/kilo-ssh/rust/src/lib.rs': 'pub fn delegated() {}\n',
    };
    for (const [rel, body] of Object.entries(mutate)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'delegated ci obligations']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 21,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const suites = normalizeSuites(plan);
    assert.equal(suites.ci.disposition, 'execute');
    const ciTasks = plan.tasks.filter(task => task.suite === 'ci');
    assert.deepEqual(
      ciTasks
        .filter(task => ['isolated', 'hosted'].includes(task.profile))
        .map(task => `${task.key} ${task.profile}`),
      [],
      'no isolated or hosted task remains in suite ci'
    );
    for (const obligation of GHA_DELEGATED_CI_OBLIGATIONS) {
      assert.ok(!suites.ci.obligations.includes(obligation), `${obligation} stays on GHA`);
      assert.ok(
        !ciTasks.some(task => task.obligations.includes(obligation)),
        `${obligation} has no native task`
      );
    }
    for (const obligation of [
      'dedicated/format-check',
      'dedicated/repo-guards',
      'uts-postgres/identity-store-1',
      'web-test/shard-1',
    ]) {
      assert.ok(
        suites.ci.obligations.includes(obligation),
        `native obligation ${obligation} remains`
      );
    }
    assert.ok(
      suites.ci.obligations.some(id => id.startsWith('workspace-tests/')),
      'native workspace tasks remain'
    );
    const filters = evaluateFilters({
      changedFiles: Object.keys(mutate),
      baseValid: true,
      mainReused: false,
      full: false,
      eventName: 'pull_request',
    });
    for (const name of [
      'vercel_firewall_rules',
      'browser_acl',
      'sts_db_lease',
      'uts_migration_gate',
      'mobile_ssh_rust',
      'mobile_diagram_host',
    ]) {
      assert.equal(filters[name], 'true', `${name} triggers delegated GHA obligations`);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('extension-ci stays unsupported while kilo-mcp-catalog main publish is delegated to GHA', () => {
  const { dir, base, git } = fixture;
  const buildFor = ({ name, mutate, event, forceFull = false }) => {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    for (const [rel, body] of Object.entries(mutate)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', name]);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    return buildNativePlan(
      {
        version: 1,
        event,
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        ...(event === 'pull_request' ? { prNumber: 22 } : {}),
        ...(event === 'merge_group' ? { mergeGroupBaseSha: 'c'.repeat(40) } : {}),
        ...(forceFull ? { forceFull: true } : {}),
      },
      { cwd: dir, policyRoot: repoRoot }
    );
  };
  try {
    const extensionPlan = buildFor({
      name: 'extension change',
      event: 'pull_request',
      mutate: { 'apps/extension/src/index.ts': 'export const ext = 2;\n' },
    });
    assert.deepEqual(validateNativePlan(extensionPlan), { ok: true, problems: [] });
    const extensionSuites = normalizeSuites(extensionPlan);
    assert.equal(extensionSuites['extension-ci'].disposition, 'unsupported');
    assert.equal(
      extensionPlan.tasks.filter(
        task =>
          task.suite === 'extension-ci' &&
          task.profile === 'hosted' &&
          task.input.kind === 'extension-e2e-shard'
      ).length,
      4
    );
    assert.equal(extensionSuites.ci.disposition, 'execute');

    const mainPlan = buildFor({
      name: 'main push',
      event: 'push',
      forceFull: true,
      mutate: { 'packages/db/src/index.ts': 'export const db = 3;\n' },
    });
    assert.deepEqual(validateNativePlan(mainPlan), { ok: true, problems: [] });
    const mainSuites = normalizeSuites(mainPlan);
    assert.equal(mainSuites['kilo-mcp-catalog'].disposition, 'not_applicable');
    assert.deepEqual(mainSuites['kilo-mcp-catalog'].obligations, []);
    assert.equal(mainSuites.ci.disposition, 'execute');
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

const FAKE_PLAN_PNPM_SOURCE = `#!${process.execPath}
const { appendFileSync, existsSync, mkdirSync, symlinkSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] === '--filter') {
  if (args.includes('--offline') && process.env.FAKE_PNPM_FAIL_OFFLINE === '1') process.exit(1);
  const targetRoot = join(process.cwd(), 'node_modules');
  mkdirSync(targetRoot, { recursive: true });
  const target = join(targetRoot, 'js-yaml');
  if (!existsSync(target)) symlinkSync(process.env.FAKE_PNPM_JS_YAML, target, 'dir');
}
process.exit(0);
`;

test('manifest pull requests install root dependencies only when js-yaml is missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-manifests-'));
  const savedPath = process.env.PATH;
  const savedStore = process.env.PNPM_STORE_DIR;
  const savedLog = process.env.FAKE_PNPM_LOG;
  const savedJsYaml = process.env.FAKE_PNPM_JS_YAML;
  const savedFailOffline = process.env.FAKE_PNPM_FAIL_OFFLINE;
  try {
    const { dir, base, git } = makeFixture(root, {
      linkNodeModules: false,
      withLockfile: true,
    });
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const pnpmPath = join(binDir, 'pnpm');
    writeFileSync(pnpmPath, FAKE_PLAN_PNPM_SOURCE);
    chmodSync(pnpmPath, 0o755);
    const storeDir = join(root, 'store');
    mkdirSync(storeDir, { recursive: true });
    const logPath = join(root, 'pnpm.log');
    writeFileSync(logPath, '');
    process.env.PATH = `${binDir}:${savedPath ?? ''}`;
    process.env.PNPM_STORE_DIR = storeDir;
    process.env.FAKE_PNPM_LOG = logPath;
    process.env.FAKE_PNPM_JS_YAML = join(repoRoot, 'node_modules', 'js-yaml');
    delete process.env.FAKE_PNPM_FAIL_OFFLINE;

    const lockfile = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .: {}',
      '  packages/harness-sdk: {}',
      'snapshots: {}',
      'packages: {}',
      '',
    ].join('\n');
    const runPlan = (name, mutate) => {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
      rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
      for (const [rel, body] of Object.entries(mutate)) {
        const target = join(dir, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, body);
      }
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', name]);
      const headSha = git(['rev-parse', 'HEAD']).trim();
      return buildNativePlan(
        {
          version: 1,
          event: 'pull_request',
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          prNumber: 3,
        },
        { cwd: dir, policyRoot: repoRoot }
      );
    };
    const invocations = () =>
      readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
    const baseArgs = [
      '--filter',
      'kilocode-monorepo',
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
    ];

    runPlan('lockfile change', { 'pnpm-lock.yaml': `# manifest change\n${lockfile}` });
    assert.deepEqual(
      invocations(),
      [[...baseArgs, '--offline', '--store-dir', storeDir]],
      'manifest PR uses the mounted store offline first'
    );
    assert.ok(existsSync(join(dir, 'node_modules', 'js-yaml', 'package.json')));

    writeFileSync(logPath, '');
    process.env.FAKE_PNPM_FAIL_OFFLINE = '1';
    runPlan('lockfile change fallback', { 'pnpm-lock.yaml': `# fallback\n${lockfile}` });
    assert.deepEqual(
      invocations(),
      [
        [...baseArgs, '--offline', '--store-dir', storeDir],
        [...baseArgs, '--prefer-offline', '--store-dir', storeDir],
      ],
      'offline failure retries online once, keeping --prefer-offline and the store dir'
    );
    for (const args of invocations()) {
      const storeIndex = args.indexOf('--store-dir');
      assert.ok(storeIndex !== -1, 'root install keeps --store-dir');
      assert.equal(args[storeIndex + 1], storeDir, 'root install keeps the seed store dir');
    }
    assert.ok(
      invocations()[1].includes('--prefer-offline'),
      'online fallback prefers the seeded store over the registry'
    );
    delete process.env.FAKE_PNPM_FAIL_OFFLINE;

    writeFileSync(logPath, '');
    runPlan('source change', {
      'packages/shared/src/index.ts': 'export const value = 3;\n',
    });
    assert.deepEqual(invocations(), [], 'normal source PRs never run a root install');
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedStore === undefined) delete process.env.PNPM_STORE_DIR;
    else process.env.PNPM_STORE_DIR = savedStore;
    if (savedLog === undefined) delete process.env.FAKE_PNPM_LOG;
    else process.env.FAKE_PNPM_LOG = savedLog;
    if (savedJsYaml === undefined) delete process.env.FAKE_PNPM_JS_YAML;
    else process.env.FAKE_PNPM_JS_YAML = savedJsYaml;
    if (savedFailOffline === undefined) delete process.env.FAKE_PNPM_FAIL_OFFLINE;
    else process.env.FAKE_PNPM_FAIL_OFFLINE = savedFailOffline;
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildNativePlan fails closed when the tested checkout or git diff is broken', () => {
  const root = mkdtempSync(join(tmpdir(), 'kwf-plan-git-'));
  try {
    const broken = makeFixture(root);
    const baseInput = {
      version: 1,
      event: 'push',
      repo: 'Kilo-Org/cloud',
      testedSha: broken.base,
      baseSha: broken.base,
      policySha: broken.base,
    };
    assert.throws(
      () =>
        buildNativePlan(
          { ...baseInput, testedSha: 'f'.repeat(40) },
          {
            cwd: broken.dir,
            policyRoot: repoRoot,
          }
        ),
      /testedSha .* is not a commit/
    );
    broken.git(['reset', '--quiet', '--hard', broken.base]);
    writeFileSync(join(broken.dir, 'docs/note.md'), '# changed\n');
    broken.git(['add', '-A']);
    broken.git(['commit', '--quiet', '-m', 'head moved']);
    assert.throws(
      () => buildNativePlan(baseInput, { cwd: broken.dir, policyRoot: repoRoot }),
      /does not equal testedSha/
    );

    const diffRoot = mkdtempSync(join(tmpdir(), 'kwf-plan-diff-'));
    try {
      const diffBroken = makeFixture(diffRoot);
      const tree = diffBroken.git(['rev-parse', `${diffBroken.base}^{tree}`]).trim();
      const objectPath = join(diffBroken.dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2));
      if (existsSync(objectPath)) {
        rmSync(objectPath, { force: true });
        assert.throws(
          () =>
            buildNativePlan(
              {
                version: 1,
                event: 'push',
                repo: 'Kilo-Org/cloud',
                testedSha: diffBroken.base,
                baseSha: diffBroken.base,
                policySha: diffBroken.base,
              },
              { cwd: diffBroken.dir, policyRoot: repoRoot }
            ),
          /git diff failed/
        );
      }
    } finally {
      rmSync(diffRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('web-test partition glob expansion supports brace alternatives', () => {
  const pattern = '**/src/**/*.test.{ts,tsx}';
  const regex = globToRegExp(pattern);
  assert.ok(regex.test('apps/web/src/lib/foo.test.ts'));
  assert.ok(regex.test('apps/web/src/lib/foo.test.tsx'));
  assert.equal(regex.test('apps/web/src/lib/foo.test.mts'), false);
  assert.equal(regex.test('apps/web/src/lib/foo.spec.ts'), false);
});

test('web-test partition normalizes <rootDir> plus .. glob patterns', () => {
  const normalized = normalizeRootDirTags('<rootDir>/../pkg/**/*.test.ts');
  assert.equal(normalized, 'apps/pkg/**/*.test.ts');
  const regex = globToRegExp(normalized);
  assert.ok(regex.test('apps/pkg/foo.test.ts'));
  assert.ok(regex.test('apps/pkg/deep/nested/bar.test.ts'));
  assert.equal(regex.test('apps/web/pkg/foo.test.ts'), false);
});

test('web-test discovery parses block and line comments in jest.config.ts', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'kwf-web-config-comments-'));
  try {
    const write = (rel, body) => {
      const target = join(tempRepo, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    };
    write(
      'apps/web/jest.config.ts',
      [
        '/** @jest-config-loader esbuild-register */',
        'export default {',
        '  roots: [',
        "    /* a block comment with ' and ] must not break parsing */",
        "    // a line comment with ' and [ must not toggle a quote",
        "    '<rootDir>',",
        '  ],',
        '  testMatch: [',
        "    /* another ' comment */",
        "    '**/src/**/*.test.ts',",
        '  ],',
        '  testPathIgnorePatterns: [],',
        '};',
        '',
      ].join('\n')
    );
    write('apps/web/src/lib/foo.test.ts', 'export const foo = 1;\n');
    assert.deepEqual(discoverWebTestFiles(tempRepo), [
      join(tempRepo, 'apps/web/src/lib/foo.test.ts'),
    ]);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('web-test full shards partition every Jest file once and keep Postgres tests off normal profiles', () => {
  const files = discoverWebTestFiles(repoRoot);
  assert.ok(files.length > 0, 'discovered web Jest test files');
  const webRootAbs = resolve(repoRoot, 'apps/web');
  const webFiles = files.filter(file => file.startsWith(`${webRootAbs}/`));
  assert.ok(webFiles.length > 0, 'discovered apps/web Jest test files');
  const tests = files.map(path => ({ path }));
  const { profiles, partition } = webTestShards.shardProfiles(tests, FULL_WEB_SHARDS.length);
  assert.equal(partition.split, true, 'real web tree splits DB and pure shards');
  assert.equal(partition.shards.length, FULL_WEB_SHARDS.length);
  const shardOf = new Map();
  for (let index = 0; index < FULL_WEB_SHARDS.length; index++) {
    for (const test of partition.shards[index]) {
      assert.ok(!shardOf.has(test.path), `duplicate shard assignment for ${test.path}`);
      shardOf.set(test.path, index + 1);
    }
    if (profiles[index] === 'normal') {
      assert.ok(
        index >= partition.dbShardCount,
        `normal shard ${index + 1} must be past the DB shard boundary`
      );
      for (const test of partition.shards[index]) {
        assert.equal(
          webTestShards.requiresPostgres(test.path),
          false,
          `normal shard ${index + 1} must not run Postgres-requiring ${test.path}`
        );
      }
    } else {
      assert.equal(profiles[index], 'postgres');
    }
  }
  assert.equal(shardOf.size, files.length, 'all discovered Jest files covered exactly once');
  const coveredWebFiles = new Set(webFiles.filter(file => shardOf.has(file)));
  assert.equal(
    coveredWebFiles.size,
    webFiles.length,
    '100% of apps/web test files are covered across the 96 shards'
  );
  for (const file of webFiles) {
    if (!webTestShards.requiresPostgres(file)) continue;
    assert.equal(
      profiles[shardOf.get(file) - 1],
      'postgres',
      `DB-detected apps/web test ${file} must stay on a postgres shard`
    );
  }
  const computed = computeWebShardProfiles(repoRoot, { shardCount: FULL_WEB_SHARDS.length });
  assert.equal(computed.dbShardCount, partition.dbShardCount);
  assert.equal(computed.pureShardCount, partition.pureShardCount);
  assert.deepEqual(computed.profiles, profiles);
  assert.ok(computed.dbShardCount > 0 && computed.pureShardCount > 0);
  for (let index = 0; index < computed.dbShardCount; index++) {
    assert.equal(computed.profiles[index], 'postgres', `DB shard ${index + 1} stays postgres`);
  }
  assert.ok(computed.profiles.includes('normal'), 'proven-pure shards route to the normal profile');
});

test('kwf-plan routes full web shards by the shared partition and fails closed on missing discovery', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const write = (rel, body) => {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    };
    addWebShardPartitionFixture(write);
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'web shard partition fixture']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const computed = computeWebShardProfiles(dir, {
      shardCount: FULL_WEB_SHARDS.length,
      changedFiles: [],
    });
    assert.equal(computed.split, true);
    assert.ok(computed.dbShardCount > 0 && computed.pureShardCount > 0);
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 37,
        forceFull: true,
        changedFiles: ['docs/note.md'],
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const fullShardTasks = plan.tasks.filter(
      task => task.input.kind === 'web-test-shard' && task.input.mode === 'full'
    );
    assert.equal(fullShardTasks.length, FULL_WEB_SHARDS.length);
    for (const task of fullShardTasks) {
      const expected = computed.profiles[task.input.shard - 1];
      assert.equal(task.profile, expected, `${task.key} follows the shared partition profile`);
      if (task.input.shard <= computed.dbShardCount) {
        assert.equal(task.profile, 'postgres');
      }
    }
    assert.ok(fullShardTasks.some(task => task.profile === 'postgres'));
    assert.ok(fullShardTasks.some(task => task.profile === 'normal'));

    rmSync(join(dir, 'apps/web/jest.config.ts'));
    const failed = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 37,
        forceFull: true,
        changedFiles: ['docs/note.md'],
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    for (const task of failed.tasks.filter(
      entry => entry.input.kind === 'web-test-shard' && entry.input.mode === 'full'
    )) {
      assert.equal(task.profile, 'postgres', `${task.key} fails closed without discovery`);
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('kwf-plan runs from a sparse policy checkout without apps/ and keeps pure web shard profiles', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'kwf-sparse-policy-'));
  try {
    const policyDir = join(tempRoot, 'policy');
    mkdirSync(policyDir, { recursive: true });
    cpSync(join(repoRoot, 'scripts'), join(policyDir, 'scripts'), { recursive: true });
    cpSync(join(repoRoot, '.github'), join(policyDir, '.github'), { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(policyDir, 'package.json'));
    assert.equal(existsSync(join(policyDir, 'apps')), false, 'sparse policy omits apps/');
    const headSha = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const run = spawnSync(process.execPath, [join(policyDir, 'scripts/ci/kwf-plan.mjs')], {
      cwd: repoRoot,
      input: JSON.stringify({
        version: 1,
        event: 'push',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: headSha,
        policySha: headSha,
        forceFull: true,
      }),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(run.status, 0, `kwf-plan failed: ${run.stderr}`);
    assert.doesNotMatch(run.stderr, /MODULE_NOT_FOUND/);
    const plan = JSON.parse(run.stdout);
    const fullShardTasks = plan.tasks.filter(
      task => task.input.kind === 'web-test-shard' && task.input.mode === 'full'
    );
    assert.equal(fullShardTasks.length, FULL_WEB_SHARDS.length);
    const expected = computeWebShardProfiles(repoRoot, {
      shardCount: FULL_WEB_SHARDS.length,
    });
    assert.ok(expected !== undefined, 'expected partition profiles for live repo');
    const actualByShard = new Map(fullShardTasks.map(task => [task.input.shard, task.profile]));
    for (let shard = 1; shard <= FULL_WEB_SHARDS.length; shard += 1) {
      assert.equal(
        actualByShard.get(shard),
        expected.profiles[shard - 1],
        `sparse policy checkout profile mismatch for shard ${shard}`
      );
    }
    const normalCount = fullShardTasks.filter(task => task.profile === 'normal').length;
    const postgresCount = fullShardTasks.filter(task => task.profile === 'postgres').length;
    assert.ok(normalCount > 0, 'expected at least one proven-pure normal shard');
    assert.ok(postgresCount > 0, 'expected at least one postgres shard');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('partition drift and protected changed files fail closed to postgres for all 96 shards', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const write = (rel, body) => {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    };
    addWebShardPartitionFixture(write);
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'partition drift fixture']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const planWith = changedFiles =>
      buildNativePlan(
        {
          version: 1,
          event: 'pull_request',
          repo: 'Kilo-Org/cloud',
          testedSha: headSha,
          baseSha: base,
          policySha: base,
          prNumber: 38,
          forceFull: true,
          changedFiles,
        },
        { cwd: dir, policyRoot: repoRoot }
      );
    const assertAllPostgres = plan => {
      const fullShardTasks = plan.tasks.filter(
        task => task.input.kind === 'web-test-shard' && task.input.mode === 'full'
      );
      assert.equal(fullShardTasks.length, FULL_WEB_SHARDS.length);
      for (const task of fullShardTasks) {
        assert.equal(task.profile, 'postgres', `${task.key} fails closed to postgres`);
      }
    };
    const timingShardsPath = join(dir, 'scripts/ci/web-test-timing-shards.cjs');
    const timingShardsSource = readFileSync(timingShardsPath, 'utf8');
    assert.match(timingShardsSource, /const DB_SHARD_COST_MULTIPLIER = 2\.4;/);
    writeFileSync(
      timingShardsPath,
      timingShardsSource.replace(
        'const DB_SHARD_COST_MULTIPLIER = 2.4;',
        'const DB_SHARD_COST_MULTIPLIER = 2;'
      )
    );
    assert.equal(
      computeWebShardProfiles(dir, {
        shardCount: FULL_WEB_SHARDS.length,
        changedFiles: [],
        policyDir: repoRoot,
      }),
      undefined,
      'mutated shared partition code fails closed'
    );
    assertAllPostgres(planWith(['docs/note.md']));

    writeFileSync(timingShardsPath, timingShardsSource);
    assert.equal(
      computeWebShardProfiles(dir, {
        shardCount: FULL_WEB_SHARDS.length,
        changedFiles: ['apps/web/src/tests/setup/timing-sequencer.cjs'],
        policyDir: repoRoot,
      }),
      undefined,
      'protected changed file fails closed'
    );
    assertAllPostgres(planWith(['apps/web/src/tests/setup/timing-sequencer.cjs']));

    const wrapperPath = join(dir, 'apps/web/src/tests/setup/timing-sequencer.cjs');
    writeFileSync(
      wrapperPath,
      `${readFileSync(wrapperPath, 'utf8')}\nfunction shardTests() { return []; }\n`
    );
    assert.equal(
      computeWebShardProfiles(dir, {
        shardCount: FULL_WEB_SHARDS.length,
        changedFiles: [],
        policyDir: repoRoot,
      }),
      undefined,
      'modified delegation wrapper fails closed'
    );
    assertAllPostgres(planWith(['docs/note.md']));
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('web-test shard delegation fails closed when TimingSequencer.shard returns a custom slice', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const write = (rel, body) => {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    };
    addWebShardPartitionFixture(write);
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'shard delegation fixture']);
    const wrapperPath = join(dir, 'apps/web/src/tests/setup/timing-sequencer.cjs');
    const wrapperSource = readFileSync(wrapperPath, 'utf8');
    assert.match(wrapperSource, /return shardTests\(tests, options\);/);
    writeFileSync(
      wrapperPath,
      wrapperSource.replace('return shardTests(tests, options);', 'return tests.slice(0, 1);')
    );
    assert.equal(
      computeWebShardProfiles(dir, {
        shardCount: FULL_WEB_SHARDS.length,
        changedFiles: [],
        policyDir: repoRoot,
      }),
      undefined,
      'mutated shard() body fails closed to postgres'
    );
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('uts-postgres tasks run the normal profile without sidecar services', () => {
  const { dir, base, git } = fixture;
  const rel = 'services/uts/src/index.ts';
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const uts = 2;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'uts change']);
    const headSha = git(['rev-parse', 'HEAD']).trim();
    const plan = buildNativePlan(
      {
        version: 1,
        event: 'pull_request',
        repo: 'Kilo-Org/cloud',
        testedSha: headSha,
        baseSha: base,
        policySha: base,
        prNumber: 35,
      },
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const utsTasks = plan.tasks.filter(task => task.input.kind === 'uts-postgres');
    assert.ok(utsTasks.length > 0, 'uts-postgres obligations produce tasks');
    for (const task of utsTasks) {
      assert.equal(task.profile, 'normal', `${task.key} avoids the postgres sidecar profile`);
      const command = resolveTaskCommand(
        {
          version: 1,
          taskKey: task.key,
          suite: task.suite,
          profile: task.profile,
          input: task.input,
        },
        { cwd: '/workspace/repo', runnerTemp: '/tmp' }
      );
      assert.equal(command.supported, true);
      assert.ok(
        command.steps.some(step => step.args.includes('scripts/ci-postgres.ts')),
        'uts-postgres still uses its embedded ci-postgres runner'
      );
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

const CACHE_KEY_RE = /^t1:[0-9a-f]{64}$/;
const CACHE_KINDS = new Set([
  'typecheck-group',
  'lint-group',
  'format-check',
  'repo-guards',
  'dependency-cycle-check',
  'mobile-typecheck',
  'mobile-lint',
  'mobile-i18n-catalogs',
  'mobile-test-shard',
  'workspace-packed-bin',
  'test-scripts-shard',
  'web-test-shard',
  'cloud-agent-row',
]);

function resetFixture() {
  const { dir, base, git } = fixture;
  git(['reset', '--quiet', '--hard', base]);
  git(['clean', '--quiet', '-f']);
  return { dir, base, git };
}

function commitFixtureChange(rel, body, message) {
  const { dir, base, git } = resetFixture();
  const target = join(dir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', message]);
  return { dir, base, git, headSha: git(['rev-parse', 'HEAD']).trim() };
}

function planInput(base, headSha, overrides = {}) {
  return {
    version: 1,
    event: 'pull_request',
    repo: 'Kilo-Org/cloud',
    testedSha: headSha,
    baseSha: base,
    policySha: base,
    prNumber: 51,
    ...overrides,
  };
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function expectedTreeHint(task, { treeSha, policySha }) {
  const payload = canonicalJson([
    'kwf-tree-hint-v1',
    treeSha,
    policySha,
    process.platform,
    process.arch,
    process.versions.node,
    task.key,
    task.suite,
    task.profile,
    task.input,
  ]);
  return `t1:${createHash('sha256').update(payload).digest('hex')}`;
}

function assertValidPlanHints(plan, { treeSha, policySha }) {
  assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
  let hinted = 0;
  for (const task of plan.tasks) {
    if (!Object.hasOwn(task, 'cacheKey')) continue;
    hinted += 1;
    assert.notEqual(task.cacheKey, null, `${task.key} never emits null cacheKey`);
    assert.match(task.cacheKey, CACHE_KEY_RE, `${task.key} emits a t1 cacheKey`);
    assert.equal(
      task.cacheKey,
      expectedTreeHint(task, { treeSha, policySha }),
      `${task.key} matches the canonical tree hint payload`
    );
    assert.ok(CACHE_KINDS.has(task.input.kind), `${task.key} kind is allowlisted`);
    const postgresWebShard = task.input.kind === 'web-test-shard' && task.input.mode === 'full';
    assert.ok(
      task.profile === 'fast' ||
        task.profile === 'normal' ||
        (postgresWebShard && task.profile === 'postgres'),
      `${task.key} uses an allowed profile`
    );
  }
  return hinted;
}

test('pull_request plans omit cacheKey while merge_group and push emit t1 hints', () => {
  const shared = commitFixtureChange(
    'packages/shared/src/index.ts',
    'export const value = "changed";\n',
    'shared change'
  );
  try {
    const treeSha = shared.git(['rev-parse', 'HEAD^{tree}']).trim();
    const pullRequestPlan = buildNativePlan(planInput(shared.base, shared.headSha), {
      cwd: shared.dir,
      policyRoot: repoRoot,
    });
    assert.deepEqual(validateNativePlan(pullRequestPlan), { ok: true, problems: [] });
    assert.ok(pullRequestPlan.tasks.length > 0);
    for (const task of pullRequestPlan.tasks) {
      assert.equal(
        Object.hasOwn(task, 'cacheKey'),
        false,
        `${task.key} omits cacheKey on pull_request`
      );
    }

    for (const event of ['merge_group', 'push']) {
      const plan = buildNativePlan(planInput(shared.base, shared.headSha, { event }), {
        cwd: shared.dir,
        policyRoot: repoRoot,
      });
      const hinted = assertValidPlanHints(plan, { treeSha, policySha: shared.base });
      assert.ok(hinted > 0, `${event} emits at least one cacheKey`);
      const typecheckTasks = plan.tasks.filter(task => task.input.kind === 'typecheck-group');
      const lintTasks = plan.tasks.filter(task => task.input.kind === 'lint-group');
      assert.ok(typecheckTasks.length > 0, `${event} selects typecheck groups`);
      assert.ok(lintTasks.length > 0, `${event} selects lint groups`);
      for (const task of [...typecheckTasks, ...lintTasks]) {
        if (task.input.kind === 'typecheck-group' && task.input.group === 'trpc') {
          assert.equal(
            Object.hasOwn(task, 'cacheKey'),
            false,
            `${event} ${task.key} is event-dependent and emits no cacheKey`
          );
          continue;
        }
        assert.match(task.cacheKey, CACHE_KEY_RE, `${event} ${task.key} emits a t1 cacheKey`);
      }
      const again = buildNativePlan(planInput(shared.base, shared.headSha, { event }), {
        cwd: shared.dir,
        policyRoot: repoRoot,
      });
      const keys = plan.tasks.map(task => [task.key, task.cacheKey]);
      assert.deepEqual(
        again.tasks.map(task => [task.key, task.cacheKey]),
        keys,
        `${event} cacheKey hints are deterministic`
      );
    }
  } finally {
    shared.git(['reset', '--quiet', '--hard', shared.base]);
    shared.git(['clean', '--quiet', '-f']);
  }
});

test('merge_group mobile plans hint only allowlisted mobile tasks', () => {
  const mobile = commitFixtureChange(
    'apps/mobile/src/index.ts',
    'export const mobile = 2;\n',
    'mobile change'
  );
  try {
    const treeSha = mobile.git(['rev-parse', 'HEAD^{tree}']).trim();
    const plan = buildNativePlan(planInput(mobile.base, mobile.headSha, { event: 'merge_group' }), {
      cwd: mobile.dir,
      policyRoot: repoRoot,
    });
    assertValidPlanHints(plan, { treeSha, policySha: mobile.base });
    for (const kind of ['mobile-typecheck', 'mobile-lint', 'mobile-test-shard']) {
      const tasks = plan.tasks.filter(task => task.input.kind === kind);
      assert.ok(tasks.length > 0, `mobile change selects ${kind}`);
      for (const task of tasks) {
        assert.match(task.cacheKey, CACHE_KEY_RE, `${task.key} emits a t1 cacheKey`);
      }
    }
    for (const kind of ['mobile-i18n-leftover', 'mobile-check-unused']) {
      for (const task of plan.tasks.filter(entry => entry.input.kind === kind)) {
        assert.equal(
          Object.hasOwn(task, 'cacheKey'),
          false,
          `${task.key} stays outside the audited allowlist`
        );
      }
    }
  } finally {
    mobile.git(['reset', '--quiet', '--hard', mobile.base]);
    mobile.git(['clean', '--quiet', '-f']);
  }
});

test('tree hints survive same-tree commit shas and change with the tree', () => {
  const { dir, base, git } = resetFixture();
  try {
    const rel = 'services/web-health-check/src/index.ts';
    writeFileSync(join(dir, rel), 'export const health = 1;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'health one']);
    const firstHead = git(['rev-parse', 'HEAD']).trim();
    const firstTree = git(['rev-parse', 'HEAD^{tree}']).trim();
    const build = headSha =>
      buildNativePlan(planInput(base, headSha, { event: 'merge_group' }), {
        cwd: dir,
        policyRoot: repoRoot,
      });
    const findTask = plan => {
      const task = plan.tasks.find(entry =>
        entry.obligations.some(id => id.startsWith('workspace-tests/web-health-check'))
      );
      assert.ok(task, 'web-health-check workspace task exists');
      assert.equal(task.profile, 'normal');
      assert.deepEqual(
        task.input.members.map(member => member.name),
        ['web-health-check']
      );
      return task;
    };
    const firstPlan = build(firstHead);
    assertValidPlanHints(firstPlan, { treeSha: firstTree, policySha: base });
    const firstKey = findTask(firstPlan).cacheKey;
    assert.match(firstKey, CACHE_KEY_RE);

    git(['commit', '--quiet', '--allow-empty', '-m', 'same tree new commit']);
    const secondHead = git(['rev-parse', 'HEAD']).trim();
    assert.notEqual(secondHead, firstHead);
    assert.equal(git(['rev-parse', 'HEAD^{tree}']).trim(), firstTree);
    const secondPlan = build(secondHead);
    assert.equal(secondPlan.testedSha, secondHead);
    assert.equal(findTask(secondPlan).cacheKey, firstKey);

    writeFileSync(join(dir, rel), 'export const health = 2;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'health two']);
    const thirdHead = git(['rev-parse', 'HEAD']).trim();
    const thirdTree = git(['rev-parse', 'HEAD^{tree}']).trim();
    assert.notEqual(thirdTree, firstTree);
    const thirdPlan = build(thirdHead);
    assertValidPlanHints(thirdPlan, { treeSha: thirdTree, policySha: base });
    const thirdKey = findTask(thirdPlan).cacheKey;
    assert.notEqual(thirdKey, firstKey);
    assert.match(thirdKey, CACHE_KEY_RE);
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('plans fail closed for cache hints on unsafe merge_group runs', () => {
  const noHintScenarios = [
    ['forceFull', 'packages/shared/src/index.ts', { forceFull: true }],
    ['policy change', '.github/workflows/ci.yml', {}],
    ['scripts/ci change', 'scripts/ci/new-helper.mjs', {}],
    ['security auto-analysis change', 'services/security-auto-analysis/src/index.ts', {}],
    ['github egress client change', 'packages/github-egress-client/src/index.ts', {}],
    ['sts change', 'services/sts/src/index.ts', {}],
    ['auth path change', 'packages/shared/src/auth.ts', {}],
    ['null baseSha', 'packages/shared/src/index.ts', { baseSha: null }],
    ['missing base commit', 'packages/shared/src/index.ts', { baseSha: 'b'.repeat(40) }],
  ];
  for (const [label, rel, inputOverrides] of noHintScenarios) {
    const { dir, base, git, headSha } = commitFixtureChange(
      rel,
      `changed ${label}\n`,
      `${label} change`
    );
    try {
      const plan = buildNativePlan(
        planInput(base, headSha, { event: 'merge_group', ...inputOverrides }),
        { cwd: dir, policyRoot: repoRoot }
      );
      assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] }, label);
      for (const task of plan.tasks) {
        assert.equal(
          Object.hasOwn(task, 'cacheKey'),
          false,
          `${label}: ${task.key} emits no cacheKey`
        );
      }
    } finally {
      git(['reset', '--quiet', '--hard', base]);
      git(['clean', '--quiet', '-f']);
    }
  }

  const web = commitFixtureChange('apps/web/src/main.ts', 'export const main = 2;\n', 'web change');
  try {
    const plan = buildNativePlan(planInput(web.base, web.headSha, { event: 'merge_group' }), {
      cwd: web.dir,
      policyRoot: repoRoot,
    });
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const webTasks = plan.tasks.filter(task => task.input.kind === 'web-test-shard');
    assert.ok(webTasks.length > 0);
    for (const task of webTasks) {
      assert.equal(task.input.mode, 'related', `${task.key} stays in related mode`);
      assert.equal(
        Object.hasOwn(task, 'cacheKey'),
        false,
        `${task.key} related web-test-shard is outside the allowlist`
      );
    }
  } finally {
    web.git(['reset', '--quiet', '--hard', web.base]);
    web.git(['clean', '--quiet', '-f']);
  }

  const isolated = commitFixtureChange(
    'services/github-egress/src/index.ts',
    'export const egress = 2;\n',
    'isolated workspace change'
  );
  try {
    const plan = buildNativePlan(
      planInput(isolated.base, isolated.headSha, { event: 'merge_group' }),
      { cwd: isolated.dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    const task = plan.tasks.find(entry =>
      entry.obligations.some(id => id.startsWith('workspace-tests/@kilocode/github-egress'))
    );
    assert.ok(task, 'isolated workspace task exists');
    assert.equal(task.profile, 'normal');
    assert.equal(
      Object.hasOwn(task, 'cacheKey'),
      false,
      'original isolated lane fails closed after downgrade'
    );
  } finally {
    isolated.git(['reset', '--quiet', '--hard', isolated.base]);
    isolated.git(['clean', '--quiet', '-f']);
  }

  const dbChange = commitFixtureChange(
    'packages/db/src/index.ts',
    'export const db = 4;\n',
    'db change'
  );
  try {
    const plan = buildNativePlan(
      planInput(dbChange.base, dbChange.headSha, { event: 'merge_group' }),
      { cwd: dbChange.dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    for (const task of plan.tasks) {
      if (task.input.kind === 'web-test-shard' && task.input.mode === 'full') continue;
      if (task.profile === 'postgres' || task.input.kind === 'test-scripts-db') {
        assert.equal(
          Object.hasOwn(task, 'cacheKey'),
          false,
          `${task.key} postgres task emits no cacheKey`
        );
      }
    }
  } finally {
    dbChange.git(['reset', '--quiet', '--hard', dbChange.base]);
    dbChange.git(['clean', '--quiet', '-f']);
  }
});

test('merge_group full web shards hint across normal and postgres while related stay unhinted', () => {
  const { dir, base, git } = fixture;
  try {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
    const write = (rel, body) => {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    };
    addWebShardPartitionFixture(write);
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'web cache partition fixture']);
    const partitionBase = git(['rev-parse', 'HEAD']).trim();

    write('packages/db/src/index.ts', 'export const db = 5;\n');
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'web cache full trigger']);
    const fullHead = git(['rev-parse', 'HEAD']).trim();
    const fullTree = git(['rev-parse', 'HEAD^{tree}']).trim();
    const plan = buildNativePlan(planInput(partitionBase, fullHead, { event: 'merge_group' }), {
      cwd: dir,
      policyRoot: repoRoot,
    });
    assertValidPlanHints(plan, { treeSha: fullTree, policySha: partitionBase });
    const fullTasks = plan.tasks.filter(
      task => task.input.kind === 'web-test-shard' && task.input.mode === 'full'
    );
    assert.equal(fullTasks.length, FULL_WEB_SHARDS.length);
    assert.ok(
      fullTasks.some(task => task.profile === 'normal'),
      'pure web shards use the normal profile'
    );
    assert.ok(
      fullTasks.some(task => task.profile === 'postgres'),
      'database web shards use the postgres profile'
    );
    for (const task of fullTasks) {
      assert.match(task.cacheKey, CACHE_KEY_RE, `${task.key} full web shard emits a t1 cacheKey`);
    }

    git(['reset', '--quiet', '--hard', partitionBase]);
    git(['clean', '--quiet', '-f']);
    write('apps/web/src/main.ts', "export const main = 'related';\n");
    git(['add', '-A']);
    git(['commit', '--quiet', '-m', 'web cache related change']);
    const relatedHead = git(['rev-parse', 'HEAD']).trim();
    const relatedPlan = buildNativePlan(
      planInput(partitionBase, relatedHead, { event: 'merge_group' }),
      { cwd: dir, policyRoot: repoRoot }
    );
    assert.deepEqual(validateNativePlan(relatedPlan), { ok: true, problems: [] });
    const relatedTasks = relatedPlan.tasks.filter(task => task.input.kind === 'web-test-shard');
    assert.ok(relatedTasks.length > 0);
    for (const task of relatedTasks) {
      assert.equal(task.input.mode, 'related');
      assert.equal(
        Object.hasOwn(task, 'cacheKey'),
        false,
        `${task.key} related web shard emits no cacheKey`
      );
    }
  } finally {
    git(['reset', '--quiet', '--hard', base]);
    git(['clean', '--quiet', '-f']);
  }
});

test('validateNativePlan rejects malformed cacheKey values', () => {
  const shared = commitFixtureChange(
    'packages/shared/src/index.ts',
    'export const value = "validate";\n',
    'shared change'
  );
  try {
    const plan = buildNativePlan(planInput(shared.base, shared.headSha, { event: 'merge_group' }), {
      cwd: shared.dir,
      policyRoot: repoRoot,
    });
    assert.deepEqual(validateNativePlan(plan), { ok: true, problems: [] });
    assert.ok(plan.tasks.length > 0);
    const taskIndex = plan.tasks.findIndex(
      task => task.input.kind === 'typecheck-group' || task.input.kind === 'lint-group'
    );
    assert.notEqual(taskIndex, -1);
    const taskKey = plan.tasks[taskIndex].key;

    const malformed = [
      't1:short',
      `x1:${'a'.repeat(64)}`,
      `t1:${'A'.repeat(64)}`,
      `t1:${'a'.repeat(63)}`,
      '',
      'not-a-key',
      123,
      {},
    ];
    for (const value of malformed) {
      const copy = structuredClone(plan);
      copy.tasks[taskIndex].cacheKey = value;
      const result = validateNativePlan(copy);
      assert.equal(result.ok, false, `rejects ${JSON.stringify(value)}`);
      assert.ok(
        result.problems.includes(`task ${taskKey} has invalid cacheKey`),
        `reports invalid cacheKey for ${JSON.stringify(value)}`
      );
    }

    const omitted = structuredClone(plan);
    delete omitted.tasks[taskIndex].cacheKey;
    assert.deepEqual(validateNativePlan(omitted), { ok: true, problems: [] });

    const nulled = structuredClone(plan);
    nulled.tasks[taskIndex].cacheKey = null;
    assert.deepEqual(validateNativePlan(nulled), { ok: true, problems: [] });
  } finally {
    shared.git(['reset', '--quiet', '--hard', shared.base]);
    shared.git(['clean', '--quiet', '-f']);
  }
});
