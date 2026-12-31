import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { load } from 'js-yaml';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

// Fail-open: local runs and any missing or unknown value run every shell test.
const skipShellTests = process.env.CATALOG_TOOLING === 'false';

const workflowPath = '.github/workflows/kilo-mcp-catalog.yml';
const detectJobName = 'catalog-detect';
const prJobName = 'catalog-pr';
const prepareJobName = 'catalog-prepare';
const mergeJobName = 'catalog-verify';
const mergeResultName = 'catalog-merge';
// The index always mints its token through STS; there is no stored-token path.
const stsIndexJobName = 'catalog-index-sts';
const dumpCommand = 'pnpm --filter web script src/scripts/mcp-catalog/dump.ts';
const prDumpCommand = `${dumpCommand} -- --require-committed-summaries`;
const skillCommand = 'pnpm --filter web script src/scripts/mcp-catalog/skill.ts';
const catalogScript =
  'env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL IS_SCRIPT=true ./node_modules/.bin/tsx --tsconfig tsconfig.scripts.json src/scripts/mcp-catalog/';
const mergeDumpCommand = `${catalogScript}dump.ts`;
const mergeSkillCommand = `${catalogScript}skill.ts`;
const wiringCommand = 'node --test scripts/kilo-mcp-catalog.test.mjs';
const runtimeTestCommand = 'node --test scripts/kilo-mcp-catalog-runtime.test.mjs';
const publisherTestCommand = 'python3 scripts/catalog-pr-publish_test.py';
// One install pass serves both the wiring check and the dump: the root project
// the check reads, the web closure the dump parses, and `cloud-agent-next`,
// whose schemas the dump imports by relative path. A second pass would resolve
// and link the same lockfile again over the same store.
const installCommand =
  "pnpm install --frozen-lockfile --filter 'web...' --filter cloud-agent-next --filter kilocode-monorepo";
const skillPath = '.kilo/skills/kilo-mcp/SKILL.md';
const embedCommand = 'node services/kilo-mcp/scripts/embed-catalog.ts upsert';
// A cold install downloads large platform packages, so each job resolves the
// version it will install, restores that version's tree from a cache keyed on
// it, and takes the registry path only on a miss, a version mismatch, or a tree
// the binary cannot start from. A stalled registry request must not hold the
// runner until the job timeout, so the miss path bounds the whole install with a
// time budget and retries an early failure with whatever budget is left.
const kiloVersionCommand = [
  'set -euo pipefail',
  'deadline=$((SECONDS + 60))',
  'for attempt in 1 2 3; do',
  '  remaining=$((deadline - SECONDS))',
  '  if [ "$remaining" -le 0 ]; then',
  '    break',
  '  fi',
  '  if version="$(timeout --signal=TERM --kill-after=10 "$remaining" npm view @kilocode/cli version)"; then',
  '    echo "version=$version" >> "$GITHUB_OUTPUT"',
  '    exit 0',
  '  fi',
  '  if [ "$attempt" -lt 3 ] && [ $((deadline - SECONDS)) -gt $((attempt * 5)) ]; then',
  '    echo "::warning::Resolving the Kilo CLI version did not finish; retrying"',
  '    sleep $((attempt * 5))',
  '  fi',
  'done',
  'echo "::error::Could not resolve the Kilo CLI version from the registry"',
  'exit 1',
  '',
].join('\n');
const kiloCachePath = '${{ runner.temp }}/kilo-cli';
const kiloCacheKey =
  '${{ runner.os }}-${{ runner.arch }}-kilo-cli-${{ steps.kilo_cli_version.outputs.version }}';
// Only the main-branch job writes the tree. A save from a pull_request run is
// scoped to that pull request, so the PR job would upload it once per
// catalog-relevant PR and no other run could restore that copy.
const kiloCacheSave = 'actions/cache@668228422ae6a00e4ad889ee87cd7109ec5666a7';
const kiloCacheRestore = 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7';
// Matches either coordinate, for mutations that target the step by name.
const kiloCacheAnyAction = step => (step.uses ?? '').startsWith('actions/cache');
const kiloInstallCommand = [
  'set -euo pipefail',
  'echo "$KILO_CLI_PREFIX/bin" >> "$GITHUB_PATH"',
  '',
  'manifest="$KILO_CLI_PREFIX/lib/node_modules/@kilocode/cli/package.json"',
  'installed=$(node -p "require(\'$manifest\').version" 2>/dev/null || true)',
  '',
  '# A miss, a tree of another version, or a tree the binary cannot start',
  '# from takes the registry path.',
  'if [ "$CACHE_HIT" = "true" ] && [ "$installed" = "$KILO_CLI_VERSION" ] \\',
  '  && "$KILO_CLI_PREFIX/bin/kilo" --version > /dev/null 2>&1; then',
  '  echo "Restored @kilocode/cli@$installed from the cache"',
  '  "$KILO_CLI_PREFIX/bin/kilo" --version',
  '  exit 0',
  'fi',
  '',
  'rm -rf "$KILO_CLI_PREFIX"',
  'deadline=$((SECONDS + 720))',
  'for attempt in 1 2 3; do',
  '  remaining=$((deadline - SECONDS))',
  '  if [ "$remaining" -le 0 ]; then',
  '    break',
  '  fi',
  '  if timeout --signal=TERM --kill-after=20 "$remaining" npm install --global --prefix "$KILO_CLI_PREFIX" "@kilocode/cli@$KILO_CLI_VERSION" --no-audit --no-fund; then',
  '    installed=$(node -p "require(\'$manifest\').version")',
  '    if [ "$installed" != "$KILO_CLI_VERSION" ]; then',
  '      echo "::error::Installed @kilocode/cli@$installed but resolved version $KILO_CLI_VERSION"',
  '      exit 1',
  '    fi',
  '    "$KILO_CLI_PREFIX/bin/kilo" --version',
  '    exit 0',
  '  fi',
  '  if [ "$attempt" -lt 3 ] && [ $((deadline - SECONDS)) -gt $((attempt * 5)) ]; then',
  '    echo "::warning::Kilo CLI install attempt ${attempt} did not finish; retrying"',
  '    sleep $((attempt * 5))',
  '  fi',
  'done',
  'echo "::error::Kilo CLI install did not finish"',
  'exit 1',
  '',
].join('\n');
const mergeGate = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
const verifierGate = `\${{ !cancelled() && ${mergeGate} }}`;
const forkCondition = 'github.event.pull_request.head.repo.id != github.event.repository.id';
const prepareChangeGate = "needs.catalog-detect.outputs.catalog == 'true'";
const mergeChangeGate = "needs.catalog-prepare.outputs.catalog == 'true'";
// The PR job detects changes itself (no second hop); its steps gate on these
// step outputs. Tooling paths are a strict subset of the catalog paths, so a
// tooling change always also runs the catalog dump.
const prChangeGate = "steps.catalog_changes.outputs.catalog == 'true'";
const prToolingGate = "steps.catalog_changes.outputs.tooling == 'true'";
// Tooling paths must stay an exact subset of the catalog regex: broad
// `kilo-mcp-catalog.*` wildcards would match sibling files the catalog
// pattern does not.
const prToolingPattern =
  '^apps/web/src/scripts/mcp-catalog/|^\\.github/workflows/kilo-mcp-catalog\\.yml$|^\\.github/workflows/kilo-mcp-catalog-publish\\.yml$|^scripts/kilo-mcp-catalog\\.test\\.mjs$|^scripts/kilo-mcp-catalog-runtime\\.test\\.mjs$|^scripts/catalog-pr-publish(_test)?\\.py$';
// Same-repo PRs always take the normal warm lane (21 GiB, full host pnpm
// seed); the fast lane must never run the web-tRPC dump. Forks fall back to
// the large Blacksmith runner.
const prRunnerExpression =
  "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_LARGE_LABEL || 'ubuntu-latest') }}";
// The paths the change-detection step must recognise. The workflow-path
// entries tolerate the grep escaping (`\.yml`, `\.test\.mjs`) so the required
// check keeps running the dump whenever the catalog can actually change, and
// the skill entry keeps `.kilo/skills/kilo-mcp/SKILL.md` inside the detected
// set so a hand-edited skill re-runs the pipeline.
const catalogPathFragments = [
  /apps\/web\/src\//,
  /server-only-shim/,
  /tsconfig\\?\.scripts\\?\.json/,
  /services\/kilo-mcp\//,
  /kilo-mcp\/SKILL|\.kilo\/skills\//,
  /kilo-mcp-catalog\\?\.yml/,
  /kilo-mcp-catalog\\?\.test\\?\.mjs/,
  // Router sources read zod schemas by relative path from cloud-agent-next and
  // by package name from the workspaces below, so a schema-only change there
  // alters catalog.json (inputSchema, tags, searchBlob) without touching
  // apps/web. The derived test below keeps this list honest.
  /services\/cloud-agent-next\/src\/shared\//,
  /packages\/\(app-shared\|auto-routing-contracts\|cloud-agent-profile\|cloud-agent-sdk\|kiloclaw-instance-tiers\|kiloclaw-secret-catalog\|organization-entitlement\|session-ingest-contracts\|sts-contracts\|usage-contracts\|uts-contracts\)\/src\//,
];
// A `git diff --exit-code` that covers both committed artifacts in the order
// the workflow writes them (catalog first, then the generated skill), so
// dropping either path from the drift command fails the check.
const driftDiffCommand = new RegExp(
  `git diff --exit-code -- services/kilo-mcp/catalog\\.json ${skillPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
);

function readWorkflow() {
  return load(readFileSync(new URL(`../${workflowPath}`, import.meta.url), 'utf8'));
}

function stepText(step) {
  return `${step.run ?? ''} ${step.uses ?? ''} ${JSON.stringify(step.with ?? {})}`;
}

function findStep(job, predicate, what) {
  const step = job.steps.find(predicate);
  assert.ok(step, `${job.name ?? 'job'}: ${what} must exist`);
  return step;
}

/**
 * The dump shells out to `kilo run`, so both catalog jobs need the published
 * CLI. Each one resolves the version it installs, restores that version's tree
 * from a cache keyed on it, and reaches the registry only on a miss, a version
 * mismatch, or a tree the binary cannot start from. Only the main-branch job
 * saves the tree; the PR job restores the entry main wrote and saves nothing.
 */
function assertKiloCliSteps(
  job,
  gate,
  jobName,
  cacheAction,
  useCli = step => step.run === dumpCommand
) {
  const resolve = findStep(
    job,
    step => step.run === kiloVersionCommand,
    'resolves the Kilo CLI version it installs'
  );
  assert.equal(
    resolve.id,
    'kilo_cli_version',
    `${jobName}: the resolved version feeds the cache key`
  );
  assert.equal(
    resolve.if,
    gate,
    `${jobName}: version resolution is gated on catalog-relevant changes`
  );
  assert.equal(
    resolve['timeout-minutes'],
    2,
    `${jobName}: version resolution must be bounded, or a stalled registry request holds the runner`
  );

  const restore = findStep(
    job,
    step => step.uses === cacheAction,
    'restores the cached Kilo CLI tree'
  );
  assert.equal(
    restore.id,
    'kilo_cli_cache',
    `${jobName}: the restore exposes its hit to the install`
  );
  assert.equal(
    restore.if,
    gate,
    `${jobName}: the cache restore is gated on catalog-relevant changes`
  );
  assert.equal(
    restore['continue-on-error'],
    true,
    `${jobName}: a cache failure must never fail the job`
  );
  assert.equal(restore.with?.path, kiloCachePath, `${jobName}: the cache holds the install prefix`);
  assert.equal(
    restore.with?.key,
    kiloCacheKey,
    `${jobName}: the cache key must name the resolved version, or a hit is a tree of another release`
  );

  const install = findStep(
    job,
    step => step.run === kiloInstallCommand,
    'installs the Kilo CLI the dump shells out to'
  );
  assert.equal(install.if, gate, `${jobName}: the install is gated on catalog-relevant changes`);
  assert.equal(
    install.env?.CACHE_HIT,
    '${{ steps.kilo_cli_cache.outputs.cache-hit }}',
    `${jobName}: the install must read the cache hit, or the restored tree is never trusted`
  );
  assert.equal(
    install.env?.KILO_CLI_VERSION,
    '${{ steps.kilo_cli_version.outputs.version }}',
    `${jobName}: the install must pin the version the cache key names`
  );

  const resolveIndex = job.steps.indexOf(resolve);
  const restoreIndex = job.steps.indexOf(restore);
  const installIndex = job.steps.indexOf(install);
  assert.ok(
    resolveIndex < restoreIndex && restoreIndex < installIndex,
    `${jobName}: the version, then its cache entry, then the install`
  );
  assert.ok(installIndex < job.steps.findIndex(useCli), `${jobName}: install before using the CLI`);

  return install;
}

/**
 * The Kilo CLI tree has exactly one writer. A cache entry saved by a
 * pull_request run is scoped to that pull request, so a PR-side save uploads
 * the tree once per catalog-relevant PR and no other run can restore that copy;
 * the entry every PR restores is the one the main-branch job saves. This
 * mirrors .github/actions/ttsc-plugin-cache/action.yml, which restores in the
 * consumer and leaves the save to the populating job.
 */
function assertSingleKiloCliCacheWriter(workflow) {
  const writers = [];
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const uses = step.uses ?? '';
      if (!/^actions\/cache(\/save)?@/.test(uses)) continue;
      if (!(step.with?.path ?? '').includes('kilo-cli')) continue;
      writers.push(`${jobName}: ${step.name}`);
    }
  }
  assert.deepEqual(
    writers,
    [`${prepareJobName}: Restore Kilo CLI`],
    `the main-branch job is the only writer of the Kilo CLI tree; a pull_request save is scoped to that PR and every PR restores the main-branch entry`
  );
}

function assertPnpmCacheSteps(job, gate, jobName) {
  const pnpm = findStep(
    job,
    step => (step.uses ?? '').startsWith('pnpm/action-setup@'),
    'sets up pnpm'
  );
  const node = findStep(
    job,
    step => (step.uses ?? '').startsWith('actions/setup-node@'),
    'sets up Node'
  );
  assert.equal(node.with?.cache, 'pnpm', `${jobName}: setup-node restores the pnpm cache`);
  assert.equal(node.if, gate, `${jobName}: the cache is gated on catalog-relevant changes`);
  assert.ok(
    !job.steps.some(step => /(?:^useblacksmith\/stickydisk@|\/pnpm-store$)/.test(step.uses ?? '')),
    `${jobName}: the cache must not use a shared sticky disk`
  );
  const nodeIndex = job.steps.indexOf(node);
  const installIndex = job.steps.findIndex(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.ok(
    job.steps.indexOf(pnpm) < nodeIndex && nodeIndex < installIndex,
    `${jobName}: set up pnpm and restore its cache before the install`
  );
}

/**
 * The PR job runs on the warm pool: the ci-tools action selects the baked
 * pnpm and falls back to the pinned installer elsewhere, the pnpm-store action
 * mounts the warm store or a Blacksmith sticky disk, and setup-node reads the
 * repo's .nvmrc without a second pnpm cache because the store is already
 * mounted. Both actions and setup-node are gated on catalog changes, so an
 * unrelated PR pays only the checkout and the tree diff.
 */
function assertWarmPnpmSteps(job, gate, jobName) {
  const ciTools = job.steps.filter(step => step.uses === './.github/actions/ci-tools');
  assert.equal(ciTools.length, 1, `${jobName}: exactly one ci-tools setup step`);
  assert.equal(ciTools[0].if, gate, `${jobName}: ci-tools is gated on catalog changes`);
  assert.equal(
    ciTools[0].with?.['baked-tools'],
    '${{ vars.KWF_BAKED_TOOLS }}',
    `${jobName}: ci-tools receives the baked-tools switch`
  );
  const stores = job.steps.filter(step => step.uses === './.github/actions/pnpm-store');
  assert.equal(stores.length, 1, `${jobName}: exactly one pnpm-store mount step`);
  assert.equal(stores[0].if, gate, `${jobName}: the store mount is gated on catalog changes`);
  const node = findStep(
    job,
    step => (step.uses ?? '').startsWith('actions/setup-node@'),
    'sets up Node'
  );
  assert.equal(node.if, gate, `${jobName}: Node setup is gated on catalog changes`);
  assert.equal(
    node.with?.cache,
    undefined,
    `${jobName}: the store is mounted by pnpm-store, not a second setup-node pnpm cache`
  );
  const nodeIndex = job.steps.indexOf(node);
  const installIndex = job.steps.findIndex(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.ok(
    job.steps.indexOf(ciTools[0]) < job.steps.indexOf(stores[0]) &&
      job.steps.indexOf(stores[0]) < nodeIndex &&
      nodeIndex < installIndex,
    `${jobName}: ci-tools, then pnpm-store, then Node, then the install`
  );
}

/** The `grep -E '…'` pattern a change-detection step runs. */
function detectionPattern(step, jobName) {
  const match = /\bgrep -Eq? '([^']+)'/.exec(step.run ?? '');
  assert.ok(match, `${jobName}: the change-detection step must grep the changed paths with -E`);
  return match[1];
}

/** Every `grep -E '…'` pattern a change-detection step runs, in order. */
function detectionPatterns(step, jobName) {
  const matches = [...(step.run ?? '').matchAll(/\bgrep -Eq? '([^']+)'/g)].map(match => match[1]);
  assert.ok(matches.length > 0, `${jobName}: the change-detection step must grep with -E`);
  return matches;
}

/**
 * Compiles the paths-filter patterns the backend uses: `**` across directories
 * and `*` within one.
 */
function globToRegExp(glob) {
  const escape = text => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const escaped = escape(glob);
  // One pass: a `**` replaced first would leave a `*` behind for the single
  // star rule to eat.
  const body = escaped.replace(/\*\*\/|\*\*|\*/g, token =>
    token === '**/' ? '(?:.*/)?' : token === '**' ? '.*' : '[^/]*'
  );
  return new RegExp(`^${body}$`);
}

/** Every workspace directory and its package name, per pnpm-workspace.yaml. */
function workspaceInventory() {
  const config = load(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'));
  const dirs = new Set();
  const expand = (prefix, tokens) => {
    if (tokens.length === 0) {
      if (existsSync(prefix)) dirs.add(relative(repoRoot, prefix));
      return;
    }
    const [head, ...rest] = tokens;
    if (head !== '*') {
      expand(join(prefix, head), rest);
      return;
    }
    for (const entry of readdirSync(prefix, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      expand(join(prefix, entry.name), rest);
    }
  };
  for (const glob of config.packages ?? []) expand(repoRoot, glob.split('/'));

  const byName = new Map();
  for (const dir of dirs) {
    const manifest = join(repoRoot, dir, 'package.json');
    if (!existsSync(manifest)) continue;
    const { name } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof name === 'string') byName.set(name, dir);
  }
  return { dirs: [...dirs].sort(), byName };
}

/** The non-test sources the dump imports: the tRPC routers and the dump itself. */
function catalogSourceFiles() {
  const roots = ['apps/web/src/routers', 'apps/web/src/scripts/mcp-catalog'];
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(path);
        continue;
      }
      if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !/\.test\.(?:ts|tsx)$/.test(entry.name)) {
        files.push(path);
      }
    }
  };
  for (const root of roots) walk(join(repoRoot, root));
  return files;
}

/**
 * The file a specifier reads, or null for anything outside the workspace
 * (a third-party package). A bare `@kilocode/<pkg>[/sub]` resolves to that
 * workspace's `src/`, which is the directory a change has to touch.
 */
function resolveSpecifier(specifier, fromFile, byName) {
  if (specifier.startsWith('.')) {
    const base = resolve(dirname(fromFile), specifier);
    const candidates = [`${base}.ts`, `${base}.tsx`, `${base}.mts`, join(base, 'index.ts')];
    const found = candidates.find(
      candidate => existsSync(candidate) && statSync(candidate).isFile()
    );
    return found ?? (existsSync(base) ? base : null);
  }
  // The web tsconfig maps `@/*` to `apps/web/src/*`; routers and lib modules
  // import each other through it.
  if (specifier.startsWith('@/')) {
    const base = join(repoRoot, 'apps', 'web', 'src', specifier.slice(2));
    const candidates = [`${base}.ts`, `${base}.tsx`, `${base}.mts`, join(base, 'index.ts')];
    const found = candidates.find(
      candidate => existsSync(candidate) && statSync(candidate).isFile()
    );
    return found ?? (existsSync(base) ? base : null);
  }
  // apps/web/tsconfig.scripts.json maps the side-effect import 'server-only'
  // to a no-op shim for Node/tsx script runs.
  if (specifier === 'server-only') {
    return join(repoRoot, 'apps', 'web', 'src', 'scripts', 'lib', 'server-only-shim.ts');
  }
  const [scope, name] = specifier.split('/');
  if (!scope?.startsWith('@') || !name) return null;
  const dir = byName.get(`${scope}/${name}`);
  return dir ? join(repoRoot, dir, 'src', 'index.ts') : null;
}

/**
 * Every non-test source in the transitive workspace-local module closure of
 * the catalog sources (routers, the dump and the skill generator), resolved
 * through relative paths, `@/` and `@kilocode/*` workspace imports. The
 * catalog change detection must match every one of them: a narrower pattern
 * that drops a file the routers read could skip the dump while catalog.json
 * changes.
 */
function catalogSourceClosure() {
  const { byName } = workspaceInventory();
  const seen = new Map();
  const visit = file => {
    const key = relative(repoRoot, file).split('\\').join('/');
    if (seen.has(key)) return;
    seen.set(key, file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:from|import\s*\(|import)\s*['"]([^'"]+)['"]/g)) {
      const target = resolveSpecifier(match[1], file, byName);
      if (target && existsSync(target) && statSync(target).isFile()) visit(target);
    }
  };
  for (const file of catalogSourceFiles()) visit(file);
  return [...seen.keys()].sort();
}

/**
 * Every repo-local module the bare-checkout embed script imports at runtime,
 * resolved relative to the repository root. `import type` declarations are
 * erased by Node's type stripping, so they do not select the Vectorize upsert.
 */
function embedRuntimeInputs() {
  const inputs = new Set();
  const visit = file => {
    if (inputs.has(file)) return;
    inputs.add(file);
    const source = readFileSync(join(repoRoot, file), 'utf8').replace(
      /^[ \t]*import\s+type\b[\s\S]*?\bfrom\s*['"][^'"]+['"]\s*;?/gm,
      ''
    );
    for (const match of source.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
      if (!match[1].startsWith('.')) continue;
      const target = resolveSpecifier(match[1], join(repoRoot, file), new Map());
      assert.ok(target, `${file}: could not resolve runtime import ${match[1]}`);
      visit(relative(repoRoot, target).split('\\').join('/'));
    }
  };
  visit('services/kilo-mcp/scripts/embed-catalog.ts');
  return [...inputs].sort();
}

/**
 * The files watched by the index decision and final write.
 */
function indexGateInputs(workflow) {
  const step = findStep(
    workflow.jobs[stsIndexJobName],
    candidate => candidate.id === 'index_gate',
    `${stsIndexJobName} index gate`
  );
  return step.env.INDEX_INPUTS.split(/\s+/);
}

/**
 * The `kilocode_backend` filter of ci.yml. A change that matches it runs
 * `web-test`, whose `apps/web/src/scripts/mcp-catalog/catalog.test.ts` re-dumps
 * the catalog and fails when the committed artifact is stale — so the author
 * regenerates it and the merge job then sees `services/kilo-mcp/`.
 */
function webTestFilterPaths() {
  const ci = load(readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  // ci.yml evaluates all path filters through scripts/ci/match-path-filters.mjs,
  // which reads scripts/ci/ci-path-filters.json.
  const filterStep = (ci.jobs?.changes?.steps ?? []).find(
    candidate =>
      typeof candidate.run === 'string' &&
      candidate.run.includes('scripts/ci/match-path-filters.mjs')
  );
  assert.ok(
    filterStep,
    'ci.yml: the changes job must evaluate filters via scripts/ci/match-path-filters.mjs'
  );
  const filters = JSON.parse(
    readFileSync(join(repoRoot, 'scripts', 'ci', 'ci-path-filters.json'), 'utf8')
  );
  assert.ok(
    Array.isArray(filters.kilocode_backend),
    'scripts/ci/ci-path-filters.json must define kilocode_backend filter paths'
  );
  return filters.kilocode_backend;
}

function validate(workflow) {
  assert.deepEqual(
    Object.keys(workflow.jobs),
    [
      detectJobName,
      prJobName,
      prepareJobName,
      mergeJobName,
      mergeResultName,
      'catalog-index-admission',
      stsIndexJobName,
    ],
    'exactly the push detection job, the single PR job, preparation, merge job, index admission and the index job'
  );
  const detect = workflow.jobs[detectJobName];
  const pr = workflow.jobs[prJobName];
  const prepare = workflow.jobs[prepareJobName];
  const merge = workflow.jobs[mergeJobName];
  const required = workflow.jobs[mergeResultName];
  const index = workflow.jobs[stsIndexJobName];
  assert.deepEqual(workflow.concurrency, {
    group:
      "${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}",
    'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
  });

  // Triggers: pushes on main only, plus a manual dispatch for the compatibility
  // `catalog (PR)` job. Native KWF CI owns pull-request and merge-queue catalog
  // checks; the push detection job gates preparation and the Vectorize upsert.
  assert.equal(
    detect.if,
    "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    `${detectJobName}: runs for main pushes only; PRs detect inside catalog-pr`
  );
  assert.equal(
    detect['runs-on'],
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL)) || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || (vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest') }}",
    `${detectJobName}: fast detection runs on KWF fast-lane runners for same-repo PRs/merge_group/main with Blacksmith fallback`
  );
  assert.equal(
    detect.outputs.catalog,
    "${{ steps.catalog_changes.outputs.catalog == 'true' || steps.index_gate.outputs.needs_upsert == 'true' }}"
  );
  assert.equal(prepare.outputs.catalog, '${{ needs.catalog-detect.outputs.catalog }}');
  assert.equal(required.outputs.catalog, '${{ needs.catalog-prepare.outputs.catalog }}');
  assert.equal(
    pr.if,
    "github.event_name == 'workflow_dispatch'",
    `${prJobName}: manual-dispatch only; native KWF CI owns catalog/pr on pull requests`
  );
  assert.equal(pr.needs, undefined, `${prJobName}: depth-1 job with no dependency hop`);
  assert.equal(pr.name, 'catalog (PR)', 'the required context is published by the single PR job');
  assert.deepEqual(pr.permissions, { contents: 'read' });
  assert.equal(
    pr['runs-on'],
    prRunnerExpression,
    `${prJobName}: warm pool with Blacksmith fallback`
  );
  const prWarmCheckout = findStep(
    pr,
    step => step.name === 'Fast warm checkout',
    'PR warm checkout'
  );
  assert.equal(prWarmCheckout.if, "${{ startsWith(runner.name, 'kwf-spot-') }}");
  assert.equal(prWarmCheckout.env?.GH_TOKEN, undefined, 'the PR warm checkout uses no token');
  const prCheckout = findStep(pr, step => /\/checkout@/.test(step.uses ?? ''), 'PR checkout');
  assert.equal(prCheckout.if, "${{ !startsWith(runner.name, 'kwf-spot-') }}");
  assert.equal(prCheckout.with['persist-credentials'], false);
  const prepareCheckout = findStep(
    prepare,
    step => /\/checkout@/.test(step.uses ?? ''),
    'preparation checkout'
  );
  assert.equal(prepareCheckout.env?.BLACKSMITH_VM_ID, '', 'preparation checkout stays mirror-free');
  assert.equal(
    prepareCheckout.with?.['fetch-depth'],
    2,
    'preparation needs only HEAD and its parent'
  );
  // A blobless fetch pays off only when the checkout writes few files (a sparse
  // cone) or walks history without the old file versions (full depth). A
  // shallow blobless checkout of the whole tree downloads every file it writes
  // after the fetch, which takes about twice as long as one pack.
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps.filter(candidate => /\/checkout@/.test(candidate.uses ?? ''))) {
      if (step.with?.filter !== 'blob:none') continue;
      assert.ok(
        step.with['sparse-checkout'] !== undefined || step.with['fetch-depth'] === 0,
        `${jobName}: a blobless checkout must be sparse or carry the full history`
      );
    }
  }
  assert.equal(prepare.needs, detectJobName);
  assert.equal(
    prepare.if,
    `${mergeGate} && needs.catalog-detect.outputs.catalog == 'true'`,
    'only main pushes with catalog-relevant changes prepare a catalog workspace'
  );
  assert.equal(
    required.if,
    verifierGate,
    'the required verifier runs on main even if preparation fails'
  );
  assert.deepEqual(merge.needs, [detectJobName, prepareJobName]);
  assert.equal(
    merge.if,
    "github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.catalog-detect.result == 'success' && needs.catalog-prepare.result == 'success' && needs.catalog-prepare.outputs.catalog == 'true'"
  );
  assert.deepEqual(merge.environment, { name: 'production-catalog-merge', deployment: false });
  assert.equal(prepare.permissions['id-token'], undefined);
  assert.equal(merge.permissions['id-token'], 'write');
  assert.equal(
    merge.concurrency,
    undefined,
    `${mergeJobName}: no job concurrency, so unrelated main pushes never cancel or drop it`
  );
  assert.deepEqual(index.concurrency, {
    group: '${{ github.workflow }}-index-${{ github.ref }}',
    'cancel-in-progress': false,
    queue: 'max',
  });
  assert.equal(
    workflow.on.pull_request,
    undefined,
    'pull_request runs belong to native KWF CI, not this workflow'
  );
  assert.equal(
    workflow.on.merge_group,
    undefined,
    'merge_group runs belong to native KWF CI, not this workflow'
  );
  assert.notEqual(
    workflow.on.workflow_dispatch,
    undefined,
    'workflow_dispatch stays available for the manual catalog (PR) job'
  );
  assert.deepEqual(workflow.on.push.branches, ['main'], 'push stays main-only');
  assert.equal(
    workflow.on.push.paths,
    undefined,
    'push must not filter by path: the merge job is required on main and must always report'
  );

  // The push detection job owns the catalog paths; preparation gates every
  // post-checkout step on its answer. The PR job carries its own detection
  // with the same narrowed catalog pattern plus a tooling pattern.
  const gate = findStep(detect, step => step.id === 'catalog_changes', 'change-detection step');
  for (const fragment of catalogPathFragments) {
    assert.match(gate.run ?? '', fragment, `change-detection step must recognise ${fragment}`);
  }
  const prDetect = findStep(pr, step => step.id === 'catalog_changes', 'PR change-detection step');
  assert.equal(
    prDetect.env?.BASE_SHA,
    '${{ github.event.pull_request.base.sha }}',
    `${prJobName}: PR detection receives the event base SHA`
  );
  assert.equal(
    prDetect.env?.PR_HEAD_SHA,
    '${{ github.event.pull_request.head.sha }}',
    `${prJobName}: PR detection receives the PR head SHA`
  );
  assert.match(
    prDetect.run ?? '',
    /git rev-parse --verify HEAD\^2/,
    `${prJobName}: HEAD^1 is trusted only after verifying HEAD^2`
  );
  assert.match(
    prDetect.run ?? '',
    /PR_HEAD_SHA/,
    `${prJobName}: HEAD^2 must equal the PR head SHA`
  );
  const release = pr.steps.findIndex(step => step === prDetect);
  assert.ok(release >= 0, `${prJobName}: the detection step must exist`);
  assert.deepEqual(
    pr.steps.slice(0, release).map(step => step.name ?? step.uses),
    ['Fast warm checkout', 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b'],
    `${prJobName}: only the two checkouts run before detection`
  );
  const prPatterns = detectionPatterns(prDetect, prJobName);
  assert.equal(prPatterns.length, 2, `${prJobName}: catalog and tooling patterns`);
  assert.equal(
    prPatterns[0],
    detectionPattern(gate, detectJobName),
    `${prJobName}: the PR and push detection share the exact narrowed catalog pattern`
  );
  assert.equal(
    prPatterns[1],
    prToolingPattern,
    `${prJobName}: the tooling pattern must list the exact catalog-tooling files, never broader wildcards`
  );
  for (const step of pr.steps.slice(release + 1)) {
    const condition = step.if ?? '';
    assert.ok(
      condition.includes(prChangeGate) || condition.includes(prToolingGate),
      `${prJobName}: ${step.name ?? step.uses}: every post-detection step must be gated on catalog or tooling changes`
    );
  }
  for (const [name, command, gate] of [
    ['Check catalog workflow wiring', wiringCommand, prChangeGate],
    ['Check trusted catalog publisher boundaries', publisherTestCommand, prToolingGate],
    [
      'Check failure before writing a catalog with a missing summary',
      runtimeTestCommand,
      prToolingGate,
    ],
  ]) {
    const step = findStep(pr, candidate => candidate.run === command, `${prJobName} ${name}`);
    assert.equal(
      step.if,
      gate,
      `${prJobName}: ${name} runs on ${gate === prChangeGate ? 'catalog changes' : 'tooling changes'}`
    );
    assert.ok(
      pr.steps.indexOf(prDetect) < pr.steps.indexOf(step),
      `${prJobName}: ${name} follows detection`
    );
  }
  const wiringStep = findStep(
    pr,
    candidate => candidate.run === wiringCommand,
    `${prJobName} Check catalog workflow wiring`
  );
  assert.equal(
    wiringStep.env?.CATALOG_TOOLING,
    '${{ steps.catalog_changes.outputs.tooling }}',
    `${prJobName}: the wiring check receives the tooling output so shell-behavior tests self-skip`
  );
  for (const step of prepare.steps.filter(candidate => !/\/checkout@/.test(candidate.uses ?? ''))) {
    assert.equal(
      step.if?.includes(prepareChangeGate),
      true,
      `${prepareJobName}: ${step.name ?? step.uses}: every post-checkout step must be gated on catalog-relevant changes`
    );
  }
  for (const step of merge.steps) {
    assert.ok(
      step.if?.startsWith(mergeChangeGate),
      `${step.name ?? step.uses} escapes the catalog gate`
    );
  }

  const prDump = findStep(
    pr,
    step => step.run === prDumpCommand,
    'PR dump uses committed summaries'
  );
  assert.doesNotMatch(
    JSON.stringify(pr),
    /\bsecrets\s*(?:\.|\[)|github\.token|id-token|sts-bundle|kilo_cli_|@kilocode\/cli|KILO_API_KEY|KILO_AUTH_CONTENT/,
    'the PR job needs neither provider auth nor a CLI installation'
  );
  assertWarmPnpmSteps(pr, prChangeGate, 'PR job');

  // One install pass covers the wiring check and the dump. Splitting it back
  // into a root-only pass and a wider pass resolves and links the same
  // lockfile twice in one job.
  const prInstalls = pr.steps.filter(step => /^pnpm\b.*\binstall\b/.test(step.run ?? ''));
  assert.equal(
    prInstalls.length,
    1,
    `${prJobName}: one lockfile install pass, not ${prInstalls.length}`
  );
  assert.equal(
    prInstalls[0].run,
    installCommand,
    `${prJobName}: the install selects the root project, the web closure and cloud-agent-next in one pass`
  );
  assert.equal(
    prInstalls[0].if,
    prChangeGate,
    `${prJobName}: the install is gated on catalog changes`
  );
  const prWiring = findStep(pr, step => step.run === wiringCommand, 'catalog wiring check step');
  assert.ok(
    pr.steps.indexOf(prInstalls[0]) < pr.steps.indexOf(prWiring),
    `${prJobName}: the install must come before the wiring check it serves`
  );
  assert.ok(
    pr.steps.indexOf(prInstalls[0]) < pr.steps.indexOf(prDump),
    `${prJobName}: the install must come before the dump it serves`
  );

  // The PR job regenerates the skill from the catalog.json the dump just
  // wrote, on the same change gate and with no credentials (s1's generator
  // command; the workflow never imports the generator itself).
  const prSkill = findStep(
    pr,
    step => step.run === skillCommand,
    'PR job regenerates the kilo-mcp skill'
  );
  assert.equal(
    prSkill.if,
    `${prChangeGate} && steps.dump.outcome == 'success'`,
    'PR skill regeneration is gated on catalog-relevant changes'
  );
  assert.ok(
    pr.steps.indexOf(prDump) < pr.steps.indexOf(prSkill),
    'PR skill regeneration must run after the dump, so it reads the refreshed catalog.json'
  );

  assert.equal(prDump.id, 'dump');
  assert.equal(prDump['continue-on-error'], true);
  const drift = findStep(pr, step => step.id === 'drift', 'drift detection step');
  assert.equal(drift.if, `${prChangeGate} && steps.dump.outcome == 'success'`);
  const fail = findStep(pr, step => step.name === 'Fail a missing or stale catalog', 'PR failure');
  assert.equal(
    fail.if,
    `${prChangeGate} && (steps.dump.outcome == 'failure' || steps.drift.outputs.changed == 'true')`
  );
  assert.match(fail.run, /exit 1/);
  assert.match(fail.run, /missing summaries[\s\S]*services\/kilo-mcp\/catalog\.json/);
  assert.match(
    drift.run ?? '',
    /git diff --exit-code/,
    'PR drift detection diffs the committed artifacts'
  );
  assert.match(
    drift.run ?? '',
    driftDiffCommand,
    'PR drift detection must also diff the generated skill, so a hand edit marks the PR stale'
  );

  // PR jobs never touch Vectorize or the embed script (requirement 10).
  for (const step of pr.steps) {
    assert.doesNotMatch(
      stepText(step),
      /embed-catalog|catalog:embed|vectorize|CLOUDFLARE/i,
      `${prJobName}: no PR-triggered step may reference the embed script or Vectorize`
    );
  }

  const result = findStep(
    pr,
    step => step.name === 'Prepare catalog result for the publisher',
    'result'
  );
  assert.match(result.run, /services\/kilo-mcp\/catalog\.json/);
  assert.ok(result.run.includes(skillPath), 'include the skill in the publisher result');
  assert.equal(
    result.env.SAME_REPOSITORY,
    '${{ github.event.pull_request.head.repo.id == github.event.repository.id }}'
  );
  assert.equal(result.env.CATALOG_BASE_REF, '${{ github.event.pull_request.base.ref }}');
  assert.equal(result.env.CATALOG_BASE_SHA, undefined);
  assert.match(result.run, /'rev-parse', 'HEAD', 'HEAD\^1', 'HEAD\^2'/);
  assert.match(result.run, /mergeSha !== process\.env\.GITHUB_SHA/);
  const uploadResult = findStep(
    pr,
    step => step.name === 'Upload catalog publisher result',
    'result artifact'
  );
  assert.equal(uploadResult.if, result.if);
  assert.match(uploadResult.if, /steps\.dump\.outcome == 'failure'/);
  assert.equal(uploadResult.with.name, 'catalog-pr-result-${{ github.run_attempt }}');
  assert.ok(pr.steps.indexOf(drift) < pr.steps.indexOf(result));
  assert.ok(pr.steps.indexOf(result) < pr.steps.indexOf(uploadResult));
  assert.ok(pr.steps.indexOf(uploadResult) < pr.steps.indexOf(fail));

  const patch = findStep(
    pr,
    step => (step.if ?? '').includes(forkCondition) && /git diff/.test(step.run ?? ''),
    'fork catalog.patch export step'
  );
  assert.match(patch.run, /catalog\.patch/, 'diff is written to catalog.patch');
  assert.ok(patch.run.includes(skillPath), 'fork patch export must include the generated skill');
  const artifact = findStep(
    pr,
    step => step.with?.name === 'catalog.patch',
    'fork patch artifact upload'
  );
  assert.equal(artifact.with.name, 'catalog.patch', 'artifact carries the patch');
  assert.ok(pr.steps.indexOf(artifact) < pr.steps.indexOf(fail));
  assert.doesNotMatch(JSON.stringify(pr), /gh pr comment|git push/);

  // Merge job: dump fills stragglers (requirement 8), the skill is regenerated
  // from it, then the embed script upserts Vectorize with the Cloudflare
  // credentials (requirement 9).
  const mergeDump = findStep(
    merge,
    step => step.run === mergeDumpCommand,
    'merge job runs the dump'
  );
  const mergeMint = findStep(merge, step => step.id === 'mint', 'merge job mints a catalog token');
  assert.equal(mergeMint.if, mergeChangeGate);
  assert.equal(mergeMint.run, 'bash scripts/ci/mcp-catalog-token.sh');
  assert.equal(mergeMint.env, undefined, 'the mint reads no shared secret');
  assert.equal(mergeMint['continue-on-error'], undefined);
  assert.deepEqual(mergeDump.env, {
    KILO_API_KEY: '${{ steps.mint.outputs.token }}',
    KILO_ORG_ID: '${{ steps.mint.outputs.organization_id }}',
  });
  assert.deepEqual(
    merge.steps.filter(step => JSON.stringify(step).includes('steps.mint.outputs.')),
    [mergeDump],
    'only the dump receives the minted credential, not the artifact or skill steps'
  );
  const unpack = findStep(
    merge,
    step => step.name === 'Verify and unpack catalog workspace',
    'verify the handoff'
  );
  assert.match(unpack.run, /sha256sum --check catalog-sha256\.txt[\s\S]*tar --zstd -xf/);
  assert.equal(unpack.env.CHECKSUM, '${{ needs.catalog-prepare.outputs.checksum }}');
  assert.ok(merge.steps.indexOf(mergeMint) < merge.steps.indexOf(unpack));
  assert.ok(merge.steps.indexOf(unpack) < merge.steps.indexOf(mergeDump));
  for (const step of merge.steps) {
    assert.doesNotMatch(
      JSON.stringify(step),
      /pnpm (install|run)|npm install|pnpm\/action-setup|\/pnpm-store/
    );
  }
  assert.doesNotMatch(
    JSON.stringify(mergeDump.env ?? {}),
    /MCP_CATALOG_KILO_AUTH|KILO_AUTH_CONTENT/,
    'merge dump must not use the personal CLI credential'
  );
  assertKiloCliSteps(
    prepare,
    prepareChangeGate,
    'catalog preparation',
    kiloCacheSave,
    step => step.id === 'package'
  );
  assertSingleKiloCliCacheWriter(workflow);
  assertPnpmCacheSteps(prepare, prepareChangeGate, 'catalog preparation');
  const mergeSkill = findStep(
    merge,
    step => step.run === mergeSkillCommand,
    'merge job regenerates the kilo-mcp skill'
  );
  assert.equal(
    mergeSkill.if,
    mergeChangeGate,
    'merge skill regeneration is gated on catalog-relevant changes'
  );
  assert.ok(
    merge.steps.every(step => !step.run?.includes(embedCommand)),
    'the merge job verifies the catalog; only the index jobs upsert it'
  );
  assert.equal(
    required.outputs?.catalog,
    '${{ needs.catalog-prepare.outputs.catalog }}',
    'the merge job publishes its change gate for the index jobs'
  );
  const mergeDrift = findStep(
    merge,
    step => /git diff --exit-code[\s\S]*services\/kilo-mcp\/catalog\.json/.test(step.run ?? ''),
    'merge job fails when the regenerated catalog is not the committed one'
  );
  assert.ok(
    merge.steps.indexOf(mergeDump) < merge.steps.indexOf(mergeSkill) &&
      merge.steps.indexOf(mergeSkill) < merge.steps.indexOf(mergeDrift),
    'the merge skill must be regenerated after the dump and before the stale check'
  );
  assert.match(
    mergeDrift.run ?? '',
    driftDiffCommand,
    'merge stale check must cover the generated skill, not only the catalog'
  );
  assert.match(
    mergeDrift.run ?? '',
    /exit 1/,
    'a catalog changed on main must fail the merge job, not index the stale bundled catalog'
  );
  const indexJob = workflow.jobs[stsIndexJobName];
  // Needing the merge job means a failed drift check (or dump) skips the upsert, so the index
  // never takes a catalog the Worker bundle does not carry.
  assert.deepEqual(
    indexJob.needs,
    [mergeResultName, 'catalog-index-admission'],
    `${stsIndexJobName} runs only after the merge job passed`
  );
  assert.equal(
    indexJob.if,
    "!cancelled() && needs.catalog-merge.result == 'success' && needs.catalog-merge.outputs.catalog == 'true' && ((needs.catalog-merge.outputs.gate == 'legacy' && needs.catalog-index-admission.result == 'skipped') || (needs.catalog-merge.outputs.gate == 'on' && needs.catalog-index-admission.result == 'success' && needs.catalog-index-admission.outputs.admitted == 'true'))",
    `${stsIndexJobName} runs on catalog-relevant main pushes`
  );
  const upsert = findStep(
    indexJob,
    step => step.run?.includes(embedCommand),
    `${stsIndexJobName} upserts Vectorize`
  );
  const indexGate = findStep(
    indexJob,
    step => step.id === 'index_gate',
    `${stsIndexJobName} decides before minting whether an upsert is needed`
  );
  assert.equal(indexGate.env?.BASE_SHA, '${{ github.event.before }}');
  assert.ok(
    indexJob.steps.indexOf(indexGate) < indexJob.steps.indexOf(upsert),
    `${stsIndexJobName}: index gate runs before the Vectorize upsert`
  );
  assert.deepEqual(indexGateInputs(workflow), [
    'services/kilo-mcp/catalog.json',
    'services/kilo-mcp/scripts/embed-catalog.ts',
    'services/kilo-mcp/src/embedding.ts',
  ]);
  assert.equal(upsert.env.INDEX_INPUTS, indexGate.env.INDEX_INPUTS);
  assert.equal(upsert.env.CI_DEPLOY_GATE, '${{ vars.CI_DEPLOY_GATE }}');
  assert.match(
    indexGate.run ?? '',
    /git diff --name-only "\$base" HEAD -- "\$\{inputs\[@\]\}"/,
    `${stsIndexJobName}: index gate diffs the push against HEAD`
  );
  assert.match(
    indexGate.run ?? '',
    /git fetch --no-tags --filter=blob:none origin main/,
    `${stsIndexJobName}: index gate fetches latest main without shallowing history`
  );

  assert.match(
    indexGate.run ?? '',
    /if ! changed="\$\(git diff --name-only "\$base" HEAD -- "\$\{inputs\[@\]\}"\)"/,
    `${stsIndexJobName}: index gate fails closed if git diff errors`
  );
  assert.match(
    indexGate.run ?? '',
    /git rev-parse FETCH_HEAD:services\/kilo-mcp\/catalog\.json/,
    `${stsIndexJobName}: stale check reads the latest catalog blob`
  );
  assert.match(
    indexGate.run ?? '',
    /git rev-parse HEAD:services\/kilo-mcp\/catalog\.json/,
    `${stsIndexJobName}: stale check reads this run's catalog blob`
  );
  assert.ok(
    (indexGate.run ?? '').match(/emit "[^"]*" false/g)?.length >= 2,
    `${stsIndexJobName}: unchanged inputs and a stale catalog both skip the upsert`
  );
  assert.match(
    indexGate.run ?? '',
    /echo "needs_upsert=\$2"/,
    `${stsIndexJobName}: index gate publishes needs_upsert`
  );
  assert.match(
    indexGate.run ?? '',
    /all zeros; failing closed/,
    `${stsIndexJobName}: an all-zero push base fails closed`
  );
  assert.match(
    indexGate.run ?? '',
    /No usable push base SHA; failing closed/,
    `${stsIndexJobName}: a missing push base fails closed`
  );
  assert.match(
    indexGate.run ?? '',
    /unreachable; failing closed/,
    `${stsIndexJobName}: an unreachable push base fails closed`
  );
  assert.equal(
    upsert.if,
    "steps.index_gate.outputs.needs_upsert == 'true'",
    `${stsIndexJobName}: mint-gated upsert never runs for unchanged or stale index inputs`
  );
  assert.equal(
    upsert.env?.CLOUDFLARE_API_TOKEN,
    '${{ steps.sts.outputs.token }}',
    `${stsIndexJobName} upsert token`
  );
  assert.ok(upsert.env?.CLOUDFLARE_ACCOUNT_ID, 'upsert gets the Cloudflare account id');
  assert.equal(
    upsert.env.VECTORIZE_INDEX_NAME,
    'kilo-mcp-catalog',
    'upsert targets the prod index'
  );
  // The prune's ids come from git history, never from listing the index: a full list of the
  // production index times out, and a single-step diff would strand the ids of a run whose
  // prune failed.
  const ids = findStep(
    indexJob,
    step => step.id === 'prune_ids',
    `${stsIndexJobName} collects every id the index was ever built from`
  );
  assert.match(
    ids.run ?? '',
    /'log'[\s\S]*?'--raw'[\s\S]*?catalogPath/,
    'the ids come from every version of the committed catalog'
  );
  assert.match(ids.run ?? '', /Object\.keys\(/, 'each version contributes its procedure paths');
  assert.match(ids.run ?? '', /\.sort\(\)/, 'the union is deduped');
  assert.match(ids.run ?? '', /'cat-file',\s*'--batch'/, 'versions are parsed in one batch');
  // The history walk needs commit and tree objects, not unrelated historical
  // blobs; the collection fetches the catalog blobs in one batch.
  const checkout = indexJob.steps.find(
    step =>
      !step.with?.path &&
      step.uses === 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b'
  );
  assert.equal(checkout?.env?.BLACKSMITH_VM_ID, '', 'index checkout stays mirror-free');
  assert.equal(
    checkout?.with?.['fetch-depth'],
    0,
    'the history walk needs the full commit history'
  );
  assert.equal(checkout.with.filter, 'blob:none', 'skip unrelated blobs, not history');
  assert.equal(
    indexJob['runs-on'],
    prRunnerExpression,
    `${stsIndexJobName} embeds the catalog on the warm pool with Blacksmith fallback`
  );
  assert.match(
    ids.run ?? '',
    /out="\$RUNNER_TEMP\/catalog-ever-ids\.txt"/,
    'the collection writes the id list to a file'
  );
  assert.match(
    ids.run ?? '',
    /echo "file=\$out" >> "\$GITHUB_OUTPUT"/,
    'the collection publishes its file as the step output'
  );
  assert.ok(
    indexJob.steps.indexOf(ids) < indexJob.steps.indexOf(upsert),
    'the id list is collected before the upsert reads it'
  );
  assert.equal(
    upsert.env?.MCP_CATALOG_PRUNE_IDS,
    '${{ steps.prune_ids.outputs.file }}',
    'the upsert prunes from the collected id list'
  );
  assert.deepEqual(indexJob.permissions, {
    actions: 'read',
    contents: 'read',
    'id-token': 'write',
  });
  assert.equal(
    indexJob.environment,
    'production',
    'the STS policy binds the production environment'
  );
  assert.doesNotMatch(
    JSON.stringify(indexJob),
    /secrets\./,
    `${stsIndexJobName} reads no repository secret`
  );
  const mint = findStep(indexJob, step => step.id === 'sts', 'the index mints a deploy token');
  assert.equal(mint.run, 'bash scripts/ci/sts-deploy-token.sh mint');
  assert.equal(mint.env?.STS_ENVIRONMENT, 'production');
  assert.ok(
    indexJob.steps.indexOf(indexGate) < indexJob.steps.indexOf(mint),
    `${stsIndexJobName}: index gate decides before any STS mint`
  );
  for (const [label, gated] of [
    ['prune-id collection', ids],
    ['STS mint', mint],
  ]) {
    assert.equal(
      gated.if,
      "steps.index_gate.outputs.needs_upsert == 'true'",
      `${stsIndexJobName}: ${label} is skipped when no upsert is needed`
    );
  }
  const aiCheck = findStep(
    indexJob,
    step => step.run === 'bash scripts/ci/check-catalog-workers-ai.sh',
    'the index verifies Workers AI authorization before using it'
  );
  assert.equal(
    aiCheck.if,
    "steps.index_gate.outputs.needs_upsert == 'true'",
    `${stsIndexJobName}: Workers AI check is skipped when no upsert is needed`
  );
  assert.equal(aiCheck.env?.CLOUDFLARE_API_TOKEN, '${{ steps.sts.outputs.token }}');
  assert.equal(aiCheck.env?.CLOUDFLARE_ACCOUNT_ID, upsert.env?.CLOUDFLARE_ACCOUNT_ID);
  assert.ok(indexJob.steps.indexOf(mint) < indexJob.steps.indexOf(aiCheck));
  assert.ok(indexJob.steps.indexOf(aiCheck) < indexJob.steps.indexOf(upsert));
  const revoke = findStep(
    indexJob,
    step => step.run === 'bash scripts/ci/sts-deploy-token.sh revoke "$TOKEN_ID"',
    'the index revokes its token'
  );
  assert.equal(revoke.if, "always() && steps.sts.outputs.token_id != ''");
  assert.equal(indexJob.steps.at(-1), revoke, 'the revoke is the last step');
  for (const job of [prJobName, prepareJobName]) {
    assert.equal(workflow.jobs[job].permissions?.['id-token'], undefined, `${job} mints nothing`);
  }
  assert.doesNotMatch(
    JSON.stringify(workflow),
    /secrets\.CLOUDFLARE_API_TOKEN/,
    'no job reads a stored Cloudflare token'
  );
}

/**
 * Paths a catalog source reads that neither the catalog job's detection pattern
 * nor `web-test`'s `kilocode_backend` filter covers. Empty is the invariant:
 * a change there changes `catalog.json` on main with no regenerate and no
 * Vectorize upsert.
 */
function uncoveredCatalogInputs(workflow) {
  const detectStep = findStep(
    workflow.jobs[detectJobName],
    step => step.id === 'catalog_changes',
    'change-detection step'
  );
  const prPattern = detectionPattern(detectStep, detectJobName);

  const catalogPaths = new RegExp(prPattern);
  const webTestPaths = webTestFilterPaths().map(globToRegExp);
  const { byName } = workspaceInventory();

  const uncovered = new Set();
  for (const file of catalogSourceFiles()) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:from|import\s*\(|import)\s*['"]([^'"]+)['"]/g)) {
      const target = resolveSpecifier(match[1], file, byName);
      if (!target) continue;
      const path = relative(repoRoot, target);
      if (catalogPaths.test(path)) continue;
      if (webTestPaths.some(pattern => pattern.test(path))) continue;
      uncovered.add(`${path} (read by ${relative(repoRoot, file)})`);
    }
  }
  return [...uncovered].sort();
}

test('workflow file exists', () => {
  assert.ok(
    existsSync(new URL(`../${workflowPath}`, import.meta.url)),
    `${workflowPath} must exist`
  );
});

test('catalog workflow wiring is valid', () => {
  validate(readWorkflow());
});

test('the catalog publisher runs trusted main code with job-specific permissions', () => {
  const workflow = load(
    readFileSync(
      new URL('../.github/workflows/kilo-mcp-catalog-publish.yml', import.meta.url),
      'utf8'
    )
  );
  assert.deepEqual(workflow.on, {
    workflow_run: { workflows: ['Kilo MCP catalog'], types: ['completed'] },
  });
  assert.deepEqual(workflow.permissions, {});
  for (const [id, mode, permissions, relation] of [
    [
      'commit-catalog',
      'commit',
      { actions: 'read', contents: 'write', 'pull-requests': 'read' },
      '==',
    ],
    [
      'comment-on-fork',
      'comment',
      { actions: 'read', contents: 'read', 'pull-requests': 'write' },
      '!=',
    ],
  ]) {
    const job = workflow.jobs[id];
    assert.deepEqual(job.permissions, permissions);
    assert.ok(job.if.includes("github.ref == 'refs/heads/main'"));
    assert.ok(job.if.includes(`head_repository.id ${relation} github.event.repository.id`));
    const [checkout, publish] = job.steps;
    assert.equal(job.steps.length, 2);
    assert.equal(checkout.with.ref, '${{ github.workflow_sha }}');
    assert.equal(checkout.with['sparse-checkout'], '/scripts/catalog-pr-publish.py');
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(publish.run, 'python3 scripts/catalog-pr-publish.py');
    assert.deepEqual(publish.env, { CATALOG_PUBLISH_MODE: mode, GH_TOKEN: '${{ github.token }}' });
  }
});

test('the backend filter covers database source', () => {
  const patterns = webTestFilterPaths().map(globToRegExp);
  const matches = path => patterns.some(pattern => pattern.test(path));
  assert.equal(matches('packages/db/src/index.ts'), true);
  assert.equal(matches('packages/db/src/migrations/0392_restrict_web_browser_readers.sql'), true);
});

test('change detection covers every workspace a catalog source reads', () => {
  assert.deepEqual(
    uncoveredCatalogInputs(readWorkflow()),
    [],
    'add the workspace to both change-detection patterns in kilo-mcp-catalog.yml: a schema change there alters catalog.json on main with no regenerate and no Vectorize upsert'
  );
});

test('catalog tooling pattern is a strict subset of the catalog pattern', () => {
  const workflow = readWorkflow();
  const detectStep = findStep(
    workflow.jobs[detectJobName],
    step => step.id === 'catalog_changes',
    'detect'
  );
  const prStep = findStep(
    workflow.jobs[prJobName],
    step => step.id === 'catalog_changes',
    'PR detect'
  );
  const catalogText = detectionPattern(detectStep, detectJobName);
  const [prCatalogText, toolingText] = detectionPatterns(prStep, prJobName);
  assert.equal(prCatalogText, catalogText, 'PR and push catalog patterns stay identical');
  assert.equal(toolingText, prToolingPattern);
  const catalog = new RegExp(catalogText);
  const tooling = new RegExp(toolingText);
  for (const path of [
    'apps/web/src/scripts/mcp-catalog/dump.ts',
    'apps/web/src/scripts/mcp-catalog/skill.ts',
    'apps/web/src/scripts/mcp-catalog/nested/file.ts',
    '.github/workflows/kilo-mcp-catalog.yml',
    '.github/workflows/kilo-mcp-catalog-publish.yml',
    'scripts/kilo-mcp-catalog.test.mjs',
    'scripts/kilo-mcp-catalog-runtime.test.mjs',
    'scripts/catalog-pr-publish.py',
    'scripts/catalog-pr-publish_test.py',
  ]) {
    assert.equal(tooling.test(path), true, `tooling input: ${path}`);
    assert.equal(catalog.test(path), true, `tooling input also matches catalog: ${path}`);
  }
  for (const path of [
    '.github/workflows/kilo-mcp-catalog-extra.yml',
    '.github/workflows/kilo-mcp-catalog-publish-extra.yml',
    'scripts/kilo-mcp-catalog-helper.mjs',
    'scripts/kilo-mcp-catalog-live.mjs',
    'scripts/catalog-pr-publish-extra.py',
    'apps/web/src/scripts/mcp-catalog-extra/file.ts',
    'services/kilo-mcp/catalog.json',
  ]) {
    assert.equal(tooling.test(path), false, `not a tooling input: ${path}`);
  }
});

test('narrowed detection covers every apps/web file the catalog source closure reads', () => {
  const workflow = readWorkflow();
  const patterns = [
    {
      label: detectJobName,
      pattern: new RegExp(
        detectionPattern(
          findStep(workflow.jobs[detectJobName], step => step.id === 'catalog_changes', 'detect'),
          detectJobName
        )
      ),
    },
    {
      label: prJobName,
      pattern: new RegExp(
        detectionPatterns(
          findStep(workflow.jobs[prJobName], step => step.id === 'catalog_changes', 'PR detect'),
          prJobName
        )[0]
      ),
    },
  ];
  const webClosure = catalogSourceClosure().filter(
    file => file.startsWith('apps/web/src/') && !/\.(?:test|spec)\.(?:ts|tsx)$/.test(file)
  );
  assert.ok(webClosure.length > 0, 'the catalog source closure must reach apps/web sources');
  assert.ok(
    webClosure.includes('apps/web/src/scripts/lib/server-only-shim.ts'),
    'the closure must follow the side-effect server-only import to its shim'
  );
  for (const { label, pattern } of patterns) {
    for (const required of [
      'apps/web/src/scripts/lib/server-only-shim.ts',
      'apps/web/tsconfig.scripts.json',
    ]) {
      assert.equal(pattern.test(required), true, `${label}: must cover ${required}`);
    }
    const uncovered = webClosure.filter(file => !pattern.test(file));
    assert.deepEqual(
      uncovered,
      [],
      `${label}: the narrowed pattern must cover every apps/web module the catalog source closure reads`
    );
    for (const uiOnly of [
      'apps/web/src/components/admin/billing/Unrelated.tsx',
      'apps/web/src/app/(app)/chat/page.tsx',
      'apps/web/src/hooks/use-thing.ts',
      'apps/web/src/styles/theme.css',
      'apps/web/src/components/auth/UnrelatedLogo.tsx',
    ]) {
      assert.equal(
        pattern.test(uiOnly),
        false,
        `${label}: UI-only file ${uiOnly} must not select the catalog dump`
      );
    }
  }
});

test('the index gate covers every repo-local runtime import of the embed script', () => {
  const gateInputs = new Set(indexGateInputs(readWorkflow()));
  const uncovered = embedRuntimeInputs().filter(input => !gateInputs.has(input));
  assert.deepEqual(
    uncovered,
    [],
    'every repo-local runtime import of services/kilo-mcp/scripts/embed-catalog.ts must be an index gate input, or a change there skips the Vectorize upsert'
  );
});

for (const [name, defect] of [
  [
    'dump step removed',
    workflow => dropStep(workflow, prJobName, step => step.run === prDumpCommand),
  ],
  [
    'Kilo CLI install removed from the merge job',
    workflow => dropStep(workflow, prepareJobName, step => step.run === kiloInstallCommand),
  ],
  [
    'Kilo CLI cache removed from the merge job',
    workflow => dropStep(workflow, prepareJobName, step => step.uses === kiloCacheSave),
  ],
  [
    'PR job installs a Kilo CLI',
    workflow =>
      addStep(workflow, prJobName, {
        id: 'kilo_cli_version',
        if: prChangeGate,
        run: kiloInstallCommand,
      }),
  ],
  [
    'Kilo CLI cache written only by the PR job',
    workflow => {
      const step = workflow.jobs[prepareJobName].steps.find(item => item.uses === kiloCacheSave);
      step.uses = kiloCacheRestore;
    },
  ],
  [
    'Kilo CLI version resolution may stall the job',
    workflow => {
      const step = workflow.jobs[prepareJobName].steps.find(item => item.id === 'kilo_cli_version');
      delete step['timeout-minutes'];
    },
  ],
  [
    'Kilo CLI cache key without the resolved version',
    workflow => {
      const step = workflow.jobs[prepareJobName].steps.find(item => kiloCacheAnyAction(item));
      step.with.key = '${{ runner.os }}-${{ runner.arch }}-kilo-cli';
    },
  ],
  [
    'Kilo CLI cache restore may fail the job',
    workflow => {
      const step = workflow.jobs[prepareJobName].steps.find(item => kiloCacheAnyAction(item));
      delete step['continue-on-error'];
    },
  ],
  [
    'Kilo CLI cache restored before the version is resolved',
    workflow => {
      const steps = workflow.jobs[prepareJobName].steps;
      const restoreIndex = steps.findIndex(item => kiloCacheAnyAction(item));
      const [restore] = steps.splice(restoreIndex, 1);
      steps.unshift(restore);
    },
  ],
  [
    'embed script referenced from a PR step',
    workflow => addStep(workflow, prJobName, { if: prChangeGate, run: embedCommand }),
  ],
  [
    'Vectorize referenced from a PR step',
    workflow => addStep(workflow, prJobName, { if: prChangeGate, run: 'echo VECTORIZE' }),
  ],
  ['merge job ungated', workflow => (workflow.jobs[mergeJobName].if = undefined)],
  [
    'merge job opened to pull_request',
    workflow => (workflow.jobs[mergeJobName].if = "github.event_name == 'pull_request'"),
  ],
  [
    'fork patch artifact removed',
    workflow => dropStep(workflow, prJobName, step => step.with?.name === 'catalog.patch'),
  ],
  [
    'publisher result upload removed',
    workflow =>
      dropStep(workflow, prJobName, step => step.name === 'Upload catalog publisher result'),
  ],
  [
    'failure gate omitted',
    workflow =>
      dropStep(workflow, prJobName, step => step.name === 'Fail a missing or stale catalog'),
  ],
  [
    'failed regeneration can pass',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(
        item => item.name === 'Fail a missing or stale catalog'
      );
      step.run = step.run.replace(/exit 1/, 'exit 0');
    },
  ],
  [
    'failed dump still feeds skill generation',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === skillCommand);
      step.if = prChangeGate;
    },
  ],
  [
    'PR checkout persists credentials',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => /\/checkout@/.test(item.uses ?? ''));
      delete step.with['persist-credentials'];
    },
  ],
  [
    'PR job holds write permission',
    workflow => (workflow.jobs[prJobName].permissions.contents = 'write'),
  ],
  [
    'the PR job selects the fast lane',
    workflow => {
      const job = workflow.jobs[prJobName];
      job['runs-on'] = job['runs-on'].replace(
        "startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL",
        "((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))"
      );
    },
  ],
  [
    'dump step fatal before guidance',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === prDumpCommand);
      delete step['continue-on-error'];
    },
  ],
  [
    'dump step outcome not exposed',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === prDumpCommand);
      delete step.id;
    },
  ],
  [
    'PR job leaks its token to code',
    workflow =>
      addStep(workflow, prJobName, {
        if: prChangeGate,
        env: { GH_TOKEN: '${{ github.token }}' },
        run: 'true',
      }),
  ],
  [
    'STS index upsert removed',
    workflow => dropStep(workflow, stsIndexJobName, step => step.run?.includes(embedCommand)),
  ],
  [
    'index upsert ahead of the merge job',
    workflow => {
      delete workflow.jobs[stsIndexJobName].needs;
    },
  ],
  [
    'STS index reading the stored token',
    workflow => {
      const step = workflow.jobs[stsIndexJobName].steps.find(item =>
        item.run?.includes(embedCommand)
      );
      step.env.CLOUDFLARE_API_TOKEN = '${{ secrets.CLOUDFLARE_API_TOKEN }}';
    },
  ],
  [
    'merge drift check removed',
    workflow =>
      dropStep(workflow, mergeJobName, step =>
        /git diff --exit-code[\s\S]*services\/kilo-mcp\/catalog\.json/.test(step.run ?? '')
      ),
  ],
  [
    'PR dump reverted to the personal credential',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === prDumpCommand);
      step.env = { KILO_AUTH_CONTENT: '${{ secrets.MCP_CATALOG_KILO_AUTH }}' };
    },
  ],
  [
    'PR dump may generate summaries',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === prDumpCommand);
      step.run = dumpCommand;
    },
  ],
  [
    'change-detection gate removed',
    workflow => dropStep(workflow, detectJobName, step => step.id === 'catalog_changes'),
  ],
  [
    'change-detection drops a catalog path',
    workflow => {
      const step = workflow.jobs[detectJobName].steps.find(item => item.id === 'catalog_changes');
      step.run = step.run.replace('^services/kilo-mcp/', '^services/other/');
    },
  ],
  [
    'a post-detection step escapes the gate',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === prDumpCommand);
      delete step.if;
    },
  ],
  ['push paths filter added', workflow => (workflow.on.push.paths = ['apps/web/src/**'])],
  ['pull_request trigger restored', workflow => (workflow.on.pull_request = {})],
  ['merge_group trigger restored', workflow => (workflow.on.merge_group = {})],
  ['workflow_dispatch trigger removed', workflow => delete workflow.on.workflow_dispatch],
  [
    'PR job opened to pull_request',
    workflow => (workflow.jobs[prJobName].if = "github.event_name == 'pull_request'"),
  ],
  ['change-detection job removed', workflow => delete workflow.jobs[detectJobName]],
  [
    'merge dump step escapes the gate',
    workflow => {
      const step = workflow.jobs[mergeJobName].steps.find(item => item.run === mergeDumpCommand);
      delete step.if;
    },
  ],
  [
    'skill regeneration removed from the PR job',
    workflow => dropStep(workflow, prJobName, step => step.run === skillCommand),
  ],
  [
    'skill regeneration removed from the merge job',
    workflow => dropStep(workflow, mergeJobName, step => step.run === mergeSkillCommand),
  ],
  [
    'skill path dropped from the change detection',
    workflow => {
      const step = workflow.jobs[detectJobName].steps.find(item => item.id === 'catalog_changes');
      step.run = step.run.replace('^\\.kilo/skills/', '^\\.kilo/other/');
    },
  ],
  [
    'skill dropped from PR drift detection',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.id === 'drift');
      step.run = step.run.replace(` ${skillPath}`, '');
    },
  ],
  [
    'skill dropped from the commit-back',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(
        item => item.name === 'Prepare catalog result for the publisher'
      );
      step.run = step.run.replaceAll(skillPath, 'services/kilo-mcp/catalog.json');
    },
  ],
  [
    'skill dropped from the fork patch export',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(
        item => (item.if ?? '').includes(forkCondition) && /git diff/.test(item.run ?? '')
      );
      step.run = step.run.replace(` ${skillPath}`, '');
    },
  ],
  [
    'skill dropped from the merge stale check',
    workflow => {
      const step = workflow.jobs[mergeJobName].steps.find(item =>
        /git diff --exit-code[\s\S]*services\/kilo-mcp\/catalog\.json/.test(item.run ?? '')
      );
      step.run = step.run.replace(` ${skillPath}`, '');
    },
  ],
  [
    'skill step moved before the dump',
    workflow => {
      const steps = workflow.jobs[prJobName].steps;
      const skill = steps.find(step => step.run === skillCommand);
      const dumpIndex = steps.findIndex(step => step.run === prDumpCommand);
      steps.splice(steps.indexOf(skill), 1);
      steps.splice(dumpIndex, 0, skill);
    },
  ],
  [
    'second lockfile install pass added',
    workflow =>
      addStep(workflow, prJobName, {
        name: 'Install root dependencies',
        if: prChangeGate,
        run: 'pnpm --filter kilocode-monorepo install --frozen-lockfile --ignore-scripts',
      }),
  ],
  [
    'install narrowed to the root project',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === installCommand);
      step.run = 'pnpm --filter kilocode-monorepo install --frozen-lockfile';
    },
  ],
  [
    'the PR job does not mount the pnpm store',
    workflow => dropStep(workflow, prJobName, step => step.uses === './.github/actions/pnpm-store'),
  ],
  [
    'the PR job does not use warm ci-tools',
    workflow => dropStep(workflow, prJobName, step => step.uses === './.github/actions/ci-tools'),
  ],
  [
    'the PR Node setup restores a second pnpm cache',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item =>
        item.uses?.startsWith('actions/setup-node@')
      );
      step.with.cache = 'pnpm';
    },
  ],
  [
    'the preparation job does not restore the pnpm cache',
    workflow => {
      const step = workflow.jobs[prepareJobName].steps.find(item =>
        item.uses?.startsWith('actions/setup-node@')
      );
      delete step.with.cache;
    },
  ],
  [
    'the PR pnpm store mount is ungated',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(
        item => item.uses === './.github/actions/pnpm-store'
      );
      delete step.if;
    },
  ],
  [
    'the wiring closure guard is not gated on catalog changes',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === wiringCommand);
      step.if = prToolingGate;
    },
  ],
  [
    'the wiring check hardcodes CATALOG_TOOLING off',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === wiringCommand);
      step.env = { CATALOG_TOOLING: 'false' };
    },
  ],
  [
    'the wiring check omits CATALOG_TOOLING',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === wiringCommand);
      delete step.env.CATALOG_TOOLING;
    },
  ],
  [
    'a tooling test is not gated on tooling changes',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.run === runtimeTestCommand);
      step.if = prChangeGate;
    },
  ],
  [
    'PR and push detection patterns diverge',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.id === 'catalog_changes');
      step.run = step.run.replace('^services/kilo-mcp/', '^services/other/');
    },
  ],
  [
    'the tooling pattern uses broader wildcards than catalog',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.id === 'catalog_changes');
      const grepMatches = [...(step.run ?? '').matchAll(/grep -E '([^']+)'/g)];
      assert.equal(grepMatches.length, 2, 'PR detection has catalog and tooling patterns');
      const tooling = grepMatches[1][0];
      const widened = tooling.replace(
        '^scripts/kilo-mcp-catalog\\.test\\.mjs$',
        '^scripts/kilo-mcp-catalog.*\\.mjs$'
      );
      assert.notEqual(widened, tooling, 'the tooling pattern holds the exact test script');
      step.run = step.run.replace(tooling, widened);
    },
  ],
  [
    'PR detection drops the narrowed router paths',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.id === 'catalog_changes');
      step.run = step.run.replace('^apps/web/src/(routers|lib|types|data)/', '^apps/web/src/');
    },
  ],
  [
    'PR detection blindly trusts HEAD^1',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => item.id === 'catalog_changes');
      step.run = step.run.replaceAll('git rev-parse --verify HEAD^2', 'false');
    },
  ],
  [
    'server-only shim and scripts tsconfig dropped from detection',
    workflow => {
      for (const job of [detectJobName, prJobName]) {
        const step = workflow.jobs[job].steps.find(item => item.id === 'catalog_changes');
        step.run = step.run.replace(
          '|^apps/web/src/scripts/lib/server-only-shim\\.ts$|^apps/web/tsconfig\\.scripts\\.json$',
          ''
        );
      }
    },
  ],
  [
    'pnpm cache is restored after the install',
    workflow => {
      const steps = workflow.jobs[prepareJobName].steps;
      const [node] = steps.splice(
        steps.findIndex(item => item.uses?.startsWith('actions/setup-node@')),
        1
      );
      steps.push(node);
    },
  ],
  [
    'the detection checkout writes the whole tree',
    workflow => {
      const step = workflow.jobs[detectJobName].steps.find(item =>
        /\/checkout@/.test(item.uses ?? '')
      );
      delete step.with['sparse-checkout'];
    },
  ],
  [
    'the PR checkout fetches without file contents',
    workflow => {
      const step = workflow.jobs[prJobName].steps.find(item => /\/checkout@/.test(item.uses ?? ''));
      step.with.filter = 'blob:none';
    },
  ],
  [
    'the PR job also mounts a shared pnpm store',
    workflow => addStep(workflow, prJobName, { uses: './.github/actions/pnpm-store' }),
  ],
]) {
  test(`wiring check rejects: ${name}`, () => {
    const workflow = readWorkflow();
    defect(workflow);
    assert.throws(() => validate(workflow), assert.AssertionError);
  });
}

test('derived coverage check rejects a schema workspace dropped from the patterns', () => {
  const workflow = readWorkflow();
  const step = workflow.jobs[detectJobName].steps.find(item => item.id === 'catalog_changes');
  const widened = step.run.replaceAll('^packages/(app-shared|', '^packages/(not-app-shared|');
  assert.notEqual(widened, step.run, `${detectJobName}: the app-shared alternative must exist`);
  step.run = widened;
  assert.ok(
    uncoveredCatalogInputs(workflow).some(entry => entry.startsWith('packages/app-shared/src/')),
    'dropping app-shared from the patterns must be reported as uncovered'
  );
});

function dropStep(workflow, jobName, predicate) {
  const job = workflow.jobs[jobName];
  const index = job.steps.findIndex(predicate);
  assert.ok(index >= 0, `mutation target exists in ${jobName}`);
  job.steps.splice(index, 1);
}

function addStep(workflow, jobName, step) {
  workflow.jobs[jobName].steps.push(step);
}

/**
 * Runs the workflow's own change-detection script in a throwaway repository
 * whose HEAD is `change` applied on top of a base commit, and returns the
 * `catalog` output it wrote. `damage` runs after the head commit exists.
 */
function detectCatalog(change, damage = () => {}) {
  const step = readWorkflow().jobs[detectJobName].steps.find(item => item.id === 'catalog_changes');
  const repo = mkdtempSync(join(tmpdir(), 'catalog-detect-'));
  // The developer's Git configuration (hooks, signing) and a caller's GIT_*
  // variables must not reach the throwaway repository.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    mkdirSync(join(repo, 'services/kilo-mcp'), { recursive: true });
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'services/kilo-mcp/moved.txt'), 'the same content on both sides\n');
    writeFileSync(join(repo, 'docs/note.md'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    change({ repo, git });
    git('add', '-A');
    git('commit', '-q', '-m', 'head');
    damage({ repo, git, base });
    const output = join(repo, 'github-output');
    writeFileSync(output, '');
    execFileSync('bash', ['-c', step.run], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, GITHUB_EVENT_NAME: 'push', BASE_SHA: base, GITHUB_OUTPUT: output },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return /^catalog=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1];
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test(
  'the first green unrelated push repairs a held catalog once, including a newer red before admission',
  { skip: skipShellTests },
  async t => {
    const jobs = readWorkflow().jobs;
    const before = jobs['catalog-detect'].steps.find(step => step.id === 'index_gate');
    const locked = jobs[stsIndexJobName].steps.find(step => step.id === 'index_gate');
    const repo = mkdtempSync(join(tmpdir(), 'catalog-recovery-'));
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GITHUB_REPOSITORY: 'Kilo-Org/cloud',
      GITHUB_OUTPUT: join(repo, 'output'),
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'test');
      git('config', 'user.email', 'test@example.com');
      git('remote', 'add', 'origin', '.');
      mkdirSync(join(repo, 'services/kilo-mcp'), { recursive: true });
      const commit = (file, body) => {
        writeFileSync(join(repo, file), body);
        git('add', file);
        git('commit', '-qm', body);
        return git('rev-parse', 'HEAD');
      };
      for (const dir of ['scripts', 'src']) mkdirSync(join(repo, 'services/kilo-mcp', dir));
      const inputs = [
        'services/kilo-mcp/catalog.json',
        'services/kilo-mcp/scripts/embed-catalog.ts',
        'services/kilo-mcp/src/embedding.ts',
      ];
      for (const input of inputs.slice(1)) commit(input, 'unchanged');
      const base = commit('services/kilo-mcp/catalog.json', 'before');
      const x = commit('services/kilo-mcp/catalog.json', 'after');
      const y = commit('unrelated', 'red');
      const z = commit('unrelated', 'fixed');
      const check = (
        step,
        history,
        { mode = 'enforce', currentRun = true, failures = 0, cwd = repo, failDeepen = false } = {}
      ) => {
        const head = git('rev-parse', 'HEAD');
        if (currentRun === true) history = [[head], ...history];
        const runs = history.map(([head_sha], id) => ({
          id,
          run_number: 1000 - id,
          event: 'push',
          head_branch: 'main',
          head_sha,
          head_repository: { full_name: env.GITHUB_REPOSITORY },
        }));
        const receipts = history.map(([head_sha, ...attempts], i) => ({
          total_count: attempts.length + (attempts.includes('truncated') ? 1 : 0),
          jobs: attempts.map((result, attempt) => {
            const outcome = ['running', 'abandoned'].includes(result)
              ? null
              : result === 'truncated'
                ? 'skipped'
                : result === 'cleanup-failure'
                  ? 'success'
                  : result;
            const at = new Date(
              result === 'late-shadow' ? 200000 : 100000 - i * 1000 + attempt * 100
            ).toISOString();
            return {
              head_sha,
              name: 'catalog Vectorize index (main)',
              status: result === 'running' ? 'in_progress' : 'completed',
              completed_at: result === 'running' ? null : at,
              conclusion:
                result === 'late-shadow'
                  ? 'success'
                  : result === 'cleanup-failure'
                    ? 'failure'
                    : result,
              steps: [
                {
                  name: 'Require deploy gate admission',
                  conclusion: result === 'late-shadow' ? 'skipped' : 'success',
                },
                {
                  name: 'Upsert Vectorize index and prune removed procedures',
                  conclusion: result === 'late-shadow' ? 'success' : outcome,
                  started_at: at,
                  completed_at: outcome === null ? null : at,
                },
              ],
            };
          }),
        }));
        writeFileSync(env.GITHUB_OUTPUT, '');
        execFileSync(
          'bash',
          [
            '-c',
            `
        sleep(){ :; }
        git(){
          if [[ "$FAIL_DEEPEN" == true && "$*" == *--depth=31* ]]; then return 1; fi
          command git "$@"
        }
        gh(){
          [[ "$CI_DEPLOY_GATE" == enforce ]] || return 9
          if (( FAILURES )); then
            local file=.git/read-jobs
            if [[ "$2" == */workflows/* ]]; then file=.git/read-runs; fi
            echo attempt >> "$file"
            if (( $(wc -l < "$file") <= FAILURES )); then echo 'partial page'; return 1; fi
          fi
          case "$2" in
            */workflows/kilo-mcp-catalog.yml/runs*per_page=30) jq '.workflow_runs |= .[:30]' <<< "$RUNS";;
            */runs/*/jobs*filter=all*)
              local id=\${2#*/runs/}
              jq -c --argjson id "\${id%%/*}" --arg option "\${3:-}" '.[$id] |
                if (.jobs | length) <= 1 then .
                elif $option == "--paginate" then (.jobs[] as $job | .jobs = [$job])
                else .jobs = [.jobs[0]] end' <<< "$RECEIPTS";;
            *) return 8;;
          esac
        }
        ${step.run}
      `,
          ],
          {
            cwd,
            env: {
              ...env,
              FAIL_DEEPEN: String(failDeepen),
              BASE_SHA: y,
              GITHUB_JOB: step === before ? 'catalog-detect' : 'catalog-index-sts',
              FAILURES: String(failures),
              GITHUB_SHA: head,
              INDEX_INPUTS: step.env.INDEX_INPUTS,
              GITHUB_RUN_ID:
                typeof currentRun === 'number' ? String(currentRun) : currentRun ? '0' : '9999',
              CI_DEPLOY_GATE: mode,
              RUNS: JSON.stringify({ workflow_runs: runs }),
              RECEIPTS: JSON.stringify(receipts),
            },
            stdio: 'pipe',
          }
        );
        return readFileSync(env.GITHUB_OUTPUT, 'utf8').trim();
      };
      for (const held of [
        [[x, 'failure']],
        [
          [y, 'failure'],
          [x, 'skipped'],
        ],
      ]) {
        const history = [...held, [base, 'success']];
        assert.equal(check(before, history), 'needs_upsert=true');
        assert.equal(check(locked, history), 'needs_upsert=true');
        assert.equal(check(locked, [[z, 'success'], ...history]), 'needs_upsert=false');
      }
      assert.equal(check(before, []), 'needs_upsert=true');
      assert.equal(check(locked, [], { mode: 'shadow' }), 'needs_upsert=false');
      assert.equal(check(locked, [[base, 'success']], { currentRun: false }), 'needs_upsert=false');
      // A longer admission wait cannot authorize a writer whose run aged out of the receipt window.
      for (const position of [31, 140, 300]) {
        const newer = Array.from({ length: position - 1 }, () => [y]);
        const history = [...newer, [z]];
        for (const step of [before, locked]) {
          assert.equal(check(step, history, { currentRun: position - 1 }), 'needs_upsert=false');
        }
      }
      assert.equal(check(locked, [[z, 'skipped', 'success']]), 'needs_upsert=false');
      assert.equal(check(before, [], { failures: 2 }), 'needs_upsert=true');
      for (const kind of ['runs', 'jobs']) {
        const marker = join(repo, '.git', 'read-' + kind);
        assert.equal(readFileSync(marker, 'utf8'), 'attempt\n'.repeat(3));
        rmSync(marker);
      }
      assert.throws(() => check(before, [], { failures: 3 }), /Command failed/);
      assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), '');
      const revert = commit('services/kilo-mcp/catalog.json', 'before');
      // The entire intermediate writer can disappear while endpoint trees match.
      for (const step of [before, locked]) {
        assert.equal(check(step, [[base, 'success']]), 'needs_upsert=true');
        assert.equal(
          check(step, [
            [revert, 'success'],
            [base, 'success'],
          ]),
          'needs_upsert=false'
        );
      }
      for (const writes of [
        [x, 'cleanup-failure'],
        [x, 'success', 'skipped'],
        [x, 'failure'],
        [x, 'cancelled'],
        [x, 'running'],
        [x, 'abandoned'],
      ]) {
        const history = [writes, [base, 'success']];
        assert.equal(check(before, history), 'needs_upsert=true');
        assert.equal(check(locked, history), 'needs_upsert=true');
        assert.equal(
          check(locked, [[revert, 'success'], ...history]),
          writes[1] === 'running' ? 'needs_upsert=true' : 'needs_upsert=false'
        );
      }
      assert.equal(
        check(locked, [
          [x, 'truncated'],
          [base, 'success'],
        ]),
        'needs_upsert=true'
      );
      assert.equal(
        check(locked, [
          [x, 'skipped'],
          [base, 'success'],
        ]),
        'needs_upsert=true'
      );
      for (const input of inputs) {
        const old = git('rev-parse', 'HEAD');
        commit(input, 'changed');
        git('switch', '--detach', '-q', old);
        assert.equal(check(locked, []), 'needs_upsert=false', input);
        assert.equal(check(locked, [[x, 'success']]), 'needs_upsert=false', input);
        git('switch', '-q', 'main');
      }
      const writer = jobs[stsIndexJobName].steps.find(step => step.run?.includes(embedCommand));
      const write = (sha, mode = 'enforce') =>
        execFileSync(
          'bash',
          [
            '-c',
            `node(){ echo written >> "$GITHUB_OUTPUT"; }
${writer.run}`,
          ],
          {
            cwd: repo,
            env: {
              ...env,
              GITHUB_SHA: sha,
              CI_DEPLOY_GATE: mode,
              INDEX_INPUTS: writer.env.INDEX_INPUTS,
            },
            stdio: 'pipe',
          }
        );
      const stable = git('rev-parse', 'HEAD');
      const unrelated = commit('unrelated', 'main moved');
      git('switch', '--detach', '-q', stable);
      assert.equal(
        check(before, [[unrelated, 'skipped'], [stable], [x, 'success']], { currentRun: 1 }),
        'needs_upsert=true'
      );
      assert.equal(
        check(locked, [[unrelated, 'skipped'], [stable], [x, 'success']], { currentRun: 1 }),
        'needs_upsert=true'
      );
      write(stable);
      assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /written/);
      for (const result of ['running', 'failure', 'success']) {
        assert.equal(
          check(locked, [[unrelated, result], [stable], [x, 'success']], { currentRun: 1 }),
          'needs_upsert=false'
        );
      }
      git('switch', '-q', 'main');
      // A shadow rerun can finish after a newer A before the cutover drain.
      // C must rebuild, not trust B even though their three inputs match.
      const b = commit(inputs[2], 'B');
      const a = commit(inputs[2], 'A');
      const c = commit(inputs[2], 'B');
      git('switch', '--detach', '-q', b);
      const between = Array.from({ length: 27 }, () => [a, 'skipped']);
      const window = [[c], ...between, [a, 'success'], [b]];
      assert.equal(check(locked, window, { currentRun: 29 }), 'needs_upsert=false');
      git('switch', '-q', 'main');
      assert.equal(check(locked, window, { currentRun: 0 }), 'needs_upsert=true');
      const mixed = [[c], ...between, [a, 'success'], [b, 'late-shadow']];
      assert.equal(check(before, mixed, { currentRun: 0 }), 'needs_upsert=true');
      assert.equal(check(locked, mixed, { currentRun: 0 }), 'needs_upsert=true');
      write(c);
      assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /written/);
      const d = commit(inputs[2], 'A');
      assert.equal(
        check(locked, [[d], [c, 'success'], ...between, [a, 'success']], { currentRun: 0 }),
        'needs_upsert=true'
      );
      // The main ref moves between the locked decision and the actual write.
      commit(inputs[2], 'B');
      git('switch', '--detach', '-q', d);
      assert.throws(() => write(d), /Command failed/);
      assert.doesNotMatch(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /written/);
      git('switch', '-q', 'main');
      for (const input of inputs) {
        const previous = readFileSync(join(repo, input), 'utf8');
        writeFileSync(join(repo, input), 'local drift');
        assert.throws(() => write(git('rev-parse', 'HEAD')), /Command failed/);
        assert.doesNotMatch(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /written/);
        writeFileSync(join(repo, input), previous);
      }
      await t.test(
        'shallow catalog continuity skips through distance 30 and rebuilds on gaps',
        () => {
          git('config', 'uploadpack.allowFilter', 'true');
          const earlier = git('rev-parse', 'HEAD^');
          const receipt = git('rev-parse', 'HEAD');
          for (let i = 0; i < 30; i++) git('commit', '--allow-empty', '-qm', 'unrelated');
          const shallow = name => {
            const dir = join(repo, '.git', name);
            git(
              'clone',
              '-q',
              '--no-checkout',
              '--filter=blob:none',
              '--depth=2',
              pathToFileURL(repo).href,
              dir
            );
            return dir;
          };
          const history = [[receipt, 'success']];
          const at30 = shallow('at30');
          assert.equal(check(before, history, { cwd: at30 }), 'needs_upsert=false');
          const objects = git(
            '-C',
            at30,
            'cat-file',
            '--batch-all-objects',
            '--batch-check=%(objectname)'
          ).split('\n');
          assert.ok(objects.includes(receipt));
          assert.ok(!objects.includes(earlier), 'receipt fetch must not download its ancestors');
          assert.equal(
            check(before, history, { cwd: shallow('failed'), failDeepen: true }),
            'needs_upsert=true'
          );
          git('commit', '--allow-empty', '-qm', 'past the window');
          assert.equal(check(before, history, { cwd: shallow('at31') }), 'needs_upsert=true');
          assert.equal(check(locked, history), 'needs_upsert=true');
        }
      );
      await t.test('a delayed final fetch expires before the catalog writer starts', () => {
        writeFileSync(env.GITHUB_OUTPUT, '');
        git('config', 'remote.origin.uploadpack', 'sleep 7; git-upload-pack');
        try {
          assert.throws(() => write(git('rev-parse', 'HEAD')), { status: 137 });
          assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), '');
        } finally {
          git('config', '--unset', 'remote.origin.uploadpack');
        }
      });
      git('remote', 'remove', 'origin');
      assert.throws(() => write(git('rev-parse', 'HEAD')), /Command failed/);
      assert.doesNotMatch(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /written/);
      write(d, 'shadow');
      assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /written/);
      assert.throws(() => check(locked, []), /Command failed/);
      assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), '');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
);

test(
  'change detection skips the catalog work for an unrelated change',
  { skip: skipShellTests },
  () => {
    assert.equal(
      detectCatalog(({ repo }) => writeFileSync(join(repo, 'docs/note.md'), 'two\n')),
      'false'
    );
  }
);

test('change detection counts a file moved out of a catalog path', { skip: skipShellTests }, () => {
  assert.equal(
    detectCatalog(({ repo }) =>
      renameSync(join(repo, 'services/kilo-mcp/moved.txt'), join(repo, 'docs/moved.txt'))
    ),
    'true'
  );
});

test(
  'change detection finds a catalog path in a change too large for one pipe buffer',
  { skip: skipShellTests },
  () => {
    assert.equal(
      detectCatalog(({ repo }) => {
        const dir = join(repo, 'apps/web/src/routers', 'd'.repeat(100));
        mkdirSync(dir, { recursive: true });
        for (let index = 0; index < 4000; index += 1) {
          writeFileSync(join(dir, `file-${index}.ts`), '');
        }
      }),
      'true'
    );
  }
);

/**
 * Runs the PR job's own detection step in a throwaway repository whose HEAD is
 * `change` applied on top of a base commit, and returns its `catalog` and
 * `tooling` outputs. The PR step diffs HEAD against HEAD^1, the exact merge
 * base of a pull-request merge commit.
 */
function detectPrCatalog(change, { prHeadRef = 'HEAD' } = {}) {
  const step = readWorkflow().jobs[prJobName].steps.find(item => item.id === 'catalog_changes');
  const repo = mkdtempSync(join(tmpdir(), 'catalog-detect-pr-'));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs/note.md'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    change({ repo, git, base });
    if (git('status', '--porcelain')) {
      git('add', '-A');
      git('commit', '-q', '-m', 'head');
    }
    const head = git('rev-parse', prHeadRef);
    const output = join(repo, 'github-output');
    writeFileSync(output, '');
    execFileSync('bash', ['-c', step.run], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...env,
        GITHUB_EVENT_NAME: 'pull_request',
        BASE_SHA: base,
        PR_HEAD_SHA: head,
        GITHUB_OUTPUT: output,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const raw = readFileSync(output, 'utf8');
    return {
      catalog: /^catalog=(.*)$/m.exec(raw)?.[1],
      tooling: /^tooling=(.*)$/m.exec(raw)?.[1],
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

for (const [name, change, expected] of [
  [
    'unrelated docs',
    ({ repo }) => writeFileSync(join(repo, 'docs/note.md'), 'two\n'),
    { catalog: 'false', tooling: 'false' },
  ],
  [
    'web UI component',
    ({ repo }) => {
      mkdirSync(join(repo, 'apps/web/src/components/admin/billing'), { recursive: true });
      writeFileSync(
        join(repo, 'apps/web/src/components/admin/billing/BillingPanel.tsx'),
        'export const Panel = () => null;\n'
      );
    },
    { catalog: 'false', tooling: 'false' },
  ],
  [
    'router source',
    ({ repo }) => {
      mkdirSync(join(repo, 'apps/web/src/routers'), { recursive: true });
      writeFileSync(join(repo, 'apps/web/src/routers/user-router.ts'), 'export {};\n');
    },
    { catalog: 'true', tooling: 'false' },
  ],
  [
    'catalog generator script',
    ({ repo }) => {
      mkdirSync(join(repo, 'apps/web/src/scripts/mcp-catalog'), { recursive: true });
      writeFileSync(join(repo, 'apps/web/src/scripts/mcp-catalog/dump.ts'), 'export {};\n');
    },
    { catalog: 'true', tooling: 'true' },
  ],
  [
    'catalog runtime test',
    ({ repo }) => {
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      writeFileSync(join(repo, 'scripts/kilo-mcp-catalog-runtime.test.mjs'), '');
    },
    { catalog: 'true', tooling: 'true' },
  ],
  [
    'catalog workflow file',
    ({ repo }) => {
      mkdirSync(join(repo, '.github/workflows'), { recursive: true });
      writeFileSync(join(repo, '.github/workflows/kilo-mcp-catalog-publish.yml'), '');
    },
    { catalog: 'true', tooling: 'true' },
  ],
  [
    'kilo-mcp-catalog workflow itself',
    ({ repo }) => {
      mkdirSync(join(repo, '.github/workflows'), { recursive: true });
      writeFileSync(join(repo, '.github/workflows/kilo-mcp-catalog.yml'), '');
    },
    { catalog: 'true', tooling: 'true' },
  ],
  [
    'kilo-mcp-catalog wiring test itself',
    ({ repo }) => {
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      writeFileSync(join(repo, 'scripts/kilo-mcp-catalog.test.mjs'), '');
    },
    { catalog: 'true', tooling: 'true' },
  ],
]) {
  // Keep every `tooling: 'true'` classification case ungated so a regression
  // that emits `tooling=false` for workflow/test/generator edits can never
  // suppress its own verification.
  const skip = expected.tooling === 'true' ? false : skipShellTests;
  test(`PR change detection classifies ${name}`, { skip }, () => {
    assert.deepEqual(detectPrCatalog(change), expected);
  });
}

test(
  'PR change detection diffs the event base for a non-merge multi-commit PR',
  { skip: skipShellTests },
  () => {
    const result = detectPrCatalog(({ repo, git }) => {
      mkdirSync(join(repo, 'apps/web/src/routers'), { recursive: true });
      writeFileSync(join(repo, 'apps/web/src/routers/user-router.ts'), 'export {};\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'router');
      writeFileSync(join(repo, 'docs/note.md'), 'two\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'unrelated');
    });
    assert.deepEqual(result, { catalog: 'true', tooling: 'false' });
  }
);

test(
  'PR change detection trusts HEAD^1 only when HEAD^2 is the PR head',
  { skip: skipShellTests },
  () => {
    const result = detectPrCatalog(
      ({ repo, git, base }) => {
        git('checkout', '-q', '-b', 'feature');
        mkdirSync(join(repo, 'apps/web/src/routers'), { recursive: true });
        writeFileSync(join(repo, 'apps/web/src/routers/user-router.ts'), 'export {};\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'router');
        git('checkout', '-q', '--detach', base);
        git('merge', '-q', '--no-ff', '-m', 'merge', 'feature');
      },
      { prHeadRef: 'feature' }
    );
    assert.deepEqual(result, { catalog: 'true', tooling: 'false' });
  }
);

test(
  'PR change detection falls back to BASE_SHA when HEAD^2 is not the PR head',
  { skip: skipShellTests },
  () => {
    const result = detectPrCatalog(
      ({ repo, git, base }) => {
        git('checkout', '-q', '-b', 'pr-head');
        mkdirSync(join(repo, 'apps/web/src/routers'), { recursive: true });
        writeFileSync(join(repo, 'apps/web/src/routers/user-router.ts'), 'export {};\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'router');
        git('checkout', '-q', '-b', 'mainline');
        writeFileSync(join(repo, 'docs/note.md'), 'mainline\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'mainline');
        git('checkout', '-q', '-b', 'side', base);
        writeFileSync(join(repo, 'docs/side.md'), 'side\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'side');
        git('checkout', '-q', 'mainline');
        git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
      },
      { prHeadRef: 'pr-head' }
    );
    assert.deepEqual(result, { catalog: 'true', tooling: 'false' });
  }
);

test(
  'change detection runs the catalog work when the changed paths cannot be listed',
  { skip: skipShellTests },
  () => {
    assert.equal(
      detectCatalog(
        ({ repo }) => writeFileSync(join(repo, 'docs/note.md'), 'two\n'),
        // Losing the base tree makes the diff fail, as an unreachable object does
        // in a partial clone.
        ({ repo, git, base }) => {
          const tree = git('rev-parse', `${base}^{tree}`);
          rmSync(join(repo, '.git/objects', tree.slice(0, 2), tree.slice(2)));
        }
      ),
      'true'
    );
  }
);
