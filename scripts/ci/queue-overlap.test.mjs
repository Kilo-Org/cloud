import assert from 'node:assert/strict';
import test from 'node:test';

import {
  closureForFiles,
  decideOverlap,
  decideStaticDeferral,
  deferrableQueueJobs,
  isStaticGlobalFile,
  parseChain,
  parseMergeGroupHeadRef,
  staticJobNamesForGroups,
  testedBaseFromChangesLog,
  validatePrRun,
  validateProofJobs,
} from './queue-overlap.mjs';

const workspace = (name, dir, dependencies = {}) => ({
  name,
  dir,
  manifest: { dependencies, scripts: { test: 'vitest run' } },
});
const items = [
  workspace('@kilocode/db', 'packages/db'),
  workspace('@kilocode/trpc', 'packages/trpc', { '@kilocode/db': 'workspace:*' }),
  workspace('web', 'apps/web', { '@kilocode/db': 'workspace:*' }),
  workspace('leaf', 'services/leaf'),
  workspace('other', 'services/other'),
];
const graph = { items, references: [] };
const closure = files => closureForFiles(files, graph);
const decide = (entryFiles, otherFiles) =>
  decideOverlap({
    entryFiles,
    otherFiles,
    entryClosure: closure(entryFiles),
    otherClosure: closure(otherFiles),
  });

test('disjoint workspaces defer', () => {
  assert.equal(
    decide(['services/leaf/src/a.ts'], ['services/other/src/b.ts']).decision,
    'disjoint'
  );
});

test('direct overlap and same-file drift run static', () => {
  assert.equal(decide(['services/leaf/src/a.ts'], ['services/leaf/src/b.ts']).decision, 'overlap');
  assert.equal(decide(['README.md'], ['README.md']).decision, 'overlap');
  assert.equal(decide(['docs/guide.md'], ['docs/guide.md']).decision, 'overlap');
});

test('overlap through a dependency runs static', () => {
  assert.equal(decide(['apps/web/src/a.ts'], ['packages/db/src/b.ts']).decision, 'overlap');
});

test('global files on either side run static', () => {
  for (const file of [
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'package.json',
    'packages/db/package.json',
    'patches/foo.patch',
    '.github/workflows/other.yml',
    'scripts/lint-all.sh',
    'scripts/ci/queue-overlap.mjs',
    'packages/db/tsconfig.json',
    '.oxlintrc.json',
    'tools/oxlint/plugin.ts',
    'services/leaf/.oxfmtrc.json',
    '.gitattributes',
    'config/env/github.yaml',
  ]) {
    assert.ok(isStaticGlobalFile(file), file);
    assert.equal(decide(['services/leaf/src/a.ts'], [file]).decision, 'overlap', file);
    assert.equal(decide([file], ['services/leaf/src/a.ts']).decision, 'overlap', file);
  }
});

test('A and B overlapping keep the chain red; unrelated C against both can defer', () => {
  const a = decide(['packages/db/src/a.ts'], []);
  const b = decide(['apps/web/src/b.ts'], ['packages/db/src/a.ts']);
  const c = decide(['services/leaf/src/c.ts'], ['packages/db/src/a.ts', 'apps/web/src/b.ts']);
  assert.equal(a.decision, 'disjoint');
  assert.equal(b.decision, 'overlap');
  assert.equal(c.decision, 'disjoint');
  const queueJobs = ['format-check'];
  const entry = decision => ({
    decision,
    reasons: ['x'],
    requiredJobs: queueJobs,
    provenJobs: queueJobs,
  });
  assert.equal(
    decideStaticDeferral([entry('disjoint'), entry('overlap'), entry('disjoint')], queueJobs)
      .deferred,
    false
  );
  assert.equal(
    decideStaticDeferral([entry('disjoint'), entry('disjoint')], queueJobs).deferred,
    true
  );
});

test('an unattributed file selects all and overlaps', () => {
  assert.equal(decide(['services/leaf/src/a.ts'], ['unowned/root-file.ts']).decision, 'overlap');
});

test('merge group head refs name the last entry and its queue base', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(parseMergeGroupHeadRef(`refs/heads/gh-readonly-queue/main/pr-12-${sha}`), {
    number: 12,
    queueBaseSha: sha,
  });
  assert.equal(parseMergeGroupHeadRef('refs/heads/main'), null);
  assert.equal(
    parseMergeGroupHeadRef(`refs/heads/gh-readonly-queue/main/pr-12-${sha}-pr-13-${sha}`),
    null
  );
  assert.equal(parseMergeGroupHeadRef(undefined), null);
});

test('chain parsing walks first-parent squash commits and rejects other topology', () => {
  const base = '0'.repeat(39) + '1';
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const out = `${a}\t${base}\tfix(x): one (#11)\n${b}\t${a}\tfeat(y): two (#12)\n`;
  assert.deepEqual(parseChain(out, { baseSha: base, headSha: b }), [
    { sha: a, parentSha: base, number: 11 },
    { sha: b, parentSha: a, number: 12 },
  ]);
  assert.equal(
    parseChain(`${a}\t${base} ${b}\ttwo parents (#11)`, { baseSha: base, headSha: a }),
    null
  );
  assert.equal(parseChain(`${a}\t${base}\tno number`, { baseSha: base, headSha: a }), null);
  assert.equal(parseChain(`${a}\t${b}\twrong parent (#11)`, { baseSha: base, headSha: a }), null);
  assert.equal(parseChain(out, { baseSha: base, headSha: a }), null);
});

const headSha = 'b'.repeat(40);
const goodRun = {
  id: 42,
  event: 'pull_request',
  status: 'completed',
  conclusion: 'success',
  head_sha: headSha,
  path: '.github/workflows/ci.yml',
  repository: { full_name: 'Kilo-Org/cloud' },
  head_repository: { full_name: 'Kilo-Org/cloud' },
  pull_requests: [{ number: 7, head: { sha: headSha } }],
};
const validate = run => validatePrRun(run, { prNumber: 7, headSha });

test('a completed successful PR run for the exact head is a candidate proof', () => {
  assert.deepEqual(validate(goodRun), { status: 'proven', runId: 42 });
  assert.deepEqual(validate({ ...goodRun, pull_requests: [] }), { status: 'proven', runId: 42 });
});

test('unknown proof runs run static', () => {
  const cases = [
    ['missing run', null],
    ['fork head repo', { ...goodRun, head_repository: { full_name: 'fork/cloud' } }],
    ['other head sha', { ...goodRun, head_sha: 'd'.repeat(40) }],
    ['not success', { ...goodRun, conclusion: 'failure' }],
    ['not completed', { ...goodRun, status: 'in_progress' }],
    ['wrong event', { ...goodRun, event: 'merge_group' }],
    ['other PR linked', { ...goodRun, pull_requests: [{ number: 8, head: { sha: headSha } }] }],
  ];
  for (const [name, run] of cases) {
    assert.equal(validate(run).status, 'unknown', name);
  }
});

test('the tested base comes only from an unambiguous changes log', () => {
  const base = 'c'.repeat(40);
  const other = 'd'.repeat(40);
  const log = `2026 Resolved base_sha=${base}\n{"base": "${base}", "full": false}\n`;
  assert.equal(testedBaseFromChangesLog(log), base);
  assert.equal(
    testedBaseFromChangesLog(
      `Resolved base_sha=${base}\nResolved base_sha=${other}\n"base": "${base}"`
    ),
    null
  );
  assert.equal(testedBaseFromChangesLog(`Resolved base_sha=${base}\n"base": "${other}"`), null);
  assert.equal(testedBaseFromChangesLog('Resolved base_sha=<full>'), null);
  assert.equal(testedBaseFromChangesLog(''), null);
});

test('proof jobs must have run and succeeded, not skipped', () => {
  const required = ['format-check', 'typecheck (web)'];
  const job = (name, conclusion) => ({ name, status: 'completed', conclusion });
  assert.equal(
    validateProofJobs([job('format-check', 'success'), job('typecheck (web)', 'success')], required)
      .status,
    'proven'
  );
  assert.equal(
    validateProofJobs([job('format-check', 'success'), job('typecheck (web)', 'skipped')], required)
      .status,
    'unknown'
  );
  assert.equal(validateProofJobs([job('format-check', 'success')], required).status, 'unknown');
  assert.equal(
    validateProofJobs([job('format-check', 'failure'), job('typecheck (web)', 'success')], required)
      .status,
    'unknown'
  );
});

test('deferrable jobs are the static rows only, never build', () => {
  const jobs = deferrableQueueJobs({
    typecheckGroups: ['web', 'trpc'],
    lintGroups: ['packages', 'trpc'],
  });
  assert.deepEqual(
    jobs.map(job => job.name),
    ['format-check', 'typecheck (web)', 'trpc-checks', 'lint (packages)']
  );
  assert.deepEqual([...new Set(jobs.map(job => job.id))].sort(), [
    'format-check',
    'lint-groups',
    'trpc-checks',
    'typecheck-groups',
  ]);
  assert.ok(!jobs.some(job => job.id === 'build' || job.name === 'build'));
  assert.deepEqual(staticJobNamesForGroups({ typecheckGroups: ['web'], lintGroups: [] }), [
    'typecheck (web)',
  ]);
});

test('deferral needs every queue job proven by an entry that selected it', () => {
  const queue = ['format-check', 'typecheck (web)', 'lint (packages)'];
  const perEntry = [
    {
      decision: 'disjoint',
      requiredJobs: ['format-check', 'typecheck (web)'],
      provenJobs: ['format-check', 'typecheck (web)'],
    },
    {
      decision: 'disjoint',
      requiredJobs: ['format-check', 'lint (packages)'],
      provenJobs: ['format-check', 'lint (packages)'],
    },
  ];
  assert.equal(decideStaticDeferral(perEntry, queue).deferred, true);
  assert.equal(decideStaticDeferral(perEntry, [...queue, 'lint (services-1)']).deferred, false);
  assert.equal(decideStaticDeferral([{ decision: 'unknown', reason: 'x' }], queue).deferred, false);
  const unproven = [{ decision: 'disjoint', requiredJobs: queue, provenJobs: ['format-check'] }];
  assert.equal(decideStaticDeferral(unproven, queue).deferred, false);
});
