import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { load } from 'js-yaml';

import { selectGroups } from '../affected-workspaces.mjs';
import { CLOUD_AGENT_FULL_PARTS, CLOUD_AGENT_FULL_ROWS } from './cloud-agent-plan.mjs';
import { evaluateFilters, loadFilters } from './match-path-filters.mjs';
import {
  DB_SUITES,
  DEDICATED_RULES,
  EXTENSION_IDENTITIES,
  EXTENSION_JOB_EXCLUSIONS,
  JOB_EXCLUSIONS,
  MOBILE_IDENTITIES,
  MOBILE_JOB_EXCLUSIONS,
  MOBILE_SHARDS,
  SPECIAL_SUITES,
  duplicateOwnershipProblems,
  expandWorkspaceRows,
  formatInventoryRecord,
  fullInventory,
  inventoryFromSelection,
  missingObligations,
  mobileExtensionCoverageProblems,
  resolveDeployGateMode,
  runFullInventory,
  workflowCoverageProblems,
} from './full-inventory.mjs';

const repoFile = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const fakeRows = [
  { name: 'cloudflare-sts', dir: 'services/sts' },
  { name: 'cloudflare-uts', dir: 'services/uts' },
  { name: 'example-pkg', dir: 'packages/example' },
];

test('deploy gate mode defaults to off and accepts shadow', () => {
  assert.equal(resolveDeployGateMode(undefined), 'off');
  assert.equal(resolveDeployGateMode(''), 'off');
  assert.equal(resolveDeployGateMode('off'), 'off');
  assert.equal(resolveDeployGateMode('shadow'), 'shadow');
});

test('deploy gate mode rejects an invalid value', () => {
  assert.throws(() => resolveDeployGateMode('enabled'), /CI_DEPLOY_GATE="enabled" is invalid/);
});

test('deploy gate mode accepts enforce and hold', () => {
  assert.equal(resolveDeployGateMode('enforce'), 'enforce');
  assert.equal(resolveDeployGateMode('hold'), 'hold');
});

test('only the enforcing gate can request the full mode', () => {
  const run = env => runFullInventory({ env, stdout: { write() {} }, workspaceRows: fakeRows });
  for (const mode of ['off', 'shadow', 'hold']) {
    assert.throws(
      () => run({ CI_DEPLOY_GATE: mode, FORCE_FULL: 'true' }),
      /requires CI_DEPLOY_GATE=enforce/
    );
  }
  assert.throws(
    () => run({ CI_DEPLOY_GATE: 'enforce', FORCE_FULL: 'true' }),
    /differs from the full inventory/,
    'a selection that was never published is drift'
  );
  assert.ok(run({ CI_DEPLOY_GATE: 'enforce', FORCE_FULL: 'false' }), 'other runs only record');
});

test('deploy gate parser treats OFF as off and rejects SHADOW', () => {
  assert.equal(resolveDeployGateMode('OFF'), 'off');
  assert.throws(() => resolveDeployGateMode('SHADOW'), /is invalid/);
});

test('deploy gate parser rejects an untrimmed value the workflow would not match', () => {
  assert.throws(() => resolveDeployGateMode(' enforce '), /is invalid/);
  assert.throws(() => resolveDeployGateMode('shadow '), /is invalid/);
});

test('the summary names the firewall check only when it is not configured', () => {
  const root = mkdtempSync(join(tmpdir(), 'full-inventory-summary-'));
  try {
    for (const [configured, expected] of [
      [
        'false',
        /^Firewall check not configured: vercel-firewall-rules must be skipped in this run\.\n$/,
      ],
      ['true', /^$/],
      [undefined, /^$/],
    ]) {
      const summary = join(root, `summary-${configured}`);
      writeFileSync(summary, '');
      runFullInventory({
        env: {
          CI_DEPLOY_GATE: 'enforce',
          FIREWALL_CONFIGURED: configured,
          GITHUB_STEP_SUMMARY: summary,
        },
        stdout: { write() {} },
        workspaceRows: fakeRows,
      });
      assert.match(readFileSync(summary, 'utf8'), expected, String(configured));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('off produces no record', () => {
  const writes = [];
  const result = runFullInventory({
    env: { CI_DEPLOY_GATE: 'off' },
    stdout: { write: text => writes.push(text) },
    workspaceRows: fakeRows,
  });
  assert.equal(result, null);
  assert.deepEqual(writes, []);
});

test('full inventory covers every family with the real base preserved', () => {
  const base = 'a'.repeat(40);
  const inventory = fullInventory({ base, baseValid: true, workspaceRows: fakeRows });
  assert.equal(inventory.base, base);
  assert.equal(inventory.baseValid, true);
  assert.equal(inventory.families.web.length, 72);
  assert.deepEqual(inventory.families['cloud-agent'], [...CLOUD_AGENT_FULL_PARTS]);
  assert.equal(inventory.cloudAgentLogical, 69);
  assert.equal(inventory.cloudAgentPhysical, CLOUD_AGENT_FULL_ROWS.length);
  assert.deepEqual(inventory.families.db, DB_SUITES);
  assert.deepEqual(inventory.families.scripts, [
    'test-scripts-1/4',
    'test-scripts-2/4',
    'test-scripts-3/4',
    'test-scripts-4/4',
  ]);
  assert.deepEqual(inventory.families.filters.sort(), Object.keys(loadFilters()).sort());
  const groups = selectGroups({ full_checks: ['lint', 'typecheck'], dirs: [], packages: [] });
  assert.deepEqual(inventory.families.typecheck, groups.typecheck_groups);
  assert.deepEqual(inventory.families.lint, groups.lint_groups);
  assert.equal(inventory.families.uts.length, 6);
  assert.ok(inventory.families.workspaces.includes('cloudflare-sts#mint'));
  for (const suite of [
    'repo-script-unit-1',
    'repo-script-unit-2',
    'repo-script-unit-3',
    'repo-script-repo',
    'repo-script-script',
  ]) {
    assert.ok(inventory.families.workspaces.includes(`cloudflare-uts#${suite}`), suite);
  }
  assert.ok(inventory.families.dedicated.includes('webhook-execution-callbacks'));
  for (const leg of [
    'ci-wiring (1/12)',
    'ci-wiring (2/12)',
    'ci-wiring (3/12)',
    'ci-wiring (4/12)',
    'ci-wiring (5/12)',
    'ci-wiring (6/12)',
    'ci-wiring (7/12)',
    'ci-wiring (8/12)',
    'ci-wiring (9/12)',
    'ci-wiring (10/12)',
    'ci-wiring (11/12)',
    'ci-wiring (12/12)',
  ]) {
    assert.ok(inventory.families.dedicated.includes(leg), leg);
  }
  assert.ok(!inventory.families.dedicated.includes('ci-wiring'));
  for (const leg of ['harness-sdk-checks', 'harness-sdk-test', 'harness-sdk-build']) {
    assert.ok(inventory.families.dedicated.includes(leg), leg);
  }
  assert.ok(!inventory.families.dedicated.includes('harness-sdk'));
  assert.deepEqual(inventory.families.mobile, MOBILE_IDENTITIES);
  assert.deepEqual(inventory.families.extension, EXTENSION_IDENTITIES);
  assert.deepEqual(duplicateOwnershipProblems(inventory), []);
  assert.deepEqual(
    missingObligations(inventory, { workspaceIdentities: expandWorkspaceRows(fakeRows) }),
    []
  );
});

test('full verdict rejects a mobile run that omits the last shard', () => {
  const last = `mobile-test-${MOBILE_SHARDS.length}/${MOBILE_SHARDS.length}`;
  const inventory = fullInventory({ workspaceRows: fakeRows });
  inventory.families.mobile = inventory.families.mobile.filter(id => id !== last);
  assert.ok(inventory.families.mobile.includes(`mobile-test-1/${MOBILE_SHARDS.length}`));
  assert.ok(missingObligations(inventory).includes(`mobile:${last}`));
});

test('extension units have one owner in the full inventory', () => {
  const rows = [...fakeRows, { name: 'kilo-extension', dir: 'apps/extension' }];
  const inventory = fullInventory({ workspaceRows: rows });
  assert.ok(inventory.families.extension.includes('verify'));
  assert.ok(!inventory.families.workspaces.some(id => id.startsWith('kilo-extension#')));
  assert.deepEqual(duplicateOwnershipProblems(inventory), []);
  assert.deepEqual(
    missingObligations(inventory, { workspaceIdentities: expandWorkspaceRows(rows) }),
    [],
    'a complete inventory reports nothing missing for the real workspace rows'
  );
  inventory.families.workspaces.push('kilo-extension#shard-1');
  assert.equal(duplicateOwnershipProblems(inventory).length, 1);
});

test('reused-main empty selection reports missing db, workspace, web and agent obligations', () => {
  const emptyAffected = {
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
  };
  const inventory = inventoryFromSelection({
    base: '',
    mainReused: true,
    affected: emptyAffected,
    groups: selectGroups(emptyAffected),
    filters: evaluateFilters({ changedFiles: [], baseValid: true, mainReused: true }),
    workspaceRows: [],
    cloudAgentParts: [],
    dbSuites: [],
    scriptShards: [],
  });
  const missing = missingObligations(inventory, {
    workspaceIdentities: expandWorkspaceRows(fakeRows),
  });
  for (const family of ['db:', 'workspaces:', 'web:', 'cloud-agent:', 'mobile:', 'extension:']) {
    assert.ok(
      missing.some(entry => entry.startsWith(family)),
      `${family} missing from ${missing.join(',')}`
    );
  }
  assert.equal(inventory.planSuppressedByReuse, true);
});

test('shadow record is one bounded line', () => {
  const writes = [];
  runFullInventory({
    env: { CI_DEPLOY_GATE: 'shadow', BASE_SHA: 'b'.repeat(40) },
    stdout: { write: text => writes.push(text) },
    workspaceRows: fakeRows,
  });
  assert.equal(writes.length, 1);
  assert.ok(!writes[0].trimEnd().includes('\n'));
  assert.ok(writes[0].length < 64 * 1024, `${writes[0].length} bytes`);
  const record = JSON.parse(writes[0].slice('full-inventory '.length));
  assert.equal(record.mode, 'shadow');
  assert.equal(record.base, 'b'.repeat(40));
  assert.equal(record.ownershipProblems, undefined);
});

test('a duplicate ownership regression writes the shadow record before failing', () => {
  const inventory = fullInventory({ workspaceRows: fakeRows });
  inventory.families.workspaces.push('kilo-extension#shard-1');
  inventory.counts.workspaces += 1;
  inventory.total += 1;
  const writes = [];
  assert.throws(
    () =>
      runFullInventory({
        env: { CI_DEPLOY_GATE: 'shadow' },
        stdout: { write: text => writes.push(text) },
        inventory,
      }),
    /duplicate ownership/
  );
  assert.equal(writes.length, 1, 'the record is written before the throw');
  assert.ok(writes[0].length < 64 * 1024, `${writes[0].length} bytes`);
  const record = JSON.parse(writes[0].slice('full-inventory '.length));
  assert.equal(record.ownershipProblems.length, 1);
  assert.match(record.ownershipProblems[0], /extension unit tests/);
});

test('special suites match the workspace expansion in ci.yml', () => {
  const ci = repoFile('.github/workflows/ci.yml');
  for (const [name, suites] of Object.entries(SPECIAL_SUITES)) {
    const start = ci.indexOf(`$n == "${name}"`);
    assert.notEqual(start, -1, name);
    const block = ci.slice(start, ci.indexOf('elif', start + 1));
    const found = [...block.matchAll(/suite:"([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(found, suites, name);
  }
});

test('db suites match the test_scripts_db literal in ci.yml', () => {
  const ci = repoFile('.github/workflows/ci.yml');
  assert.ok(ci.includes(`test_scripts_db_suites='${JSON.stringify(DB_SUITES)}'`));
});

test('the ci-wiring rule names the matrix legs and the step that runs the suites', () => {
  const job = load(repoFile('.github/workflows/ci.yml')).jobs['ci-wiring'];
  const rule = DEDICATED_RULES.find(({ check }) => check === 'ci-wiring');
  assert.deepEqual(
    rule.legs,
    job.strategy.matrix.shard.map(shard => job.name.replace('${{ matrix.shard }}', shard))
  );
  assert.deepEqual(rule.steps, ['Test workflow wiring']);
  for (const name of rule.steps)
    assert.ok(
      job.steps.some(step => step.name === name),
      name
    );
});

test('validator requires every ci-wiring leg', () => {
  const inventory = fullInventory({ workspaceRows: fakeRows });
  inventory.families.dedicated = inventory.families.dedicated.filter(
    check => check !== 'ci-wiring (12/12)'
  );
  assert.ok(missingObligations(inventory).includes('dedicated:ci-wiring (12/12)'));
});

test('validator requires the mobile ssh rust integration check', () => {
  const inventory = fullInventory({ workspaceRows: fakeRows });
  inventory.families.dedicated = inventory.families.dedicated.filter(
    check => check !== 'mobile-ssh-rust-integration'
  );
  assert.ok(missingObligations(inventory).includes('dedicated:mobile-ssh-rust-integration'));
});

test('record reports an unresolved base as invalid', () => {
  const inventory = runFullInventory({
    env: { CI_DEPLOY_GATE: 'shadow', BASE_SHA: '' },
    stdout: { write: () => {} },
    workspaceRows: fakeRows,
  });
  assert.equal(inventory.baseValid, false);
});

test('a BASE_VALID claim cannot rescue an unresolved base', () => {
  const inventory = runFullInventory({
    env: { CI_DEPLOY_GATE: 'shadow', BASE_SHA: '', BASE_VALID: 'true' },
    stdout: { write: () => {} },
    workspaceRows: fakeRows,
  });
  assert.equal(inventory.baseValid, false);
});

test('record reports a resolved base as valid', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const inventory = runFullInventory({
    env: { CI_DEPLOY_GATE: 'shadow', BASE_SHA: head },
    stdout: { write: () => {} },
    workspaceRows: fakeRows,
  });
  assert.equal(inventory.baseValid, true);
});

test('receipt reuse suppresses the plan without counting as main reuse', () => {
  const inventory = runFullInventory({
    env: { CI_DEPLOY_GATE: 'shadow', BASE_SHA: '', SKIP_HEAVY: 'true' },
    stdout: { write: () => {} },
    workspaceRows: fakeRows,
  });
  assert.equal(inventory.mainReused, false);
  assert.equal(inventory.planSuppressedByReuse, true);
});

test('shadow record with the real workspace rows stays under 64 KiB', () => {
  const writes = [];
  const inventory = runFullInventory({
    env: { CI_DEPLOY_GATE: 'shadow', BASE_SHA: '' },
    stdout: { write: text => writes.push(text) },
  });
  assert.ok(inventory.families.workspaces.length > 60);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].length < 64 * 1024, `${writes[0].length} bytes`);
});

const workflowInputs = () => {
  const ciText = repoFile('.github/workflows/ci.yml');
  const ciDoc = load(ciText);
  const specialSuiteNames = [
    ...new Set([...ciText.matchAll(/\$n == "([^"]+)"/g)].map(match => match[1])),
  ].filter(name => {
    const start = ciText.indexOf(`$n == "${name}"`);
    return ciText.slice(start, ciText.indexOf('elif', start + 1)).includes('suite:"');
  });
  const matrixStart = ciText.indexOf('Detect changed workspaces with tests');
  const matrixBlock = ciText.slice(
    matrixStart,
    ciText.indexOf('Compute full inventory', matrixStart)
  );
  const workspaceExcludes = [
    ...new Set([...matrixBlock.matchAll(/--exclude ([a-z0-9@/_.-]+)/g)].map(match => match[1])),
  ];
  const shards = ciDoc.jobs['test-scripts'].strategy.matrix.shard;
  const wiringShards = ciDoc.jobs['ci-wiring'].strategy.matrix.shard;
  return {
    jobNames: Object.keys(ciDoc.jobs),
    specialSuiteNames,
    workspaceExcludes,
    scriptShards: shards.map(shard => `${shard}/${shards.length}`),
    wiringShards: wiringShards.map(shard => `${shard}/${wiringShards.length}`),
  };
};

test('every ci.yml job maps to a family, a dedicated check, or a reasoned exclusion', () => {
  assert.deepEqual(workflowCoverageProblems(workflowInputs()), []);
  for (const [job, reason] of Object.entries(JOB_EXCLUSIONS)) {
    assert.ok(reason.trim().length > 10, `${job} needs an exclusion reason`);
  }
});

test('workflow coverage rejects a job with no inventory mapping', () => {
  const inputs = workflowInputs();
  inputs.jobNames = [...inputs.jobNames, 'fake-new-job'];
  assert.ok(workflowCoverageProblems(inputs).some(problem => problem.includes('fake-new-job')));
});

test('workflow coverage rejects a special suite split the inventory does not know', () => {
  const inputs = workflowInputs();
  inputs.specialSuiteNames = [...inputs.specialSuiteNames, 'new-suite-workspace'];
  assert.ok(
    workflowCoverageProblems(inputs).some(problem => problem.includes('new-suite-workspace'))
  );
});

test('workflow coverage rejects a removed wiring shard', () => {
  const inputs = workflowInputs();
  inputs.wiringShards = inputs.wiringShards.filter(shard => shard !== '12/12');
  assert.ok(workflowCoverageProblems(inputs).some(problem => problem.includes('12/12')));
});

test('workflow coverage rejects a removed workspace exclude', () => {
  const inputs = workflowInputs();
  inputs.workspaceExcludes = inputs.workspaceExcludes.filter(dir => dir !== 'apps/mobile');
  assert.ok(workflowCoverageProblems(inputs).some(problem => problem.includes('apps/mobile')));
});

test('format record carries family counts', () => {
  const inventory = fullInventory({ workspaceRows: fakeRows });
  const record = JSON.parse(
    formatInventoryRecord(inventory, { mode: 'shadow', durationMs: 1 }).slice(
      'full-inventory '.length
    )
  );
  assert.equal(record.counts.web, 72);
  assert.equal(record.counts['cloud-agent'], 69);
  assert.equal(record.counts.db, 4);
  assert.equal(record.counts.mobile, 29);
  assert.equal(record.counts.extension, 6);
});

const mobileExtensionInputs = () => {
  const mobileDoc = load(repoFile('.github/workflows/kilo-app-ci.yml'));
  const extensionDoc = load(repoFile('.github/workflows/extension-ci.yml'));
  return {
    mobileJobNames: Object.keys(mobileDoc.jobs),
    extensionJobNames: Object.keys(extensionDoc.jobs),
    mobileShards: mobileDoc.jobs['mobile-test'].strategy.matrix.shard,
    mobileTestRuns: mobileDoc.jobs['mobile-test'].steps.map(step => step.run ?? '').filter(Boolean),
    extensionShards: extensionDoc.jobs['e2e-chrome-shard'].strategy.matrix.shard,
    extensionVerifyRuns: extensionDoc.jobs.verify.steps.map(step => step.run ?? '').filter(Boolean),
  };
};

test('every mobile and extension job maps to an inventory identity or a reasoned exclusion', () => {
  assert.deepEqual(mobileExtensionCoverageProblems(mobileExtensionInputs()), []);
  for (const [job, reason] of Object.entries({
    ...MOBILE_JOB_EXCLUSIONS,
    ...EXTENSION_JOB_EXCLUSIONS,
  })) {
    assert.ok(reason.trim().length > 10, `${job} needs an exclusion reason`);
  }
});

test('mobile extension coverage rejects an unmapped job', () => {
  const inputs = mobileExtensionInputs();
  inputs.extensionJobNames = [...inputs.extensionJobNames, 'fake-new-job'];
  assert.ok(
    mobileExtensionCoverageProblems(inputs).some(problem => problem.includes('fake-new-job'))
  );
});

test('mobile extension coverage rejects a missing mobile shard', () => {
  const last = MOBILE_SHARDS.at(-1);
  const inputs = mobileExtensionInputs();
  inputs.mobileShards = inputs.mobileShards.filter(shard => shard !== last);
  assert.ok(
    mobileExtensionCoverageProblems(inputs).some(problem =>
      problem.includes(`mobile shard ${last}`)
    )
  );
});

test('mobile extension coverage rejects a shard denominator that differs from the matrix', () => {
  const inputs = mobileExtensionInputs();
  const denominator = MOBILE_SHARDS.length;
  inputs.mobileTestRuns = inputs.mobileTestRuns.map(run =>
    run.replace(`--shard="$SHARD/${denominator}"`, `--shard="$SHARD/${denominator + 1}"`)
  );
  assert.ok(
    inputs.mobileTestRuns.some(run => run.includes(`--shard="$SHARD/${denominator + 1}"`)),
    'the fixture must carry the mutated denominator'
  );
  assert.ok(
    mobileExtensionCoverageProblems(inputs).some(problem => problem.includes('denominator'))
  );
});

test('mobile extension coverage rejects a verify job without the Firefox build', () => {
  const inputs = mobileExtensionInputs();
  inputs.extensionVerifyRuns = inputs.extensionVerifyRuns.filter(
    run => !run.includes('build:firefox')
  );
  assert.ok(mobileExtensionCoverageProblems(inputs).some(problem => problem.includes('Firefox')));
});
