import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  androidProducerJobs,
  fetchScenarioApk,
  nativeArtifact,
  producerApiJob,
  producerApiRun,
  withProducerScenario,
} from './mobile-remote-native.test-helpers';

test('fetch stops without dispatch while a queued manual producer platform is unproven', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun({ status: 'queued' })],
      runsBefore: { 301: producerApiRun({ status: 'queued' }) },
      runsAfter: {},
      // The gate has not decided yet, so no platform job exists to prove
      // this queued manual run builds Android.
      jobs: { 301: [producerApiJob(301, 'gate', 'queued')] },
    },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","watch"|\/zip|cancel/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch stops without dispatch on a malformed producer listing entry', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun(), { id: 'not-a-run' }],
      runsBefore: {},
      runsAfter: {},
      jobs: { 301: androidProducerJobs() },
    },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","watch"|\/zip|cancel/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch stops without dispatch on malformed producer detail', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: {} },
      runsAfter: {},
      jobs: { 301: androidProducerJobs() },
    },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","watch"|\/zip|cancel/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch rediscovers an older producer after the joined producer fails', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun({ id: 302 }), producerApiRun()],
      runsBefore: { 301: producerApiRun(), 302: producerApiRun({ id: 302 }) },
      runsAfter: {
        301: producerApiRun({ status: 'completed', conclusion: 'success' }),
        302: producerApiRun({ id: 302, status: 'completed', conclusion: 'failure' }),
      },
      jobs: { 301: androidProducerJobs(), 302: androidProducerJobs(302) },
      // The failed run's claimed artifact is listed first; only the
      // successful older producer's artifact may download.
      artifactsAfterProducer: [nativeArtifact(402, 302), nativeArtifact(401, 301)],
      watchExitCodes: { 302: 1 },
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["run","watch","302"/);
      assert.match(log(), /\["run","watch","301"/);
      assert.doesNotMatch(log(), /\["workflow","run"|cancel/);
      assert.match(log(), /artifacts\/401\/zip/);
      assert.doesNotMatch(log(), /artifacts\/402\/zip/);
    }
  );
});

test('fetch reuses the artifact when the watch fails but the producer succeeded', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: producerApiRun() },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'success' }) },
      jobs: { 301: androidProducerJobs() },
      artifactsAfterProducer: [nativeArtifact(401, 301)],
      // The watcher itself exits nonzero (timeout/network) even though
      // the run completes successfully behind it.
      watchExitCodes: { 301: 1 },
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["run","watch","301"/);
      assert.doesNotMatch(log(), /\["workflow","run"|cancel/);
      assert.match(log(), /artifacts\/401\/zip/);
    }
  );
});

test('fetch stops without dispatch when the local ref advances during the join', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: producerApiRun() },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'failure' }) },
      jobs: { 301: androidProducerJobs() },
      watchExitCodes: { 301: 1 },
      advanceLocalAfterWatch: true,
    },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","list"|\/zip|cancel/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch stops without dispatch when the remote tip advances during the join', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: producerApiRun() },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'failure' }) },
      jobs: { 301: androidProducerJobs() },
      watchExitCodes: { 301: 1 },
      advanceRemoteAfterWatch: true,
    },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.match(log(), /git\/ref\/heads\/feature\/native/);
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","list"|\/zip|cancel/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch stops without dispatch on an unverifiable remote tip response', () => {
  withProducerScenario(
    {
      producerRuns: [],
      runsBefore: {},
      runsAfter: {},
      remoteTipResponse: {},
    },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.equal(log().split('git/ref/heads/').length - 1, 3, 'bounded tip reads are retried');
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","list"|\/zip|cancel/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch re-evaluates remaining candidates when the picked producer just failed', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun({ id: 302 }), producerApiRun()],
      // Detail reads (before any watch) show the newest producer already
      // failed; the older active producer behind it must be joined instead
      // of declaring the producer absent.
      runsBefore: {
        301: producerApiRun(),
        302: producerApiRun({ id: 302, status: 'completed', conclusion: 'failure' }),
      },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'success' }) },
      jobs: { 301: androidProducerJobs(), 302: androidProducerJobs(302) },
      artifactsAfterProducer: [nativeArtifact(401, 301)],
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["run","watch","301"/);
      assert.doesNotMatch(log(), /\["run","watch","302"|\["workflow","run"|cancel/);
      assert.match(log(), /artifacts\/401\/zip/);
    }
  );
});
