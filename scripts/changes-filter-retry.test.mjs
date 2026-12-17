import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import { loadFilters } from './ci/match-path-filters.mjs';

// ci.yml evaluates every path filter locally from `git diff` through
// scripts/ci/match-path-filters.mjs + scripts/ci/ci-path-filters.json instead
// of calling dorny/paths-filter against the GitHub API. This suite pins that
// wiring: no dorny/paths-filter step remains in ci.yml, every manifest filter
// publishes a `steps.filters.outputs.<name>` job output, and base resolution
// + main tree-SHA reuse run before filter evaluation.

function readChangesJob() {
  const workflow = load(
    readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  return workflow.jobs.changes;
}

function validate(job) {
  for (const step of job.steps) {
    assert.ok(
      !String(step.uses ?? '').startsWith('dorny/paths-filter'),
      `changes: unexpected dorny/paths-filter step (${step.id ?? step.name})`
    );
  }
  const reuse = job.steps.find(item => item.id === 'main_reuse');
  const base = job.steps.find(item => item.id === 'base');
  const filters = job.steps.find(item => item.id === 'filters');
  assert.ok(reuse, 'changes: main_reuse step is missing');
  assert.ok(base, 'changes: base resolution step is missing');
  assert.ok(filters, 'changes: local filters step is missing');
  assert.ok(
    job.steps.indexOf(reuse) < job.steps.indexOf(base) &&
      job.steps.indexOf(base) < job.steps.indexOf(filters),
    'changes: main_reuse -> base -> filters must run in order'
  );
  assert.match(filters.run ?? '', /scripts\/ci\/match-path-filters\.mjs/);
  assert.equal(filters.env?.BASE_SHA, '${{ steps.base.outputs.base_sha }}');
  assert.equal(filters.env?.MAIN_REUSED, '${{ steps.main_reuse.outputs.reused }}');

  for (const name of Object.keys(loadFilters())) {
    assert.equal(
      job.outputs[name],
      `\${{ steps.filters.outputs.${name} }}`,
      `changes: output ${name} must publish the local filter result`
    );
  }
}

test('ci.yml evaluates every path filter locally without GitHub API calls', () => {
  validate(readChangesJob());
});

test('changes rejects missing outputs or re-introduced dorny/paths-filter', () => {
  const missing = readChangesJob();
  delete missing.outputs.wiring;
  assert.throws(() => validate(missing), assert.AssertionError);

  const apiStep = readChangesJob();
  apiStep.steps.push({ id: 'filter', uses: 'dorny/paths-filter@v4' });
  assert.throws(() => validate(apiStep), assert.AssertionError);
});
