import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

import {
  NATIVE_WORKFLOW_PATH,
  decideNativeBuildGate,
  pullRequestArtifactPrefix,
} from './mobile-native-gate';
import { artifactName } from './mobile-remote-native';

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

const NATIVE_INPUTS = ['apps/mobile/**', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'patches/**'];

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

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
  ANDROID_ARTIFACT,
  IOS_ARTIFACT,
  artifact,
  gateOutputs,
  runGateCli,
} from './mobile-native-gate.test-helpers';
test('a pull request that changes a native input triggers the native build', () => {
  const { pull_request: pullRequest } = readWorkflow().on;
  for (const path of NATIVE_INPUTS) {
    assert.ok(
      pullRequest.paths.includes(path),
      `pull_request trigger is missing the native input ${path}`
    );
  }
  assert.ok(
    pullRequest.paths.includes(NATIVE_WORKFLOW_PATH),
    'pull_request trigger must still self-validate this workflow file'
  );
});

test('the push trigger keeps every native input', () => {
  const { push } = readWorkflow().on;
  for (const path of [...NATIVE_INPUTS, NATIVE_WORKFLOW_PATH]) {
    assert.ok(push.paths.includes(path), `push trigger is missing ${path}`);
  }
});

test('a superseded pull_request build is cancelled', () => {
  const workflow = readWorkflow();
  assert.equal(
    workflow.concurrency['cancel-in-progress'],
    "${{ github.event_name == 'pull_request' }}"
  );
  assert.equal(
    workflow.concurrency.group,
    "${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}"
  );
});

test('the gate reads the pull request changed files', () => {
  const workflow = readWorkflow();
  assert.equal(
    workflow.permissions['pull-requests'],
    'read',
    'listing a pull request changed files needs pull-requests: read'
  );
  assert.match(
    step(workflow.jobs.gate, 'decide').run ?? '',
    /mobile-native-gate\.ts/,
    'the gate must delegate the prefix and skip decision to mobile-native-gate.ts'
  );
});

test('a platform is skipped by the gate output it publishes', () => {
  const workflow = readWorkflow();
  assert.match(workflow.jobs.ios.if ?? '', /needs\.gate\.outputs\.need_ios == 'true'/);
  assert.match(workflow.jobs.android.if ?? '', /needs\.gate\.outputs\.need_android == 'true'/);
});

test('the gate installs only what its hash steps read, before it releases the heavy jobs', () => {
  const job = readWorkflow().jobs.gate;
  const decide = job.steps.indexOf(step(job, 'decide'));
  const filteredInstall = job.steps.findIndex(
    item =>
      item.run?.trim() ===
      'pnpm --filter kilocode-monorepo --filter kilo-app install --frozen-lockfile --ignore-scripts'
  );
  assert.ok(
    filteredInstall >= 0,
    'the gate must install the root project and the mobile app its Expo config comes from'
  );
  assert.ok(filteredInstall < decide, 'the filtered install must precede the hash and gate step');
  assert.ok(
    job.steps.every(item => item.run?.trim() !== 'pnpm install --frozen-lockfile'),
    'the gate must not pay the recursive workspace install both builds wait behind'
  );
});

test('each heavy job takes its own pull_request slot, the nativeHash slot elsewhere, and re-checks its artifact', () => {
  const workflow = readWorkflow();
  for (const platform of ['ios', 'android'] as const) {
    const job = workflow.jobs[platform];
    assert.deepEqual(job.concurrency, {
      group:
        `\${{ github.workflow }}-\${{ github.event_name }}-${platform}` +
        `-\${{ github.event_name == 'pull_request' && github.ref || needs.gate.outputs.${platform}_hash }}`,
      'cancel-in-progress': false,
    });
    const published = step(job, 'published');
    assert.match(
      published.run ?? '',
      /--published/,
      `${platform}: the job must re-check its artifact`
    );
    const from = job.steps.indexOf(published);
    const rootOnlyInstall = job.steps.findIndex(
      item =>
        item.run?.trim() ===
        'pnpm --filter kilocode-monorepo install --frozen-lockfile --ignore-scripts'
    );
    assert.ok(
      rootOnlyInstall >= 0 && rootOnlyInstall < from,
      `${platform}: the probe must follow a root-only install, or a duplicate pays the workspace install`
    );
    assert.ok(
      job.steps.slice(0, from).every(item => item.run?.trim() !== 'pnpm install --frozen-lockfile'),
      `${platform}: no workspace install may precede the probe`
    );
    assert.ok(
      job.steps.slice(from + 1).some(item => item.run?.trim() === 'pnpm install --frozen-lockfile'),
      `${platform}: a job that builds needs the workspace install after the probe`
    );
    for (const later of job.steps.slice(from + 1)) {
      assert.equal(
        later.if,
        "steps.published.outputs.published != 'true'",
        `${platform}: every step after the re-check must skip when another run published`
      );
    }
  }
});

test('only a pull request that edits the workflow file gets the PR prefix', () => {
  assert.equal(
    pullRequestArtifactPrefix({
      prNumber: '6115',
      workflowHash: 'abc12345',
      changedFiles: ['patches/react-native.patch', 'apps/mobile/package.json'],
    }),
    '',
    'a native input change must publish the plain name a host installs'
  );
  assert.equal(
    pullRequestArtifactPrefix({
      prNumber: '6115',
      workflowHash: 'abc12345',
      changedFiles: ['apps/mobile/package.json', NATIVE_WORKFLOW_PATH],
    }),
    'pr6115-abc12345-',
    'editing the workflow must stay out of the install namespace'
  );
});

test('a pull request whose artifacts exist costs one gate job and no macOS runner', () => {
  const queried: string[] = [];
  const gate = decideNativeBuildGate({
    eventName: 'pull_request',
    platform: 'all',
    prNumber: '6115',
    workflowHash: 'abc12345',
    changedFiles: ['apps/mobile/src/screen.tsx'],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: name => {
      queried.push(name);
      return true;
    },
    claimLookup: () => false,
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: false }, android: { need: false } },
  });
  assert.deepEqual(queried, [
    artifactName('ios', 'ioshash'),
    artifactName('android', 'androidhash'),
  ]);
});

test('a pull request that changes a native input builds under the plain name', () => {
  const queried: string[] = [];
  const gate = decideNativeBuildGate({
    eventName: 'pull_request',
    platform: 'all',
    prNumber: '6115',
    workflowHash: 'abc12345',
    changedFiles: ['patches/react-native.patch'],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: name => {
      queried.push(name);
      return false;
    },
    claimLookup: () => false,
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: true }, android: { need: true } },
  });
  assert.deepEqual(queried, [
    artifactName('ios', 'ioshash'),
    artifactName('android', 'androidhash'),
  ]);
});

test('a pull request that edits the workflow never publishes an installable name', () => {
  const queried: string[] = [];
  const gate = decideNativeBuildGate({
    eventName: 'pull_request',
    platform: 'all',
    prNumber: '6115',
    workflowHash: 'abc12345',
    changedFiles: [NATIVE_WORKFLOW_PATH],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: name => {
      queried.push(name);
      return false;
    },
    claimLookup: () => false,
  });
  assert.deepEqual(gate, {
    prefix: 'pr6115-abc12345-',
    platforms: { ios: { need: true }, android: { need: true } },
  });
  assert.deepEqual(queried, [
    `pr6115-abc12345-${artifactName('ios', 'ioshash')}`,
    `pr6115-abc12345-${artifactName('android', 'androidhash')}`,
  ]);
});

test('a push always publishes the plain, installable name', () => {
  const gate = decideNativeBuildGate({
    eventName: 'push',
    platform: 'all',
    prNumber: '',
    workflowHash: '',
    changedFiles: [NATIVE_WORKFLOW_PATH],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: () => false,
    claimLookup: () => false,
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: true }, android: { need: true } },
  });
});

test('a push run skips an existing trusted artifact', () => {
  const gate = decideNativeBuildGate({
    eventName: 'push',
    platform: 'all',
    prNumber: '',
    workflowHash: '',
    changedFiles: [],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: () => true,
    claimLookup: () => false,
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: false }, android: { need: false } },
  });
});

test('the platform input gates a single platform and skips its artifact lookup', () => {
  const queried: string[] = [];
  const gate = decideNativeBuildGate({
    eventName: 'workflow_dispatch',
    platform: 'ios',
    prNumber: '',
    workflowHash: '',
    changedFiles: [],
    iosHash: 'ioshash',
    androidHash: 'androidhash',
    lookup: name => {
      queried.push(name);
      return false;
    },
    claimLookup: () => false,
  });
  assert.deepEqual(gate, {
    prefix: '',
    platforms: { ios: { need: true }, android: { need: false } },
  });
  assert.deepEqual(queried, [artifactName('ios', 'ioshash')]);
});
test('the gate CLI skips both platforms and keeps the plain name when artifacts exist', () => {
  const { outputs, ghLog } = runGateCli({
    changedFiles: ['patches/react-native.patch', 'apps/mobile/app.config.ts'],
    artifacts: [artifact(11, {}, IOS_ARTIFACT), artifact(12, {}, ANDROID_ARTIFACT)],
  });
  assert.deepEqual(outputs, gateOutputs({}));
  assert.ok(ghLog.includes('name=mobile-native-ios-ioshash'), ghLog);
  assert.ok(ghLog.includes('name=mobile-native-android-androidhash'), ghLog);
});

test('a push run reuses a trusted main-push artifact', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    artifacts: [artifact(11, {}, IOS_ARTIFACT), artifact(12, {}, ANDROID_ARTIFACT)],
  });
  assert.deepEqual(outputs, gateOutputs({}));
});

test('a workflow_dispatch run reuses a manual artifact from the consumer SHA', () => {
  const { outputs } = runGateCli({
    eventName: 'workflow_dispatch',
    artifacts: [
      artifact(11, { event: 'workflow_dispatch', head_branch: 'feature/native' }, IOS_ARTIFACT),
      artifact(12, { event: 'workflow_dispatch', head_branch: 'feature/native' }, ANDROID_ARTIFACT),
    ],
  });
  assert.deepEqual(outputs, gateOutputs({}));
});

test('the gate CLI keeps an edited workflow out of the installed namespace', () => {
  const workflowHash = createHash('sha256')
    .update(fs.readFileSync(path.join(repoRoot, NATIVE_WORKFLOW_PATH)))
    .digest('hex')
    .slice(0, 8);
  const { outputs, ghLog } = runGateCli({
    changedFiles: ['patches/react-native.patch', NATIVE_WORKFLOW_PATH],
  });
  assert.deepEqual(
    outputs,
    gateOutputs({
      prefix: `pr6115-${workflowHash}-`,
      ios: { need: true },
      android: { need: true },
    })
  );
  assert.match(ghLog, new RegExp(`name=pr6115-${workflowHash}-mobile-native-ios-ioshash`));
  assert.doesNotMatch(ghLog, /artifacts\?name=mobile-native-ios-ioshash/);
});

test('the published check reports a trusted artifact to a waiting job', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    published: 'mobile-native-ios-ioshash',
    artifacts: [artifact(12)],
  });
  assert.deepEqual(outputs, { published: 'true' });
});

test('the published check accepts a trusted artifact for a pull_request job', () => {
  const { outputs } = runGateCli({
    eventName: 'pull_request',
    published: 'mobile-native-ios-ioshash',
    artifacts: [artifact(11)],
  });
  assert.deepEqual(outputs, { published: 'true' });
});

test('the published check reports missing when nothing is published', () => {
  const { outputs } = runGateCli({
    eventName: 'pull_request',
    published: 'mobile-native-ios-ioshash',
  });
  assert.deepEqual(outputs, { published: 'false' });
});

test('a failing artifact lookup makes the heavy job build', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    published: 'mobile-native-ios-ioshash',
    failLookups: true,
  });
  assert.deepEqual(outputs, { published: 'false' });
});

test('a failing artifact lookup makes the gate build', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    failLookups: true,
  });
  assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
});

test('a push gate rejects a pull-request artifact', () => {
  const { outputs } = runGateCli({
    eventName: 'push',
    artifacts: [artifact(11, { event: 'pull_request' })],
  });
  assert.deepEqual(outputs, gateOutputs({ ios: { need: true }, android: { need: true } }));
});
