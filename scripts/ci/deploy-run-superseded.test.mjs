import assert from 'node:assert/strict';
import test from 'node:test';

import { deployRunSuperseded } from './deploy-run-superseded.mjs';

const CURRENT_RUN_NUMBER = 100;
const BASE = {
  runNumber: CURRENT_RUN_NUMBER,
  repository: 'Kilo-Org/cloud',
  workflowFile: 'deploy-production.yml',
  eventName: 'schedule',
  token: 'test-token',
  apiBase: 'https://api.github.test',
};

function makeRun(overrides = {}) {
  return {
    id: 5001,
    run_number: CURRENT_RUN_NUMBER + 1,
    status: 'pending',
    event: 'schedule',
    head_branch: 'main',
    path: '.github/workflows/deploy-production.yml',
    repository: { full_name: 'Kilo-Org/cloud' },
    ...overrides,
  };
}

function respondWith(runs, { status = 200, json } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (status !== 200) {
      return {
        ok: false,
        status,
        async json() {
          throw new Error('body not read for a failed response');
        },
      };
    }
    return {
      ok: true,
      status,
      async json() {
        if (json) return json();
        return { total_count: runs.length, workflow_runs: runs };
      },
    };
  };
  return { fetchImpl, calls };
}

test('a newer waiting run on main supersedes a scheduled run', async () => {
  for (const status of ['pending', 'queued', 'waiting', 'requested']) {
    const { fetchImpl, calls } = respondWith([
      makeRun({ id: 6002, run_number: 101, status }),
      makeRun({ id: 6001, run_number: CURRENT_RUN_NUMBER, status: 'in_progress' }),
    ]);
    const result = await deployRunSuperseded(BASE, { fetchImpl });
    assert.deepEqual(result, {
      superseded: true,
      runId: 6002,
      runNumber: 101,
      checked: 2,
      waiting: 1,
    });
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      'https://api.github.test/repos/Kilo-Org/cloud/actions/workflows/deploy-production.yml/runs?branch=main&per_page=100&page=1'
    );
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token');
    assert.ok(calls[0].init.signal instanceof AbortSignal);
  }
});

test('a newer run only supersedes when it is waiting and on canonical main schedule or dispatch', async () => {
  for (const [scenario, run] of [
    ['older waiting run', makeRun({ run_number: CURRENT_RUN_NUMBER - 1 })],
    ['current run waiting', makeRun({ run_number: CURRENT_RUN_NUMBER })],
    ['newer completed run', makeRun({ status: 'completed' })],
    ['newer in-progress run', makeRun({ status: 'in_progress' })],
    ['newer run on another branch', makeRun({ head_branch: 'feature/queue' })],
    ['newer push run', makeRun({ event: 'push' })],
    ['newer workflow', makeRun({ path: '.github/workflows/ci.yml' })],
    ['newer run in another repository', makeRun({ repository: { full_name: 'fork/cloud' } })],
  ]) {
    const { fetchImpl } = respondWith([run]);
    const result = await deployRunSuperseded(BASE, { fetchImpl });
    assert.equal(result.superseded, false, scenario);
    assert.equal(result.runId, null, scenario);
    assert.equal(result.waiting, 0, scenario);
  }
});

test('a newer waiting workflow_dispatch run supersedes a scheduled run', async () => {
  const { fetchImpl } = respondWith([makeRun({ event: 'workflow_dispatch' })]);
  const result = await deployRunSuperseded(BASE, { fetchImpl });
  assert.equal(result.superseded, true);
  assert.equal(result.runNumber, CURRENT_RUN_NUMBER + 1);
});

test('a workflow_dispatch run is never superseded', async () => {
  const { fetchImpl, calls } = respondWith([makeRun()]);
  const result = await deployRunSuperseded(
    { ...BASE, eventName: 'workflow_dispatch' },
    { fetchImpl }
  );
  assert.deepEqual(result, {
    superseded: false,
    runId: null,
    runNumber: null,
    checked: 0,
    waiting: 0,
  });
  assert.equal(calls.length, 0);
});

test('API errors, HTTP failures, malformed JSON and invalid responses never supersede', async () => {
  const rejecting = async () => {
    throw new Error('network down');
  };
  assert.equal((await deployRunSuperseded(BASE, { fetchImpl: rejecting })).superseded, false);

  const failed = respondWith([makeRun()], { status: 500 });
  assert.equal(
    (await deployRunSuperseded(BASE, { fetchImpl: failed.fetchImpl })).superseded,
    false
  );

  const malformedJson = respondWith([], {
    json: () => {
      throw new SyntaxError('unexpected end of JSON');
    },
  });
  assert.equal(
    (await deployRunSuperseded(BASE, { fetchImpl: malformedJson.fetchImpl })).superseded,
    false
  );

  for (const response of [
    null,
    {},
    { workflow_runs: null },
    { workflow_runs: 'runs' },
    { workflow_runs: [null] },
    { workflow_runs: [{ ...makeRun(), id: undefined }] },
    { workflow_runs: [{ ...makeRun(), run_number: undefined }] },
    { workflow_runs: [{ ...makeRun(), status: undefined }] },
    { workflow_runs: [{ ...makeRun(), event: undefined }] },
    { workflow_runs: [{ ...makeRun(), head_branch: undefined }] },
    { workflow_runs: [{ ...makeRun(), path: undefined }] },
    { workflow_runs: [{ ...makeRun(), repository: undefined }] },
    { workflow_runs: [{ ...makeRun(), repository: {} }] },
  ]) {
    const { fetchImpl } = respondWith([], { json: () => response });
    assert.equal(
      (await deployRunSuperseded(BASE, { fetchImpl })).superseded,
      false,
      JSON.stringify(response)
    );
  }
});

test('invalid inputs and an expired deadline never supersede', async () => {
  for (const overrides of [
    { runNumber: '' },
    { runNumber: '0' },
    { runNumber: 'abc' },
    { repository: 'not a repository' },
    { workflowFile: '../deploy.yml' },
    { eventName: 'push' },
    { token: '' },
  ]) {
    const { fetchImpl, calls } = respondWith([makeRun()]);
    const result = await deployRunSuperseded({ ...BASE, ...overrides }, { fetchImpl });
    assert.equal(result.superseded, false, JSON.stringify(overrides));
    assert.equal(calls.length, 0, JSON.stringify(overrides));
  }
  const { fetchImpl, calls } = respondWith([makeRun()]);
  const expired = await deployRunSuperseded(BASE, {
    fetchImpl,
    deadlineMs: 0,
    now: () => 1,
  });
  assert.equal(expired.superseded, false);
  assert.equal(calls.length, 0);
});
