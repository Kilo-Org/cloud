import assert from 'node:assert/strict';
import test from 'node:test';

import { runCiReviewedCopy } from './ci-reviewed-copy.mjs';
import { createManifest } from './manifest.mjs';

const repositoryId = '4321';
const environmentId = '8765';
const sha = 'fa12bc34'.repeat(5);
const workflowRef = 'fixture-owner/fixture-repo/.github/workflows/copy-fixture.yml@refs/heads/main';
const repoScope = { runtime: 'ci', service: 'repo-4321-repo', environment: 'staging' };
const envScope = { runtime: 'ci', service: 'repo-4321-env-8765', environment: 'staging' };
const otherTarget = { ...repoScope, environment: 'production' };

function row(scope, source) {
  return { ...scope, source, destination: `/migration-temp/ci/${scope.service}/${source}` };
}

const repoRows = [row(repoScope, 'REPO_ALPHA'), row(repoScope, 'REPO_BETA')];
const envRow = row(envScope, 'ENV_ALPHA');
const manifest = createManifest([
  repoRows[0],
  envRow,
  row(otherTarget, 'OTHER_TARGET'),
  repoRows[1],
]);

function sourceValue(name) {
  return `fixture-value:${name}`;
}

function fixture(role) {
  const scope = role === 'repository' ? repoScope : envScope;
  const source =
    role === 'repository' ? { role } : { role, environmentId, environmentName: 'Fixture' };
  const dispatch = { repositoryId, sha, workflowRef };
  const calls = [];
  const stored = new Map();
  const input = {
    expected: { ...dispatch, scope, source },
    githubMetadata: {
      GITHUB_REPOSITORY_ID: repositoryId,
      GITHUB_SHA: sha,
      GITHUB_WORKFLOW_REF: workflowRef,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_RUN_ATTEMPT: '1',
    },
    sourceAttestation: {
      ...dispatch,
      scope: { ...scope },
      source: role === 'repository' ? { role } : { ...source, protected: true },
    },
    ready: true,
    manifest,
    isActive: () => true,
    readApprovedSource(name) {
      calls.push(['read', name]);
      return sourceValue(name);
    },
    createAtApprovedDestination(write) {
      calls.push(['create', write]);
      if (stored.has(write.destination)) return 'conflict';
      stored.set(write.destination, write.value);
      return 'created';
    },
  };
  return { input, calls, stored };
}

function expectedCalls({ source, destination, environment }) {
  return [
    ['read', source],
    ['create', { destination, environment, value: sourceValue(source) }],
  ];
}

for (const [role, rows, scopeOverride] of [
  ['repository', repoRows, otherTarget],
  ['environment', [envRow], repoScope],
]) {
  test(`copies only the admitted ${role} rows and returns their full names-only receipt`, async () => {
    const { input, calls } = fixture(role);
    assert.deepEqual(await runCiReviewedCopy({ ...input, scope: scopeOverride }), {
      outcome: 'copied',
      names: rows.map(({ source }) => source),
    });
    assert.deepEqual(calls, rows.flatMap(expectedCalls));
  });
}

test('wrong dispatch pins and unverified source origin stop before any binding access', async () => {
  const { input, calls } = fixture('environment');
  for (const [key, wrong] of [
    ['GITHUB_REPOSITORY_ID', '4322'],
    ['GITHUB_WORKFLOW_REF', workflowRef.replace('copy-fixture', 'other-fixture')],
    ['GITHUB_SHA', '012345ab'.repeat(5)],
    ['GITHUB_RUN_ATTEMPT', '2'],
  ]) {
    const githubMetadata = { ...input.githubMetadata, [key]: wrong };
    assert.deepEqual(await runCiReviewedCopy({ ...input, githubMetadata }), {
      outcome: 'metadata_mismatch',
    });
  }
  const attestation = input.sourceAttestation;
  for (const sourceAttestation of [
    undefined,
    { ...attestation, source: { role: 'repository' } },
    { ...attestation, source: { ...attestation.source, protected: false } },
  ]) {
    assert.deepEqual(await runCiReviewedCopy({ ...input, sourceAttestation }), {
      outcome: 'unverified_source',
    });
  }
  assert.deepEqual(calls, []);
});

test('even an exact dispatch needs explicit readiness and an active enable check', async () => {
  const { input, calls } = fixture('repository');
  for (const ready of [undefined, false, 'true']) {
    assert.deepEqual(await runCiReviewedCopy({ ...input, ready }), { outcome: 'disabled' });
  }
  assert.deepEqual(await runCiReviewedCopy({ ...input, isActive: undefined }), {
    outcome: 'invalid_adapter',
  });
  assert.deepEqual(await runCiReviewedCopy({ ...input, isActive: () => false }), {
    outcome: 'inactive',
  });
  assert.deepEqual(calls, []);
});

test('disarming during a named read prevents Create', async () => {
  const { input, calls } = fixture('repository');
  let enabled = true;
  const result = await runCiReviewedCopy({
    ...input,
    isActive: () => enabled,
    async readApprovedSource(name) {
      const value = input.readApprovedSource(name);
      enabled = false;
      return value;
    },
  });
  assert.deepEqual(result, { outcome: 'inactive' });
  assert.deepEqual(calls, [['read', repoRows[0].source]]);
});

test('a duplicate Create after a confirmed row returns no partial receipt or overwrite', async () => {
  const { input, calls, stored } = fixture('repository');
  const [first, duplicate] = repoRows;
  stored.set(duplicate.destination, 'existing-fixture-value');
  assert.deepEqual(await runCiReviewedCopy(input), { outcome: 'conflict' });
  assert.deepEqual(calls, repoRows.flatMap(expectedCalls));
  assert.equal(stored.get(first.destination), sourceValue(first.source));
  assert.equal(stored.get(duplicate.destination), 'existing-fixture-value');
});
