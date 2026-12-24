import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  OTHER,
  androidProducerJobs,
  dispatchedApiRun,
  fetchScenarioApk,
  iosOnlyProducerJobs,
  nativeArtifact,
  producerApiRun,
  withProducerScenario,
} from './mobile-remote-native.test-helpers';

test('fetch joins an in-progress compatible producer and dispatches nothing', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: producerApiRun() },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'success' }) },
      jobs: { 301: androidProducerJobs() },
      artifactsAfterProducer: [nativeArtifact(401, 301)],
    },
    (invoke, log, dir) => {
      const target = path.join(dir, 'Kilo-remote.apk');
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), target);
      assert.equal(fs.readFileSync(target, 'utf8'), 'apk-bytes');
      assert.match(log(), /\["run","watch","301"/);
      assert.doesNotMatch(log(), /\["workflow","run"|cancel/);
      assert.match(log(), /artifacts\/401\/zip/);
    }
  );
});

test('fetch retries a transient producer lookup failure, then joins the producer', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun({ status: 'queued' })],
      runsBefore: { 301: producerApiRun({ status: 'queued' }) },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'success' }) },
      jobs: { 301: androidProducerJobs(301, 'queued') },
      artifactsAfterProducer: [nativeArtifact(401, 301)],
      producerLookupFailures: 1,
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["run","watch","301"/);
      assert.doesNotMatch(log(), /\["workflow","run"/);
    }
  );
});

test('fetch stops without dispatch when producer lookup remains unavailable', () => {
  withProducerScenario(
    { producerRuns: [producerApiRun()], runsBefore: {}, runsAfter: {}, producerLookupFailures: 3 },
    (invoke, log, dir) => {
      assert.equal(fetchScenarioApk(invoke, dir), 'undefined');
      assert.doesNotMatch(log(), /\["workflow","run"|\["run","watch"|\/zip/);
      assert.equal(fs.existsSync(path.join(dir, 'Kilo-remote.apk')), false);
    }
  );
});

test('fetch reuses a ready producer without watching or dispatching', () => {
  const ready = producerApiRun({ status: 'completed', conclusion: 'success' });
  withProducerScenario(
    {
      producerRuns: [ready],
      runsBefore: { 301: ready },
      runsAfter: { 301: ready },
      jobs: { 301: androidProducerJobs(301, 'completed', 'success') },
      artifactsAfterFirstLookup: [nativeArtifact(401, 301)],
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.doesNotMatch(log(), /\["run","watch"|\["workflow","run"/);
      assert.match(log(), /artifacts\/401\/zip/);
    }
  );
});

test('fetch dispatch after a joined producer fails never downloads its artifact', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: producerApiRun() },
      runsAfter: {
        301: producerApiRun({ status: 'completed', conclusion: 'failure' }),
        999: dispatchedApiRun(),
      },
      jobs: { 301: androidProducerJobs() },
      artifactsAfterProducer: [nativeArtifact(401, 301)],
      artifactsAfterDispatch: [nativeArtifact(401, 301), nativeArtifact(402, 999)],
      watchExitCodes: { 301: 1 },
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["workflow","run"/);
      assert.match(log(), /artifacts\/402\/zip/);
      assert.doesNotMatch(log(), /artifacts\/401\/zip|cancel/);
    }
  );
});

test('fetch dispatches when the only producer is for another commit', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun({ head_sha: OTHER })],
      runsBefore: {},
      runsAfter: { 999: dispatchedApiRun() },
      artifactsAfterDispatch: [nativeArtifact(402, 999)],
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["workflow","run"/);
      assert.doesNotMatch(log(), /\["run","watch","301"/);
      assert.match(log(), /artifacts\/402\/zip/);
    }
  );
});

test('fetch does not join a newer iOS-only producer and is not shadowed by it', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun({ id: 302, status: 'queued' }), producerApiRun()],
      runsBefore: { 301: producerApiRun(), 302: producerApiRun({ id: 302, status: 'queued' }) },
      runsAfter: { 301: producerApiRun({ status: 'completed', conclusion: 'success' }) },
      jobs: { 301: androidProducerJobs(), 302: iosOnlyProducerJobs(302) },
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

test('fetch dispatches when the only producer is proven iOS-only', () => {
  withProducerScenario(
    {
      producerRuns: [producerApiRun()],
      runsBefore: { 301: producerApiRun() },
      runsAfter: { 999: dispatchedApiRun() },
      jobs: { 301: iosOnlyProducerJobs(301) },
      artifactsAfterDispatch: [nativeArtifact(402, 999)],
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["workflow","run"/);
      assert.doesNotMatch(log(), /\["run","watch","301"/);
      assert.match(log(), /artifacts\/402\/zip/);
    }
  );
});

test('fetch joins a main push producer without jobs evidence', () => {
  const push = { event: 'push', head_branch: 'main' };
  withProducerScenario(
    {
      producerRuns: [producerApiRun(push)],
      runsBefore: { 301: producerApiRun(push) },
      runsAfter: { 301: producerApiRun({ ...push, status: 'completed', conclusion: 'success' }) },
      artifactsAfterProducer: [nativeArtifact(401, 301)],
    },
    (invoke, log, dir) => {
      assert.equal(JSON.parse(fetchScenarioApk(invoke, dir)), path.join(dir, 'Kilo-remote.apk'));
      assert.match(log(), /\["run","watch","301"/);
      assert.doesNotMatch(log(), /\["workflow","run"|\/jobs\?/);
    }
  );
});
