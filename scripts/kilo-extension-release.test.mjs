import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

import {
  CHANGELOG,
  INITIAL_MARKER,
  NOTES_PATHS,
  NO_PULL_REQUEST_MARKER,
} from './kilo-extension-release-notes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOTES = join(HERE, 'kilo-extension-release-notes.mjs');
const CONFIG = join(HERE, '..', 'apps', 'extension', 'wxt.config.ts');
const HEADER = '# Kilo Extension Changelog\n\nNewest first: one section per store build.\n\n';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function writeFile(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/** A scratch repository with its own identity, outside any checkout. */
function scratchRepo() {
  const root = mkdtempSync(join(tmpdir(), 'kilo-extension-notes-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  for (const [key, value] of [
    ['user.name', 'Kilo Test'],
    ['user.email', 'test@kilo.ai'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
  ]) {
    git(repo, ['config', key, value]);
  }
  return { root, repo };
}

function commitFiles(repo, files, message) {
  for (const [rel, content] of Object.entries(files)) writeFile(repo, rel, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

function run(repo, args) {
  return spawnSync(process.execPath, [NOTES, ...args], { cwd: repo, encoding: 'utf8' });
}

test('store builds use public config and release tags use the scoped App key', () => {
  const workflow = load(
    readFileSync(
      new URL('../.github/workflows/extension-store-release.yml', import.meta.url),
      'utf8'
    )
  );
  const { release } = workflow.jobs;
  assert.match(release.if, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(release.environment, 'release');
  assert.equal(release.permissions['id-token'], 'write');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id !== 'release') assert.equal(job.permissions?.['id-token'], undefined);
  }
  const read = release.steps.find(step => step.id === 'sts-release-key');
  const mint = release.steps.find(step => step.id === 'release-token');
  assert.equal(read.uses, './.github/actions/sts-bundle');
  assert.deepEqual(read.with, {
    workload: 'ci-cloud-extension-release',
    secrets: 'KILOCODE_MAINTAINER_APP_KEY',
  });
  assert.equal(
    read.if,
    "vars.CLOUD_EXTENSION_RELEASE_KEY_SOURCE == 'sts' && steps.tag.outputs.exists != 'true'"
  );
  assert.equal(mint.if, "steps.tag.outputs.exists != 'true'");
  assert.equal(
    mint.with['private-key'],
    "${{ steps.sts-release-key.outputs.KILOCODE_MAINTAINER_APP_KEY || (vars.CLOUD_EXTENSION_RELEASE_KEY_SOURCE != 'sts' && secrets.KILO_MAINTAINER_APP_SECRET) || '' }}"
  );
  assert.ok(release.steps.indexOf(read) < release.steps.indexOf(mint));
  // The App key reaches only the jobs that run no repository code: the release
  // that tags and publishes, and the job that opens the bump PR. The token
  // cannot cross jobs: the action masks it and the runner drops a masked job
  // output, so open-pr mints its own.
  const minting = Object.entries(workflow.jobs)
    .filter(([, job]) => job.permissions?.['id-token'] !== undefined)
    .map(([id]) => id)
    .sort();
  assert.deepEqual(minting, ['open-pr', 'release']);
  assert.equal(workflow.jobs.release.outputs.pr_token, undefined);
  assert.equal(workflow.jobs['bump-version'].outputs.pr_token, undefined);
  const open = workflow.jobs['open-pr'];
  assert.equal(open.environment, 'release');
  assert.equal(open.permissions['id-token'], 'write');
  assert.equal(open.permissions['pull-requests'], 'write');
  assert.deepEqual(
    open.steps.find(step => step.uses === './.github/actions/sts-bundle').with,
    { workload: 'ci-cloud-extension-release', secrets: 'KILOCODE_MAINTAINER_APP_KEY' }
  );
  const prToken = open.steps.find(step => step.uses?.startsWith('actions/create-github-app-token@'));
  assert.equal(prToken.with.repositories, 'cloud');
  assert.equal(prToken.with['permission-contents'], 'read');
  assert.equal(prToken.with['permission-pull-requests'], 'write');
  assert.equal(prToken.with['skip-token-revoke'], undefined, 'the minting job uses its own token');
  for (const step of open.steps) {
    assert.doesNotMatch(step.run ?? '', /\b(?:pnpm|npm|npx|yarn|node)\b/, step.name);
  }
  const openPr = open.steps.find(step => /\bgh pr create\b/.test(step.run ?? ''));
  assert.ok(openPr, 'open-pr must open the bump PR');
  assert.equal(openPr.env.PR_TOKEN, '${{ steps.token.outputs.token }}');
  assert.match(openPr.run, /BRANCH="extension-version-bump-\$NEW"/);
  assert.match(openPr.run, /gh pr create[\s\S]*?--head "\$BRANCH"/);
  assert.match(openPr.run, /gh pr edit "\$PR_URL" --add-assignee iscekic --add-reviewer iscekic/);
  assert.equal(
    workflow.jobs['bump-version'].steps.some(step => /\bgh pr create\b/.test(step.run ?? '')),
    false,
    'bump-version pushes the branch; open-pr opens the PR'
  );
  // cloud main requires signed commits on every PR head, so no step may push a
  // locally created commit: GitHub signs the commit it creates through the API.
  const bumpCommit = workflow.jobs['bump-version'].steps.find(step =>
    /createCommitOnBranch/.test(step.run ?? '')
  );
  assert.ok(bumpCommit, 'bump-version must create its commit through the GitHub API');
  assert.equal(bumpCommit.env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.match(bumpCommit.run, /expectedHeadOid: \$parent/);
  assert.match(bumpCommit.run, /git rev-parse HEAD/);
  for (const step of workflow.jobs['bump-version'].steps) {
    assert.doesNotMatch(step.run ?? '', /\bgit (?:push|commit)\b/, step.name);
  }
  assert.doesNotMatch(JSON.stringify(release.steps), /pnpm (install|run)|npm install/);
  const build = workflow.jobs['build-artifacts'];
  assert.equal(build.env.VITE_POSTHOG_API_KEY, '${{ vars.VITE_POSTHOG_API_KEY }}');
  assert.doesNotMatch(JSON.stringify(build), /secrets\.VITE_POSTHOG_API_KEY/);
  const requireKey = build.steps.find(step => step.name === 'Require PostHog key for store builds');
  for (const [key, status] of [
    ['', 1],
    ['not-a-project-key', 1],
    ['phc_', 1],
    ['phc_bad key', 1],
    [`phc_${'a'.repeat(42)}`, 1],
    [`phc_${'a'.repeat(42)}_`, 1],
    [`phc_${'aA0'.repeat(14)}0`, 0],
  ]) {
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', requireKey.run], {
      env: { ...requireKey.env, VITE_POSTHOG_API_KEY: key },
      encoding: 'utf8',
    });
    assert.equal(result.status, status);
    const output = result.stdout + result.stderr;
    if (status === 0) assert.equal(output, '');
    else assert.match(output, /^::error::/);
    if (key) assert.equal(output.includes(key), false);
  }
});

test('notes cover the default executable packages, not source-only rebuild inputs', () => {
  const config = readFileSync(CONFIG, 'utf8');
  const sourcePaths = [...config.matchAll(/'packages\/([^/']+)\/src\/\*\*'/g)].map(
    match => `packages/${match[1]}/src/`
  );
  const sourceOnly = 'packages/uts-contracts/src/';
  assert.ok(sourcePaths.includes(sourceOnly), 'the source archive preserves the opt-in contracts');
  assert.deepEqual(
    NOTES_PATHS.filter(path => path.startsWith('packages/')).sort(),
    sourcePaths.filter(path => path !== sourceOnly).sort()
  );
  assert.ok(NOTES_PATHS.includes('apps/extension/'), 'the extension itself is a release path');
});

test('body links the pull requests the store build shipped', () => {
  const { root, repo } = scratchRepo();
  try {
    commitFiles(
      repo,
      {
        'apps/extension/src/main.ts': 'export const version = 1;\n',
        [CHANGELOG]: HEADER,
      },
      'init'
    );
    git(repo, ['tag', 'kilo-extension-release/1.0.0']);

    commitFiles(
      repo,
      { 'apps/extension/src/main.ts': 'export const version = 2;\n' },
      'feat(extension): add side panel button (#12)'
    );
    commitFiles(
      repo,
      { 'packages/cloud-agent-sdk/src/client.ts': 'export const retries = 1;\n' },
      'fix(cloud-agent-sdk): retry a dropped stream (#13)'
    );
    commitFiles(
      repo,
      { 'apps/extension/src/main.ts': 'export const version = 3;\n' },
      'chore: direct push to main'
    );
    commitFiles(
      repo,
      { 'apps/extension/package.json': '{"version":"1.0.1"}\n' },
      'chore(extension): bump version to 1.0.1 (#14)'
    );
    commitFiles(
      repo,
      { [CHANGELOG]: `${HEADER}## 1.0.0 (2026-10-01)\n\n- first\n\n` },
      'docs(extension): land a section (#15)'
    );
    commitFiles(
      repo,
      { 'apps/web/src/page.ts': 'export const page = 1;\n' },
      'feat(web): unrelated change (#16)'
    );
    commitFiles(
      repo,
      { 'apps/extension/tests/e2e/side-panel.spec.ts': 'export const spec = 1;\n' },
      'test(extension): cover the side panel (#17)'
    );
    commitFiles(
      repo,
      { 'apps/extension/AGENTS.md': '# Extension\n' },
      'docs(extension): describe the store build (#18)'
    );
    commitFiles(
      repo,
      { 'packages/cloud-agent-sdk/src/x.test.ts': 'export const test = 1;\n' },
      'test(cloud-agent-sdk): cover a dropped stream (#19)'
    );
    commitFiles(
      repo,
      { 'packages/uts-contracts/src/clients.ts': 'export const client = 1;\n' },
      'feat(uts-contracts): add an opt-in client (#20)'
    );

    const result = run(repo, ['body', '--from', 'kilo-extension-release/1.0.0']);
    assert.equal(result.status, 0, result.stderr);
    // The direct commit has no pull request, the bump PR carries no product
    // change, the changelog commit is excluded from the path list, and the
    // unrelated path is outside the extension. A test-only, docs-only or
    // test-file-only commit ships nothing either, so it never reaches the notes.
    assert.equal(
      result.stdout,
      '- feat(extension): add side panel button ([#12](https://github.com/Kilo-Org/cloud/pull/12))\n' +
        '- fix(cloud-agent-sdk): retry a dropped stream ([#13](https://github.com/Kilo-Org/cloud/pull/13))\n'
    );
    for (const unshipped of ['(#17)', '(#18)', '(#19)', '(#20)']) {
      assert.ok(!result.stdout.includes(unshipped), `${unshipped} ships nothing`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('body without a previous ref is the first-release marker', () => {
  const { root, repo } = scratchRepo();
  try {
    commitFiles(repo, { 'apps/extension/src/main.ts': 'export const version = 1;\n' }, 'init');
    const result = run(repo, ['body']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${INITIAL_MARKER}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('body reports no pull request when only direct commits shipped', () => {
  const { root, repo } = scratchRepo();
  try {
    const base = commitFiles(
      repo,
      { 'apps/extension/src/main.ts': 'export const version = 1;\n' },
      'init'
    );
    git(repo, ['tag', 'kilo-extension-release/1.0.0', base]);
    commitFiles(
      repo,
      { 'apps/extension/src/main.ts': 'export const version = 2;\n' },
      'chore: direct push to main'
    );

    const result = run(repo, ['body', '--from', 'kilo-extension-release/1.0.0']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${NO_PULL_REQUEST_MARKER}\n`);

    // A ref that does not resolve is a usage error, never an empty history.
    const unknown = run(repo, ['body', '--from', 'kilo-extension-release/0.0.0']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /--from ref does not resolve/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('body rejects --to without --from and an unresolvable --to', () => {
  const { root, repo } = scratchRepo();
  try {
    commitFiles(repo, { 'apps/extension/src/main.ts': 'export const version = 1;\n' }, 'init');

    // A range needs both ends: --to alone has no release to start from.
    const noFrom = run(repo, ['body', '--to', 'HEAD']);
    assert.equal(noFrom.status, 2, noFrom.stderr);
    assert.match(noFrom.stderr, /changelog: --to needs --from/);

    const unknown = run(repo, ['body', '--from', 'HEAD', '--to', 'no-such-ref']);
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /changelog: --to ref does not resolve: no-such-ref/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('write inserts the section above the newest one and is idempotent', () => {
  const { root, repo } = scratchRepo();
  try {
    const older = '## 1.0.1 (2026-11-01)\n\n- second\n\n## 1.0.0 (2026-10-01)\n\n- first\n\n';
    writeFile(repo, CHANGELOG, HEADER + older);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);

    const bodyFile = writeFile(repo, 'notes.md', '- feat(extension): add a button (#12)\n');
    const section = '## 1.0.2 (2026-11-17)\n\n- feat(extension): add a button (#12)\n\n';

    const first = run(repo, [
      'write',
      '--heading',
      '## 1.0.2 (2026-11-17)',
      '--body-file',
      bodyFile,
    ]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(join(repo, CHANGELOG), 'utf8'), HEADER + section + older);

    const rerun = run(repo, [
      'write',
      '--heading',
      '## 1.0.2 (2026-11-17)',
      '--body-file',
      bodyFile,
    ]);
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(rerun.stdout, /already present/);
    assert.equal(readFileSync(join(repo, CHANGELOG), 'utf8'), HEADER + section + older);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('write gives the first section a blank line after the header', () => {
  const { root, repo } = scratchRepo();
  try {
    writeFile(repo, CHANGELOG, HEADER.trimEnd() + '\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);

    const bodyFile = writeFile(repo, 'notes.md', `${INITIAL_MARKER}\n`);
    const result = run(repo, [
      'write',
      '--heading',
      '## 1.0.2 (2026-11-17)',
      '--body-file',
      bodyFile,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(repo, CHANGELOG), 'utf8'),
      `${HEADER}## 1.0.2 (2026-11-17)\n\n${INITIAL_MARKER}\n\n`
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('write fails when the changelog is missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'kilo-extension-notes-'));
  try {
    const dir = join(root, 'not-a-repository');
    mkdirSync(dir);
    const bodyFile = writeFile(dir, 'notes.md', `${NO_PULL_REQUEST_MARKER}\n`);
    const result = run(dir, [
      'write',
      '--heading',
      '## 1.0.2 (2026-11-17)',
      '--body-file',
      bodyFile,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no changelog at/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
