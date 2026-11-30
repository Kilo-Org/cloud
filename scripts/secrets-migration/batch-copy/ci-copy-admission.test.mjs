import assert from 'node:assert/strict';
import test from 'node:test';

import { admitCiCopy } from './ci-copy-admission.mjs';

const repositoryId = '9007199254740993';
const environmentId = '9007199254740995';
const environmentName = 'Fixture Protected Copy';
const sha = 'fa12bc34'.repeat(5);
const staleSha = 'a987bcde'.repeat(5);
const workflowRef = 'fixture-owner/fixture-repo/.github/workflows/copy-fixture.yml@refs/heads/main';

function fixture(role = 'repository', environment = 'staging') {
  const source =
    role === 'repository' ? { role: 'repository' } : { role, environmentId, environmentName };
  const scope = {
    runtime: 'ci',
    service:
      role === 'repository'
        ? `repo-${repositoryId}-repo`
        : `repo-${repositoryId}-env-${environmentId}`,
    environment,
  };
  return {
    expected: { repositoryId, sha, workflowRef, scope, source },
    githubMetadata: {
      GITHUB_REPOSITORY_ID: repositoryId,
      GITHUB_SHA: sha,
      GITHUB_WORKFLOW_REF: workflowRef,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_RUN_ATTEMPT: '1',
    },
    sourceAttestation: {
      repositoryId,
      sha,
      workflowRef,
      scope: { ...scope },
      source: role === 'repository' ? { ...source } : { ...source, protected: true },
    },
  };
}

function refuses(outcome, input, message) {
  assert.deepEqual(admitCiCopy(input), { outcome }, message);
}

test('admits independently verified repository and protected environment scopes only', () => {
  for (const [role, environment] of [
    ['repository', 'production'],
    ['environment', 'staging'],
  ]) {
    const input = fixture(role, environment);
    const result = admitCiCopy(input);
    assert.deepEqual(result, { outcome: 'admitted', scope: input.expected.scope }, role);
    assert.notEqual(result.scope, input.expected.scope);
    assert.notEqual(result.scope, input.sourceAttestation.scope);
  }
});

test('refuses stale commits, alternate workflows, other refs and events, and reruns', () => {
  const input = fixture();
  const wrongMetadata = {
    GITHUB_REPOSITORY_ID: ['42', Number(repositoryId)],
    GITHUB_SHA: [staleSha, sha.slice(0, 7), sha.toUpperCase()],
    GITHUB_WORKFLOW_REF: [workflowRef.replace('copy-fixture', 'other-fixture')],
    GITHUB_EVENT_NAME: ['push', 'workflow_call', 'Workflow_Dispatch'],
    GITHUB_REF: ['refs/heads/other', 'refs/tags/main', 'main'],
    GITHUB_RUN_ATTEMPT: ['2', '01', 1],
  };
  for (const [field, wrongValues] of Object.entries(wrongMetadata)) {
    for (const value of [undefined, ...wrongValues]) {
      refuses(
        'metadata_mismatch',
        { ...input, githubMetadata: { ...input.githubMetadata, [field]: value } },
        field
      );
    }
  }
});

test('rejects invalid reviewed pins even if the observed metadata matches', () => {
  const input = fixture();
  refuses('invalid_approval', undefined);
  const invalidPins = [
    ['repositoryId', 'GITHUB_REPOSITORY_ID', `0${repositoryId}`],
    ['sha', 'GITHUB_SHA', '0'.repeat(40)],
    ['sha', 'GITHUB_SHA', sha.slice(0, 7)],
    ['workflowRef', 'GITHUB_WORKFLOW_REF', workflowRef.replace('heads/main', 'heads/other')],
    ['workflowRef', 'GITHUB_WORKFLOW_REF', 'copy-fixture.yml@refs/heads/main'],
  ];
  for (const [pin, field, value] of invalidPins) {
    refuses('invalid_approval', {
      ...input,
      expected: { ...input.expected, [pin]: value },
      githubMetadata: { ...input.githubMetadata, [field]: value },
      sourceAttestation: { ...input.sourceAttestation, [pin]: value },
    });
  }
});

test('requires independent provenance for the reviewed dispatch and source role', () => {
  const input = fixture();
  const { sourceAttestation } = input;
  for (const attestation of [
    undefined,
    Object.create(sourceAttestation),
    { ...sourceAttestation, repositoryId: '42' },
    { ...sourceAttestation, sha: staleSha },
    { ...sourceAttestation, workflowRef: workflowRef.replace('copy-fixture', 'other-fixture') },
    { ...sourceAttestation, source: {} },
    { ...sourceAttestation, source: { role: 'organization' } },
    { ...sourceAttestation, source: fixture('environment').sourceAttestation.source },
  ]) {
    refuses('unverified_source', { ...input, sourceAttestation: attestation });
  }
  refuses('invalid_approval', { ...input, expected: { ...input.expected, source: {} } });
});

test('refuses fallback and requires the exact protected environment name and ID', () => {
  const input = fixture('environment');
  const { sourceAttestation } = input;
  const { source } = sourceAttestation;
  for (const origin of [
    { role: 'repository' },
    { ...source, role: 'repository' },
    { ...source, environmentId: undefined },
    { ...source, environmentId: '42' },
    { ...source, environmentId: Number(environmentId) },
    { ...source, environmentName: environmentName.toLowerCase() },
    { ...source, protected: undefined },
    { ...source, protected: false },
    { ...source, protected: 'true' },
  ]) {
    refuses('unverified_source', {
      ...input,
      sourceAttestation: { ...sourceAttestation, source: origin },
    });
  }
  refuses('invalid_approval', {
    ...input,
    expected: { ...input.expected, source: { ...input.expected.source, environmentId: '01' } },
  });
});

test('requires the exact approved CI scope, distinct from the GitHub environment name', () => {
  const input = fixture('environment');
  const { expected, sourceAttestation } = input;
  for (const scope of [
    undefined,
    { ...expected.scope, runtime: 'workers' },
    { ...expected.scope, service: `repo-${repositoryId}-repo` },
    { ...expected.scope, environment: 'production' },
    { ...expected.scope, environment: environmentName },
    { ...expected.scope, environmentId },
  ]) {
    refuses('scope_mismatch', { ...input, sourceAttestation: { ...sourceAttestation, scope } });
  }
  const unknownScope = { ...expected.scope, service: 'other-scope' };
  refuses('invalid_approval', {
    ...input,
    expected: { ...expected, scope: unknownScope },
    sourceAttestation: { ...sourceAttestation, scope: unknownScope },
  });
});

test('ignores job-supplied environment fields and secrets context', () => {
  const input = fixture('environment');
  const githubMetadata = {
    ...input.githubMetadata,
    GITHUB_ENVIRONMENT: environmentName,
    GITHUB_ENVIRONMENT_ID: environmentId,
    get secrets() {
      assert.fail('Actions secrets context must not be accessed');
    },
  };
  assert.deepEqual(admitCiCopy({ ...input, githubMetadata }), {
    outcome: 'admitted',
    scope: input.expected.scope,
  });
  refuses('unverified_source', { ...input, githubMetadata, sourceAttestation: undefined });
  refuses('metadata_mismatch', { ...input, githubMetadata: Object.create(input.githubMetadata) });
  refuses('metadata_mismatch', {
    ...input,
    githubMetadata: {
      ...input.githubMetadata,
      get GITHUB_SHA() {
        assert.fail('metadata accessor must not be invoked');
      },
    },
  });
});
