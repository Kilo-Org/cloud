import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import { decideNativeBuildGate } from './mobile-native-gate';
import { claimArtifactName } from './mobile-remote-native';

type WorkflowStep = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
};

type WorkflowJob = {
  if?: string;
  needs?: string | string[];
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  outputs?: Record<string, string>;
  steps: WorkflowStep[];
};

type Workflow = {
  on: { pull_request: { paths: string[] }; push: { paths: string[] } };
  concurrency: { group: string; 'cancel-in-progress': string };
  permissions: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
};

function readWorkflow(): Workflow {
  return load(
    fs.readFileSync(
      new URL('../../.github/workflows/mobile-native-build.yml', import.meta.url),
      'utf8'
    )
  ) as Workflow;
}

function step(job: WorkflowJob, id: string): WorkflowStep {
  const found = job.steps.find(item => item.id === id);
  assert.ok(found, `gate step ${id} is missing`);
  return found;
}

import {
  ANDROID_CLAIM,
  IOS_CLAIM,
  claim,
  gateOutputs,
  runGateCli,
} from './mobile-native-gate.test-helpers';

test('the gate claims a build it decided to run', () => {
  const job = readWorkflow().jobs.gate;
  const decide = job.steps.indexOf(step(job, 'decide'));
  assert.match(step(job, 'decide').run ?? '', /native-build-claim\.json/);
  const expectedName = {
    ios: '${{ steps.decide.outputs.prefix }}mobile-native-claim-ios-${{ steps.decide.outputs.ios_hash }}',
    android:
      '${{ steps.decide.outputs.prefix }}mobile-native-claim-android-${{ steps.decide.outputs.android_hash }}',
  };
  for (const platform of ['ios', 'android'] as const) {
    const label = platform === 'ios' ? 'iOS' : 'Android';
    const index = job.steps.findIndex(item => item.name === `Claim the ${label} build`);
    assert.ok(index > decide, `${platform}: the claim must follow the decide step`);
    const claimStep = job.steps[index];
    assert.equal(
      claimStep.uses,
      'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a',
      `${platform}: the claim must use the pinned upload action`
    );
    assert.equal(claimStep.if, `steps.decide.outputs.need_${platform} == 'true'`);
    assert.equal(claimStep.with?.name, expectedName[platform]);
    assert.equal(claimStep.with?.path, 'native-build-claim.json');
    assert.equal(String(claimStep.with?.['retention-days']), '1');
    assert.equal(claimStep.with?.['compression-level'], 0);
  }
});

test('a fresh claim from another run skips the platform', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    claims: [claim(21, {}, {}, IOS_CLAIM), claim(22, {}, {}, ANDROID_CLAIM)],
  });
  assert.deepEqual(outputs, gateOutputs({}));
});

test('a stale claim does not skip the platform', () => {
  const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const { outputs } = runGateCli({
    eventName: 'push',
    claims: [
      claim(21, {}, { created_at: stale }, IOS_CLAIM),
      claim(22, {}, { created_at: stale }, ANDROID_CLAIM),
    ],
  });
  assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
});

test("a failed twin's claim does not skip the platform", () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    claims: [
      claim(21, { status: 'completed', conclusion: 'failure' }, {}, IOS_CLAIM),
      claim(22, { status: 'completed', conclusion: 'failure' }, {}, ANDROID_CLAIM),
    ],
  });
  assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
});

test('a claim from this run does not skip a re-run', () => {
  const owned = [claim(4555, {}, {}, IOS_CLAIM), claim(4555, {}, {}, ANDROID_CLAIM)];
  assert.deepEqual(
    runGateCli({ eventName: 'push', claims: owned, runId: '5555' }).outputs,
    gateOutputs({ ios: { need: true }, android: { need: true } })
  );
  assert.deepEqual(
    runGateCli({ eventName: 'push', claims: owned, runId: '5556' }).outputs,
    gateOutputs({})
  );
});

test('a claim from another event does not skip the platform', () => {
  // A dispatch claim must not cover a push run: the push that skipped could
  // leave main without a durable artifact, and a dispatch watcher would
  // wait for a run that builds nothing.
  const dispatchClaims = [
    claim(21, { event: 'workflow_dispatch', head_branch: 'feature/native' }, {}, IOS_CLAIM),
    claim(22, { event: 'workflow_dispatch', head_branch: 'feature/native' }, {}, ANDROID_CLAIM),
  ];
  assert.deepEqual(
    runGateCli({ eventName: 'push', claims: dispatchClaims }).outputs,
    gateOutputs({ ios: { need: true }, android: { need: true } })
  );
  // A push claim does cover a pull_request consumer: main publishes the
  // durable name the PR reuses.
  assert.deepEqual(
    runGateCli({
      claims: [claim(21, {}, {}, IOS_CLAIM), claim(22, {}, {}, ANDROID_CLAIM)],
    }).outputs,
    gateOutputs({})
  );
  // A pull_request claim never covers a push run.
  const prClaims = [
    claim(21, { event: 'pull_request' }, {}, IOS_CLAIM),
    claim(22, { event: 'pull_request' }, {}, ANDROID_CLAIM),
  ];
  assert.deepEqual(
    runGateCli({ eventName: 'push', claims: prClaims }).outputs,
    gateOutputs({ ios: { need: true }, android: { need: true } })
  );
});

test('a PR claim covers only its own pull request', () => {
  const prClaim = claim(31, { event: 'pull_request' }, {}, IOS_CLAIM);
  assert.deepEqual(
    runGateCli({ claims: [prClaim, claim(32, { event: 'pull_request' }, {}, ANDROID_CLAIM)] })
      .outputs,
    gateOutputs({})
  );
  assert.deepEqual(
    runGateCli({
      claims: [prClaim, claim(32, { event: 'pull_request' }, {}, ANDROID_CLAIM)],
      eventScope: { number: 6116, pull_request: { head: { repo: { id: 101 } } } },
    }).outputs,
    gateOutputs({ ios: { need: true }, android: { need: true } })
  );
});

test('a fresh claim skips the platform and queries the claim names', () => {
  const queried: string[] = [];
  const gate = decideNativeBuildGate({
    eventName: 'push',
    platform: 'all',
    prNumber: '',
    workflowHash: '',
    changedFiles: [],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: () => false,
    claimLookup: name => {
      queried.push(name);
      return true;
    },
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: false }, android: { need: false } },
  });
  assert.deepEqual(queried, [
    claimArtifactName('', 'ios', 'ioshash'),
    claimArtifactName('', 'android', 'androidhash'),
  ]);
});

test('a published artifact short-circuits the claim lookup', () => {
  let claims = 0;
  const gate = decideNativeBuildGate({
    eventName: 'push',
    platform: 'all',
    prNumber: '',
    workflowHash: '',
    changedFiles: [],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: () => true,
    claimLookup: () => {
      claims += 1;
      return false;
    },
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: false }, android: { need: false } },
  });
  assert.equal(claims, 0, 'a published artifact must not read claims');
});

test('the platform input limits the claim lookup to its platform', () => {
  const queried: string[] = [];
  const gate = decideNativeBuildGate({
    eventName: 'workflow_dispatch',
    platform: 'ios',
    prNumber: '',
    workflowHash: '',
    changedFiles: [],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: () => false,
    claimLookup: name => {
      queried.push(name);
      return false;
    },
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: true }, android: { need: false } },
  });
  assert.deepEqual(queried, [claimArtifactName('', 'ios', 'ioshash')]);
});
