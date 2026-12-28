import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  WIRING_SHARD_COUNT,
  wiringCommand,
  wiringShardCommand,
  wiringSuites,
} from './ci-wiring-suites.mjs';

const rootPath = '.github/workflows/ci.yml';
const mobilePath = '.github/workflows/kilo-app-ci.yml';
const checkPath = 'scripts/stacked-ci.test.mjs';
// The path families the mobile change-detection grep must recognise. The PR
// admission and the `push` trigger carry no filter, so this grep is the only
// thing that gates the suite; a dropped or mistyped family silently reports
// `mobile=false` and skips every required check, so it must be pinned.
const mobilePathFragments = [
  /apps\/mobile\//,
  /packages\/app-shared\//,
  /packages\/event-service\//,
  /packages\/notifications\//,
  /packages\/cloud-agent-sdk\//,
  // The app's oxlint configs load the plugins from tools/oxlint, so a plugin
  // change must run the app's own lint and i18n checks.
  /tools\/oxlint\//,
  /pnpm-lock\\?\.yaml/,
  /kilo-app-ci\\?\.yml/,
  // Path-qualified: a bare `/ci\\?\.yml/` also matches the `kilo-app-ci.yml`
  // alternative above, so dropping the root-workflow family would go unnoticed.
  /\.github\/workflows\/ci\\?\.yml/,
  /stacked-ci\\?\.test\\?\.mjs/,
  /scripts\/ci\/resolve-base-sha\\?\.mjs/,
  /scripts\/ci\/trpc-program-probe\\?\.mjs/,
  /scripts\/ci\/trpc-program-probe\\?\.test\\?\.mjs/,
  /scripts\/trpc-declaration-key\\?\.mjs/,
  /scripts\/build-key-inputs\\?\.mjs/,
  /scripts\/affected-workspaces\\?\.mjs/,
  /scripts\/ci-wiring-suites\\?\.mjs/,
  /scripts\/validate\\?\.mjs/,
  /scripts\/check-pnpm\\?\.mjs/,
  /scripts\/prepare\\?\.sh/,
  /package\\?\.json/,
  /patches\//,
  /\.pnpmfile\\?\.cjs/,
  /pnpm-workspace\\?\.yaml/,
  /\.npmrc/,
  /\.github\/actions\/trpc-declarations\//,
];

// Path families the notifications catalog audit reads that no mobile family
// selects: the audit scans the services tree beside the push package, and the
// checker itself lives in the second family. A dropped family would publish
// `catalogs=false` and let an undefined push key pass CI.
const catalogPathFragments = [/services\//, /tools\/i18n\//];

function readWorkflows() {
  return [rootPath, mobilePath].map(path =>
    load(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'))
  );
}

function admits(workflow, event, base, files) {
  if (!(event in workflow.on)) return false;
  const trigger = workflow.on[event] ?? {};
  if (trigger.branches && !trigger.branches.some(pattern => matchesGlob(base, pattern)))
    return false;
  if (trigger['branches-ignore']?.some(pattern => matchesGlob(base, pattern))) return false;
  if (
    trigger.paths &&
    !files.some(file => trigger.paths.some(pattern => matchesGlob(file, pattern)))
  )
    return false;
  return (
    !trigger['paths-ignore'] ||
    files.some(file => !trigger['paths-ignore'].some(pattern => matchesGlob(file, pattern)))
  );
}

// The job runs exactly when a path its suites read changed. A run that changes
// no workflow, action, script or manifest cannot change what this check decides,
// and the required `test` fan-in passes a skipped job, so the gate itself must be
// exact: a wider skip, or a different output, would drop the admission silently.
const wiringGate = { needs: 'changes', if: "needs.changes.outputs.wiring == 'true'" };

function validateCheck(workflow, jobName) {
  const job = workflow.jobs[jobName];
  assert.deepEqual(
    { needs: job.needs, if: job.if },
    wiringGate,
    `${jobName}: the check must run exactly when the changes job reports a wiring change`
  );
  assert.equal(job['continue-on-error'], undefined, `${jobName}: check failure must fail the job`);
  assert.equal(
    job.name,
    `${jobName} (\${{ matrix.shard }}/${WIRING_SHARD_COUNT})`,
    `${jobName}: each shard reports under its own check name`
  );
  assert.deepEqual(
    job.strategy,
    {
      'fail-fast': false,
      matrix: { shard: Array.from({ length: WIRING_SHARD_COUNT }, (_value, index) => index + 1) },
    },
    `${jobName}: one matrix leg per shard and no leg cancels another`
  );
  const steps = job.steps;
  // One step runs the shared shard command verbatim, so splitting the suite
  // back into per-file steps, or dropping or reordering a suite, fails here.
  const checks = steps.filter(step => step.run === wiringShardCommand);
  assert.equal(checks.length, 1, `${jobName}: run the check exactly once`);
  const step = checks[0];
  assert.deepEqual(
    step.env,
    { SHARD: '${{ matrix.shard }}/${{ strategy.job-total }}' },
    `${jobName}: the shard and the leg count reach the runner through the step env`
  );
  assert.equal(step.if, undefined, `${jobName}: check step must be unconditional`);
  assert.equal(
    step['continue-on-error'],
    undefined,
    `${jobName}: check failure must not be ignored`
  );
  assert.equal(
    step['working-directory'] ??
      job.defaults?.run?.['working-directory'] ??
      workflow.defaults?.run?.['working-directory'] ??
      '.',
    '.',
    `${jobName}: check must run from the repository root`
  );
  const installIndex = steps.findIndex(item => /\bpnpm\b.*\binstall\b/.test(item.run ?? ''));
  const checkIndex = steps.indexOf(step);
  assert.ok(installIndex >= 0 && installIndex < checkIndex, `${jobName}: install before the check`);
  // No job waits for the check job, so only the required `test` fan-in makes
  // a broken admission block the merge.
  assert.ok(
    [workflow.jobs.test?.needs ?? []].flat().includes(jobName),
    `${jobName}: the required test job must need the check job`
  );
}

function validateMobileDetect(mobile) {
  const detect = mobile.jobs['mobile-changes'].steps.find(item => item.id === 'detect');
  assert.deepEqual(detect.env, {
    PR_BASE_SHA: '${{ github.event.pull_request.base.sha }}',
    MERGE_GROUP_BASE_SHA: '${{ github.event.merge_group.base_sha }}',
    MERGE_GROUP_BASE_REF: '${{ github.event.merge_group.base_ref }}',
    PUSH_BEFORE_SHA: '${{ github.event.before }}',
    MAIN_REUSED: '${{ steps.main_reuse.outputs.reused }}',
    FORCE_FULL: '${{ inputs.force_full }}',
  });
  assert.ok(!detect.run.includes('${{'), 'mobile change detection must read event values from env');
  for (const fragment of mobilePathFragments) {
    assert.match(
      detect.run ?? '',
      fragment,
      `mobile change-detection step must recognise ${fragment}`
    );
  }
  for (const fragment of catalogPathFragments) {
    assert.match(detect.run ?? '', fragment, `catalog path detection must recognise ${fragment}`);
  }
}

function validate(root, mobile) {
  for (const workflow of [root, mobile]) {
    assert.ok('pull_request' in workflow.on, 'pull_request must be enabled');
    const trigger = workflow.on.pull_request ?? {};
    assert.equal(trigger.branches, undefined, 'pull_request must admit every base');
    assert.equal(trigger['branches-ignore'], undefined, 'pull_request must not exclude bases');
    assert.deepEqual(workflow.on.push.branches, ['main'], 'push must remain main-only');
    assert.equal(workflow.on.push['branches-ignore'], undefined);
  }
  assert.equal(root.on.pull_request?.paths, undefined, 'root admission must not filter paths');
  assert.equal(root.on.pull_request?.['paths-ignore'], undefined);
  assert.equal(
    mobile.on.pull_request?.paths,
    undefined,
    'mobile admission must not filter paths: a required suite check must report on every PR'
  );
  assert.equal(mobile.on.pull_request?.['paths-ignore'], undefined);
  assert.deepEqual(root.permissions, { contents: 'read' });
  assert.deepEqual(root.jobs.changes.permissions, {
    contents: 'read',
    actions: 'read',
    'pull-requests': 'read',
  });
  assert.deepEqual(mobile.permissions, { contents: 'read' });
  assert.ok('workflow_call' in mobile.on, 'mobile release caller must remain enabled');
  assert.equal(
    mobile.on.push.paths,
    undefined,
    'push must not filter by path: the required suite checks must report on every main push'
  );
  assert.equal(mobile.on.push['paths-ignore'], undefined);
  validateCheck(root, 'ci-wiring');
  validateMobileDetect(mobile);
}

test('both live workflows validate triggers and unconditional check invocations', () => {
  validate(...readWorkflows());
});

for (const base of ['main', 'stack/level-one', 'arbitrary/parent-42']) {
  for (const file of [rootPath, mobilePath, checkPath, 'apps/mobile/src/app/_layout.tsx']) {
    test(`isolated ${file} admits both workflows on ${base}`, () => {
      for (const workflow of readWorkflows()) {
        assert.equal(admits(workflow, 'pull_request', base, [file]), true);
      }
    });
  }
}

test('mobile admits every PR and every main push, stays main-only on push', () => {
  const [root, mobile] = readWorkflows();
  for (const file of [mobilePath, 'apps/mobile/src/app/_layout.tsx', 'README.md']) {
    assert.equal(admits(mobile, 'pull_request', 'stack/parent', [file]), true);
    assert.equal(admits(mobile, 'push', 'main', [file]), true);
    assert.equal(admits(mobile, 'push', 'stack/parent', [file]), false);
  }
  assert.equal(admits(root, 'push', 'stack/parent', [rootPath]), false);
});

test('mobile catches an isolated root main-only regression on a stacked base', () => {
  const [root, mobile] = readWorkflows();
  root.on.pull_request = { branches: ['main'] };
  assert.equal(admits(root, 'pull_request', 'stack/parent', [rootPath]), false);
  assert.equal(admits(mobile, 'pull_request', 'stack/parent', [rootPath]), true);
  assert.throws(() => validate(root, mobile), /pull_request must admit every base/);
});

for (const [index, jobName] of [[0, 'ci-wiring']]) {
  for (const defect of [
    'missing',
    'conditional-step',
    'conditional-job',
    'ungated',
    'ignored',
    'directory',
    'before-install',
    'not-required',
    'fail-fast',
    'missing-shard',
  ]) {
    test(`${jobName} rejects a ${defect} check`, () => {
      const workflows = readWorkflows();
      const job = workflows[index].jobs[jobName];
      const checkIndex = job.steps.findIndex(step => step.run === wiringShardCommand);
      const check = job.steps[checkIndex];
      if (defect === 'missing') job.steps.splice(checkIndex, 1);
      if (defect === 'conditional-step') check.if = 'false';
      if (defect === 'conditional-job') job.if = 'false';
      if (defect === 'ungated') {
        delete job.if;
        delete job.needs;
      }
      if (defect === 'ignored') check['continue-on-error'] = true;
      if (defect === 'directory') job.defaults = { run: { 'working-directory': 'apps/mobile' } };
      if (defect === 'before-install') job.steps.unshift(...job.steps.splice(checkIndex, 1));
      if (defect === 'not-required') {
        const test = workflows[index].jobs.test;
        test.needs = test.needs.filter(need => need !== jobName);
      }
      if (defect === 'fail-fast') job.strategy['fail-fast'] = true;
      if (defect === 'missing-shard') job.strategy.matrix.shard.pop();
      assert.throws(() => validate(...workflows), assert.AssertionError);
    });
  }
}

test('mobile change detection pins the root workflow path family', () => {
  const workflows = readWorkflows();
  const detect = workflows[1].jobs['mobile-changes'].steps.find(step => step.id === 'detect');
  // The root-workflow family must be pinned by its own path: a bare `ci.yml`
  // fragment also matches the `kilo-app-ci.yml` alternative, so its removal
  // would otherwise pass.
  detect.run = detect.run.replace('|^\\.github/workflows/ci\\.yml$', '');
  assert.throws(() => validate(...workflows), /must recognise/);
});

// Only a change whose whole changed-path set is under tools/oxlint skips the
// shards and the typecheck. A missed skip costs runner minutes; a skip that also
// covers an app path would report success without executing the suite, and a
// release consumes that run as its proof for the commit.
const lintOnlyCondition =
  "needs.mobile-changes.outputs.mobile == 'true' && needs.mobile-changes.outputs.lint_only != 'true'";
const mobileTestCondition = `${lintOnlyCondition} && needs.mobile-changes.outputs.trpc_only != 'true'`;
const mobileTypecheckCondition = `${lintOnlyCondition} && (needs.mobile-changes.outputs.trpc_only != 'true' || needs.prepare-trpc.outputs.types_changed == 'true')`;

// Reads the `key=value` lines GitHub collects from a step's `$GITHUB_OUTPUT`.
function readDetectOutput(output) {
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => line.split('='))
  );
}

// Runs the detector's own shell against fixture change sets. `git` answers the
// diffs and `node` answers the workspace selection, so the assertions read the
// outputs GitHub receives instead of a paraphrase of the step.
function runDetect(
  files,
  {
    base = 'resolved',
    eventName = 'pull_request',
    resolvedBase = '',
    resolverExit = 0,
    mergeGroupBaseSha = 'fixture',
    eventBaseSha = '',
    eventFiles = '',
    mainReused = 'false',
    forceFull = 'fixture',
    selection = '{"full":false,"packages":[],"test_only_packages":[]}',
    projection = '{"full":false,"packages":[],"test_only_packages":[]}',
    selectionError = false,
    projectionError = false,
    calls,
  } = {}
) {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-detect-'));
  try {
    const bin = join(work, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'case "$1" in',
        '  rev-parse)',
        '    if [ "$2" = "--verify" ]; then',
        '      [ "$DETECT_BASE" = "absent" ] && exit 1',
        '      [ "$3" = "^{commit}" ] && exit 1',
        '      exit 0',
        '    fi',
        '    if [ "$2" = "HEAD^1" ]; then',
        '      printf \'%s\\n\' "${DETECT_PR_BASE:-prbase}"',
        '    elif [ -n "$DETECT_RESOLVED_BASE" ]; then',
        '      printf \'%s\\n\' "$DETECT_RESOLVED_BASE"',
        '    fi',
        '    exit 0',
        '    ;;',
        '  diff)',
        '    if [ -n "$DETECT_EVENT_BASE" ] && [ "$5" = "$DETECT_EVENT_BASE" ] && [ -n "$DETECT_EVENT_FILES" ]; then',
        '      printf \'%s\\n\' "$DETECT_EVENT_FILES"',
        '    elif [ -n "$DETECT_FILES" ]; then',
        '      printf \'%s\\n\' "$DETECT_FILES"',
        '    fi',
        '    exit 0',
        '    ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const callsPath = join(work, 'calls');
    writeFileSync(callsPath, '');
    writeFileSync(
      join(bin, 'node'),
      [
        '#!/bin/sh',
        'printf \'%s\\n\' "$*" >> "$DETECT_CALLS"',
        'if [ "$1" = "scripts/ci/resolve-base-sha.mjs" ]; then',
        '  printf \'%s\\n\' "$DETECT_RESOLVED_BASE"',
        '  exit "${DETECT_RESOLVER_EXIT:-0}"',
        'fi',
        'case " $* " in',
        '  *" --omit-reader-edge apps/mobile:packages/trpc "*)',
        '    [ "$DETECT_PROJECTION_ERROR" = "true" ] && exit 1',
        '    printf \'%s\\n\' "$DETECT_PROJECTION"',
        '    ;;',
        '  *)',
        '    [ "$DETECT_SELECTION_ERROR" = "true" ] && exit 1',
        '    printf \'%s\\n\' "$DETECT_SELECTION"',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const output = join(work, 'output');
    writeFileSync(output, '');
    const detect = readWorkflows()[1].jobs['mobile-changes'].steps.find(
      step => step.id === 'detect'
    );
    const stepEnv = Object.fromEntries(
      Object.entries(detect.env ?? {}).map(([key, value]) => [
        key,
        String(value).replace(/\$\{\{[^}]*\}\}/g, 'fixture'),
      ])
    );
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', detect.run], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...stepEnv,
        GITHUB_EVENT_NAME: eventName,
        MERGE_GROUP_BASE_SHA: mergeGroupBaseSha,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        DETECT_BASE: base,
        DETECT_FILES: files.join('\n'),
        DETECT_RESOLVED_BASE: resolvedBase,
        DETECT_RESOLVER_EXIT: String(resolverExit),
        DETECT_EVENT_BASE: eventBaseSha,
        DETECT_EVENT_FILES: eventFiles,
        MAIN_REUSED: mainReused,
        FORCE_FULL: forceFull,
        DETECT_SELECTION: selection,
        DETECT_PROJECTION: projection,
        DETECT_SELECTION_ERROR: selectionError ? 'true' : 'false',
        DETECT_PROJECTION_ERROR: projectionError ? 'true' : 'false',
        DETECT_CALLS: callsPath,
      },
    });
    if (calls) {
      calls.push(...readFileSync(callsPath, 'utf8').split('\n').filter(Boolean));
    }
    return readDetectOutput(output);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// A stub `git` answers a fixed file list, so it cannot show how git reports a
// rename. This harness commits `baseFiles` in a real repository, tags that
// commit `fixture` (the literal every `${{ ... }}` is replaced with), applies
// the `change` callback as a second commit, and runs the same detector shell
// with the real git on PATH.
function runDetectInRepo(baseFiles, change, { failDiff = false } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-detect-repo-'));
  try {
    const repo = join(work, 'repo');
    mkdirSync(repo);
    const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    const write = (path, content = '// fixture\n') => {
      mkdirSync(join(repo, dirname(path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    git(['init', '--quiet', '--initial-branch=main']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['config', 'user.name', 'fixture']);
    git(['config', 'core.quotePath', 'true']);
    for (const path of baseFiles) write(path);
    git(['add', '--all']);
    git(['commit', '--quiet', '--message', 'base']);
    git(['tag', 'fixture']);
    change({ git, write });
    git(['add', '--all']);
    git(['commit', '--quiet', '--message', 'change']);
    const bin = join(work, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'node'),
      '#!/bin/sh\necho \'{"full":false,"packages":[],"test_only_packages":[]}\'\n',
      { mode: 0o755 }
    );
    if (failDiff) {
      const realGit = process.env.PATH.split(':')
        .map(dir => join(dir, 'git'))
        .find(candidate => existsSync(candidate));
      assert.ok(realGit, 'git must be on PATH');
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase "$1" in\n  diff) exit 1 ;;\nesac\nexec '${realGit}' "$@"\n`,
        { mode: 0o755 }
      );
    }
    const output = join(work, 'output');
    writeFileSync(output, '');
    const detect = readWorkflows()[1].jobs['mobile-changes'].steps.find(
      step => step.id === 'detect'
    );
    const stepEnv = Object.fromEntries(
      Object.entries(detect.env ?? {}).map(([key, value]) => [
        key,
        String(value).replace(/\$\{\{[^}]*\}\}/g, 'fixture'),
      ])
    );
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', detect.run], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...stepEnv,
        GITHUB_EVENT_NAME: 'pull_request',
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
      },
    });
    return readDetectOutput(output);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

for (const [name, files, expected] of [
  [
    'a lint plugin alone',
    ['tools/oxlint/anti-slop/index.ts'],
    { mobile: 'true', lint_only: 'true', catalogs: 'false' },
  ],
  [
    'several lint plugins',
    ['tools/oxlint/anti-slop/index.ts', 'tools/oxlint/anti-slop/index.test.ts'],
    { mobile: 'true', lint_only: 'true', catalogs: 'false' },
  ],
  [
    'a lint plugin with an app path',
    ['tools/oxlint/anti-slop/index.ts', 'apps/mobile/vitest.config.ts'],
    { mobile: 'true', lint_only: 'false', catalogs: 'false' },
  ],
  [
    'an app path alone',
    ['apps/mobile/vitest.config.ts'],
    { mobile: 'true', lint_only: 'false', catalogs: 'false' },
  ],
  // The plugin branch writes `mobile=true` before the workspace selection runs,
  // so a plugin change that carries no app path still runs the app's lint.
  [
    'a lint plugin with an unrelated path',
    ['tools/oxlint/anti-slop/index.ts', 'README.md'],
    { mobile: 'true', lint_only: 'false', catalogs: 'false' },
  ],
  ['this workflow alone', [mobilePath], { mobile: 'true', lint_only: 'false', catalogs: 'false' }],
  [
    'an unrelated path alone',
    ['README.md'],
    { mobile: 'false', lint_only: 'false', catalogs: 'false' },
  ],
  ['no changed path', [], { mobile: 'false', lint_only: 'false', catalogs: 'false' }],
  // The audit reads both trees, so each alone must still turn the catalog job
  // on. `mobile: 'false'` here only reflects the stub `node` that answers the
  // workspace selection: real attribution treats `tools/(i18n|nativewind)/` as
  // the app's (`OWNED` in scripts/affected-workspaces.mjs) and a services
  // change may reach reader workspaces, so real detection runs the suite for
  // some such diffs — either way the audit runs.
  [
    'a services path alone',
    ['services/notifications/src/handler.ts'],
    { mobile: 'false', lint_only: 'false', catalogs: 'true' },
  ],
  [
    'a catalog checker path alone',
    ['tools/i18n/check-catalogs.mjs'],
    { mobile: 'false', lint_only: 'false', catalogs: 'true' },
  ],
  // The shared source walk has no family of its own in this grep: `OWNED` in
  // scripts/affected-workspaces.mjs attributes it to the app, so real
  // attribution selects `kilo-app` and runs the suite. The stub `node` here
  // answers an empty selection, which pins that this path reaches the selection
  // instead of a family above and that the catalog job stays down.
  [
    'a shared source walk path alone',
    ['tools/lib/source-files.mjs'],
    { mobile: 'false', lint_only: 'false', catalogs: 'false' },
  ],
  [
    'the shared source walk and its test',
    ['tools/lib/source-files.mjs', 'tools/lib/source-files.test.mjs'],
    { mobile: 'false', lint_only: 'false', catalogs: 'false' },
  ],
  // A services change beside an app path runs the whole suite, which includes
  // the audit, so the output stays true and the job stands down through its
  // `if` instead.
  [
    'a services path with an app path',
    ['services/notifications/src/handler.ts', 'apps/mobile/vitest.config.ts'],
    { mobile: 'true', lint_only: 'false', catalogs: 'true' },
  ],
]) {
  test(`mobile change detection publishes ${JSON.stringify(expected)} for ${name}`, () => {
    assert.deepEqual(runDetect(files), { ...expected, trpc_only: 'false', base: '' });
  });
}

test('force_full mobile detection overrides main reuse and a lint-only change', () => {
  assert.deepEqual(
    runDetect(['tools/oxlint/anti-slop/index.ts'], { forceFull: 'true', mainReused: 'true' }),
    { mobile: 'true', lint_only: 'false', catalogs: 'true', trpc_only: 'false', base: '' }
  );
});

test('force_full mobile detection overrides an unrelated change and a trpc-only selection', () => {
  assert.deepEqual(
    runDetect(['README.md'], {
      forceFull: 'true',
      selection: '{"full":false,"packages":["kilo-app"],"test_only_packages":[]}',
      projection: '{"full":false,"packages":[],"test_only_packages":[]}',
    }),
    { mobile: 'true', lint_only: 'false', catalogs: 'true', trpc_only: 'false', base: '' }
  );
});

test('a false force_full keeps the reuse stand-down', () => {
  assert.deepEqual(
    runDetect(['apps/mobile/src/app/index.tsx'], { forceFull: 'false', mainReused: 'true' }),
    { mobile: 'false', lint_only: 'false', catalogs: 'false', trpc_only: 'false', base: '' }
  );
});

test('mobile change detection stands down when a merge-queue run already verified the main tree', () => {
  assert.deepEqual(runDetect(['apps/mobile/src/app/index.tsx'], { mainReused: 'true' }), {
    mobile: 'false',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: '',
  });
});

test('mobile change detection runs the suite when the base commit is unknown', () => {
  assert.deepEqual(runDetect(['tools/oxlint/anti-slop/index.ts'], { base: 'absent' }), {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: '',
  });
});

test('mobile change detection diffs a merge group from the resolved cumulative base', () => {
  const main = 'a'.repeat(40);
  const eventBase = 'b'.repeat(40);
  const calls = [];
  const output = runDetect(['apps/mobile/src/index.ts'], {
    eventName: 'merge_group',
    resolvedBase: main,
    mergeGroupBaseSha: eventBase,
    eventBaseSha: eventBase,
    eventFiles: ['README.md'],
    calls,
  });
  assert.deepEqual(output, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: main,
  });
  assert.ok(calls.includes('scripts/ci/resolve-base-sha.mjs'));
});

test('mobile change detection runs the suite when a merge group base is unresolved', () => {
  const eventBase = 'b'.repeat(40);
  const output = runDetect(['README.md'], {
    eventName: 'merge_group',
    resolvedBase: '',
    mergeGroupBaseSha: eventBase,
    eventBaseSha: eventBase,
    eventFiles: ['README.md'],
  });
  assert.deepEqual(output, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: '',
  });
});

test('mobile change detection runs the full suite when the resolver exits nonzero', () => {
  const eventBase = 'b'.repeat(40);
  const output = runDetect(['README.md'], {
    eventName: 'merge_group',
    resolvedBase: 'a'.repeat(40),
    resolverExit: 1,
    mergeGroupBaseSha: eventBase,
    eventBaseSha: eventBase,
    eventFiles: ['README.md'],
  });
  assert.deepEqual(output, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: '',
  });
});

// Rename detection reports only the destination, so a move out of an app path
// into tools/oxlint would list one path, read as lint-only, and stand the
// shards and the typecheck down after an app source file was removed. The step
// diffs with `--no-renames`, which lists the deleted path as well.
test('mobile change detection keeps a move out of an app path out of lint-only', () => {
  const { base, ...outputs } = runDetectInRepo(
    ['apps/mobile/src/gone.ts', 'tools/oxlint/plugin/index.ts'],
    ({ git }) => {
      git(['mv', 'apps/mobile/src/gone.ts', 'tools/oxlint/plugin/moved.ts']);
    }
  );
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.deepEqual(outputs, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
  });
});

test('mobile change detection stays lint-only for a rename inside tools/oxlint', () => {
  const { base, ...outputs } = runDetectInRepo(['tools/oxlint/plugin/index.ts'], ({ git }) => {
    git(['mv', 'tools/oxlint/plugin/index.ts', 'tools/oxlint/plugin/entry.ts']);
  });
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.deepEqual(outputs, {
    mobile: 'true',
    lint_only: 'true',
    catalogs: 'false',
    trpc_only: 'false',
  });
});

test('mobile change detection reads unusual paths unquoted', () => {
  for (const [file, expected] of [
    [
      'services/x/src/naïve.ts',
      { mobile: 'false', lint_only: 'false', catalogs: 'true', trpc_only: 'false' },
    ],
    [
      'apps/mobile/src/naïve.ts',
      { mobile: 'true', lint_only: 'false', catalogs: 'false', trpc_only: 'false' },
    ],
    [
      'tools/oxlint/anti-slop/naïve.ts',
      { mobile: 'true', lint_only: 'true', catalogs: 'false', trpc_only: 'false' },
    ],
  ]) {
    const { base, ...outputs } = runDetectInRepo([file], ({ write }) =>
      write(file, '// changed\n')
    );
    assert.match(base, /^[0-9a-f]{40}$/);
    assert.deepEqual(outputs, expected, file);
  }
});

test('mobile change detection fails closed when the diff command fails', () => {
  const { base, ...outputs } = runDetectInRepo(
    ['apps/mobile/src/index.ts'],
    ({ write }) => write('apps/mobile/src/index.ts', '// changed\n'),
    { failDiff: true }
  );
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.deepEqual(outputs, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
  });
});

test('gate implementation paths force the full mobile suite', () => {
  const protectedPaths = [
    'scripts/ci/resolve-base-sha.mjs',
    'scripts/ci/trpc-program-probe.mjs',
    'scripts/ci/trpc-program-probe.test.mjs',
    'scripts/trpc-declaration-key.mjs',
    'scripts/build-key-inputs.mjs',
    'scripts/affected-workspaces.mjs',
    'scripts/ci-wiring-suites.mjs',
    '.github/actions/trpc-declarations/action.yml',
    'scripts/check-pnpm.mjs',
    'scripts/prepare.sh',
    'scripts/validate.mjs',
    'package.json',
    'apps/web/package.json',
    'packages/example/nested/package.json',
    'patches/example.patch',
    '.pnpmfile.cjs',
    'pnpm-workspace.yaml',
    '.npmrc',
  ];
  const selection = JSON.stringify({
    full: false,
    packages: ['web', '@kilocode/trpc', 'kilo-app'],
    test_only_packages: [],
  });
  const projection = JSON.stringify({
    full: false,
    packages: ['web', '@kilocode/trpc'],
    test_only_packages: [],
  });
  for (const path of protectedPaths) {
    for (const files of [[path], [path, 'apps/web/src/routers/user-router.ts']]) {
      const calls = [];
      const output = runDetect(files, { selection, projection, calls });
      assert.equal(output.mobile, 'true', files.join(', '));
      assert.equal(output.trpc_only, 'false', files.join(', '));
      assert.equal(calls.length, 0, `${files.join(', ')} never runs the selector`);
    }
  }
});

test('a services change that reaches the app only through tRPC still runs the catalog audit', () => {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-detect-real-'));
  try {
    const repo = join(work, 'repo');
    mkdirSync(repo);
    const write = (path, content) => {
      mkdirSync(join(repo, dirname(path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    write('package.json', '{"name":"fixture-root","private":true}\n');
    write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "services/*"\n  - "packages/*"\n');
    write(
      'scripts/affected-workspaces.mjs',
      readFileSync(new URL('./affected-workspaces.mjs', import.meta.url))
    );
    write(
      'apps/web/package.json',
      '{"name":"web","private":true,"scripts":{"test":"vitest run"}}\n'
    );
    write('apps/web/tsconfig.json', '{}\n');
    write(
      'apps/web/src/page.ts',
      "import '../../../services/svc/src/entry';\nexport const page = 1;\n"
    );
    write('apps/web/src/pages/package.json', '{"name":"pages-fixture"}\n');
    write(
      'packages/trpc/package.json',
      '{"name":"@kilocode/trpc","private":true,"scripts":{"test":"vitest run"}}\n'
    );
    write(
      'packages/trpc/src/index.ts',
      "export type { Page } from '../../../apps/web/src/pages';\n"
    );
    write(
      'apps/mobile/package.json',
      '{"name":"kilo-app","private":true,"dependencies":{"@kilocode/trpc":"workspace:*"},"scripts":{"test":"vitest run"}}\n'
    );
    write('apps/mobile/src/index.ts', 'export const app = 1;\n');
    write(
      'services/svc/package.json',
      '{"name":"svc","private":true,"scripts":{"test":"vitest run"}}\n'
    );
    write('services/svc/src/index.ts', 'export const value = 1;\n');
    write('services/svc/src/entry/package.json', '{"name":"entry-fixture"}\n');
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'fixture');
    git('add', '--all');
    git('commit', '-qm', 'base');
    git('tag', 'fixture');
    write('services/svc/src/index.ts', 'export const value = 2;\n');
    git('add', '--all');
    git('commit', '-qm', 'services change');
    const output = join(work, 'output');
    writeFileSync(output, '');
    const detect = readWorkflows()[1].jobs['mobile-changes'].steps.find(
      step => step.id === 'detect'
    );
    const stepEnv = Object.fromEntries(
      Object.entries(detect.env ?? {}).map(([key, value]) => [
        key,
        String(value).replace(/\$\{\{[^}]*\}\}/g, 'fixture'),
      ])
    );
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', detect.run], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...stepEnv,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_OUTPUT: output,
      },
    });
    const detected = readDetectOutput(output);
    assert.match(detected.base, /^[0-9a-f]{40}$/);
    const { base: _base, ...result } = detected;
    assert.deepEqual(result, {
      mobile: 'true',
      lint_only: 'false',
      catalogs: 'true',
      trpc_only: 'true',
    });
    const mobile = readWorkflows()[1];
    const context = {
      needs: { 'mobile-changes': { outputs: detected } },
    };
    assert.equal(
      evaluateCondition(mobile.jobs['i18n-leftover'].if, context),
      false,
      'i18n-leftover stands down for a trpc-only change'
    );
    assert.equal(
      evaluateCondition(mobile.jobs['i18n-catalogs'].if, context),
      true,
      'i18n-catalogs takes the catalog audit for a trpc-only change'
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// The catalog job is the only gate for paths no mobile family selects, so its
// wiring cannot drift silently: a looser `if` runs the audit on every mobile
// change beside `i18n-leftover`, a different install costs every run the
// closure it does not need, and a lost fan-out would report a failed audit as
// skipped. The catalog families stay unselected here so this list cannot pass
// by accident.
test('the catalog job owns exactly the paths no mobile family selects', () => {
  const mobile = readWorkflows()[1];
  const job = mobile.jobs['i18n-catalogs'];
  assert.ok(job, 'the catalog job must exist');
  assert.equal(
    job.if,
    "inputs.force_full || (needs.mobile-changes.outputs.catalogs == 'true' && (needs.mobile-changes.outputs.mobile != 'true' || needs.mobile-changes.outputs.trpc_only == 'true'))",
    'the catalog job runs when a catalog family changed and either no mobile family ran or the mobile run is trpc_only'
  );
  const steps = job.steps;
  const install = steps.find(step => step.name === 'Install dependencies');
  assert.equal(
    install?.run,
    'pnpm --filter kilocode-monorepo --filter kilo-app install --frozen-lockfile --ignore-scripts',
    'the catalog job installs the app too, because the audit reads the plural data the app bundle ships'
  );
  assert.deepEqual(
    steps.map(step => step.name).filter(Boolean),
    [
      'Fast warm checkout',
      'Setup pnpm',
      'Mount pnpm store',
      'Setup Node',
      'Install dependencies',
      'Check i18n catalogs',
      'Test the i18n catalog checker',
      'Test the plural audit',
    ],
    'the catalog job runs the audit and its tests after the shared setup'
  );
  assert.ok(
    [mobile.jobs['mobile-test-result'].needs ?? []].flat().includes('i18n-catalogs'),
    'a failed catalog audit must fail the required check'
  );
});

test('only the shards and the typecheck skip a lint-only change', () => {
  const mobile = readWorkflows()[1];
  assert.equal(
    mobile.jobs['mobile-changes'].outputs.lint_only,
    '${{ steps.detect.outputs.lint_only }}',
    'the detection job must publish lint_only, or the gates below silently stop applying'
  );
  assert.equal(
    mobile.jobs['mobile-changes'].outputs.catalogs,
    '${{ steps.detect.outputs.catalogs }}',
    'the detection job must publish catalogs, or the i18n-catalogs job silently stops applying'
  );
  assert.equal(
    mobile.jobs['mobile-changes'].outputs.trpc_only,
    '${{ steps.detect.outputs.trpc_only }}'
  );
  assert.equal(mobile.jobs['mobile-changes'].outputs.base, '${{ steps.detect.outputs.base }}');
  assert.equal(mobile.jobs['mobile-test'].if, mobileTestCondition);
  assert.equal(mobile.jobs['mobile-typecheck'].if, mobileTypecheckCondition);
  for (const name of ['prepare-harness-sdk', 'prepare-trpc', 'check-unused']) {
    assert.equal(
      mobile.jobs[name].if,
      "needs.mobile-changes.outputs.mobile == 'true'",
      `${name} must keep running for a lint-only change`
    );
  }
  assert.equal(
    mobile.jobs['i18n-leftover'].if,
    "needs.mobile-changes.outputs.mobile == 'true' && needs.mobile-changes.outputs.trpc_only != 'true'",
    'i18n-leftover must keep running for a lint-only change'
  );
  assert.equal(
    mobile.jobs['mobile-lint'].if,
    "needs.mobile-changes.outputs.mobile == 'true' && (needs.mobile-changes.outputs.trpc_only != 'true' || needs.prepare-trpc.outputs.types_changed == 'true')",
    'mobile-lint must keep running for a lint-only change'
  );
  assert.equal(
    mobile.jobs['mobile-test-result'].if,
    '${{ !cancelled() }}',
    'the required context must report whatever the shards did'
  );
});

test('the probe suite is registered in the shared ci-wiring list and the workflow step', () => {
  const [root] = readWorkflows();
  const step = root.jobs['ci-wiring'].steps.find(item => item.name === 'Test workflow wiring');
  assert.ok(step, 'the ci-wiring workflow step exists');
  assert.equal(step.run, wiringShardCommand);
  assert.ok(wiringSuites.includes('scripts/ci/trpc-program-probe.test.mjs'));
  assert.ok(wiringCommand.split(' ').includes('scripts/ci/trpc-program-probe.test.mjs'));
});

test('mobile change detection routes the tRPC-edge families through the selector', () => {
  const detect = readWorkflows()[1].jobs['mobile-changes'].steps.find(step => step.id === 'detect');
  const family = detect.run.split('\n').find(line => line.includes("grep -Eq '^apps/mobile/"));
  assert.ok(family, 'the explicit family grep must stay');
  for (const pattern of [
    '^packages/trpc/',
    '^apps/web/src/routers/',
    '^packages/web-shared/src/routers/',
  ]) {
    assert.ok(!family.includes(pattern), `${pattern} belongs to the selector probe`);
  }
  assert.match(detect.run, /--omit-reader-edge apps\/mobile:packages\/trpc/);
});

test('mobile change detection marks isolated declaration paths trpc_only', () => {
  const calls = [];
  const output = runDetect(['apps/web/src/lib/helper.ts'], {
    selection: JSON.stringify({
      full: false,
      packages: ['web', '@kilocode/trpc', 'kilo-app'],
      test_only_packages: [],
    }),
    projection: JSON.stringify({
      full: false,
      packages: ['web', '@kilocode/trpc'],
      test_only_packages: [],
    }),
    calls,
  });
  assert.deepEqual(output, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'true',
    base: '',
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /--omit-reader-edge apps\/mobile:packages\/trpc/);
});

test('mobile change detection never marks an explicit family or an independent reader trpc_only', () => {
  const calls = [];
  const explicit = runDetect(['apps/mobile/src/feature.ts'], {
    selection: JSON.stringify({ full: false, packages: ['kilo-app'], test_only_packages: [] }),
    calls,
  });
  assert.equal(explicit.trpc_only, 'false');
  assert.equal(calls.length, 0, 'an explicit family never runs the selector');

  for (const projection of [
    { full: false, packages: ['kilo-app'], test_only_packages: [] },
    { full: false, packages: [], test_only_packages: ['kilo-app'] },
    { full: true, packages: [], test_only_packages: [] },
  ]) {
    const output = runDetect(['apps/web/src/lib/helper.ts'], {
      selection: JSON.stringify({
        full: false,
        packages: ['web', '@kilocode/trpc', 'kilo-app'],
        test_only_packages: [],
      }),
      projection: JSON.stringify(projection),
    });
    assert.equal(output.trpc_only, 'false', JSON.stringify(projection));
  }
});

test('mobile change detection fails closed to a full mobile run on selector errors', () => {
  const calls = [];
  const firstError = runDetect(['apps/web/src/lib/helper.ts'], { selectionError: true, calls });
  assert.deepEqual(firstError, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: '',
  });
  assert.equal(calls.length, 1, 'a failed first selection never calls the projection');

  const secondCalls = [];
  const secondError = runDetect(['apps/web/src/lib/helper.ts'], {
    selection: JSON.stringify({
      full: false,
      packages: ['web', '@kilocode/trpc', 'kilo-app'],
      test_only_packages: [],
    }),
    projectionError: true,
    calls: secondCalls,
  });
  assert.deepEqual(secondError, {
    mobile: 'true',
    lint_only: 'false',
    catalogs: 'false',
    trpc_only: 'false',
    base: '',
  });
  assert.equal(secondCalls.length, 2, 'the projection runs once for a selected app');

  const callsForUnselected = [];
  const unselected = runDetect(['apps/web/src/lib/helper.ts'], {
    selection: JSON.stringify({ full: false, packages: ['web'], test_only_packages: [] }),
    calls: callsForUnselected,
  });
  assert.equal(unselected.mobile, 'false');
  assert.equal(unselected.trpc_only, 'false');
  assert.equal(callsForUnselected.length, 1, 'an unselected app skips the projection');
});

function evaluateCondition(expression, context) {
  const text = expression
    .replace(/^\s*\$\{\{\s*/, '')
    .replace(/\s*\}\}\s*$/, '')
    .replace(/needs\.([a-z0-9-]+)\.outputs\.([a-z0-9_]+)/g, (_, job, key) =>
      JSON.stringify(context.needs?.[job]?.outputs?.[key] ?? '')
    )
    .replace(/\binputs\.force_full\b/g, JSON.stringify(context.inputs?.force_full ?? false))
    .replace(/\bcancelled\(\)/g, 'false');
  return Boolean(new Function(`return (${text});`)());
}

test('mobile job conditions match the design selection table', () => {
  const mobile = readWorkflows()[1];
  const jobs = [
    'prepare-harness-sdk',
    'prepare-trpc',
    'mobile-typecheck',
    'mobile-lint',
    'mobile-test',
    'i18n-leftover',
    'check-unused',
    'i18n-catalogs',
    'mobile-test-result',
  ];
  const baseCases = [
    {
      name: 'mobile=false',
      values: {
        mobile: 'false',
        lint_only: 'false',
        trpc_only: 'false',
        types: '',
        catalogs: 'false',
      },
      expected: {
        'prepare-harness-sdk': false,
        'prepare-trpc': false,
        'mobile-typecheck': false,
        'mobile-lint': false,
        'mobile-test': false,
        'i18n-leftover': false,
        'check-unused': false,
        'i18n-catalogs': false,
        'mobile-test-result': true,
      },
    },
    {
      name: 'mobile=true trpc_only=false',
      values: {
        mobile: 'true',
        lint_only: 'false',
        trpc_only: 'false',
        types: '',
        catalogs: 'false',
      },
      expected: {
        'prepare-harness-sdk': true,
        'prepare-trpc': true,
        'mobile-typecheck': true,
        'mobile-lint': true,
        'mobile-test': true,
        'i18n-leftover': true,
        'check-unused': true,
        'i18n-catalogs': false,
        'mobile-test-result': true,
      },
    },
    {
      name: 'mobile=true lint_only=true trpc_only=false',
      values: {
        mobile: 'true',
        lint_only: 'true',
        trpc_only: 'false',
        types: '',
        catalogs: 'false',
      },
      expected: {
        'prepare-harness-sdk': true,
        'prepare-trpc': true,
        'mobile-typecheck': false,
        'mobile-lint': true,
        'mobile-test': false,
        'i18n-leftover': true,
        'check-unused': true,
        'i18n-catalogs': false,
        'mobile-test-result': true,
      },
    },
    {
      name: 'trpc_only=true types_changed=true',
      values: {
        mobile: 'true',
        lint_only: 'false',
        trpc_only: 'true',
        types: 'true',
        catalogs: 'false',
      },
      expected: {
        'prepare-harness-sdk': true,
        'prepare-trpc': true,
        'mobile-typecheck': true,
        'mobile-lint': true,
        'mobile-test': false,
        'i18n-leftover': false,
        'check-unused': true,
        'i18n-catalogs': false,
        'mobile-test-result': true,
      },
    },
    {
      name: 'trpc_only=true types_changed=false',
      values: {
        mobile: 'true',
        lint_only: 'false',
        trpc_only: 'true',
        types: 'false',
        catalogs: 'false',
      },
      expected: {
        'prepare-harness-sdk': true,
        'prepare-trpc': true,
        'mobile-typecheck': false,
        'mobile-lint': false,
        'mobile-test': false,
        'i18n-leftover': false,
        'check-unused': true,
        'i18n-catalogs': false,
        'mobile-test-result': true,
      },
    },
  ];
  const cases = [
    ...baseCases,
    ...baseCases.map(item => {
      const catalogs = 'true';
      const expected = {
        ...item.expected,
        'i18n-catalogs': item.values.mobile !== 'true' || item.values.trpc_only === 'true',
      };
      assert.equal(
        Number(expected['i18n-leftover']) + Number(expected['i18n-catalogs']),
        1,
        `${item.name} catalogs=true must run the catalog audit in exactly one job`
      );
      return {
        name: `${item.name} catalogs=true`,
        values: { ...item.values, catalogs },
        expected,
      };
    }),
  ];
  cases.push({
    name: 'force_full with forced outputs',
    forceFull: true,
    values: {
      mobile: 'true',
      lint_only: 'false',
      trpc_only: 'false',
      types: 'false',
      catalogs: 'true',
    },
    expected: Object.fromEntries(jobs.map(name => [name, true])),
  });
  for (const item of cases) {
    const context = {
      inputs: { force_full: item.forceFull ?? false },
      needs: {
        'mobile-changes': {
          outputs: {
            mobile: item.values.mobile,
            lint_only: item.values.lint_only,
            trpc_only: item.values.trpc_only,
            catalogs: item.values.catalogs,
          },
        },
        'prepare-trpc': { outputs: { types_changed: item.values.types } },
      },
    };
    for (const name of jobs) {
      assert.equal(
        evaluateCondition(mobile.jobs[name].if, context),
        item.expected[name],
        `${item.name}: ${name}`
      );
    }
  }
});
