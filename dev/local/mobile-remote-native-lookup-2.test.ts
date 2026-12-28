import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  OTHER,
  nativeArtifact,
  nativeName,
  repositoryId,
  trustedRun,
  withOfflineArtifacts,
  workflowId,
  workflowPath,
} from './mobile-remote-native.test-helpers';
test('artifact lookup fails closed on artifact and canonical metadata mismatches', () => {
  const invalidArtifacts = [
    { name: `${nativeName}-other` },
    { expired: true },
    { workflow_run: null },
    { workflow_run: { ...nativeArtifact().workflow_run, repository_id: 999 } },
    { workflow_run: { ...nativeArtifact().workflow_run, head_sha: null } },
    { created_at: 'invalid' },
    { expires_at: null },
  ];
  for (const invalid of invalidArtifacts) {
    withOfflineArtifacts([{ ...nativeArtifact(), ...invalid }], { 301: trustedRun() }, invoke => {
      assert.deepEqual(
        JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`)),
        [],
        JSON.stringify(invalid)
      );
    });
  }
  for (const metadata of [
    { repository: {} },
    { repository: { id: repositoryId } },
    { workflow: {} },
    { workflow: { id: workflowId, path: '.github/workflows/other.yml', state: 'active' } },
    { workflow: { id: workflowId, path: workflowPath, state: 'disabled_manually' } },
  ]) {
    withOfflineArtifacts(
      [nativeArtifact()],
      { 301: trustedRun() },
      invoke => {
        assert.throws(
          () => invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`),
          /Native artifact source could not be verified/
        );
      },
      metadata
    );
  }
});

test('validation lookup rejects another PR, source repository, or base repository', () => {
  for (const pullRequests of [
    [],
    null,
    [{ number: 6116, head: { repo: { id: 101 } }, base: { repo: { id: 101 } } }],
    [{ number: 6115, head: { repo: { id: 999 } }, base: { repo: { id: 101 } } }],
    [{ number: 6115, head: { repo: { id: 101 } }, base: { repo: { id: 999 } } }],
  ]) {
    const run = { ...trustedRun(), event: 'pull_request', pull_requests: pullRequests };
    withOfflineArtifacts([nativeArtifact()], { 301: run }, invoke => {
      assert.deepEqual(
        JSON.parse(
          invoke(
            `native.findNativeArtifacts(${JSON.stringify(nativeName)}, undefined, undefined, {pullRequestNumber:6115,headRepositoryId:101})`
          )
        ),
        []
      );
    });
  }
});

test('validation scope preserves canonical run and source SHA verification', () => {
  for (const invalid of [
    { head_sha: OTHER },
    { workflow_id: 999 },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { repository: { id: 999 } },
    { head_repository: { id: 999 } },
    { path: '.github/workflows/other.yml' },
  ]) {
    withOfflineArtifacts(
      [nativeArtifact()],
      { 301: { ...trustedRun(), event: 'pull_request', ...invalid } },
      invoke => {
        assert.deepEqual(
          JSON.parse(
            invoke(
              `native.findNativeArtifacts(${JSON.stringify(nativeName)}, undefined, undefined, {pullRequestNumber:6115,headRepositoryId:101})`
            )
          ),
          [],
          JSON.stringify(invalid)
        );
      }
    );
  }
});

test('validation lookup binds fork PR artifacts to the requested source repository', () => {
  const artifact = nativeArtifact();
  artifact.workflow_run.head_repository_id = 999;
  const run = {
    ...trustedRun(),
    event: 'pull_request',
    head_repository: { id: 999 },
    pull_requests: [{ number: 6115, head: { repo: { id: 999 } }, base: { repo: { id: 101 } } }],
  };
  withOfflineArtifacts([artifact], { 301: run }, invoke => {
    assert.equal(
      JSON.parse(
        invoke(
          `native.findNativeArtifacts(${JSON.stringify(nativeName)}, undefined, undefined, {pullRequestNumber:6115,headRepositoryId:999})`
        )
      )[0]?.id,
      401
    );
    assert.deepEqual(
      JSON.parse(
        invoke(
          `native.findNativeArtifacts(${JSON.stringify(nativeName)}, undefined, undefined, {pullRequestNumber:6115,headRepositoryId:101})`
        )
      ),
      []
    );
    assert.deepEqual(
      JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`)),
      []
    );
  });
});

test('the shipped host downloader refuses a pull-request artifact without downloading its ZIP', () => {
  withOfflineArtifacts(
    [nativeArtifact()],
    { 301: { ...trustedRun(), event: 'pull_request' } },
    (invoke, log, dir) => {
      assert.equal(
        invoke(
          `native.fetchAndroidApk({nativeHash: 'provenance', destDir: ${JSON.stringify(dir)}})`
        ),
        'undefined'
      );
      assert.doesNotMatch(log(), /\/zip|workflow.*run|run.*watch/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});
