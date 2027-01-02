#!/usr/bin/env node
// Native planner: turns versioned native CI admission input into a NativePlan
// v1 DAG. Selection stays in the existing Cloud planners (selected-obligations,
// affected-workspaces, match-path-filters, cloud-agent-plan, pack-selected-tests
// and ci-wiring-suites); this module projects their output into executable
// tasks and delegates task execution to kwf-task.mjs. No arbitrary commands,
// images, mounts or credentials cross this boundary.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule } from '../validate.mjs';
import { packCloudAgentParts } from './cloud-agent-plan.mjs';
import {
  FULL_WEB_SHARDS,
  MAX_RELATED_WEB_SHARDS,
  evaluateFilters,
  matchesFilterPattern,
} from './match-path-filters.mjs';
import {
  DB_SUITES,
  EXTENSION_IDENTITIES,
  EXTENSION_SHARDS,
  MOBILE_RELATED_MAX_FILES,
  MOBILE_RELATED_MAX_GUARD_FILES,
  MOBILE_RELATED_SHARD_COUNT,
} from './full-inventory.mjs';
import { discoverMobileFsReadingTestPaths } from './mobile-fs-reading-tests.mjs';
import {
  isMobileRelatedGuardFileList,
  isMobileRelatedSourceFile,
  isMobileRelatedSourceFileList,
} from './mobile-related-input.mjs';
import { logicalId, packMatrix } from './pack-selected-tests.mjs';
import { isValidCommit } from './resolve-base-sha.mjs';
import { buildSelectedObligations, validateSelectedObligations } from './selected-obligations.mjs';
import { TASK_CACHE_KEY_RE, attachTreeCacheHints } from './kwf-task-cache.mjs';
import { computeWebShardProfiles } from './web-test-partition.mjs';

export const NATIVE_PLAN_VERSION = 1;
export const MAX_TASKS = 512;
export const MAX_EDGES = 4096;
export const MAX_PLAN_BYTES = 2 * 1024 * 1024;
export const MAX_TASK_INPUT_BYTES = 64 * 1024;
export const MAX_AFFECTED_INPUT_BYTES = 16 * 1024;

const SHA_RE = /^[0-9a-f]{40}$/;
const SUITE_NAMES = Object.freeze(['ci', 'kilo-app-ci', 'extension-ci', 'kilo-mcp-catalog']);
const PROFILE_VALUES = new Set(['fast', 'normal', 'postgres', 'isolated', 'hosted']);
const DISPOSITIONS = new Set(['execute', 'not_applicable', 'unsupported']);
const EVENTS = new Set(['pull_request', 'merge_group', 'push']);
const SUPPORTED_REPO = 'Kilo-Org/cloud';
const POLICY_FILE_RE =
  /^(?:\.github\/(?:workflows|actions)\/.+|scripts\/ci\/.+|scripts\/(?:affected-workspaces|changed-dependencies|ci-wiring-suites|validate|build-key-inputs|harness-sdk-build-key|trpc-declaration-key|ttsc-plugin-key)\.mjs|scripts\/changed-workspaces\.sh|scripts\/(?:typecheck-all|lint-all)\.sh|services\/uts\/scripts\/ci-postgres\.ts)$/;
const TASK_KEY_RE = /^[a-zA-Z0-9._:/-]{1,256}$/;

const INPUT_KEYS = new Set([
  'version',
  'event',
  'repo',
  'testedSha',
  'baseSha',
  'policySha',
  'changedFiles',
  'prNumber',
  'mergeGroupBaseSha',
  'forceFull',
]);

const WORKSPACE_MEMBER_RE = /^[A-Za-z0-9._@/-]+$/;
const SAFE_PATH_RE = /^[A-Za-z0-9._@()[\]/-]+$/;
const ROOT_PROJECT = 'kilocode-monorepo';
const PNPM_STORE_ENV = 'PNPM_STORE_DIR';

const UNSAFE_DISPOSITION_PROFILES = new Set(['isolated', 'hosted']);

// ci obligations that need GitHub Actions capabilities the native sandbox does
// not provide: GitHub OIDC, nested Docker/sudo, dual privileged PostgreSQL
// services, Rust+sshd, or hosted Rust/Chromium runners. ci.yml still enforces
// them; the native plan stays execute for every other ci obligation.
export const GHA_DELEGATED_CI_OBLIGATIONS = Object.freeze([
  'dedicated/vercel-firewall-rules',
  'dedicated/browser-acl',
  'dedicated/sts-db-lease-postgres',
  'uts-postgres/migration-gate',
  'dedicated/mobile-ssh-rust-integration',
  'dedicated/mobile-diagram-host',
  'dedicated/mobile-ssh-rust',
]);

// Extension Chrome e2e obligations need a hosted Chromium/xvfb runner the
// native sandbox does not provide. extension-ci.yml still enforces them on
// GHA; the native plan keeps the build-firefox and verify tasks executable.
export function deriveGhaDelegatedExtensionObligations(identities, shards) {
  if (!Array.isArray(identities) || !Array.isArray(shards) || shards.length === 0) {
    fail('extension identities and shards must be non-empty arrays');
  }
  const expected = new Set(
    shards.map(shard => {
      if (!Number.isInteger(shard) || shard < 1) {
        fail(`extension shard ${JSON.stringify(shard)} must be a positive integer`);
      }
      return `extension/e2e-chrome-${shard}/${shards.length}`;
    })
  );
  if (expected.size !== shards.length) {
    fail('extension shards must be unique');
  }
  const derived = [];
  for (const identity of identities) {
    if (typeof identity !== 'string' || identity.length === 0) {
      fail(`extension identity ${JSON.stringify(identity)} must be a non-empty string`);
    }
    if (identity.startsWith('extension/')) {
      fail(`extension identity ${identity} must not include the extension/ prefix`);
    }
    if (identity.startsWith('e2e-chrome-')) {
      derived.push(`extension/${identity}`);
    }
  }
  if (derived.length === 0) {
    fail('extension identities must include the e2e-chrome shards');
  }
  const seen = new Set();
  for (const obligation of derived) {
    if (seen.has(obligation) || !expected.has(obligation)) {
      fail(`unexpected extension e2e obligation ${obligation}`);
    }
    seen.add(obligation);
  }
  for (const obligation of expected) {
    if (!seen.has(obligation)) {
      fail(`missing extension e2e obligation ${obligation}`);
    }
  }
  return derived;
}

export const GHA_DELEGATED_EXTENSION_OBLIGATIONS = Object.freeze(
  deriveGhaDelegatedExtensionObligations(EXTENSION_IDENTITIES, EXTENSION_SHARDS)
);

const GHA_DELEGATED_OBLIGATIONS = Object.freeze([
  ...GHA_DELEGATED_CI_OBLIGATIONS,
  ...GHA_DELEGATED_EXTENSION_OBLIGATIONS,
]);
const GHA_DELEGATED_OBLIGATION_SET = new Set(GHA_DELEGATED_OBLIGATIONS);

const TIMEOUT_SECONDS = Object.freeze({
  repoChecks: 900,
  ciWiring: 600,
  typecheck: 900,
  lint: 900,
  webTest: 1800,
  testScripts: 1200,
  testScriptsDb: 1800,
  utsPostgres: 900,
  workspacePacked: 1800,
  workspaceSingle: 900,
  cloudAgent: 900,
  mobile: 900,
  mobileTest: 1200,
  extension: 900,
  extensionE2e: 1800,
  catalogPr: 1200,
  catalogMain: 1200,
  hostedLong: 1800,
});

function fail(message) {
  throw new TypeError(`kwf plan: ${message}`);
}

function requireObject(value, name) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${name} must be an object`);
  }
  return value;
}

function requireStringArray(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    fail(`${name} must be an array of strings`);
  }
  return value;
}

function requireSha(value, name) {
  if (typeof value !== 'string' || !SHA_RE.test(value))
    fail(`${name} must be a 40-character hex sha`);
  return value;
}

function validateInput(input) {
  requireObject(input, 'input');
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) fail(`unknown input field ${key}`);
  }
  if (input.version !== 1) fail('version must be 1');
  if (!EVENTS.has(input.event)) fail(`event must be one of ${[...EVENTS].join(', ')}`);
  if (input.repo !== SUPPORTED_REPO) fail(`repo must be ${SUPPORTED_REPO}`);
  requireSha(input.testedSha, 'testedSha');
  if (input.baseSha !== null && input.baseSha !== undefined) requireSha(input.baseSha, 'baseSha');
  requireSha(input.policySha, 'policySha');
  if (input.changedFiles !== undefined) {
    for (const file of requireStringArray(input.changedFiles, 'changedFiles')) {
      if (file === '' || file.includes('\0') || file.startsWith('/')) {
        fail('changedFiles must hold relative non-empty paths');
      }
    }
  }
  if (input.prNumber !== undefined && (!Number.isInteger(input.prNumber) || input.prNumber < 1)) {
    fail('prNumber must be a positive integer');
  }
  if (
    input.mergeGroupBaseSha !== undefined &&
    input.mergeGroupBaseSha !== null &&
    (typeof input.mergeGroupBaseSha !== 'string' || !SHA_RE.test(input.mergeGroupBaseSha))
  ) {
    fail('mergeGroupBaseSha must be null or a 40-character hex sha');
  }
  if (input.forceFull !== undefined && typeof input.forceFull !== 'boolean') {
    fail('forceFull must be a boolean');
  }
  return {
    version: 1,
    event: input.event,
    repo: input.repo,
    testedSha: input.testedSha,
    baseSha: input.baseSha ?? null,
    policySha: input.policySha,
    changedFiles: input.changedFiles,
    prNumber: input.prNumber,
    mergeGroupBaseSha: input.mergeGroupBaseSha ?? null,
    forceFull: input.forceFull === true,
  };
}

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

function gitStrict(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = String(error?.stderr ?? '').trim();
    fail(`git ${args[0] ?? ''} failed: ${stderr || error.message}`);
  }
}

function commitExists(sha, cwd) {
  return isValidCommit(sha, args => git(args, cwd).trim());
}

function verifyTestedCheckout(testedSha, cwd) {
  if (!commitExists(testedSha, cwd)) {
    fail(`testedSha ${testedSha} is not a commit in this checkout`);
  }
  const head = gitStrict(['rev-parse', '--verify', 'HEAD^{commit}'], cwd).trim();
  if (head !== testedSha) {
    fail(`tested checkout HEAD ${head} does not equal testedSha ${testedSha}`);
  }
}

function changedFilesFromGit(baseSha, testedSha, cwd) {
  verifyTestedCheckout(testedSha, cwd);
  if (!baseSha || !commitExists(baseSha, cwd)) return [];
  const out = gitStrict(['diff', '-z', '--no-renames', '--name-only', baseSha, testedSha], cwd);
  return out.split('\0').filter(Boolean);
}

function pnpmStoreDir() {
  const configured = process.env[PNPM_STORE_ENV];
  if (typeof configured !== 'string' || configured === '') return null;
  try {
    return statSync(configured).isDirectory() ? configured : null;
  } catch {
    return null;
  }
}

function ensureRootManifestDependencies(repoDir, filters) {
  if (filters.manifests !== 'true') return;
  if (existsSync(resolve(repoDir, 'node_modules', 'js-yaml', 'package.json'))) return;
  const args = ['--filter', ROOT_PROJECT, 'install', '--frozen-lockfile', '--ignore-scripts'];
  const run = installArgs =>
    execFileSync('pnpm', installArgs, {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const storeDir = pnpmStoreDir();
  if (storeDir !== null) {
    const storeArgs = ['--store-dir', storeDir];
    try {
      run([...args, '--offline', ...storeArgs]);
      return;
    } catch (error) {
      if (error?.signal) throw error;
    }
    // Offline misses delta packages; stay on the mounted store and prefer it
    // so only missing packages hit the registry and writes stay in the upper.
    run([...args, '--prefer-offline', ...storeArgs]);
    return;
  }
  run(args);
}

function runAffected(repoDir, policyRoot, baseSha, full) {
  const script = resolve(policyRoot, 'scripts/affected-workspaces.mjs');
  const args = full
    ? ['--full', baseSha ?? '']
    : [baseSha ?? '', '--also-omit-reader-edge', 'apps/mobile:packages/trpc'];
  const out = execFileSync(process.execPath, [script, ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(out);
  return requireObject(parsed, 'affected');
}

function runWorkspaceRows({
  repoDir,
  policyRoot,
  affected,
  baseSha,
  event,
  filters,
  effectiveFull,
  ttscPluginMissing,
}) {
  const script = resolve(policyRoot, 'scripts/changed-workspaces.sh');
  const args = [];
  if (effectiveFull) args.push('--all');
  for (const dir of affected.test_only_dirs ?? []) args.push('--include', dir);
  args.push('--exclude', 'services/cloud-agent-next');
  args.push('--exclude', 'apps/web');
  args.push('--exclude', 'apps/mobile');
  if (event !== 'merge_group') args.push('--exclude', 'apps/extension');
  if (filters.harness_sdk === 'true' || ttscPluginMissing) {
    args.push('--exclude', 'packages/harness-sdk');
  }
  // The script only consults GITHUB_EVENT_NAME to resolve its diff base; with
  // merge_group it uses BASE_SHA, which matches AFFECTED.base and reuses the
  // document this planner already computed instead of re-detecting.
  const out = execFileSync('bash', [script, ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'merge_group',
      BASE_SHA: baseSha ?? '',
      AFFECTED: JSON.stringify(affected),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(out || '[]');
  if (!Array.isArray(parsed)) fail('changed-workspaces.sh returned a non-array');
  return parsed;
}

function readWorkflow(policyRoot, name) {
  return readFileSync(resolve(policyRoot, '.github/workflows', name), 'utf8');
}

function stepRunBlock(text, id) {
  const lines = text.split('\n');
  const idIdx = lines.findIndex(line => line.trim() === `id: ${id}`);
  if (idIdx === -1) fail(`workflow step ${id} not found`);
  let runIdx = -1;
  for (let i = idIdx + 1; i < lines.length; i++) {
    if (/^ {6}- /.test(lines[i])) break;
    if (/^\s+run: \|/.test(lines[i])) {
      runIdx = i;
      break;
    }
    if (/^\s+run: >/.test(lines[i])) fail(`workflow step ${id} run block is folded`);
  }
  if (runIdx === -1) fail(`workflow step ${id} has no literal run block`);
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
  if (block.length === 0) fail(`workflow step ${id} run block is empty`);
  return `${block.join('\n')}\n`;
}

function parseExtensionPatterns(policyRoot) {
  const text = readWorkflow(policyRoot, 'extension-ci.yml');
  const lines = text.split('\n');
  const stepIdx = lines.findIndex(line => line.trim() === 'id: filter');
  if (stepIdx === -1) fail('extension filter step not found');
  const filtersIdx = lines.findIndex(
    (line, index) => index > stepIdx && /^\s+filters: \|/.test(line)
  );
  if (filtersIdx === -1) fail('extension filters block not found');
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
    if (!item || !current) fail(`unparsed extension filter line: ${line}`);
    patterns[current].push(item[1]);
  }
  if (!patterns.extension?.length || !patterns.extension_e2e?.length) {
    fail('extension filter patterns missing from extension-ci.yml');
  }
  return patterns;
}

function parseMobilePatterns(policyRoot) {
  const text = readWorkflow(policyRoot, 'kilo-app-ci.yml');
  const block = stepRunBlock(text, 'detect');
  const lintOnly = /! grep -qv '([^']+)' <<< "\$changed"/.exec(block);
  const catalogs = /if grep -Eq '([^']+)' <<< "\$changed"; then\s*\n\s*echo "catalogs=true"/.exec(
    block
  );
  const oxlint = /if grep -Eq '([^']+)' <<< "\$changed"; then\s*\n\s*echo "mobile=true"/.exec(
    block
  );
  const families =
    /if grep -Eq '([^']+)' <<< "\$changed" \|\|\s*\n\s*grep -Eq '([^']+)' <<< "\$changed"; then\s*\n\s*echo "mobile=true"/.exec(
      block
    );
  if (!lintOnly || !catalogs || !oxlint || !families) {
    fail('mobile change-detection patterns missing from kilo-app-ci.yml');
  }
  return {
    lintOnly: new RegExp(lintOnly[1]),
    catalogs: new RegExp(catalogs[1]),
    oxlint: new RegExp(oxlint[1]),
    families: new RegExp(families[1]),
    installs: new RegExp(families[2]),
  };
}

function parseCatalogPatterns(policyRoot) {
  const text = readWorkflow(policyRoot, 'kilo-mcp-catalog.yml');
  const patterns = [...text.matchAll(/grep -Eq? '([^']+)'/g)].map(match => match[1]);
  if (patterns.length !== 3) {
    fail(`kilo-mcp-catalog.yml must hold 3 change-detection patterns, found ${patterns.length}`);
  }
  if (patterns[0] !== patterns[1]) {
    fail('PR and push catalog change-detection patterns diverge');
  }
  return { catalog: new RegExp(patterns[0]), tooling: new RegExp(patterns[2]) };
}

function selectExtension({ policyRoot, changedFiles, event, baseValid, effectiveFull }) {
  if (effectiveFull) return { extension: true, extensionE2e: true, forceFull: true };
  const patterns = parseExtensionPatterns(policyRoot);
  const hit = name =>
    changedFiles.some(file => patterns[name].some(pattern => matchesFilterPattern(file, pattern)));
  const emptyMergeBase = event === 'merge_group' && !baseValid;
  const runtime = changedFiles.some(
    file =>
      file.startsWith('packages/cloud-agent-sdk/src/') &&
      !file.startsWith('packages/cloud-agent-sdk/src/__fixtures__/') &&
      file !== 'packages/cloud-agent-sdk/src/test-helpers.ts' &&
      !file.endsWith('.test.ts')
  );
  return {
    extension: hit('extension') || emptyMergeBase,
    extensionE2e: hit('extension_e2e') || runtime || emptyMergeBase || !baseValid,
    forceFull: false,
  };
}

function relatedMobileSelection({ changedFiles, event, baseValid, effectiveFull, repoDir }) {
  if (effectiveFull || !baseValid || event !== 'pull_request') return null;
  if (changedFiles.length === 0 || changedFiles.length > MOBILE_RELATED_MAX_FILES) return null;
  const valid = changedFiles.every(
    file => isMobileRelatedSourceFile(file) && existsSync(resolve(repoDir, file))
  );
  if (!valid) return null;
  let guardFiles;
  try {
    guardFiles = discoverMobileFsReadingTestPaths(resolve(repoDir, 'apps', 'mobile')).map(
      path => `apps/mobile/${path}`
    );
  } catch {
    return null;
  }
  if (!isMobileRelatedGuardFileList(guardFiles, MOBILE_RELATED_MAX_GUARD_FILES)) {
    return null;
  }
  return { files: [...changedFiles].sort(), guardFiles };
}

function withMobileRelatedTests(selection, related) {
  if (!selection.mobile || selection.lintOnly || selection.trpcOnly || selection.forceFull) {
    return selection;
  }
  return related
    ? {
        ...selection,
        testMode: 'related',
        testFiles: related.files,
        testGuardFiles: related.guardFiles,
      }
    : selection;
}

function selectMobile({
  policyRoot,
  changedFiles,
  affected,
  baseSha,
  event,
  baseValid,
  effectiveFull,
  repoDir,
}) {
  if (effectiveFull) {
    return { mobile: true, lintOnly: false, trpcOnly: false, catalogs: true, forceFull: true };
  }
  if (event === 'push' && !baseSha) {
    return { mobile: true, lintOnly: false, trpcOnly: false, catalogs: false, forceFull: false };
  }
  const related = relatedMobileSelection({
    changedFiles,
    event,
    baseValid,
    effectiveFull,
    repoDir,
  });
  const selection = value => withMobileRelatedTests(value, related);
  const patterns = parseMobilePatterns(policyRoot);
  const catalogs = changedFiles.some(file => patterns.catalogs.test(file));
  const lintOnly =
    changedFiles.length > 0 && changedFiles.every(file => patterns.lintOnly.test(file));
  if (changedFiles.some(file => patterns.oxlint.test(file))) {
    return selection({ mobile: true, lintOnly, trpcOnly: false, catalogs, forceFull: false });
  }
  if (changedFiles.some(file => patterns.families.test(file) || patterns.installs.test(file))) {
    return selection({ mobile: true, lintOnly, trpcOnly: false, catalogs, forceFull: false });
  }
  const selected =
    affected.full === true ||
    (affected.packages ?? []).includes('kilo-app') ||
    (affected.test_only_packages ?? []).includes('kilo-app');
  if (!selected) {
    return selection({ mobile: false, lintOnly, trpcOnly: false, catalogs, forceFull: false });
  }
  const projected = affected.without_reader_edge;
  const projectedValid =
    typeof projected === 'object' &&
    projected !== null &&
    !Array.isArray(projected) &&
    typeof projected.full === 'boolean' &&
    Array.isArray(projected.packages) &&
    Array.isArray(projected.test_only_packages);
  if (!projectedValid) {
    return selection({ mobile: true, lintOnly, trpcOnly: false, catalogs, forceFull: false });
  }
  const trpcOnly =
    projected.full !== true &&
    !projected.packages.includes('kilo-app') &&
    !projected.test_only_packages.includes('kilo-app');
  return selection({ mobile: true, lintOnly, trpcOnly, catalogs, forceFull: false });
}

function selectCatalog({
  policyRoot,
  changedFiles,
  event,
  baseValid,
  effectiveFull,
  policyChanged,
}) {
  if (event === 'merge_group') return { catalog: false, tooling: false };
  if (effectiveFull || policyChanged || !baseValid) return { catalog: true, tooling: true };
  const patterns = parseCatalogPatterns(policyRoot);
  return {
    catalog: changedFiles.some(file => patterns.catalog.test(file)),
    tooling: changedFiles.some(file => patterns.tooling.test(file)),
  };
}

function boundedAffectedSelection(affected) {
  const selection = {
    base: affected.base,
    base_valid: affected.base_valid,
    full: affected.full,
    reasons: affected.reasons ?? [],
    full_checks: affected.full_checks ?? [],
    dirs: affected.dirs ?? [],
    deploy_dirs: affected.deploy_dirs ?? [],
    packages: affected.packages ?? [],
    test_only_dirs: affected.test_only_dirs ?? [],
    test_only_packages: affected.test_only_packages ?? [],
    test_only_files: affected.test_only_files ?? [],
    own_test_only_dirs: affected.own_test_only_dirs ?? [],
    config_test_dirs: affected.config_test_dirs ?? [],
  };
  if (Buffer.byteLength(JSON.stringify(selection), 'utf8') <= MAX_AFFECTED_INPUT_BYTES) {
    return selection;
  }
  return {
    ...selection,
    full: true,
    full_checks: ['lint', 'typecheck'],
    reasons: ['bounded-selection'],
    dirs: [],
    deploy_dirs: [],
    packages: [],
    test_only_dirs: [],
    test_only_packages: [],
    test_only_files: [],
    own_test_only_dirs: [],
    config_test_dirs: [],
  };
}

function normalizeTaskKey(rawKey) {
  const encoded = [...rawKey]
    .map(char => (/[A-Za-z0-9._:/-]/.test(char) ? char : `-${char.codePointAt(0).toString(16)}-`))
    .join('');
  if (encoded.length <= 256) return encoded;
  const hash = createHash('sha256').update(rawKey).digest('hex').slice(0, 16);
  return `${encoded.slice(0, 239)}-${hash}`;
}

function parseLogicalWorkspaceId(id) {
  const logical = id.slice('workspace-tests/'.length);
  const hash = logical.indexOf('#');
  return hash === -1
    ? { name: logical, suite: undefined }
    : { name: logical.slice(0, hash), suite: logical.slice(hash + 1) };
}

function isValidPackageName(name) {
  if (
    typeof name !== 'string' ||
    !/^(?:@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(name) ||
    name.startsWith('-')
  ) {
    return false;
  }
  const segments = name.startsWith('@') ? name.slice(1).split('/') : [name];
  return segments.every(segment => segment !== '.' && segment !== '..' && !segment.startsWith('-'));
}

function workspaceMember(input) {
  if (!isValidPackageName(input.name)) fail('workspace member name is invalid');
  if (
    typeof input.dir !== 'string' ||
    !WORKSPACE_MEMBER_RE.test(input.dir) ||
    input.dir.startsWith('/') ||
    input.dir.split('/').includes('..')
  ) {
    fail(`workspace member ${input.name} has invalid dir`);
  }
  const member = { name: input.name, dir: input.dir };
  if (input.suite !== undefined) {
    if (typeof input.suite !== 'string' || !/^[a-z0-9-]+$/.test(input.suite)) {
      fail(`workspace member ${input.name} has invalid suite`);
    }
    member.suite = input.suite;
  }
  if (input.heartbeatResponsible !== undefined) {
    if (typeof input.heartbeatResponsible !== 'boolean') {
      fail(`workspace member ${input.name} has invalid heartbeatResponsible`);
    }
    if (input.heartbeatResponsible) member.heartbeatResponsible = true;
  }
  if (input.lane !== undefined) {
    if (input.lane !== 0 && input.lane !== 1) {
      fail(`workspace member ${input.name} has invalid lane`);
    }
    member.lane = input.lane;
  }
  return member;
}

function relatedWebShardTotal(filters) {
  const parsed = Number.parseInt(filters?.web_test_shard_count ?? '', 10);
  if (!Number.isInteger(parsed) || parsed < 1) return 1;
  return Math.min(MAX_RELATED_WEB_SHARDS, parsed);
}

function relatedWebShardObligation(shard, shardTotal) {
  return `web-test/related-shard-${shard}/${shardTotal}`;
}

function planRelatedWebShards(relatedRows, filters) {
  return {
    shardTotal: relatedWebShardTotal(filters),
    files: [...new Set(relatedRows.map(entry => entry.file))].sort(),
  };
}

function buildTasksFromObligations({
  doc,
  rawWorkspaceRows,
  affected,
  affectedSelection,
  filters,
  mobile,
  repoDir,
  changedFiles,
}) {
  const rows = doc.obligations.filter(row => !GHA_DELEGATED_OBLIGATION_SET.has(row.id));
  const tasks = [];
  const usedKeys = new Set();
  const seenRawKeys = new Set();
  const addTask = task => {
    if (typeof task.key !== 'string' || task.key === '') fail('task key must be non-empty');
    if (seenRawKeys.has(task.key)) fail(`duplicate task key ${task.key}`);
    seenRawKeys.add(task.key);
    let key = normalizeTaskKey(task.key);
    if (usedKeys.has(key)) {
      const hash = createHash('sha256').update(task.key).digest('hex').slice(0, 12);
      key = `${key.slice(0, 243)}-${hash}`;
      if (usedKeys.has(key)) fail(`task key collision for ${task.key}`);
    }
    usedKeys.add(key);
    if (!TASK_KEY_RE.test(key)) fail(`task key ${key} is invalid`);
    if (typeof task.input?.kind !== 'string' || task.input.kind === '') {
      fail(`task ${key} has no input kind`);
    }
    if (!PROFILE_VALUES.has(task.profile)) fail(`task ${key} has invalid profile ${task.profile}`);
    tasks.push({
      key,
      suite: task.suite,
      profile: task.profile,
      requires: [],
      obligations: [...task.obligations],
      timeoutSeconds: task.timeoutSeconds,
      input: task.input,
    });
  };
  const workspaceDirByName = new Map(rawWorkspaceRows.map(row => [row.name, row.dir]));

  // Workspace tests are packed with the packer's own predicate and budget.
  const workspaceRows = rows.filter(row => row.family === 'workspace-tests');
  if (workspaceRows.length > 0) {
    const members = [];
    const memberObligationIds = new Map();
    for (const row of workspaceRows) {
      const parsed = parseLogicalWorkspaceId(row.id);
      const dir = workspaceDirByName.get(parsed.name);
      if (!dir) fail(`workspace obligation ${row.id} names no selected workspace row`);
      const logical = logicalId({ name: parsed.name, suite: parsed.suite });
      const member = {
        name: parsed.name,
        dir,
        ...(parsed.suite ? { suite: parsed.suite } : {}),
        runner: 'blacksmith-2vcpu-ubuntu-2404',
        ...(row.profile.lane === 'fast' ? { fast: true } : {}),
      };
      members.push(member);
      memberObligationIds.set(logical, row.id);
    }
    const heartbeatResponsible =
      filters.test_scripts_db !== 'true' &&
      !(affected.full !== true && (affected.packages ?? []).includes('cloudflare-session-ingest'));
    const packed = packMatrix(members, {
      enabled: true,
      runnerMedium: 'blacksmith-4vcpu-ubuntu-2404',
      runnerDefault: 'blacksmith-2vcpu-ubuntu-2404',
      heartbeatResponsible,
    });
    for (const row of packed.matrix) {
      if (row.bin) {
        const packedMembers = row.members.map(member =>
          workspaceMember({
            name: member.name,
            dir: member.dir,
            ...(member.suite ? { suite: member.suite } : {}),
            ...(member.lane !== undefined ? { lane: member.lane } : {}),
          })
        );
        addTask({
          key: `ci/workspace-tests/${row.name}`,
          suite: 'ci',
          profile: 'normal',
          obligations: row.members.map(member => memberObligationIds.get(logicalId(member))),
          timeoutSeconds: TIMEOUT_SECONDS.workspacePacked,
          input: { kind: 'workspace-packed-bin', bin: row.bin, members: packedMembers },
        });
      } else {
        const logical = logicalId(row);
        const obligationId = memberObligationIds.get(logical);
        const obligation = workspaceRows.find(entry => entry.id === obligationId);
        addTask({
          key: `ci/workspace-tests/${logical}`,
          suite: 'ci',
          profile: obligation.profile.lane === 'isolated' ? 'normal' : obligation.profile.lane,
          obligations: [obligationId],
          timeoutSeconds: TIMEOUT_SECONDS.workspaceSingle,
          input: {
            kind: 'workspace-packed-bin',
            bin: null,
            members: [
              workspaceMember({
                name: row.name,
                dir: row.dir,
                ...(row.suite ? { suite: row.suite } : {}),
                ...(row.name === 'cloudflare-session-ingest' && heartbeatResponsible
                  ? { heartbeatResponsible: true }
                  : {}),
              }),
            ],
          },
        });
      }
    }
  }

  // Web test obligations: full shards or one unioned related batch.
  // Full-mode shards inherit the DB/pure boundary from the same partition Jest
  // runs; any discovery/partition failure keeps every shard on postgres.
  let fullWebShardProfiles;
  const fullWebShardProfile = shard => {
    if (fullWebShardProfiles === undefined) {
      try {
        const computed = computeWebShardProfiles(repoDir, {
          shardCount: FULL_WEB_SHARDS.length,
          changedFiles,
        });
        fullWebShardProfiles = computed?.profiles ?? null;
      } catch {
        fullWebShardProfiles = null;
      }
    }
    if (!fullWebShardProfiles) return 'postgres';
    return fullWebShardProfiles[shard - 1] === 'normal' ? 'normal' : 'postgres';
  };
  const relatedRows = [];
  for (const row of rows.filter(entry => entry.family === 'web-test')) {
    if (row.id.startsWith('web-test/shard-')) {
      const shard = Number(row.id.slice('web-test/shard-'.length));
      if (!Number.isInteger(shard) || shard < 1 || shard > FULL_WEB_SHARDS.length) {
        fail(`invalid web shard obligation ${row.id}`);
      }
      addTask({
        key: `ci/${row.id}`,
        suite: 'ci',
        profile: fullWebShardProfile(shard),
        obligations: [row.id],
        timeoutSeconds: TIMEOUT_SECONDS.webTest,
        input: {
          kind: 'web-test-shard',
          mode: 'full',
          shard,
          shardTotal: FULL_WEB_SHARDS.length,
        },
      });
      continue;
    }
    if (row.id.startsWith('web-test/file:')) {
      const file = row.id.slice('web-test/file:'.length);
      if (!SAFE_PATH_RE.test(file) || file.startsWith('/') || file.split('/').includes('..')) {
        fail(`invalid web test file ${file}`);
      }
      relatedRows.push({ row, file });
      continue;
    }
    fail(`unknown web-test obligation ${row.id}`);
  }
  if (relatedRows.length > 0) {
    // match-path-filters owns the related shard count for every selection;
    // union every related file obligation into one parallel shard batch.
    const { shardTotal, files } = planRelatedWebShards(relatedRows, filters);
    const profile = relatedRows.some(entry => entry.row.profile.lane === 'postgres')
      ? 'postgres'
      : relatedRows[0].row.profile.lane;
    for (let shard = 1; shard <= shardTotal; shard++) {
      addTask({
        key: `ci/web-test/related-shard-${shard}/${shardTotal}`,
        suite: 'ci',
        profile,
        obligations: [relatedWebShardObligation(shard, shardTotal)],
        timeoutSeconds: TIMEOUT_SECONDS.webTest,
        input: {
          kind: 'web-test-shard',
          mode: 'related',
          files,
          shard,
          shardTotal,
        },
      });
    }
  }

  // Cloud Agent parts are packed by cloud-agent-plan's own packer.
  const agentRows = rows.filter(row => row.family === 'cloud-agent-next');
  if (agentRows.length > 0) {
    const parts = agentRows.map(row => row.id.slice('cloud-agent-next/'.length));
    const partRows = new Map(agentRows.map(row => [row.id.slice('cloud-agent-next/'.length), row]));
    for (const packedRow of packCloudAgentParts(parts)) {
      const partsInRow = packedRow.split(/[+|]/);
      const obligations = partsInRow.map(part => `cloud-agent-next/${part}`);
      const files = new Set();
      let targetedFromTestOnly = false;
      for (const part of partsInRow) {
        const row = partRows.get(part);
        for (const file of row?.files ?? []) files.add(file);
        if (part.endsWith('-targeted') && row?.reason === 'changed-test') {
          targetedFromTestOnly = true;
        }
      }
      const lanes = obligations.map(
        id => partRows.get(id.slice('cloud-agent-next/'.length))?.profile.lane
      );
      const profile = lanes.includes('postgres') ? 'postgres' : 'normal';
      addTask({
        key: `ci/cloud-agent-next/${partsInRow[0]}`,
        suite: 'ci',
        profile,
        obligations,
        timeoutSeconds: TIMEOUT_SECONDS.cloudAgent,
        input: {
          kind: 'cloud-agent-row',
          row: packedRow,
          targetedFiles: [...files].sort(),
          targetedFromTestOnly,
        },
      });
    }
  }

  for (const row of rows.filter(entry => entry.family === 'typecheck')) {
    const group = row.id.slice('typecheck/'.length);
    addTask({
      key: `ci/${row.id}`,
      suite: 'ci',
      profile: row.profile.lane,
      obligations: [row.id],
      timeoutSeconds: TIMEOUT_SECONDS.typecheck,
      input: { kind: 'typecheck-group', group, affected: affectedSelection },
    });
  }
  for (const row of rows.filter(entry => entry.family === 'lint')) {
    const group = row.id.slice('lint/'.length);
    addTask({
      key: `ci/${row.id}`,
      suite: 'ci',
      profile: row.profile.lane,
      obligations: [row.id],
      timeoutSeconds: TIMEOUT_SECONDS.lint,
      input: { kind: 'lint-group', group, affected: affectedSelection },
    });
  }
  for (const row of rows.filter(entry => entry.family === 'test-scripts')) {
    const spec = row.id.slice('test-scripts/'.length);
    const match = /^(\d+)\/(\d+)$/.exec(spec);
    if (!match) fail(`invalid test-scripts shard ${spec}`);
    addTask({
      key: `ci/${row.id}`,
      suite: 'ci',
      profile: row.profile.lane,
      obligations: [row.id],
      timeoutSeconds: TIMEOUT_SECONDS.testScripts,
      input: {
        kind: 'test-scripts-shard',
        shard: Number(match[1]),
        total: Number(match[2]),
      },
    });
  }
  for (const row of rows.filter(entry => entry.family === 'test-scripts-db')) {
    const suite = row.id.slice('test-scripts-db/'.length);
    if (!DB_SUITES.includes(suite)) fail(`unknown test-scripts-db suite ${suite}`);
    addTask({
      key: `ci/${row.id}`,
      suite: 'ci',
      profile: 'postgres',
      obligations: [row.id],
      timeoutSeconds: TIMEOUT_SECONDS.testScriptsDb,
      input: { kind: 'test-scripts-db', suite },
    });
  }
  for (const row of rows.filter(entry => entry.family === 'uts-postgres')) {
    const suite = row.id.slice('uts-postgres/'.length);
    // uts-postgres starts its own private PostgreSQL via ci-postgres.ts and
    // never touches the shared sidecar POSTGRES_URL or Redis.
    const profile = suite === 'migration-gate' ? 'isolated' : 'normal';
    addTask({
      key: `ci/${row.id}`,
      suite: 'ci',
      profile,
      obligations: [row.id],
      timeoutSeconds: TIMEOUT_SECONDS.utsPostgres,
      input: { kind: 'uts-postgres', suite },
    });
  }
  for (const row of rows.filter(entry => entry.family === 'dedicated')) {
    makeDedicatedTask(row, addTask, filters);
  }
  for (const row of rows.filter(entry => entry.family === 'mobile')) {
    makeMobileTask(row, addTask, mobile);
  }
  makeExtensionTasks(
    rows.filter(entry => entry.family === 'extension'),
    addTask
  );
  return tasks;
}

function makeDedicatedTask(row, addTask, filters) {
  const id = row.id;
  const base = {
    key: `ci/${id}`,
    suite: 'ci',
    profile: row.profile.lane,
    obligations: [id],
    timeoutSeconds: TIMEOUT_SECONDS.repoChecks,
  };
  if (id === 'dedicated/format-check') {
    addTask({ ...base, input: { kind: 'format-check' } });
    return;
  }
  if (id === 'dedicated/repo-guards') {
    addTask({ ...base, input: { kind: 'repo-guards' } });
    return;
  }
  if (id === 'dedicated/browser-acl') {
    addTask({ ...base, profile: 'isolated', input: { kind: 'browser-acl' } });
    return;
  }
  if (id === 'dedicated/vercel-firewall-rules') {
    addTask({ ...base, profile: 'hosted', input: { kind: 'vercel-firewall-rules' } });
    return;
  }
  if (id.startsWith('dedicated/ci-wiring:')) {
    const leg = id.slice('dedicated/ci-wiring:'.length);
    const match = /^ci-wiring \((\d+)\/(\d+)\)$/.exec(leg);
    if (!match) fail(`invalid ci-wiring leg ${leg}`);
    addTask({
      ...base,
      timeoutSeconds: TIMEOUT_SECONDS.ciWiring,
      input: {
        kind: 'ci-wiring-shard',
        shard: Number(match[1]),
        total: Number(match[2]),
      },
    });
    return;
  }
  if (id === 'dedicated/session-sync-postgres') {
    const sessionSync = filters.session_sync === 'true';
    const autoRoutingPostgres = filters.auto_routing_postgres === 'true';
    if (!sessionSync && !autoRoutingPostgres) {
      fail('session-sync-postgres obligation has no matching filter selection');
    }
    addTask({
      ...base,
      timeoutSeconds: TIMEOUT_SECONDS.testScriptsDb,
      input: { kind: 'session-sync-postgres', sessionSync, autoRoutingPostgres },
    });
    return;
  }
  const dedicated = new Map([
    ['dedicated/harness-sdk', ['harness-sdk', TIMEOUT_SECONDS.typecheck]],
    ['dedicated/mobile-diagram-host', ['mobile-diagram-host', TIMEOUT_SECONDS.repoChecks]],
    ['dedicated/mobile-ssh-rust', ['mobile-ssh-rust', TIMEOUT_SECONDS.hostedLong]],
    [
      'dedicated/mobile-ssh-rust-integration',
      ['mobile-ssh-rust-integration', TIMEOUT_SECONDS.hostedLong],
    ],
    ['dedicated/sts-db-lease-postgres', ['sts-db-lease-postgres', TIMEOUT_SECONDS.testScriptsDb]],
    [
      'dedicated/webhook-execution-callbacks',
      ['webhook-execution-callbacks', TIMEOUT_SECONDS.ciWiring],
    ],
    ['dedicated/build', ['web-build', TIMEOUT_SECONDS.typecheck]],
    ['dedicated/dependency-cycle-check', ['dependency-cycle-check', TIMEOUT_SECONDS.typecheck]],
    ['dedicated/build-ai-gateway', ['build-ai-gateway', TIMEOUT_SECONDS.testScripts]],
    [
      'dedicated/build-ai-gateway-secure-proxy',
      ['build-ai-gateway-secure-proxy', TIMEOUT_SECONDS.typecheck],
    ],
    ['dedicated/drizzle-check', ['drizzle-check', TIMEOUT_SECONDS.typecheck]],
  ]);
  const entry = dedicated.get(id);
  if (!entry) fail(`unknown dedicated obligation ${id}`);
  const [kind, timeoutSeconds] = entry;
  const profile =
    id === 'dedicated/mobile-ssh-rust-integration' || id === 'dedicated/sts-db-lease-postgres'
      ? 'isolated'
      : id === 'dedicated/mobile-diagram-host' || id === 'dedicated/mobile-ssh-rust'
        ? 'hosted'
        : row.profile.lane;
  addTask({ ...base, profile, timeoutSeconds, input: { kind } });
}

function makeMobileTask(row, addTask, mobile) {
  const id = row.id;
  const suffix = id.slice('mobile/'.length);
  const base = {
    key: `kilo-app-ci/${id}`,
    suite: 'kilo-app-ci',
    profile: row.profile.lane,
    obligations: [id],
    timeoutSeconds: TIMEOUT_SECONDS.mobile,
  };
  const simple = new Map([
    ['mobile-typecheck', 'mobile-typecheck'],
    ['mobile-lint', 'mobile-lint'],
    ['i18n-leftover', 'mobile-i18n-leftover'],
    ['i18n-catalogs', 'mobile-i18n-catalogs'],
    ['check-unused', 'mobile-check-unused'],
  ]);
  if (simple.has(suffix)) {
    const kind = simple.get(suffix);
    const input = { kind };
    if (suffix === 'mobile-typecheck') input.trpcOnly = mobile?.trpcOnly === true;
    // A tRPC-only change still selects these mobile checks because the app
    // reaches the changed workspace through packages/trpc. When the base is
    // known they probe the declaration program after install and skip their
    // heavy work; the task fails open to the full check when the probe or base
    // is missing. GHA gates the typecheck and lint jobs with the same probe;
    // the probe already answers true for any manifest change check-unused reads.
    if (
      typeof mobile?.probeBase === 'string' &&
      (suffix === 'mobile-typecheck' || suffix === 'mobile-lint' || suffix === 'check-unused')
    ) {
      input.probeBase = mobile.probeBase;
    }
    addTask({ ...base, input });
    return;
  }
  const relatedMatch = /^mobile-test-related-(\d+)\/(\d+)$/.exec(suffix);
  if (relatedMatch) {
    const shard = Number(relatedMatch[1]);
    const total = Number(relatedMatch[2]);
    if (shard < 1 || total !== MOBILE_RELATED_SHARD_COUNT || shard > total) {
      fail(`invalid related mobile test shard obligation ${id}`);
    }
    const files =
      mobile?.testMode === 'related' && Array.isArray(mobile.testFiles) ? mobile.testFiles : [];
    if (!isMobileRelatedSourceFileList(files, MOBILE_RELATED_MAX_FILES)) {
      fail(`related mobile test shard obligation ${id} has invalid related test files`);
    }
    if (mobile?.testMode !== 'related' || !Array.isArray(mobile.testGuardFiles)) {
      fail(`related mobile test shard obligation ${id} has no related guard test files`);
    }
    const guardFiles = mobile.testGuardFiles;
    if (!isMobileRelatedGuardFileList(guardFiles, MOBILE_RELATED_MAX_GUARD_FILES)) {
      fail(`related mobile test shard obligation ${id} has invalid related guard test files`);
    }
    addTask({
      ...base,
      timeoutSeconds: TIMEOUT_SECONDS.mobileTest,
      input: {
        kind: 'mobile-test-shard',
        mode: 'related',
        files,
        guardFiles,
        shard,
        total,
      },
    });
    return;
  }
  const match = /^mobile-test-(\d+)\/(\d+)$/.exec(suffix);
  if (!match) fail(`unknown mobile obligation ${id}`);
  const shard = Number(match[1]);
  const total = Number(match[2]);
  if (shard < 1 || total !== 24 || shard > total) {
    fail(`invalid mobile test shard obligation ${id}`);
  }
  addTask({
    ...base,
    timeoutSeconds: TIMEOUT_SECONDS.mobileTest,
    input: { kind: 'mobile-test-shard', shard, total },
  });
}

function makeExtensionTasks(rows, addTask) {
  for (const row of rows) {
    const suffix = row.id.slice('extension/'.length);
    if (suffix === 'build-firefox' || suffix === 'verify') {
      addTask({
        key: `extension-ci/${row.id}`,
        suite: 'extension-ci',
        profile: row.profile.lane,
        obligations: [row.id],
        timeoutSeconds: TIMEOUT_SECONDS.extension,
        input: { kind: suffix === 'verify' ? 'extension-verify' : 'extension-build-firefox' },
      });
      continue;
    }
    const match = /^e2e-chrome-(\d+)\/(\d+)$/.exec(suffix);
    if (!match) fail(`unknown extension obligation ${row.id}`);
    const shard = Number(match[1]);
    const total = Number(match[2]);
    if (shard < 1 || total !== 4 || shard > total) {
      fail(`invalid extension Chrome shard obligation ${row.id}`);
    }
    addTask({
      key: `extension-ci/${row.id}`,
      suite: 'extension-ci',
      profile: 'hosted',
      obligations: [row.id],
      timeoutSeconds: TIMEOUT_SECONDS.extensionE2e,
      input: { kind: 'extension-e2e-shard', shard, total },
    });
  }
}

function makeCatalogTasks({ catalogSelection, event }, addTask) {
  const { catalog, tooling } = catalogSelection;
  // catalog/main-publish requires production catalog/Vectorize OIDC credentials
  // and runs exclusively via GHA kilo-mcp-catalog.yml on push:main.
  if (event === 'merge_group' || event === 'push' || (!catalog && !tooling)) return;
  addTask({
    key: 'kilo-mcp-catalog/catalog/pr',
    suite: 'kilo-mcp-catalog',
    profile: 'normal',
    requires: [],
    obligations: ['catalog/pr'],
    timeoutSeconds: TIMEOUT_SECONDS.catalogPr,
    input: { kind: 'catalog-pr', catalog, tooling },
  });
}

function suiteDispositions(suites) {
  const result = [];
  for (const name of SUITE_NAMES) {
    const obligations = suites[name] ?? [];
    if (obligations.length === 0) {
      result.push({ name, disposition: 'not_applicable', obligations: [] });
      continue;
    }
    result.push({
      name,
      disposition: 'execute',
      obligations: [...new Set(obligations)].sort(),
    });
  }
  return result;
}

export function buildNativePlan(rawInput, options = {}) {
  const input = validateInput(rawInput);
  const repoDir = options.cwd ?? process.cwd();
  const policyRoot =
    options.policyRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const baseSha = input.baseSha;
  verifyTestedCheckout(input.testedSha, repoDir);
  const baseValid = typeof baseSha === 'string' && commitExists(baseSha, repoDir);
  const changedFiles =
    input.changedFiles !== undefined
      ? [...input.changedFiles]
      : changedFilesFromGit(baseSha, input.testedSha, repoDir);
  const policyChanged = changedFiles.some(file => POLICY_FILE_RE.test(file));
  const effectiveFull = input.forceFull || policyChanged;
  const ttscPluginMissing = input.event === 'push';

  const filters = evaluateFilters({
    changedFiles,
    baseValid: effectiveFull ? false : baseValid,
    mainReused: false,
    full: effectiveFull,
    eventName: input.event,
    repoDir,
  });
  ensureRootManifestDependencies(repoDir, filters);
  const affected = runAffected(repoDir, policyRoot, baseSha, effectiveFull);
  if (baseValid && !effectiveFull && affected.base_valid === false) {
    // Detector disagreement is a fail-closed error only when the base was valid.
    fail('affected-workspaces reported an invalid base for a valid base sha');
  }
  const workspaceRows = runWorkspaceRows({
    repoDir,
    policyRoot,
    affected,
    baseSha,
    event: input.event,
    filters,
    effectiveFull,
    ttscPluginMissing,
  });
  const mobileSelection = selectMobile({
    policyRoot,
    changedFiles,
    affected,
    baseSha: baseSha ?? '',
    event: input.event,
    baseValid,
    effectiveFull,
    repoDir,
  });
  const mobile =
    mobileSelection.trpcOnly && baseValid && baseSha
      ? { ...mobileSelection, probeBase: baseSha }
      : mobileSelection;
  const extension = selectExtension({
    policyRoot,
    changedFiles,
    event: input.event,
    baseValid,
    effectiveFull,
  });
  const catalogSelection = selectCatalog({
    policyRoot,
    changedFiles,
    event: input.event,
    baseValid,
    effectiveFull,
    policyChanged,
  });
  const selected = buildSelectedObligations({
    eventName: input.event,
    baseSha: baseSha ?? '',
    headSha: input.testedSha,
    baseValid,
    full: effectiveFull,
    mainReused: false,
    kwfReceiptReused: false,
    fork: false,
    firewallPolicyConfigured: true,
    changedFiles,
    affected,
    filters,
    kwfVerifiedScopes: [],
    labels: [],
    ttscPluginMissing,
    workspaceRows,
    mobile,
    extension,
  });
  const validation = validateSelectedObligations(selected);
  if (!validation.ok) fail(`selected obligations invalid: ${validation.problems.join('; ')}`);

  // Capture the selected obligations' original lanes before task projection
  // normalizes any isolated workspace row to the normal profile.
  const originalObligationLanes = new Map(
    selected.obligations.map(row => [row.id, row.profile.lane])
  );
  const affectedSelection = boundedAffectedSelection(affected);
  const tasks = buildTasksFromObligations({
    doc: selected,
    rawWorkspaceRows: workspaceRows,
    affected,
    affectedSelection,
    filters,
    mobile,
    repoDir,
    changedFiles,
  });
  makeCatalogTasks({ catalogSelection, event: input.event }, task => {
    if (!task.suite || !SUITE_NAMES.includes(task.suite)) {
      fail(`task ${task.key} has unknown suite ${task.suite}`);
    }
    tasks.push(task);
  });

  const suiteMap = {
    ci: [],
    'kilo-app-ci': [],
    'extension-ci': [],
    'kilo-mcp-catalog': [],
  };
  for (const task of tasks) {
    for (const obligation of task.obligations) suiteMap[task.suite].push(obligation);
  }
  const suites = suiteDispositions(suiteMap);
  const tasksBySuite = new Map();
  for (const task of tasks) {
    if (!tasksBySuite.has(task.suite)) tasksBySuite.set(task.suite, []);
    tasksBySuite.get(task.suite).push(task);
  }
  for (const suite of suites) {
    const suiteTasks = tasksBySuite.get(suite.name) ?? [];
    if (
      suite.disposition === 'execute' &&
      suiteTasks.some(task => UNSAFE_DISPOSITION_PROFILES.has(task.profile))
    ) {
      suite.disposition = 'unsupported';
    }
  }
  const plan = {
    version: NATIVE_PLAN_VERSION,
    testedSha: input.testedSha,
    baseSha: baseValid ? baseSha : null,
    policySha: input.policySha,
    suites,
    tasks: tasks.sort((a, b) => {
      const suiteOrder = SUITE_NAMES.indexOf(a.suite) - SUITE_NAMES.indexOf(b.suite);
      return suiteOrder !== 0 ? suiteOrder : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    }),
  };
  attachTreeCacheHints({
    tasks: plan.tasks,
    event: input.event,
    testedSha: input.testedSha,
    baseSha: baseValid ? baseSha : null,
    policySha: input.policySha,
    repoDir,
    changedFiles,
    forceFull: input.forceFull,
    policyChanged,
    originalObligationLanes,
  });
  const planProblems = validateNativePlan(plan);
  if (!planProblems.ok) fail(`plan invalid: ${planProblems.problems.join('; ')}`);
  return plan;
}

export function validateNativePlan(plan) {
  const problems = [];
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    return { ok: false, problems: ['plan must be an object'] };
  }
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(JSON.stringify(plan), 'utf8');
  } catch {
    problems.push('plan is not JSON-serializable');
  }
  if (bytes > MAX_PLAN_BYTES) problems.push(`plan exceeds ${MAX_PLAN_BYTES} bytes`);
  if (plan.version !== NATIVE_PLAN_VERSION) problems.push(`version must be ${NATIVE_PLAN_VERSION}`);
  const isSha = value => typeof value === 'string' && SHA_RE.test(value);
  if (!isSha(plan.testedSha)) problems.push('testedSha must be a 40-character hex sha');
  if (plan.baseSha !== null && !isSha(plan.baseSha)) {
    problems.push('baseSha must be null or a 40-character hex sha');
  }
  if (!isSha(plan.policySha)) problems.push('policySha must be a 40-character hex sha');
  if (!Array.isArray(plan.suites)) {
    problems.push('suites must be an array');
    return { ok: false, problems };
  }
  if (plan.suites.length !== SUITE_NAMES.length) {
    problems.push(`suites must contain exactly ${SUITE_NAMES.length} entries`);
  }
  const suiteNames = new Set();
  const suiteObligations = new Map();
  const globalObligations = new Set();
  for (const [index, suite] of plan.suites.entries()) {
    if (typeof suite !== 'object' || suite === null || Array.isArray(suite)) {
      problems.push(`suites[${index}] must be an object`);
      continue;
    }
    if (!SUITE_NAMES.includes(suite.name)) {
      problems.push(`suites[${index}] has unknown name ${JSON.stringify(suite.name)}`);
    } else if (suiteNames.has(suite.name)) {
      problems.push(`duplicate suite ${suite.name}`);
    } else {
      suiteNames.add(suite.name);
    }
    if (!DISPOSITIONS.has(suite.disposition)) {
      problems.push(`suites[${index}] has invalid disposition`);
    }
    if (
      !Array.isArray(suite.obligations) ||
      suite.obligations.some(entry => typeof entry !== 'string' || entry === '')
    ) {
      problems.push(`suites[${index}].obligations must be strings`);
      continue;
    }
    if (new Set(suite.obligations).size !== suite.obligations.length) {
      problems.push(`suite ${suite.name} has duplicate obligations`);
    }
    for (const obligation of suite.obligations) {
      if (globalObligations.has(obligation)) {
        problems.push(`duplicate logical obligation ${obligation}`);
      }
      globalObligations.add(obligation);
    }
    if (suite.disposition === 'not_applicable' && suite.obligations.length > 0) {
      problems.push(`suite ${suite.name} is not_applicable but has obligations`);
    }
    if (suite.disposition !== 'not_applicable' && suite.obligations.length === 0) {
      problems.push(`suite ${suite.name} has no obligations but is ${suite.disposition}`);
    }
    suiteObligations.set(suite.name, new Set(suite.obligations));
  }
  for (const name of SUITE_NAMES) {
    if (!suiteNames.has(name)) problems.push(`suite ${name} is missing`);
  }
  if (!Array.isArray(plan.tasks)) {
    problems.push('tasks must be an array');
    return { ok: false, problems };
  }
  if (plan.tasks.length > MAX_TASKS) problems.push(`tasks exceed ${MAX_TASKS}`);
  const taskKeys = new Set();
  const taskByKey = new Map();
  let edges = 0;
  for (const [index, task] of plan.tasks.entries()) {
    if (typeof task !== 'object' || task === null || Array.isArray(task)) {
      problems.push(`tasks[${index}] must be an object`);
      continue;
    }
    if (typeof task.key !== 'string' || !TASK_KEY_RE.test(task.key)) {
      problems.push(`tasks[${index}] has invalid key`);
    } else if (taskKeys.has(task.key)) {
      problems.push(`duplicate task key ${task.key}`);
    } else {
      taskKeys.add(task.key);
      taskByKey.set(task.key, task);
    }
    if (!SUITE_NAMES.includes(task.suite)) problems.push(`task ${task.key} has unknown suite`);
    if (!PROFILE_VALUES.has(task.profile)) problems.push(`task ${task.key} has unknown profile`);
    if (
      !Number.isInteger(task.timeoutSeconds) ||
      task.timeoutSeconds < 1 ||
      task.timeoutSeconds > 3600
    ) {
      problems.push(`task ${task.key} has invalid timeoutSeconds`);
    }
    if (
      Object.hasOwn(task, 'cacheKey') &&
      task.cacheKey !== null &&
      (typeof task.cacheKey !== 'string' || !TASK_CACHE_KEY_RE.test(task.cacheKey))
    ) {
      problems.push(`task ${task.key} has invalid cacheKey`);
    }
    if (!Array.isArray(task.requires) || task.requires.some(entry => typeof entry !== 'string')) {
      problems.push(`task ${task.key} requires must be strings`);
    } else {
      if (new Set(task.requires).size !== task.requires.length) {
        problems.push(`task ${task.key} has duplicate requires`);
      }
      edges += task.requires.length;
    }
    if (
      !Array.isArray(task.obligations) ||
      task.obligations.length === 0 ||
      task.obligations.some(entry => typeof entry !== 'string' || entry === '')
    ) {
      problems.push(`task ${task.key} obligations must be non-empty strings`);
    } else {
      if (new Set(task.obligations).size !== task.obligations.length) {
        problems.push(`task ${task.key} has duplicate obligations`);
      }
      const suiteSet = suiteObligations.get(task.suite);
      for (const obligation of task.obligations) {
        if (!suiteSet?.has(obligation)) {
          problems.push(`task ${task.key} covers unknown obligation ${obligation}`);
        }
      }
    }
    if (
      typeof task.input !== 'object' ||
      task.input === null ||
      Array.isArray(task.input) ||
      typeof task.input.kind !== 'string' ||
      task.input.kind === ''
    ) {
      problems.push(`task ${task.key} input must have a kind`);
    } else {
      try {
        if (Buffer.byteLength(JSON.stringify(task.input), 'utf8') > MAX_TASK_INPUT_BYTES) {
          problems.push(`task ${task.key} input exceeds ${MAX_TASK_INPUT_BYTES} bytes`);
        }
      } catch {
        problems.push(`task ${task.key} input is not JSON-serializable`);
      }
      if (task.input.kind === 'web-test-shard') {
        const { shard, shardTotal } = task.input;
        if (
          !Number.isInteger(shard) ||
          !Number.isInteger(shardTotal) ||
          shardTotal < 1 ||
          shard < 1 ||
          shard > shardTotal ||
          (task.input.mode === 'related' && shardTotal > MAX_RELATED_WEB_SHARDS)
        ) {
          problems.push(`task ${task.key} has invalid web-test-shard shard ${shard}/${shardTotal}`);
        }
      }
      if (task.input.kind === 'mobile-test-shard') {
        const { shard, total, mode, files, guardFiles } = task.input;
        const filesValid =
          files === undefined || isMobileRelatedSourceFileList(files, MOBILE_RELATED_MAX_FILES);
        const guardFilesValid =
          guardFiles === undefined ||
          isMobileRelatedGuardFileList(guardFiles, MOBILE_RELATED_MAX_GUARD_FILES);
        const modeValid =
          mode === 'related'
            ? total === MOBILE_RELATED_SHARD_COUNT &&
              files !== undefined &&
              Array.isArray(guardFiles)
            : (mode === 'full' || mode === undefined) &&
              total === 24 &&
              files === undefined &&
              guardFiles === undefined;
        if (
          !Number.isInteger(shard) ||
          !Number.isInteger(total) ||
          total < 1 ||
          shard < 1 ||
          shard > total ||
          !filesValid ||
          !guardFilesValid ||
          !modeValid
        ) {
          problems.push(`task ${task.key} has invalid mobile-test-shard shard ${shard}/${total}`);
        }
      }
    }
  }
  if (edges > MAX_EDGES) problems.push(`dependency edges exceed ${MAX_EDGES}`);
  // Coverage and dependency validation: every obligation is covered by
  // exactly one task.
  const coveredByTask = new Map();
  for (const task of plan.tasks) {
    if (typeof task !== 'object' || task === null || Array.isArray(task)) continue;
    if (!Array.isArray(task.obligations)) continue;
    for (const obligation of task.obligations) {
      if (coveredByTask.has(obligation)) {
        problems.push(`obligation ${obligation} is covered by multiple tasks`);
      }
      coveredByTask.set(obligation, task.key);
    }
  }
  for (const [suiteName, obligations] of suiteObligations) {
    for (const obligation of obligations) {
      if (!coveredByTask.has(obligation)) {
        problems.push(`obligation ${obligation} of suite ${suiteName} has no task`);
      }
    }
  }
  for (const task of plan.tasks) {
    if (typeof task !== 'object' || task === null || Array.isArray(task)) continue;
    if (!Array.isArray(task.requires)) continue;
    for (const requirement of task.requires) {
      if (!taskByKey.has(requirement)) {
        problems.push(`task ${task.key} requires unknown task ${requirement}`);
      } else if (requirement === task.key) {
        problems.push(`task ${task.key} requires itself`);
      }
    }
  }
  // Cycle detection with iterative DFS over requires edges.
  const visiting = new Set();
  const visited = new Set();
  for (const startKey of taskKeys) {
    if (visited.has(startKey)) continue;
    const stack = [{ key: startKey, index: 0 }];
    visiting.add(startKey);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const rawRequirements = taskByKey.get(top.key)?.requires;
      const requirements = Array.isArray(rawRequirements) ? rawRequirements : [];
      if (top.index >= requirements.length) {
        visiting.delete(top.key);
        visited.add(top.key);
        stack.pop();
        continue;
      }
      const next = requirements[top.index++];
      if (visiting.has(next)) {
        problems.push(`dependency cycle involving ${next}`);
        stack.length = 0;
        break;
      }
      if (!visited.has(next) && taskByKey.has(next)) {
        visiting.add(next);
        stack.push({ key: next, index: 0 });
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

function readStdinJson() {
  const raw = readFileSync(0, 'utf8').trim();
  if (!raw) throw new Error('stdin JSON must not be empty');
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('stdin JSON must be an object');
  }
  return parsed;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    if (process.argv.includes('--check')) {
      const file = process.argv[process.argv.indexOf('--check') + 1];
      const doc =
        file && !file.startsWith('-') ? JSON.parse(readFileSync(file, 'utf8')) : readStdinJson();
      const result = validateNativePlan(doc);
      if (!result.ok) {
        for (const problem of result.problems) process.stderr.write(`invalid: ${problem}\n`);
        process.exit(1);
      }
      process.stdout.write('ok\n');
    } else {
      const plan = buildNativePlan(readStdinJson());
      process.stdout.write(`${JSON.stringify(plan)}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
