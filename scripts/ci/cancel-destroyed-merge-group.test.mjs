import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { load } from 'js-yaml';

import { wiringShardCommand, wiringSuites } from '../ci-wiring-suites.mjs';

const workflow = load(
  readFileSync(
    new URL('../../.github/workflows/cancel-destroyed-merge-group.yml', import.meta.url),
    'utf8'
  )
);
const ciWorkflow = load(
  readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
);
const SHA = 'a'.repeat(40);

function runCancelStep({ headSha = SHA, runId = '900', stubScript }) {
  const dir = mkdtempSync(join(tmpdir(), 'cancel-mg-'));
  const binDir = join(dir, 'bin');
  const logPath = join(dir, 'calls.log');
  try {
    const step = workflow.jobs.cancel.steps[0];
    const ghPath = join(dir, 'gh');
    writeFileSync(ghPath, `#!/usr/bin/env bash\nset -euo pipefail\n${stubScript}\n`);
    chmodSync(ghPath, 0o755);
    const result = spawnSync('bash', ['-c', step.run], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${binDir}:${process.env.PATH ?? ''}`,
        GITHUB_REPOSITORY: 'Kilo-Org/cloud',
        GITHUB_RUN_ID: runId,
        HEAD_SHA: headSha,
        CALL_LOG: logPath,
      },
    });
    let calls = [];
    try {
      calls = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
    } catch {
      calls = [];
    }
    return { ...result, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('cancel-destroyed-merge-group workflow contract and ci-wiring registration', () => {
  assert.deepEqual(workflow.on, { merge_group: { types: ['destroyed'] } });
  assert.deepEqual(workflow.permissions, { actions: 'write' });
  const job = workflow.jobs.cancel;
  assert.equal(job.if, undefined);
  assert.equal(job['timeout-minutes'], 5);
  assert.equal(
    job['runs-on'],
    "${{ (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || (github.event_name != 'pull_request' && github.repository == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL))) || (vars.RUNNER_DEFAULT_LABEL || 'blacksmith-2vcpu-ubuntu-2404') }}"
  );
  assert.equal(job.steps.length, 1);
  const step = job.steps[0];
  assert.equal(step.env.HEAD_SHA, '${{ github.event.merge_group.head_sha }}');
  assert.doesNotMatch(step.run, /\$\{\{/);
  assert.ok(ciWorkflow.jobs['ci-wiring'].steps.some(item => item.run === wiringShardCommand));
  assert.ok(wiringSuites.includes('scripts/ci/cancel-destroyed-merge-group.test.mjs'));
});

test('cancels active merge_group runs, skips self and completed runs, and tolerates HTTP 409', () => {
  const result = runCancelStep({
    stubScript: `
      if [[ "$1" == "api" && "$2" == "--paginate" ]]; then
        echo "$3" >> "$CALL_LOG"
        printf '%s\n' 101 102 103
        exit 0
      fi
      if [[ "$1" == "api" && "$2" == "-X" && "$3" == "POST" ]]; then
        echo "POST $4" >> "$CALL_LOG"
        if [[ "$4" == *"/102/cancel" ]]; then
          echo "gh: Cannot cancel a workflow run that is completed. (HTTP 409)" >&2
          exit 1
        fi
        exit 0
      fi
      exit 99
    `,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [
    `repos/Kilo-Org/cloud/actions/runs?head_sha=${SHA}&event=merge_group&per_page=100`,
    'POST repos/Kilo-Org/cloud/actions/runs/101/cancel',
    'POST repos/Kilo-Org/cloud/actions/runs/102/cancel',
    'POST repos/Kilo-Org/cloud/actions/runs/103/cancel',
  ]);
  assert.match(result.stdout, /Cancelled workflow run 101/);
  assert.match(result.stdout, /Workflow run 102 already completed/);
  assert.match(result.stdout, /Cancelled workflow run 103/);
});

test('jq filter selects active statuses and excludes GITHUB_RUN_ID and completed runs', () => {
  const step = workflow.jobs.cancel.steps[0];
  const jqMatch = step.run.match(/--jq '([^']+)'/);
  assert.ok(jqMatch, 'expected --jq filter in cancel step');
  const payload = JSON.stringify({
    workflow_runs: [
      { id: 101, status: 'queued' },
      { id: 102, status: 'in_progress' },
      { id: 103, status: 'waiting' },
      { id: 104, status: 'pending' },
      { id: 105, status: 'requested' },
      { id: 106, status: 'completed' },
      { id: 900, status: 'in_progress' },
    ],
  });
  const jqRes = spawnSync('jq', ['-r', jqMatch[1]], {
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_RUN_ID: '900' },
  });
  assert.equal(jqRes.status, 0, jqRes.stderr);
  assert.deepEqual(jqRes.stdout.trim().split('\n'), ['101', '102', '103', '104', '105']);
});

test('fails closed on missing/malformed HEAD_SHA and non-409 cancel errors', () => {
  const badSha = runCancelStep({
    headSha: '',
    stubScript: 'echo "SHOULD_NOT_RUN" >> "$CALL_LOG"; exit 0',
  });
  assert.notEqual(badSha.status, 0);
  assert.deepEqual(badSha.calls, []);

  const serverErr = runCancelStep({
    stubScript: `
      if [[ "$1" == "api" && "$2" == "--paginate" ]]; then
        printf '%s\\n' 201 202
        exit 0
      fi
      if [[ "$1" == "api" && "$2" == "-X" && "$3" == "POST" ]]; then
        echo "POST $4" >> "$CALL_LOG"
        if [[ "$4" == *"/201/cancel" ]]; then
          echo "gh: Internal Server Error (HTTP 500)" >&2
          exit 1
        fi
        exit 0
      fi
      exit 99
    `,
  });
  assert.notEqual(serverErr.status, 0);
  assert.match(serverErr.stderr, /HTTP 500/);
  assert.deepEqual(serverErr.calls, [
    'POST repos/Kilo-Org/cloud/actions/runs/201/cancel',
    'POST repos/Kilo-Org/cloud/actions/runs/202/cancel',
  ]);
  assert.match(serverErr.stdout, /Cancelled workflow run 202/);
});
