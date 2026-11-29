import assert from 'node:assert/strict';
import test from 'node:test';

import { createManifest } from './manifest.mjs';
import { admitVercelBuild } from './vercel-build-admission.mjs';
import { runVercelReviewedBuild } from './vercel-reviewed-build.mjs';

const stagingRow = {
  runtime: 'vercel',
  service: 'fixture-project',
  environment: 'staging',
  source: 'STAGING_FIXTURE',
  destination: '/migration-temp/vercel/fixture-project/staging/STAGING_FIXTURE',
};
const productionRow = {
  runtime: 'vercel',
  service: 'fixture-project',
  environment: 'production',
  source: 'PRODUCTION_FIXTURE',
  destination: '/migration-temp/vercel/fixture-project/production/PRODUCTION_FIXTURE',
};
const manifest = createManifest([stagingRow, productionRow]);
const values = new Map([
  [stagingRow.source, 'staging-fixture-value'],
  [productionRow.source, 'production-fixture-value'],
]);

function fixture(target = 'staging', mode = 'migration') {
  const scope = {
    runtime: 'vercel',
    service: 'fixture-project',
    environment: target,
    ...(mode === 'synthetic-proof' ? { source: 'D82_PROOF_BUILD_ONLY' } : {}),
  };
  const expected = {
    mode,
    target,
    scope,
    repoOwner: 'fixture-org',
    repoSlug: 'fixture-repo',
    repoId: '1234',
    projectId: 'prj_fixture',
    projectName: 'fixture-project',
    ref: mode === 'synthetic-proof' ? 'd82-proof/fixture' : 'release',
    sha: 'abc123ef'.repeat(5),
  };
  const reads = [];
  const writes = [];
  const stored = new Map();
  const input = {
    expected,
    sourceScope: { ...scope },
    writerPresent: true,
    buildMetadata: {
      VERCEL_GIT_PROVIDER: 'github',
      VERCEL_GIT_REPO_OWNER: expected.repoOwner,
      VERCEL_GIT_REPO_SLUG: expected.repoSlug,
      VERCEL_GIT_REPO_ID: expected.repoId,
      VERCEL_PROJECT_ID: expected.projectId,
      VERCEL_PROJECT_NAME: expected.projectName,
      VERCEL_GIT_COMMIT_REF: expected.ref,
      VERCEL_GIT_COMMIT_SHA: expected.sha,
      VERCEL_ENV: target === 'production' ? 'production' : 'preview',
      VERCEL_TARGET_ENV: target,
    },
    manifest,
    isActive: () => true,
    readApprovedSource(name) {
      reads.push(name);
      return values.get(name);
    },
    createAtApprovedDestination(write) {
      writes.push(write);
      if (stored.has(write.destination)) return 'conflict';
      stored.set(write.destination, write.value);
      return 'created';
    },
  };
  return { input, reads, writes, stored };
}

test('wrong deployment metadata, wrong source scope and an unarmed writer stop before copying', async () => {
  const { input, reads, writes } = fixture();
  for (const [overrides, outcome] of [
    [
      { buildMetadata: { ...input.buildMetadata, VERCEL_TARGET_ENV: 'preview' } },
      'metadata_mismatch',
    ],
    [
      { buildMetadata: { ...input.buildMetadata, VERCEL_PROJECT_ID: 'prj_elsewhere' } },
      'metadata_mismatch',
    ],
    [{ sourceScope: { ...input.sourceScope, environment: 'production' } }, 'scope_mismatch'],
    [{ writerPresent: false }, 'disabled'],
    [{ writerPresent: 'true' }, 'disabled'],
  ]) {
    assert.deepEqual(await runVercelReviewedBuild({ ...input, ...overrides }), { outcome });
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

test('an admitted synthetic Preview proof cannot reach the migration reader', async () => {
  const { input, reads, writes } = fixture('preview', 'synthetic-proof');
  assert.equal(admitVercelBuild(input).outcome, 'admitted');
  assert.deepEqual(await runVercelReviewedBuild(input), { outcome: 'invalid_approval' });
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

test('matching build approval cannot substitute for manifest review', async () => {
  const { input, reads, writes } = fixture();
  const scope = { ...input.sourceScope, service: 'unreviewed-project' };
  input.expected = { ...input.expected, projectName: scope.service, scope };
  input.buildMetadata.VERCEL_PROJECT_NAME = scope.service;
  input.sourceScope = { ...scope };
  assert.equal(admitVercelBuild(input).outcome, 'admitted');
  assert.deepEqual(await runVercelReviewedBuild(input), { outcome: 'scope_mismatch' });
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

test('the caller grant check stops an admitted build before reading', async () => {
  const { input, reads, writes } = fixture();
  assert.deepEqual(await runVercelReviewedBuild({ ...input, isActive: () => false }), {
    outcome: 'inactive',
  });
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

for (const [row, value] of [
  [stagingRow, 'staging-fixture-value'],
  [productionRow, 'production-fixture-value'],
]) {
  test(`an admitted ${row.environment} build creates only its approved destination and receipts names`, async () => {
    const { input, reads, writes, stored } = fixture(row.environment);
    assert.deepEqual(await runVercelReviewedBuild(input), {
      outcome: 'copied',
      names: [row.source],
    });
    assert.deepEqual(reads, [row.source]);
    assert.deepEqual(writes, [
      { destination: row.destination, environment: row.environment, value },
    ]);
    assert.deepEqual([...stored], [[row.destination, value]]);
  });
}

test('a duplicate returns no receipt, with no overwrite or retry', async () => {
  const { input, reads, writes, stored } = fixture();
  stored.set(stagingRow.destination, 'existing-fixture-value');
  assert.deepEqual(await runVercelReviewedBuild(input), { outcome: 'conflict' });
  assert.deepEqual(reads, [stagingRow.source]);
  assert.deepEqual(writes, [
    {
      destination: stagingRow.destination,
      environment: 'staging',
      value: 'staging-fixture-value',
    },
  ]);
  assert.deepEqual([...stored], [[stagingRow.destination, 'existing-fixture-value']]);
});
