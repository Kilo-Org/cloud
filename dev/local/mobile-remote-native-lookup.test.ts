import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OTHER,
  nativeArtifact,
  nativeName,
  trustedRun,
  withOfflineArtifacts,
} from './mobile-remote-native.test-helpers';
test('artifact lookup rejects untrusted or incomplete run provenance', () => {
  const invalidRuns: Record<string, unknown>[] = [
    { event: 'pull_request' },
    { event: 'pull_request_target' },
    { event: 'schedule' },
    { workflow_id: 999 },
    { path: '.github/workflows/other.yml' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { head_branch: 'feature/native' },
    { head_sha: OTHER },
    { repository: { id: 999 } },
    { head_repository: { id: 999 } },
    { id: 999 },
    ...Object.keys(trustedRun())
      .filter(key => key !== 'pull_requests')
      .map(key => ({ [key]: null })),
  ];
  for (const invalid of invalidRuns) {
    withOfflineArtifacts([nativeArtifact()], { 301: { ...trustedRun(), ...invalid } }, invoke => {
      assert.deepEqual(
        JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`)),
        [],
        JSON.stringify(invalid)
      );
    });
  }
});

test('validation scope accepts the same PR across consumer commits without authorizing installation', () => {
  const run = { ...trustedRun(), event: 'pull_request', head_branch: 'feature/native' };
  withOfflineArtifacts([nativeArtifact()], { 301: run }, invoke => {
    assert.equal(
      JSON.parse(
        invoke(
          `native.findNativeArtifacts(${JSON.stringify(nativeName)}, undefined, ${JSON.stringify(OTHER)}, {pullRequestNumber:6115,headRepositoryId:101})`
        )
      )[0]?.id,
      401
    );
    assert.deepEqual(
      JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`)),
      []
    );
  });
});
