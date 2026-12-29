import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { selectAffected, selectGroups } from '../affected-workspaces.mjs';
import { planCloudAgentParts } from './cloud-agent-plan.mjs';
import {
  WEB_SOURCE_GUARD_TESTS,
  evaluateFilters,
  webTestFromTestOnly,
} from './match-path-filters.mjs';
import { SPECIAL_SUITES } from './pack-selected-tests.mjs';
import { resolveBaseSha } from './resolve-base-sha.mjs';
import {
  buildSelectedObligations,
  rowsByFamily,
  validateSelectedObligations,
} from './selected-obligations.mjs';

const script = fileURLToPath(new URL('./selected-obligations.mjs', import.meta.url));

const emptyAffected = overrides => ({
  base: '',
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

// Synthetic workspace inventory for selectAffected, in the style of
// scripts/affected-workspaces.test.mjs. `shared` is read by every dependent.
const ws = (name, dir, deps = {}) => ({
  name,
  dir,
  manifest: { dependencies: deps, scripts: { test: 'vitest run' } },
});
const ITEMS = [
  ws('@kilocode/shared', 'packages/shared'),
  ws('dependent-a', 'services/dependent-a', { '@kilocode/shared': 'workspace:*' }),
  ws('dependent-b', 'apps/dependent-b', { '@kilocode/shared': 'workspace:*' }),
  ws('leaf', 'services/leaf'),
  ws('@kilocode/web-shared', 'packages/web-shared'),
  ws('@kilocode/db', 'packages/db'),
  ws('web', 'apps/web', {
    '@kilocode/shared': 'workspace:*',
    '@kilocode/web-shared': 'workspace:*',
    '@kilocode/db': 'workspace:*',
  }),
  ws('kilo-app', 'apps/mobile'),
  ws('kilo-extension', 'apps/extension'),
  ws('cloud-agent-next', 'services/cloud-agent-next'),
  ws('cloudflare-sts', 'services/sts'),
  ws('cloudflare-uts', 'services/uts'),
  ws('container-usage-meter', 'services/container-usage-meter'),
  ws('cloudflare-session-ingest', 'services/session-ingest'),
];
const NAME_BY_DIR = new Map(ITEMS.map(item => [item.dir, item.name]));

// The workspace rows scripts/changed-workspaces.sh would print for this
// affected document: `dirs` plus the test-only includes ci.yml passes, minus
// the excludes ci.yml passes.
function workspaceRowsFor(affected, { full = false, harness = false } = {}) {
  const dirs = new Set([
    ...(full ? ITEMS.map(item => item.dir) : affected.dirs),
    ...affected.test_only_dirs,
  ]);
  const excludes = new Set(['services/cloud-agent-next', 'apps/web', 'apps/mobile']);
  if (full) excludes.add('apps/extension');
  if (harness) excludes.add('packages/harness-sdk');
  return [...dirs]
    .filter(dir => !excludes.has(dir) && NAME_BY_DIR.has(dir))
    .sort()
    .map(dir => ({ name: NAME_BY_DIR.get(dir), dir }));
}

function affectedFor(changedFiles) {
  return emptyAffected({
    ...selectAffected({ items: ITEMS, changedFiles, dependencyDirs: [], references: [] }),
  });
}

// Oracle: the sets today's workflow would run, computed from the exported
// planners plus test-side copies of the ci.yml predicates that have no
// exported planner (the STS/UTS narrowing, the web/dedicated job `if`s and
// the mobile/extension job `if`s).
function oracle(input) {
  const affected = input.affected;
  const filters = evaluateFilters({
    changedFiles: input.changedFiles,
    baseValid: input.baseValid && !input.full,
    mainReused: input.mainReused === true && !input.full,
    full: input.full === true,
    eventName: input.eventName,
  });
  const groups = selectGroups(affected);
  const typecheck = [...groups.typecheck_groups];
  const lint = [...groups.lint_groups];
  if (input.eventName === 'merge_group' && affected.dirs.includes('apps/extension')) {
    if (!typecheck.includes('trpc')) typecheck.push('trpc');
    if (!lint.includes('trpc')) lint.push('trpc');
  }

  const workspace = new Set();
  if (!(input.mainReused && !input.full)) {
    const dirs = new Set(affected.dirs);
    const testOnly = new Set(affected.test_only_dirs);
    for (const row of workspaceRowsFor(affected, {
      full: input.full === true,
      harness: filters.harness_sdk === 'true',
    })) {
      const suites = SPECIAL_SUITES[row.name] ?? [null];
      for (const suite of suites) {
        if (
          row.name === 'cloudflare-sts' &&
          !dirs.has('services/sts') &&
          testOnly.has('services/sts') &&
          affected.test_only_files.some(f => f.startsWith('services/sts/test/repo/'))
        ) {
          if (!suite?.startsWith('node-')) continue;
        }
        if (
          row.name === 'cloudflare-uts' &&
          !dirs.has('services/uts') &&
          testOnly.has('services/uts') &&
          affected.test_only_files.some(f => f.startsWith('services/uts/test/repo/'))
        ) {
          if (suite !== 'repo-script') continue;
        }
        workspace.add(`workspace-tests/${row.name}${suite ? `#${suite}` : ''}`);
      }
    }
  }

  const webSelected =
    !(input.mainReused && !input.full) &&
    (filters.kilocode_backend === 'true' ||
      affected.packages.includes('web') ||
      webTestFromTestOnly(affected) === 'true');
  const web = new Set();
  if (webSelected) {
    if (filters.web_test_mode === 'related' || filters.web_test_mode === 'related-sharded') {
      for (const file of JSON.parse(filters.web_test_files)) web.add(`web-test/file:${file}`);
    } else {
      for (const shard of JSON.parse(filters.web_test_shards)) web.add(`web-test/shard-${shard}`);
    }
  }

  const agent = planCloudAgentParts({
    eventName: input.eventName,
    baseValid: input.baseValid && !input.full ? true : input.baseValid !== false,
    own: filters.cloud_agent_own === 'true',
    changed: filters.cloud_agent_next === 'true',
    targetedParts: JSON.parse(filters.cloud_agent_next_targeted_parts),
    targetedFiles: JSON.parse(filters.cloud_agent_next_targeted_files),
    affected,
    full: input.full === true,
  });

  const scripts = new Set();
  if (!(input.mainReused && !input.full) && (filters.test_scripts === 'true' || affected.full)) {
    scripts.add('test-scripts/1/2');
    scripts.add('test-scripts/2/2');
  }
  const db = new Set();
  if (!(input.mainReused && !input.full)) {
    if (filters.test_scripts_db === 'true') {
      for (const suite of [
        'container-usage',
        'session-ingest-do',
        'session-ingest-pg',
        'worker-utils',
      ])
        db.add(`test-scripts-db/${suite}`);
    } else if (!affected.full) {
      if (affected.packages.includes('container-usage-meter'))
        db.add('test-scripts-db/container-usage');
      if (affected.packages.includes('cloudflare-session-ingest')) {
        db.add('test-scripts-db/session-ingest-do');
        db.add('test-scripts-db/session-ingest-pg');
      }
      if (
        affected.packages.includes('container-usage-meter') ||
        affected.packages.includes('cloudflare-session-ingest')
      ) {
        db.add('test-scripts-db/worker-utils');
      }
    }
  }
  const uts = new Set(
    input.mainReused && !input.full
      ? []
      : JSON.parse(filters.uts_postgres_suites).map(suite => `uts-postgres/${suite}`)
  );

  const dedicated = new Set();
  if (!(input.mainReused && !input.full)) {
    dedicated.add('dedicated/format-check');
    dedicated.add('dedicated/repo-guards');
  }
  const on = name => filters[name] === 'true';
  if (on('browser_acl') && !(input.mainReused && !input.full))
    dedicated.add('dedicated/browser-acl');
  if (on('vercel_firewall_rules') && !(input.mainReused && !input.full))
    dedicated.add('dedicated/vercel-firewall-rules');
  if (on('wiring'))
    for (const leg of [1, 2, 3, 4]) dedicated.add(`dedicated/ci-wiring:ci-wiring (${leg}/4)`);
  if (on('harness_sdk')) dedicated.add('dedicated/harness-sdk');
  if (on('mobile_diagram_host')) dedicated.add('dedicated/mobile-diagram-host');
  if (on('session_sync') || on('auto_routing_postgres'))
    dedicated.add('dedicated/session-sync-postgres');
  if (on('mobile_ssh_rust')) {
    dedicated.add('dedicated/mobile-ssh-rust');
    dedicated.add('dedicated/mobile-ssh-rust-integration');
  }
  if (on('sts_db_lease')) dedicated.add('dedicated/sts-db-lease-postgres');
  if (
    on('cloud_agent_next') ||
    affected.packages.includes('cloud-agent-next') ||
    affected.packages.includes('cloudflare-webhook-agent-ingest') ||
    affected.test_only_packages.includes('cloudflare-webhook-agent-ingest')
  ) {
    dedicated.add('dedicated/webhook-execution-callbacks');
  }
  if (on('ai_gateway_secure_proxy')) dedicated.add('dedicated/build-ai-gateway-secure-proxy');
  if (input.eventName !== 'pull_request' && webSelected) dedicated.add('dedicated/build');
  if (webSelected) dedicated.add('dedicated/dependency-cycle-check');
  if (affected.full || affected.packages.includes('ai-gateway'))
    dedicated.add('dedicated/build-ai-gateway');
  if (affected.full || affected.packages.includes('@kilocode/db'))
    dedicated.add('dedicated/drizzle-check');

  const mobile = new Set();
  if (input.mobile) {
    const m = input.mobile;
    if (m.mobile === true) {
      mobile.add('mobile/prepare-harness-sdk');
      mobile.add('mobile/prepare-trpc');
      const types = m.typesChanged !== false;
      if (!m.lintOnly && (!m.trpcOnly || types)) mobile.add('mobile/mobile-typecheck');
      if (!m.trpcOnly || types) mobile.add('mobile/mobile-lint');
      if (!m.trpcOnly) mobile.add('mobile/i18n-leftover');
      mobile.add('mobile/check-unused');
      if (!m.lintOnly && !m.trpcOnly)
        for (let s = 1; s <= 6; s++) mobile.add(`mobile/mobile-test-${s}/6`);
    }
    if (m.forceFull || (m.catalogs && (m.mobile !== true || m.trpcOnly)))
      mobile.add('mobile/i18n-catalogs');
  }
  const extension = new Set();
  if (input.extension && input.eventName !== 'merge_group') {
    if (input.extension.extension === true || input.extension.forceFull) {
      extension.add('extension/build-firefox');
      extension.add('extension/verify');
      if (input.extension.extensionE2e === true || input.extension.forceFull) {
        for (let s = 1; s <= 4; s++) extension.add(`extension/e2e-chrome-${s}/4`);
      }
    }
  }

  return {
    'workspace-tests': workspace,
    'web-test': web,
    'cloud-agent-next': new Set(agent.parts.map(part => `cloud-agent-next/${part}`)),
    typecheck: new Set(typecheck.map(group => `typecheck/${group}`)),
    lint: new Set(lint.map(group => `lint/${group}`)),
    'test-scripts': scripts,
    'test-scripts-db': db,
    'uts-postgres': uts,
    dedicated,
    mobile,
    extension,
  };
}

function parity(t, input) {
  const affected = input.affected;
  const doc = buildSelectedObligations({
    ...input,
    workspaceRows: workspaceRowsFor(affected, {
      full: input.full === true,
      harness:
        evaluateFilters({
          changedFiles: input.changedFiles,
          baseValid: input.baseValid !== false,
          full: input.full === true,
          eventName: input.eventName,
        }).harness_sdk === 'true',
    }),
  });
  const expected = oracle({ ...input, affected });
  for (const family of Object.keys(expected)) {
    assert.deepEqual(
      new Set(rowsByFamily(doc, family)),
      expected[family],
      `${family} parity for ${JSON.stringify(input.changedFiles)}`
    );
  }
  assert.deepEqual(validateSelectedObligations(doc), { ok: true, problems: [] });
  return doc;
}

test('parity: docs-only change selects no tests', t => {
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: ['docs/plans/example.md'],
    affected: emptyAffected(),
  });
  assert.equal(doc.summary.total, 2); // format-check + repo-guards always run
});

test('parity: one leaf workspace', t => {
  parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: ['services/leaf/src/index.ts'],
    affected: affectedFor(['services/leaf/src/index.ts']),
  });
});

test('parity: a shared package with many dependents', t => {
  const changed = ['packages/shared/src/index.ts'];
  parity(t, {
    eventName: 'merge_group',
    baseValid: true,
    changedFiles: changed,
    affected: affectedFor(changed),
  });
});

test('parity: a web-only change runs related mode with source guards', t => {
  const changed = ['apps/web/src/lib/example.ts'];
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: changed,
    affected: affectedFor(changed),
  });
  const ids = rowsByFamily(doc, 'web-test');
  assert.ok(ids.includes('web-test/file:apps/web/src/lib/example.ts'));
  for (const guard of WEB_SOURCE_GUARD_TESTS) {
    assert.ok(ids.includes(`web-test/file:${guard}`), guard);
  }
});

test('parity: a web shared change fans out to the full 36 shards', t => {
  const changed = ['packages/web-shared/src/lib/config.server.ts'];
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: changed,
    affected: affectedFor(changed),
  });
  // web-shared is a shared input: evaluateFilters decides full mode.
  const filters = evaluateFilters({
    changedFiles: changed,
    baseValid: true,
    eventName: 'pull_request',
  });
  if (filters.web_test_mode === 'full') {
    assert.equal(rowsByFamily(doc, 'web-test').length, 36);
  }
});

test('parity: more than 30 web sources fan out to full mode', t => {
  const changed = Array.from({ length: 31 }, (_, i) => `apps/web/src/lib/file-${i}.ts`);
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: changed,
    affected: affectedFor(changed),
  });
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
});

test('parity: a Cloud Agent targeted test path', t => {
  const changed = ['services/cloud-agent-next/src/example.test.ts'];
  const doc = parity(t, {
    eventName: 'merge_group',
    baseValid: true,
    changedFiles: changed,
    affected: affectedFor(changed),
  });
  const parts = rowsByFamily(doc, 'cloud-agent-next');
  assert.ok(parts.length > 0 && parts.length < 69, JSON.stringify(parts));
});

test('parity: a dependency-only change needs the broad Agent obligation', t => {
  const changed = ['services/git-token-service/src/index.ts'];
  const affected = emptyAffected({
    deploy_dirs: ['services/cloud-agent-next'],
    packages: ['cloud-agent-next'],
    dirs: ['services/cloud-agent-next'],
  });
  const doc = parity(t, {
    eventName: 'merge_group',
    baseValid: true,
    changedFiles: changed,
    affected,
  });
  assert.equal(rowsByFamily(doc, 'cloud-agent-next').length, 69);
});

test('parity: a changed runnable test file keeps its workspace row', t => {
  const changed = ['services/leaf/src/index.test.ts'];
  const affected = affectedFor(changed);
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: changed,
    affected,
  });
  assert.ok(rowsByFamily(doc, 'workspace-tests').includes('workspace-tests/leaf'));
  assert.deepEqual(doc.changedTestFiles, changed);
  // A changed test that only readers reach stays a test-only reader row.
  const readerChanged = ['services/leaf/src/data.json'];
  const readerAffected = emptyAffected({
    test_only_dirs: ['services/leaf'],
    test_only_packages: ['leaf'],
    test_only_files: ['services/leaf/src/reader.test.ts'],
  });
  const readerDoc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: readerChanged,
    affected: readerAffected,
  });
  assert.ok(rowsByFamily(readerDoc, 'workspace-tests').includes('workspace-tests/leaf'));
});

test('parity: deleted reader keeps the surviving reader obligation', t => {
  const affected = emptyAffected({
    test_only_dirs: ['services/leaf'],
    test_only_packages: ['leaf'],
    test_only_files: ['services/leaf/src/reader.test.ts'],
  });
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: ['packages/shared/src/deleted.ts'],
    affected,
  });
  assert.ok(rowsByFamily(doc, 'workspace-tests').includes('workspace-tests/leaf'));
});

test('parity: a neutral file beside a web guard keeps the guard', t => {
  const changed = ['apps/web/src/lib/example.ts', 'README.md'];
  const guardFile = 'apps/web/src/lib/email-literal-guardrail.test.ts';
  assert.ok(WEB_SOURCE_GUARD_TESTS.includes(guardFile));
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: changed,
    affected: affectedFor(changed),
  });
  assert.ok(rowsByFamily(doc, 'web-test').includes(`web-test/file:${guardFile}`));
});

test('parity: unknown or missing base widens to the broad answer', t => {
  const doc = parity(t, {
    eventName: 'pull_request',
    baseValid: false,
    changedFiles: ['services/leaf/src/index.ts'],
    affected: emptyAffected({ full: true, full_checks: ['lint', 'typecheck'] }),
    full: false,
    mobile: { mobile: true, lintOnly: false, trpcOnly: false, catalogs: false },
    extension: { extension: true, extensionE2e: true },
  });
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
  assert.equal(rowsByFamily(doc, 'cloud-agent-next').length, 69);
});

test('parity: explicit full mode', t => {
  parity(t, {
    eventName: 'push',
    baseValid: true,
    full: true,
    changedFiles: [],
    affected: emptyAffected({
      full: true,
      full_checks: ['lint', 'typecheck'],
      dirs: ITEMS.map(i => i.dir),
      packages: ITEMS.map(i => i.name),
    }),
    mobile: { mobile: true, lintOnly: false, trpcOnly: false, catalogs: true, forceFull: true },
    extension: { extension: true, extensionE2e: true, forceFull: true },
  });
});

test('parity: mobile and extension selections supplied by their changes jobs', t => {
  parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: ['apps/mobile/src/example.ts'],
    affected: affectedFor(['apps/mobile/src/example.ts']),
    mobile: { mobile: true, lintOnly: false, trpcOnly: false, catalogs: false },
    extension: { extension: true, extensionE2e: true },
  });
  parity(t, {
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: ['apps/extension/src/popup.ts'],
    affected: affectedFor(['apps/extension/src/popup.ts']),
    mobile: { mobile: false, lintOnly: false, trpcOnly: false, catalogs: true },
    extension: { extension: true, extensionE2e: false },
  });
  // Lint-only mobile: no shards, no typecheck.
  const doc = buildSelectedObligations({
    eventName: 'pull_request',
    baseValid: true,
    changedFiles: ['tools/oxlint/plugin.mjs'],
    affected: emptyAffected(),
    workspaceRows: [],
    mobile: { mobile: true, lintOnly: true, trpcOnly: false, catalogs: false },
  });
  assert.deepEqual(rowsByFamily(doc, 'mobile').sort(), [
    'mobile/check-unused',
    'mobile/i18n-leftover',
    'mobile/mobile-lint',
    'mobile/prepare-harness-sdk',
    'mobile/prepare-trpc',
  ]);
});

test('cumulative group: earlier entry obligations survive through real git', t => {
  const dir = mkdtempSync(join(tmpdir(), 'selected-obligations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  const write = (file, body) => {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), body);
  };
  write('seed.txt', 'base\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  write('services/leaf/src/index.ts', 'entry one\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'entry one']);
  const firstHead = git(['rev-parse', 'HEAD']);
  write('docs/second.md', 'entry two\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'entry two']);
  const diff = (from, to) =>
    git(['diff', '--no-renames', '--name-only', '-z', from, to]).split('\0').filter(Boolean);

  const affected1 = affectedFor(diff(base, firstHead));
  const doc1 = buildSelectedObligations({
    eventName: 'merge_group',
    baseSha: base,
    baseValid: true,
    changedFiles: diff(base, firstHead),
    affected: affected1,
    workspaceRows: workspaceRowsFor(affected1),
  });
  assert.ok(rowsByFamily(doc1, 'workspace-tests').includes('workspace-tests/leaf'));

  // The cumulative diff from the merge base already reaches entry one's
  // files, so the leaf row is selected by the current entry too.
  const cumulativeFiles = diff(base, 'HEAD');
  assert.ok(cumulativeFiles.includes('services/leaf/src/index.ts'));
  const cumulative = buildSelectedObligations({
    eventName: 'merge_group',
    baseSha: base,
    baseValid: true,
    changedFiles: cumulativeFiles,
    affected: affectedFor(cumulativeFiles),
    workspaceRows: workspaceRowsFor(affectedFor(cumulativeFiles)),
    priorObligations: doc1,
    // The previous speculative queue base must never widen or narrow the diff.
    previousSpeculativeBaseSha: firstHead,
  });
  assert.ok(rowsByFamily(cumulative, 'workspace-tests').includes('workspace-tests/leaf'));
  assert.ok(!('previousSpeculativeBaseSha' in cumulative.event));

  // When combined narrowing would drop an earlier entry's row (here entry
  // two's document alone selects no leaf row), the union keeps it alive.
  const narrowed = buildSelectedObligations({
    eventName: 'merge_group',
    baseSha: base,
    baseValid: true,
    changedFiles: diff(firstHead, 'HEAD'),
    affected: emptyAffected(),
    workspaceRows: [],
    priorObligations: doc1,
  });
  const survived = narrowed.obligations.find(row => row.id === 'workspace-tests/leaf');
  assert.equal(survived.reason, 'earlier-queue-entry');
});

test('the previous speculative base never replaces the cumulative base', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const C = 'c'.repeat(40);
  const D = 'd'.repeat(40);
  const git = args => {
    const key = args.join(' ');
    const map = {
      [`rev-parse --verify ${D}^{commit}`]: D,
      // Fetched target tip and the cumulative merge base.
      'rev-parse --verify refs/remotes/origin/merge-group-target^{commit}': B,
      'rev-parse --verify HEAD^{commit}': D,
      [`merge-base ${B} ${D}`]: A,
      [`rev-parse --verify ${A}^{commit}`]: A,
      [`rev-parse --verify ${B}^{commit}`]: B,
      [`rev-parse --verify ${C}^{commit}`]: C,
      [`merge-base ${A} ${C}`]: A,
    };
    if (key.startsWith('fetch')) return '';
    return map[key] ?? '';
  };
  const resolved = resolveBaseSha(
    {
      eventName: 'merge_group',
      mergeGroupBaseSha: C, // previous speculative queue head
      mergeGroupBaseRef: 'refs/heads/main',
      mergeGroupFetchFilter: '',
    },
    git
  );
  assert.equal(resolved, A);
});

test('CLI prints the document and --check validates it', () => {
  const input = {
    eventName: 'pull_request',
    baseSha: 'a'.repeat(40),
    baseValid: true,
    changedFiles: ['services/leaf/src/index.ts'],
    affected: affectedFor(['services/leaf/src/index.ts']),
    workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
  };
  const printed = spawnSync(process.execPath, [script], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(printed.status, 0, printed.stderr);
  const doc = JSON.parse(printed.stdout);
  assert.deepEqual(validateSelectedObligations(doc), { ok: true, problems: [] });

  const checked = spawnSync(process.execPath, [script, '--check'], {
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
  const rejected = spawnSync(process.execPath, [script, '--check'], {
    input: JSON.stringify(tampered),
    encoding: 'utf8',
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /unknown reason/);

  const garbage = spawnSync(process.execPath, [script], { input: 'not json', encoding: 'utf8' });
  assert.equal(garbage.status, 1);
});

test('unknown input fails closed instead of narrowing', () => {
  assert.throws(() => buildSelectedObligations([]), /must be an object/);
  const doc = buildSelectedObligations({
    eventName: 'made-up-event',
    baseValid: true,
    changedFiles: ['services/leaf/src/index.ts'],
    affected: emptyAffected(),
    workspaceRows: [{ name: 'leaf', dir: 'services/leaf' }],
  });
  assert.equal(doc.event.full, true);
  assert.equal(rowsByFamily(doc, 'web-test').length, 36);
  assert.equal(rowsByFamily(doc, 'cloud-agent-next').length, 69);
});

test('the document carries no speculative base and counts match rows', () => {
  const doc = buildSelectedObligations({
    eventName: 'merge_group',
    baseSha: 'b'.repeat(40),
    baseValid: true,
    changedFiles: ['docs/x.md'],
    affected: emptyAffected(),
    workspaceRows: [],
    previousSpeculativeBaseSha: 'c'.repeat(40),
    eventBaseSha: 'c'.repeat(40),
  });
  assert.equal(doc.event.baseSha, 'b'.repeat(40));
  assert.equal(doc.summary.total, doc.obligations.length);
  assert.equal(
    Object.values(doc.summary.counts).reduce((sum, n) => sum + n, 0),
    doc.obligations.length
  );
});
