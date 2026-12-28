import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { selectGroups } from '../affected-workspaces.mjs';
import { CLOUD_AGENT_FULL_PARTS, CLOUD_AGENT_FULL_ROWS } from './cloud-agent-plan.mjs';
import { evaluateFilters, loadFilters } from './match-path-filters.mjs';
import {
  DB_SUITES,
  SPECIAL_SUITES,
  expandWorkspaceRows,
  formatInventoryRecord,
  fullInventory,
  inventoryFromSelection,
  missingObligations,
  resolveDeployGateMode,
  runFullInventory,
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

test('deploy gate mode rejects enforce as unimplemented permission', () => {
  assert.throws(() => resolveDeployGateMode('enforce'), /grants no permission/);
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
  assert.equal(inventory.families.web.length, 36);
  assert.deepEqual(inventory.families['cloud-agent'], [...CLOUD_AGENT_FULL_PARTS]);
  assert.equal(inventory.cloudAgentLogical, 69);
  assert.equal(inventory.cloudAgentPhysical, CLOUD_AGENT_FULL_ROWS.length);
  assert.deepEqual(inventory.families.db, DB_SUITES);
  assert.deepEqual(inventory.families.scripts, ['test-scripts-1/2', 'test-scripts-2/2']);
  assert.deepEqual(inventory.families.filters.sort(), Object.keys(loadFilters()).sort());
  const groups = selectGroups({ full_checks: ['lint', 'typecheck'], dirs: [], packages: [] });
  assert.deepEqual(inventory.families.typecheck, groups.typecheck_groups);
  assert.deepEqual(inventory.families.lint, groups.lint_groups);
  assert.equal(inventory.families.uts.length, 6);
  assert.ok(inventory.families.workspaces.includes('cloudflare-sts#mint'));
  assert.ok(inventory.families.workspaces.includes('cloudflare-uts#repo-script'));
  assert.ok(inventory.families.dedicated.includes('webhook-execution-callbacks'));
  assert.deepEqual(
    missingObligations(inventory, { workspaceIdentities: expandWorkspaceRows(fakeRows) }),
    []
  );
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
  for (const family of ['db:', 'workspaces:', 'web:', 'cloud-agent:']) {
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

test('format record carries family counts', () => {
  const inventory = fullInventory({ workspaceRows: fakeRows });
  const record = JSON.parse(
    formatInventoryRecord(inventory, { mode: 'shadow', durationMs: 1 }).slice(
      'full-inventory '.length
    )
  );
  assert.equal(record.counts.web, 36);
  assert.equal(record.counts['cloud-agent'], 69);
  assert.equal(record.counts.db, 4);
});
