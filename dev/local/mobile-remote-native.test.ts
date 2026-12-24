import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  artifactName,
  assertSimulatorRuntimeSupports,
  parseNativeProducerJobs,
  parseNativeProducerRuns,
  parseRemoteBranchTip,
  pickDispatchedRun,
  producerPlatformEvidence,
  selectCompatibleProducer,
  type CompatibleProducerExpected,
  type NativeProducerJob,
  type NativeProducerRun,
  type ProducerPlatformEvidence,
} from './mobile-remote-native';
import {
  HEAD,
  OTHER,
  nativeArtifact,
  nativeName,
  repositoryId,
  trustedRun,
  withOfflineArtifacts,
  workflowId,
  workflowPath,
} from './mobile-remote-native.test-helpers';

test('ignores runs that already existed before the dispatch', () => {
  const before = new Set([10, 9]);
  const runs = [
    { databaseId: 10, headSha: HEAD },
    { databaseId: 9, headSha: HEAD },
  ];
  assert.equal(pickDispatchedRun(runs, before, HEAD), undefined);
});

test('takes the newest new run on this commit', () => {
  const before = new Set([9]);
  const runs = [
    { databaseId: 12, headSha: OTHER },
    { databaseId: 11, headSha: HEAD },
    { databaseId: 10, headSha: HEAD },
    { databaseId: 9, headSha: HEAD },
  ];
  assert.equal(pickDispatchedRun(runs, before, HEAD), 11);
});

test('artifact names stay hash-keyed per platform', () => {
  assert.equal(artifactName('ios', 'deadbeef'), 'mobile-native-ios-deadbeef');
  assert.equal(artifactName('android', 'deadbeef'), 'mobile-native-android-deadbeef');
});

test('accepts an artifact on a simulator runtime at least as new as its SDK', () => {
  assertSimulatorRuntimeSupports(
    { xcodeBuildVersion: '17F113', simulatorSdkVersion: '26.5' },
    '26.5'
  );
  assertSimulatorRuntimeSupports(
    { xcodeBuildVersion: '17F113', simulatorSdkVersion: '26.5' },
    '27.1'
  );
  assertSimulatorRuntimeSupports({ simulatorSdkVersion: '26' }, '26.0.1');
});

test('rejects an artifact whose SDK is newer than the simulator runtime', () => {
  assert.throws(
    () => assertSimulatorRuntimeSupports({ simulatorSdkVersion: '27.1' }, '26.5'),
    /cannot run on simulator runtime 26.5/
  );
  assert.throws(
    () => assertSimulatorRuntimeSupports({ simulatorSdkVersion: '26.10' }, '26.9'),
    /cannot run/
  );
});

test('rejects an artifact with no readable simulator SDK', () => {
  for (const toolchain of [
    null,
    {},
    { simulatorSdkVersion: 26.5 },
    { simulatorSdkVersion: 'beta' },
  ]) {
    assert.throws(() => assertSimulatorRuntimeSupports(toolchain, '27.1'), /cannot run/);
  }
});

const producerExpected: CompatibleProducerExpected = {
  repositoryId,
  workflowId,
  workflowPath,
  headSha: HEAD,
  branch: 'feature/native',
  defaultBranch: 'main',
};

function producerRun(overrides: Partial<NativeProducerRun> = {}): NativeProducerRun {
  return {
    id: 301,
    workflowId,
    path: workflowPath,
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    headSha: HEAD,
    headBranch: 'feature/native',
    repositoryId,
    headRepositoryId: repositoryId,
    ...overrides,
  };
}

const provenPlatform = (): ProducerPlatformEvidence => 'compatible';

function producerJob(
  name: string,
  status: string,
  conclusion: string | null = null
): NativeProducerJob {
  return { name, status, conclusion };
}

test('producer selection joins a queued or running dispatch on the same branch and commit', () => {
  for (const status of ['queued', 'in_progress']) {
    const selection = selectCompatibleProducer(
      [producerRun({ status })],
      producerExpected,
      provenPlatform
    );
    assert.deepEqual(selection, { kind: 'producer', run: producerRun({ status }) });
  }
  const push = producerRun({ event: 'push', headBranch: 'main' });
  assert.deepEqual(selectCompatibleProducer([push], producerExpected, provenPlatform), {
    kind: 'producer',
    run: push,
  });
});

test('producer selection rejects an incompatible commit, ref, event, or source', () => {
  const incompatible: Partial<NativeProducerRun>[] = [
    { headSha: OTHER },
    { headBranch: 'feature/other' },
    { event: 'push', headBranch: 'feature/native' },
    { event: 'pull_request' },
    { event: 'schedule' },
    { headRepositoryId: 999 },
    { repositoryId: 999 },
    { workflowId: 999 },
    { path: '.github/workflows/other.yml' },
  ];
  for (const overrides of incompatible) {
    assert.deepEqual(
      selectCompatibleProducer([producerRun(overrides)], producerExpected, provenPlatform),
      { kind: 'absent' },
      JSON.stringify(overrides)
    );
  }
  assert.deepEqual(selectCompatibleProducer([], producerExpected, provenPlatform), {
    kind: 'absent',
  });
});

test('producer selection accepts only a successful finished run and prefers an active one', () => {
  for (const conclusion of ['failure', 'cancelled', null]) {
    assert.deepEqual(
      selectCompatibleProducer(
        [producerRun({ status: 'completed', conclusion })],
        producerExpected,
        provenPlatform
      ),
      { kind: 'absent' },
      String(conclusion)
    );
  }
  const ready = producerRun({ id: 302, status: 'completed', conclusion: 'success' });
  assert.deepEqual(selectCompatibleProducer([ready], producerExpected, provenPlatform), {
    kind: 'producer',
    run: ready,
  });
  // A known failed run does not shadow an active producer behind it.
  const failed = producerRun({ id: 303, status: 'completed', conclusion: 'failure' });
  assert.deepEqual(
    selectCompatibleProducer([failed, ready, producerRun()], producerExpected, provenPlatform),
    { kind: 'producer', run: producerRun() }
  );
  assert.deepEqual(selectCompatibleProducer([failed, ready], producerExpected, provenPlatform), {
    kind: 'producer',
    run: ready,
  });
});

test('producer selection lets a proven platform win and never reads unknown as absent', () => {
  const wrongPlatform = producerRun({ id: 302 });
  const unknownPlatform = producerRun({ id: 303 });
  const compatible = producerRun({ id: 301 });
  const evidence = (run: NativeProducerRun): ProducerPlatformEvidence =>
    run.id === 301 ? 'compatible' : run.id === 302 ? 'incompatible' : 'unknown';
  // A wrong-platform or unknown candidate listed first does not shadow a
  // compatible producer behind it.
  assert.deepEqual(
    selectCompatibleProducer(
      [wrongPlatform, unknownPlatform, compatible],
      producerExpected,
      evidence
    ),
    { kind: 'producer', run: compatible }
  );
  assert.deepEqual(
    selectCompatibleProducer([wrongPlatform, unknownPlatform], producerExpected, evidence),
    { kind: 'unknown' }
  );
  assert.deepEqual(selectCompatibleProducer([wrongPlatform], producerExpected, evidence), {
    kind: 'absent',
  });
  // A failed run's unknown platform does not block the selection.
  const failedUnknown = producerRun({ id: 303, status: 'completed', conclusion: 'cancelled' });
  assert.deepEqual(
    selectCompatibleProducer([failedUnknown, wrongPlatform], producerExpected, evidence),
    { kind: 'absent' }
  );
});

test('producer platform evidence needs positive jobs proof for a manual dispatch', () => {
  const manual = producerRun();
  // Main push is known all-platform by the workflow, no jobs needed.
  assert.equal(
    producerPlatformEvidence(producerRun({ event: 'push', headBranch: 'main' }), [], 'android'),
    'compatible'
  );
  for (const status of ['queued', 'in_progress']) {
    assert.equal(
      producerPlatformEvidence(manual, [producerJob('android', status)], 'android'),
      'compatible'
    );
  }
  assert.equal(
    producerPlatformEvidence(manual, [producerJob('android', 'completed', 'success')], 'android'),
    'compatible'
  );
  assert.equal(
    producerPlatformEvidence(manual, [producerJob('android', 'completed', 'skipped')], 'android'),
    'incompatible'
  );
  // A queued run whose gate has not produced a platform job yet is unknown,
  // even when the other platform's job already exists — one platform job
  // per workflow must appear for the requested platform itself.
  for (const jobs of [
    [],
    [producerJob('gate', 'in_progress')],
    [producerJob('gate', 'completed', 'success'), producerJob('ios', 'in_progress')],
    [producerJob('android', 'in_progress'), producerJob('android', 'queued')],
    [
      producerJob('android', 'completed', 'success'),
      producerJob('android', 'completed', 'skipped'),
    ],
  ]) {
    assert.equal(
      producerPlatformEvidence(manual, jobs, 'android'),
      'unknown',
      JSON.stringify(jobs)
    );
  }
  // Evidence is per requested platform.
  assert.equal(
    producerPlatformEvidence(manual, [producerJob('ios', 'in_progress')], 'ios'),
    'compatible'
  );
});

test('producer listing parse fails closed on any unverifiable entry', () => {
  const apiRun = {
    id: 301,
    workflow_id: workflowId,
    path: workflowPath,
    event: 'workflow_dispatch',
    status: 'queued',
    conclusion: null,
    head_sha: HEAD,
    head_branch: 'feature/native',
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
  };
  assert.deepEqual(parseNativeProducerRuns({ workflow_runs: [apiRun] }), [
    producerRun({ status: 'queued' }),
  ]);
  for (const malformed of [
    { ...apiRun, id: '301' },
    { ...apiRun, head_branch: null },
    { ...apiRun, head_sha: 'abc' },
    { ...apiRun, repository: null },
    null,
  ]) {
    assert.throws(
      () => parseNativeProducerRuns({ workflow_runs: [apiRun, malformed] }),
      /Invalid native producer listing/,
      JSON.stringify(malformed)
    );
  }
  for (const listing of [null, {}, { workflow_runs: {} }, []]) {
    assert.throws(() => parseNativeProducerRuns(listing), /Invalid native producer listing/);
  }
});

test('producer jobs parse fails closed on malformed or foreign jobs evidence', () => {
  const apiJob = {
    id: 11,
    run_id: 301,
    name: 'android',
    status: 'in_progress',
    conclusion: null,
  };
  assert.deepEqual(parseNativeProducerJobs({ total_count: 1, jobs: [apiJob] }, 301), [
    producerJob('android', 'in_progress'),
  ]);
  for (const listing of [
    null,
    {},
    { total_count: 2, jobs: [apiJob] },
    { total_count: 1, jobs: [{ ...apiJob, run_id: 999 }] },
    { total_count: 1, jobs: [{ ...apiJob, name: '' }] },
    { total_count: 1, jobs: [null] },
  ]) {
    assert.throws(
      () => parseNativeProducerJobs(listing, 301),
      /Invalid native producer jobs listing/,
      JSON.stringify(listing)
    );
  }
});

test('remote branch tip parse accepts only the requested branch commit', () => {
  assert.equal(
    parseRemoteBranchTip(
      { ref: 'refs/heads/feature/native', object: { sha: HEAD, type: 'commit' } },
      'feature/native'
    ),
    HEAD
  );
  for (const input of [
    null,
    {},
    { ref: 'refs/heads/main', object: { sha: HEAD, type: 'commit' } },
    { ref: 'refs/heads/feature/native', object: { sha: HEAD, type: 'tag' } },
    { ref: 'refs/heads/feature/native', object: { sha: 'abc', type: 'commit' } },
    { ref: 'refs/heads/feature/native', object: null },
  ]) {
    assert.throws(
      () => parseRemoteBranchTip(input, 'feature/native'),
      /Invalid remote branch tip response/,
      JSON.stringify(input)
    );
  }
});

test('artifact lookup skips a newer fork artifact and retains the trusted main push', () => {
  const fork = nativeArtifact(402, 302);
  fork.created_at = '2026-10-28T00:00:00Z';
  fork.workflow_run.head_repository_id = 999;
  withOfflineArtifacts(
    [fork, nativeArtifact()],
    { 301: trustedRun(), 302: trustedRun(302) },
    invoke => {
      assert.deepEqual(
        JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`)),
        [
          {
            id: 401,
            name: nativeName,
            created_at: '2026-10-27T00:00:00Z',
            expires_at: '2027-01-25T00:00:00Z',
          },
        ]
      );
    }
  );
});

test('artifact lookup accepts a manual build on a same-repository feature branch', () => {
  const run = { ...trustedRun(), event: 'workflow_dispatch', head_branch: 'feature/native' };
  withOfflineArtifacts([nativeArtifact()], { 301: run }, invoke => {
    assert.equal(
      JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`))[0]?.id,
      401
    );
  });
});

test('artifact lookup rejects a manual build from another commit even when its source SHA matches the run', () => {
  const artifact = nativeArtifact();
  artifact.workflow_run.head_sha = OTHER;
  const run = {
    ...trustedRun(),
    event: 'workflow_dispatch',
    head_branch: 'feature/native',
    head_sha: OTHER,
  };
  withOfflineArtifacts([artifact], { 301: run }, invoke => {
    assert.deepEqual(
      JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`)),
      []
    );
  });
});

test('artifact lookup reuses a trusted main-push build across consumer commits', () => {
  const artifact = nativeArtifact();
  artifact.workflow_run.head_sha = OTHER;
  withOfflineArtifacts(
    [artifact],
    { 301: { ...trustedRun(), head_sha: OTHER, pull_requests: null } },
    invoke => {
      assert.equal(
        JSON.parse(invoke(`native.findNativeArtifacts(${JSON.stringify(nativeName)})`))[0]?.id,
        401
      );
    }
  );
});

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
