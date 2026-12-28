import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { NATIVE_WORKFLOW_PATH } from './mobile-native-gate';
import {
  ANDROID_ARTIFACT,
  IOS_ARTIFACT,
  artifact,
  gateOutputs,
  repoRoot,
  runGateCli,
} from './mobile-native-gate.test-helpers';

test('the published check refuses untrusted artifacts', () => {
  for (const run of [
    { event: 'pull_request' },
    { head_repository: { id: 999 } },
    { workflow_id: 999 },
    { path: '.github/workflows/other.yml' },
    { event: 'schedule' },
    { status: 'in_progress' },
    { head_sha: 'b'.repeat(40) },
    { repository: null },
  ]) {
    const { outputs } = runGateCli({
      eventName: 'push',
      published: 'mobile-native-ios-ioshash',
      artifacts: [artifact(12, run)],
    });
    assert.deepEqual(outputs, { published: 'false' }, JSON.stringify(run));
  }
});

test('the gate CLI ignores a newer fork artifact and reuses the trusted manual candidate', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    artifacts: [
      artifact(12, { head_repository: { id: 999 } }, IOS_ARTIFACT),
      artifact(11, { event: 'workflow_dispatch', head_branch: 'feature/native' }, IOS_ARTIFACT),
      artifact(13, { event: 'workflow_dispatch', head_branch: 'feature/native' }, ANDROID_ARTIFACT),
    ],
  });
  assert.deepEqual(outputs, gateOutputs({}));
});

test('the published check skips an untrusted first artifact and finds a trusted main push', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    published: 'mobile-native-ios-ioshash',
    artifacts: [artifact(12, { event: 'pull_request' }), artifact(13)],
  });
  assert.deepEqual(outputs, { published: 'true' });
});

test('the published check refuses a manual artifact built from another consumer commit', () => {
  const otherSha = 'b'.repeat(40);
  const otherCommit = JSON.parse(
    artifact(12, {
      event: 'workflow_dispatch',
      head_branch: 'feature/native',
      head_sha: otherSha,
    })
  );
  otherCommit.workflow_run.head_sha = otherSha;
  const { outputs } = runGateCli({
    eventName: 'push',
    published: 'mobile-native-ios-ioshash',
    artifacts: [JSON.stringify(otherCommit)],
  });
  assert.deepEqual(outputs, { published: 'false' });
});

test('the PR gate reuses its own nativeHash artifact across unrelated consumer commits', () => {
  const workflowHash = createHash('sha256')
    .update(fs.readFileSync(path.join(repoRoot, NATIVE_WORKFLOW_PATH)))
    .digest('hex')
    .slice(0, 8);
  for (const changedFiles of [['apps/mobile/src/screen.tsx'], [NATIVE_WORKFLOW_PATH]]) {
    const prefix = changedFiles.includes(NATIVE_WORKFLOW_PATH) ? `pr6115-${workflowHash}-` : '';
    const { outputs } = runGateCli({
      changedFiles,
      consumerSha: 'b'.repeat(40),
      artifacts: [
        artifact(
          11,
          { event: 'pull_request', head_branch: 'feature/native' },
          `${prefix}${IOS_ARTIFACT}`
        ),
        artifact(
          12,
          { event: 'pull_request', head_branch: 'feature/native' },
          `${prefix}${ANDROID_ARTIFACT}`
        ),
      ],
    });
    assert.equal(outputs.need_ios, 'false');
    assert.equal(outputs.need_android, 'false');
    assert.deepEqual(Object.keys(outputs).sort(), ['need_android', 'need_ios', 'prefix']);
  }
});

test('the PR gate rejects artifacts outside its PR and repository scope', () => {
  for (const eventScope of [
    { number: 6116, pull_request: { head: { repo: { id: 101 } } } },
    { number: 6115, pull_request: { head: { repo: { id: 999 } } } },
  ]) {
    const { outputs } = runGateCli({
      eventScope,
      artifacts: [artifact(11, { event: 'pull_request' })],
    });
    assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
  }
});

test('the PR gate rejects incomplete or mismatched run validation metadata', () => {
  for (const pullRequests of [
    [],
    null,
    [{ number: 6116, head: { repo: { id: 101 } }, base: { repo: { id: 101 } } }],
    [{ number: 6115, head: { repo: { id: 999 } }, base: { repo: { id: 101 } } }],
    [{ number: 6115, head: { repo: { id: 101 } }, base: { repo: { id: 999 } } }],
  ]) {
    const { outputs } = runGateCli({
      artifacts: [artifact(11, { event: 'pull_request', pull_requests: pullRequests })],
    });
    assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
  }
});

test('missing or malformed PR event scope fails closed for PR artifacts', () => {
  for (const options of [
    { missingEventPath: true },
    { eventContents: '{invalid' },
    { eventScope: {} },
    { eventScope: { number: 0, pull_request: { head: { repo: { id: 101 } } } } },
    { eventScope: { number: '6115', pull_request: { head: { repo: { id: 101 } } } } },
    { eventScope: { number: 6115, pull_request: { head: { repo: { id: -1 } } } } },
    { eventScope: { number: 6115, pull_request: { head: { repo: { id: 1.5 } } } } },
  ]) {
    const { outputs } = runGateCli({
      ...options,
      artifacts: [artifact(11, { event: 'pull_request' })],
    });
    assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
  }
});

test('the waiting PR job uses the same validation scope as the gate', () => {
  for (const number of [6115, 6116]) {
    const { outputs } = runGateCli({
      published: 'mobile-native-ios-ioshash',
      consumerSha: 'b'.repeat(40),
      eventScope: { number, pull_request: { head: { repo: { id: 101 } } } },
      artifacts: [artifact(11, { event: 'pull_request' })],
    });
    assert.deepEqual(outputs, { published: String(number === 6115) });
  }
});

test('a manual gate with no consumer SHA rejects manual artifacts', () => {
  const { outputs } = runGateCli({
    eventName: 'workflow_dispatch',
    consumerSha: '',
    artifacts: [artifact(11, { event: 'workflow_dispatch', head_branch: 'feature/native' })],
  });
  assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
});
