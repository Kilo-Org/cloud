import assert from 'node:assert/strict';
import test from 'node:test';

import { admitVercelBuild } from './vercel-build-admission.mjs';

const sha = 'abc123ef'.repeat(5);

function fixture(target = 'production', mode = 'migration') {
  const scope = {
    runtime: 'vercel',
    service: 'fixture-service',
    environment: target,
    ...(mode === 'synthetic-proof' ? { source: 'D82_PROOF_FIXTURE' } : {}),
  };
  const expected = {
    mode,
    repoOwner: 'fixture-org',
    repoSlug: 'fixture-repo',
    repoId: '1234',
    projectId: 'prj_fixture',
    projectName: 'fixture-project',
    ref: mode === 'synthetic-proof' ? 'd82-proof/reviewed-fixture' : 'release',
    sha,
    target,
    scope,
  };
  return {
    writerPresent: true,
    expected,
    sourceScope: { ...scope },
    buildMetadata: {
      VERCEL_GIT_PROVIDER: 'github',
      VERCEL_GIT_REPO_OWNER: expected.repoOwner,
      VERCEL_GIT_REPO_SLUG: expected.repoSlug,
      VERCEL_GIT_REPO_ID: expected.repoId,
      VERCEL_PROJECT_ID: expected.projectId,
      VERCEL_PROJECT_NAME: expected.projectName,
      VERCEL_GIT_COMMIT_REF: expected.ref,
      VERCEL_GIT_COMMIT_SHA: sha,
      VERCEL_ENV: target === 'production' ? 'production' : 'preview',
      VERCEL_TARGET_ENV: target,
    },
  };
}

function refuses(outcome, input, message) {
  assert.deepEqual(admitVercelBuild(input), { outcome }, message);
}

test('defaults off without a literal own boolean writer-present signal', () => {
  const input = fixture();
  refuses('disabled', undefined);
  for (const writerPresent of [undefined, false, 'true', '1', 1, { present: true }]) {
    refuses('disabled', { ...input, writerPresent });
  }
  const { writerPresent, ...withoutWriter } = input;
  refuses('disabled', Object.assign(Object.create({ writerPresent }), withoutWriter));
  refuses('disabled', {
    ...withoutWriter,
    get writerPresent() {
      assert.fail('writer accessor must not run');
    },
    get buildMetadata() {
      assert.fail('disabled guard must not inspect metadata');
    },
  });
});

test('requires every documented identity field to match exactly', () => {
  const input = fixture();
  for (const field of Object.keys(input.buildMetadata)) {
    const missing = { ...input.buildMetadata };
    delete missing[field];
    refuses('metadata_mismatch', { ...input, buildMetadata: missing }, `missing ${field}`);
    refuses(
      'metadata_mismatch',
      { ...input, buildMetadata: { ...input.buildMetadata, [field]: 'other' } },
      `different ${field}`
    );
  }
  const inherited = Object.create(input.buildMetadata);
  refuses('metadata_mismatch', { ...input, buildMetadata: inherited });
});

test('refuses malformed or missing approval even if metadata repeats it', () => {
  const cases = [
    ['repoOwner', 'VERCEL_GIT_REPO_OWNER', ''],
    ['repoSlug', 'VERCEL_GIT_REPO_SLUG', undefined],
    ['repoId', 'VERCEL_GIT_REPO_ID', 1234],
    ['projectId', 'VERCEL_PROJECT_ID', ' '],
    ['projectName', 'VERCEL_PROJECT_NAME', undefined],
    ['ref', 'VERCEL_GIT_COMMIT_REF', 'release\n'],
    ['sha', 'VERCEL_GIT_COMMIT_SHA', 'abc123ef'],
    ['sha', 'VERCEL_GIT_COMMIT_SHA', '0'.repeat(40)],
    ['sha', 'VERCEL_GIT_COMMIT_SHA', `${sha}0`],
    ['sha', 'VERCEL_GIT_COMMIT_SHA', 'g'.repeat(40)],
  ];
  for (const [key, field, value] of cases) {
    const input = fixture();
    input.expected[key] = value;
    input.buildMetadata[field] = value;
    refuses('invalid_approval', input, `${key}: ${String(value)}`);
  }
});

test('admits production and custom staging and returns their exact provider targets', () => {
  for (const target of ['production', 'staging']) {
    const input = fixture(target);
    assert.deepEqual(admitVercelBuild(input), {
      outcome: 'admitted',
      mode: 'migration',
      scope: input.expected.scope,
      provenance: input.buildMetadata,
    });
  }
  const staging = fixture('staging');
  for (const target of ['preview', 'production', 'development', 'other-custom']) {
    refuses('metadata_mismatch', {
      ...staging,
      buildMetadata: { ...staging.buildMetadata, VERCEL_TARGET_ENV: target },
    });
  }
  const production = fixture();
  refuses('metadata_mismatch', {
    ...production,
    buildMetadata: { ...production.buildMetadata, VERCEL_ENV: 'preview' },
  });
});

test('requires explicit Preview proof review with an exact branch, SHA, and synthetic source', () => {
  refuses('invalid_approval', fixture('preview'));
  refuses('invalid_approval', fixture('development'));
  refuses('invalid_approval', fixture('staging', 'synthetic-proof'));
  refuses('invalid_approval', fixture('production', 'synthetic-proof'));
  const proof = fixture('preview', 'synthetic-proof');
  assert.deepEqual(admitVercelBuild(proof), {
    outcome: 'admitted',
    mode: 'synthetic-proof',
    scope: proof.expected.scope,
    provenance: proof.buildMetadata,
  });
  refuses('invalid_approval', { ...proof, expected: { ...proof.expected, mode: undefined } });
  for (const [field, value] of [
    ['VERCEL_GIT_COMMIT_REF', 'd82-proof/sibling'],
    ['VERCEL_GIT_COMMIT_SHA', 'b'.repeat(40)],
    ['VERCEL_TARGET_ENV', 'staging'],
  ]) {
    refuses('metadata_mismatch', {
      ...proof,
      buildMetadata: { ...proof.buildMetadata, [field]: value },
    });
  }
  for (const scope of [
    { ...proof.sourceScope, source: 'D82_PROOF_OTHER_FIXTURE' },
    { ...proof.sourceScope, environment: 'staging' },
    fixture('staging').sourceScope,
  ]) {
    refuses('scope_mismatch', { ...proof, sourceScope: scope });
  }
  const scope = { ...proof.sourceScope, source: 'MIGRATION_EXPORT_TOKEN' };
  refuses('scope_mismatch', {
    ...proof,
    sourceScope: scope,
    expected: { ...proof.expected, scope },
  });
});

test('refuses wrong source scope independently of matching build metadata', () => {
  const input = fixture();
  for (const sourceScope of [
    undefined,
    { ...input.sourceScope, runtime: 'workers' },
    { ...input.sourceScope, environment: 'staging' },
    { ...input.sourceScope, service: 'another-service' },
    { ...input.sourceScope, source: 'D82_PROOF_FIXTURE' },
    fixture('preview', 'synthetic-proof').sourceScope,
  ]) {
    refuses('scope_mismatch', { ...input, sourceScope });
  }
  const colludingScope = { ...input.sourceScope, environment: 'staging' };
  refuses('scope_mismatch', {
    ...input,
    expected: { ...input.expected, scope: colludingScope },
    sourceScope: colludingScope,
  });
});

test('ignores unrelated payloads and does not use them as metadata or scope substitutes', () => {
  const input = fixture('staging');
  const buildMetadata = {
    ...input.buildMetadata,
    VERCEL_URL: 'fixture.vercel.app',
    VERCEL_BRANCH_URL: 'fixture-git-release.vercel.app',
    VERCEL_GIT_PREVIOUS_SHA: sha,
    target: 'staging',
    scope: input.sourceScope,
    get VERCEL_OIDC_TOKEN() {
      assert.fail('unrelated metadata must not be read');
    },
  };
  assert.deepEqual(admitVercelBuild({ ...input, buildMetadata }), {
    outcome: 'admitted',
    mode: 'migration',
    scope: input.sourceScope,
    provenance: input.buildMetadata,
  });
  for (const field of ['VERCEL_TARGET_ENV', 'VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_REF']) {
    delete buildMetadata[field];
    refuses('metadata_mismatch', { ...input, buildMetadata }, `no substitute for ${field}`);
    buildMetadata[field] = input.buildMetadata[field];
  }
  refuses('scope_mismatch', {
    ...input,
    sourceScope: undefined,
    buildMetadata: { ...input.buildMetadata, scope: input.sourceScope },
  });
  refuses('metadata_mismatch', {
    ...input,
    buildMetadata: {
      ...input.buildMetadata,
      get VERCEL_TARGET_ENV() {
        assert.fail('a metadata accessor must not run');
      },
    },
  });
});
