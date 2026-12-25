import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { splitSections } from './kilo-app-release-notes.mjs';

import {
  CAP,
  NOTES,
  cleanup,
  commit,
  git,
  initRepo,
  pushBumpBranch,
  runScript,
  tagAt,
  tempDir,
  writeFixture,
} from './kilo-app-release.test-helpers.mjs';
test('write --land exits 1 when the section can be neither landed nor carried', () => {
  const root = tempDir('kilo-notes-land-fail-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['push', '-q', 'origin', 'HEAD:main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // Every push is refused, the pending carry included: nothing can be saved,
    // so the failure is real and must be reported.
    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(hook, '#!/bin/sh\necho "kilo-test: rejected" >&2\nexit 1\n');
    chmodSync(hook, 0o755);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not land/);
    assert.match(result.stderr, /or carry it to kilo-app-changelog-pending/);
    assert.equal(result.stdout.match(/changelog: attempt \d rejected/g).length, 4);
  } finally {
    cleanup(root);
  }
});

test('a land whose branch is gone carries the section to the pending branch', () => {
  const root = tempDir('kilo-notes-carry-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(
      seed,
      'apps/mobile/CHANGELOG.md',
      '# Kilo App Changelog\n\nprose\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['push', '-q', 'origin', 'HEAD:main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // The bump branch was merged and auto-deleted while the build ran: its push
    // is refused, but the pending branch still accepts the section.
    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read -r _ _ remote_ref _; do\n  case "$remote_ref" in\n    refs/heads/bump) echo "kilo-test: bump is gone" >&2; exit 1 ;;\n  esac\ndone\nexit 0\n'
    );
    chmodSync(hook, 0o755);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const carried = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(carried.status, 0, carried.stderr);
    assert.match(
      carried.stdout,
      /changelog: pending ## 1\.0\.12 \(build 42\) carried to kilo-app-changelog-pending/
    );

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.12 (build 42)\n\n- new (#91)\n\n'
    );

    // The next build's branch accepts the section again: its own section goes
    // above the carried one, and the pending branch is dropped.
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    writeFixture(seed, 'next.md', '- next (#92)\n');
    const landed = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'next.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(landed.status, 0, landed.stderr);
    assert.match(landed.stdout, /changelog: landed ## 1\.0\.13 \(build 43\) on bump as [0-9a-f]+/);

    git(seed, ['fetch', '-q', 'origin', 'bump']);
    const content = git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.md']);
    assert.equal(
      content,
      '# Kilo App Changelog\n\nprose\n\n## 1.0.13 (build 43)\n\n- next (#92)\n\n## 1.0.12 (build 42)\n\n- new (#91)\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );

    const pendingRefs = git(seed, ['ls-remote', '--heads', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(pendingRefs, '', 'the pending branch must be dropped once its sections land');

    // A re-run of the same build is a no-op that still reports the section as
    // landed, so the changelog job opens or refreshes the PR for it.
    const rerun = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'next.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(
      rerun.stdout,
      /changelog: landed ## 1\.0\.13 \(build 43\) on bump \(already present\)/
    );
  } finally {
    cleanup(root);
  }
});

test('write --land retries a branch it cannot read and carries the section instead of failing', () => {
  const root = tempDir('kilo-notes-land-retry-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // The branch is deleted from the remote while the land runs, after the
    // composition fetch but before the provenance check's own fetches: the check
    // cannot read it, which says nothing about its shape, so the land retries
    // and finally carries the section instead of refusing it.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const marker = join(root, 'fetch-intercepted');
    const wrapper = join(bin, 'git');
    writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ ! -f '${marker}' ]; then\n  for arg in "$@"; do\n    if [ "$arg" = '--no-tags' ]; then\n      : > '${marker}'\n      '${realGit}' -C '${remote}' update-ref -d refs/heads/bump\n      break\n    fi\n  done\nfi\nexec '${realGit}' "$@"\n`
    );
    chmodSync(wrapper, 0o755);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /changelog: attempt 1 rejected \(it could not be read: bump does not exist on origin\)/
    );
    assert.match(result.stdout, /carried to kilo-app-changelog-pending/);
    assert.doesNotMatch(result.stdout, /changelog: landed/);
    // Back to refusing would carry and exit 1; the run must stay green instead.
    assert.doesNotMatch(result.stdout, /refusing to land/);
    assert.doesNotMatch(result.stderr, /refusing to land/);

    assert.equal(git(seed, ['ls-remote', '--heads', 'origin', 'refs/heads/bump']), '');

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.13 (build 43)\n\n- new (#91)\n\n'
    );
  } finally {
    cleanup(root);
  }
});

test('two failed lands accumulate in the pending branch, newest first', () => {
  const root = tempDir('kilo-notes-carry-many-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(
      seed,
      'apps/mobile/CHANGELOG.md',
      '# Kilo App Changelog\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['push', '-q', 'origin', 'HEAD:main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read -r _ _ remote_ref _; do\n  case "$remote_ref" in\n    refs/heads/bump) echo "kilo-test: bump is gone" >&2; exit 1 ;;\n  esac\ndone\nexit 0\n'
    );
    chmodSync(hook, 0o755);

    writeFixture(seed, 'a.md', '- a (#91)\n');
    const first = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--body-file',
        'a.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(first.status, 0, first.stderr);
    writeFixture(seed, 'b.md', '- b (#92)\n');
    const second = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'b.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(second.status, 0, second.stderr);

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.13 (build 43)\n\n- b (#92)\n\n## 1.0.12 (build 42)\n\n- a (#91)\n\n'
    );

    // The third build's branch accepts the section: all three land in order.
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    writeFixture(seed, 'c.md', '- c (#93)\n');
    const third = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.14',
        '--ios-build',
        '44',
        '--body-file',
        'c.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(third.status, 0, third.stderr);
    git(seed, ['fetch', '-q', 'origin', 'bump']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.md']),
      '# Kilo App Changelog\n\n## 1.0.14 (build 44)\n\n- c (#93)\n\n## 1.0.13 (build 43)\n\n- b (#92)\n\n## 1.0.12 (build 42)\n\n- a (#91)\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );
    assert.equal(git(seed, ['ls-remote', '--heads', 'origin', 'kilo-app-changelog-pending']), '');
  } finally {
    cleanup(root);
  }
});

test('write --land refuses a branch that carries files the version bump did not write', () => {
  const root = tempDir('kilo-notes-verify-files-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // A commit that is not part of the version bump rides on the same ref.
    writeFixture(seed, 'apps/mobile/src/a.ts', 'export const a = 1;\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'feat(kilo-app): unrelated change']);
    git(seed, ['push', '-q', 'origin', 'bump']);
    const before = git(seed, ['ls-remote', 'origin', 'refs/heads/bump']);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to land ## 1\.0\.13 \(build 43\) on bump/);
    assert.match(result.stderr, /apps\/mobile\/src\/a\.ts/);
    assert.equal(git(seed, ['ls-remote', 'origin', 'refs/heads/bump']), before);

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.13 (build 43)\n\n- new (#91)\n\n'
    );

    const tip = before.split(/\s/)[0];
    assert.doesNotMatch(
      git(seed, ['show', `${tip}:apps/mobile/CHANGELOG.md`]),
      /## 1\.0\.13 \(build 43\)/
    );
  } finally {
    cleanup(root);
  }
});

test('write --land refuses a branch whose version line is not the only config change', () => {
  const root = tempDir('kilo-notes-verify-config-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n  name: 'kilo',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // The bump commit also renames the app: the diff is not the version line.
    writeFixture(
      seed,
      'apps/mobile/app.config.ts',
      "  version: '1.0.13',\n  name: 'kilo-renamed',\n"
    );
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore(kilo-app): rename']);
    git(seed, ['push', '-q', 'origin', 'bump']);
    const before = git(seed, ['ls-remote', 'origin', 'refs/heads/bump']);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /its apps\/mobile\/app\.config\.ts diff changes more than the version line/
    );
    assert.equal(git(seed, ['ls-remote', 'origin', 'refs/heads/bump']), before);

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.13 (build 43)\n\n- new (#91)\n\n'
    );
  } finally {
    cleanup(root);
  }
});

test('write --land refuses a branch with extra changes appended on the version line', () => {
  const root = tempDir('kilo-notes-verify-inline-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    git(seed, ['checkout', '-q', '-b', 'bump']);
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.13', extra: true,\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore(kilo-app): tampered version line']);
    git(seed, ['push', '-q', 'origin', 'bump']);
    const before = git(seed, ['ls-remote', 'origin', 'refs/heads/bump']);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /its apps\/mobile\/app\.config\.ts diff changes more than the version line/
    );
    assert.equal(git(seed, ['ls-remote', 'origin', 'refs/heads/bump']), before);
  } finally {
    cleanup(root);
  }
});

test('write --land accepts a conforming branch and reports the verified head and files', () => {
  const root = tempDir('kilo-notes-verify-report-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const land = (version, iosBuild) =>
      runScript(
        NOTES,
        [
          'write',
          '--version',
          version,
          '--ios-build',
          iosBuild,
          '--body-file',
          'notes.md',
          '--land',
          'origin:bump',
        ],
        { cwd: seed }
      );

    const expectedFiles = ['apps/mobile/CHANGELOG.md', 'apps/mobile/app.config.ts'];
    const reportedFiles = stdout => {
      const match = stdout.match(/^changelog-files=(.*)$/m);
      assert.ok(match, `no changelog-files line in:\n${stdout}`);
      const files = match[1].split(', ');
      assert.equal(files.length, 2, `expected two files, got ${files.join(', ')}`);
      assert.deepEqual([...files].sort(), [...expectedFiles].sort());
    };

    const first = land('1.0.13', '43');
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /changelog: landed/);
    const firstHead = first.stdout.match(/^changelog-head=([0-9a-f]{40})$/m);
    assert.ok(firstHead, `no changelog-head line in:\n${first.stdout}`);
    assert.equal(
      firstHead[1],
      git(seed, ['ls-remote', 'origin', 'refs/heads/bump']).split(/\s/)[0]
    );
    reportedFiles(first.stdout);

    const second = land('1.0.14', '44');
    assert.equal(second.status, 0, second.stderr);
    const secondHead = second.stdout.match(/^changelog-head=([0-9a-f]{40})$/m);
    assert.ok(secondHead, `no changelog-head line in:\n${second.stdout}`);
    assert.notEqual(secondHead[1], firstHead[1]);
    assert.equal(
      secondHead[1],
      git(seed, ['ls-remote', 'origin', 'refs/heads/bump']).split(/\s/)[0]
    );
    reportedFiles(second.stdout);
  } finally {
    cleanup(root);
  }
});

test('write --land accepts a conforming branch in a shallow clone and after main advanced', () => {
  const root = tempDir('kilo-notes-verify-shallow-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // Main advances during the build window, so the branch base is two commits
    // behind main's tip when the changelog job checks out.
    git(seed, ['checkout', '-q', 'main']);
    writeFixture(seed, 'README.md', 'first\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'docs: first']);
    writeFixture(seed, 'README.md', 'second\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'docs: second']);
    git(seed, ['push', '-q', 'origin', 'main']);

    // The changelog job's checkout: fetch-depth 1.
    const shallow = join(root, 'shallow');
    git(root, ['clone', '-q', '--depth=1', '--branch', 'main', `file://${remote}`, shallow]);
    git(shallow, ['config', 'user.name', 'Kilo Test']);
    git(shallow, ['config', 'user.email', 'test@kilo.ai']);
    git(shallow, ['config', 'commit.gpgsign', 'false']);
    assert.equal(git(shallow, ['rev-parse', '--is-shallow-repository']).trim(), 'true');

    writeFixture(shallow, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: shallow }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /changelog: landed/);
    assert.match(result.stdout, /^changelog-head=[0-9a-f]{40}$/m);
  } finally {
    cleanup(root);
  }
});

test('write --land refuses a branch that shares no history with main', () => {
  const root = tempDir('kilo-notes-verify-orphan-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);

    // An unrelated tree that still looks like a version bump by its files.
    git(seed, ['checkout', '-q', '--orphan', 'orphan-bump']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Other Changelog\n\n## 9.9.9\n\n- other\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '9.9.9',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'feat: unrelated history']);
    git(seed, ['push', '-q', 'origin', 'orphan-bump:bump']);
    const before = git(seed, ['ls-remote', 'origin', 'refs/heads/bump']);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to land/);
    assert.match(result.stderr, /it shares no history with main/);
    assert.equal(git(seed, ['ls-remote', 'origin', 'refs/heads/bump']), before);

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.13 (build 43)\n\n- new (#91)\n\n'
    );
  } finally {
    cleanup(root);
  }
});

// A branch whose diff from its merge base is empty carries no version line, so
// it is not the bump this run built: it must be refused, never accepted as a
// land that reports no changed files to the workflow.
test('write --land refuses a branch with no version bump of its own', () => {
  const root = tempDir('kilo-notes-verify-empty-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);

    // The ref names main's own tip: the branch has no commit of its own.
    git(seed, ['branch', 'bump', 'main']);
    git(seed, ['push', '-q', 'origin', 'bump']);
    const before = git(seed, ['ls-remote', 'origin', 'refs/heads/bump']);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.13',
        '--ios-build',
        '43',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to land ## 1\.0\.13 \(build 43\) on bump/);
    assert.match(result.stderr, /it carries no apps\/mobile\/app\.config\.ts version line/);
    assert.doesNotMatch(result.stdout, /^changelog-files=/m);
    assert.equal(git(seed, ['ls-remote', 'origin', 'refs/heads/bump']), before);

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      '## 1.0.13 (build 43)\n\n- new (#91)\n\n'
    );
  } finally {
    cleanup(root);
  }
});

// Two runs can fail to land in the same window. Each one carries the sections it
// read and writes the whole pending branch, so without a compare-and-swap on the
// commit it read, the second push would drop the section the first one just
// carried there.
test('a carry whose pending branch advanced under it keeps both sections', () => {
  const root = tempDir('kilo-notes-carry-race-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['push', '-q', 'origin', 'HEAD:main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');
    const seedBranch = git(seed, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

    // An earlier build already carried one section to the pending branch.
    const carried = '## 1.0.11 (build 41)\n\n- older (#90)\n\n';
    git(seed, ['checkout', '-q', '-b', 'carried']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.pending.md', carried);
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: carried']);
    git(seed, ['push', '-q', 'origin', 'HEAD:kilo-app-changelog-pending']);
    git(seed, ['checkout', '-q', seedBranch]);

    // A second run holds its own carry of another build's section, ready to land
    // on the pending branch at the instant this run pushes its own.
    const other = '## 1.0.13 (build 43)\n\n- other (#93)\n\n';
    const writer = join(root, 'writer');
    git(root, ['clone', '-q', remote, writer]);
    git(writer, ['config', 'user.name', 'Kilo Test']);
    git(writer, ['config', 'user.email', 'test@kilo.ai']);
    git(writer, ['config', 'commit.gpgsign', 'false']);
    git(writer, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    git(writer, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
    writeFixture(writer, 'apps/mobile/CHANGELOG.pending.md', `${other}${carried}`);
    git(writer, ['add', '-A']);
    git(writer, ['commit', '-q', '-m', 'chore: competing carry']);
    const competing = git(writer, ['rev-parse', 'HEAD']).trim();

    // This run's first push to the pending branch loses that race exactly as a
    // stale compare-and-swap would: the other run's carry lands first and the
    // push is refused. The push after the re-read sees the advanced branch and
    // is allowed through.
    const raced = join(root, 'raced');
    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      [
        '#!/bin/sh',
        'while read -r _ _ remote_ref _; do',
        '  case "$remote_ref" in',
        '    refs/heads/bump) echo "kilo-test: bump is gone" >&2; exit 1 ;;',
        '    refs/heads/kilo-app-changelog-pending)',
        `      if [ ! -f "${raced}" ]; then`,
        `        : > "${raced}"`,
        `        git -C "${writer}" push -q --force origin "${competing}:refs/heads/kilo-app-changelog-pending" || exit 1`,
        '        echo "kilo-test: the pending branch advanced under this run" >&2',
        '        exit 1',
        '      fi',
        '      ;;',
        '  esac',
        'done',
        'exit 0',
        '',
      ].join('\n')
    );
    chmodSync(hook, 0o755);

    writeFixture(seed, 'notes.md', '- mine (#92)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /changelog: pending ## 1\.0\.12 \(build 42\) carried to kilo-app-changelog-pending/
    );

    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      `## 1.0.12 (build 42)\n\n- mine (#92)\n\n${other}${carried}`,
      'the section this run carried and the one it raced must both survive'
    );
  } finally {
    cleanup(root);
  }
});

// A land reads the pending branch, incorporates its sections, and then deletes
// the branch. A carry that lands in that window must not be deleted with it.
test('a land keeps a pending branch that advanced after its snapshot', () => {
  const root = tempDir('kilo-notes-clear-race-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(
      seed,
      'apps/mobile/CHANGELOG.md',
      '# Kilo App Changelog\n\n## 1.0.10 (build 40)\n\n- oldest (#89)\n\n'
    );
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['push', '-q', 'origin', 'HEAD:main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');
    const seedBranch = git(seed, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

    const carried = '## 1.0.11 (build 41)\n\n- older (#90)\n\n';
    git(seed, ['checkout', '-q', '-b', 'carried']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.pending.md', carried);
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: carried']);
    git(seed, ['push', '-q', 'origin', 'HEAD:kilo-app-changelog-pending']);
    git(seed, ['checkout', '-q', seedBranch]);

    const other = '## 1.0.13 (build 43)\n\n- other (#93)\n\n';
    const writer = join(root, 'writer');
    git(root, ['clone', '-q', remote, writer]);
    git(writer, ['config', 'user.name', 'Kilo Test']);
    git(writer, ['config', 'user.email', 'test@kilo.ai']);
    git(writer, ['config', 'commit.gpgsign', 'false']);
    git(writer, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    git(writer, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
    writeFixture(writer, 'apps/mobile/CHANGELOG.pending.md', `${other}${carried}`);
    git(writer, ['add', '-A']);
    git(writer, ['commit', '-q', '-m', 'chore: competing carry']);
    const competing = git(writer, ['rev-parse', 'HEAD']).trim();

    // The other run's carry lands on the pending branch while this run pushes
    // its changelog onto the version-bump branch: after this run read the
    // pending branch, before it clears it. The clear must then refuse.
    const raced = join(root, 'raced');
    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      [
        '#!/bin/sh',
        'while read -r _ _ remote_ref _; do',
        '  case "$remote_ref" in',
        '    refs/heads/bump)',
        `      if [ ! -f "${raced}" ]; then`,
        `        : > "${raced}"`,
        `        git -C "${writer}" push -q --force origin "${competing}:refs/heads/kilo-app-changelog-pending" || exit 1`,
        '        echo "kilo-test: another run carried a section while this run landed" >&2',
        '      fi',
        '      ;;',
        '  esac',
        'done',
        'exit 0',
        '',
      ].join('\n')
    );
    chmodSync(hook, 0o755);

    writeFixture(seed, 'notes.md', '- mine (#92)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /changelog: landed ## 1\.0\.12 \(build 42\) on bump as [0-9a-f]+/);

    const pendingRefs = git(seed, ['ls-remote', '--heads', 'origin', 'kilo-app-changelog-pending']);
    assert.notEqual(
      pendingRefs,
      '',
      'the branch advanced after the read, so the clear must refuse'
    );
    git(seed, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']),
      `${other}${carried}`,
      'the carry that landed in the window must stay on the branch'
    );

    git(seed, ['fetch', '-q', 'origin', 'bump']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.md']),
      '# Kilo App Changelog\n\n## 1.0.12 (build 42)\n\n- mine (#92)\n\n## 1.0.11 (build 41)\n\n- older (#90)\n\n## 1.0.10 (build 40)\n\n- oldest (#89)\n\n'
    );

    // The next build lands its own section, carries the section the refused
    // clear left behind, and clears the branch because nothing advanced since
    // it read them.
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    writeFixture(seed, 'next.md', '- next (#94)\n');
    const next = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.14',
        '--ios-build',
        '44',
        '--body-file',
        'next.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(next.status, 0, next.stderr);
    assert.equal(
      git(seed, ['ls-remote', '--heads', 'origin', 'kilo-app-changelog-pending']),
      '',
      'the branch matches the snapshot the next land read, so it is dropped'
    );
    git(seed, ['fetch', '-q', 'origin', 'bump']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.md']),
      '# Kilo App Changelog\n\n## 1.0.14 (build 44)\n\n- next (#94)\n\n## 1.0.13 (build 43)\n\n- other (#93)\n\n## 1.0.12 (build 42)\n\n- mine (#92)\n\n## 1.0.11 (build 41)\n\n- older (#90)\n\n## 1.0.10 (build 40)\n\n- oldest (#89)\n\n'
    );
  } finally {
    cleanup(root);
  }
});

test('a retry of a carried build writes its section once', () => {
  const root = tempDir('kilo-notes-carry-retry-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);
    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['push', '-q', 'origin', 'HEAD:main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read -r _ _ remote_ref _; do\n  case "$remote_ref" in\n    refs/heads/bump) echo "kilo-test: bump is gone" >&2; exit 1 ;;\n  esac\ndone\nexit 0\n'
    );
    chmodSync(hook, 0o755);

    writeFixture(seed, 'a.md', '- a (#91)\n');
    const args = [
      'write',
      '--version',
      '1.0.12',
      '--ios-build',
      '42',
      '--body-file',
      'a.md',
      '--land',
      'origin:bump',
    ];
    assert.equal(runScript(NOTES, args, { cwd: seed }).status, 0);

    // The same build runs again and its branch accepts the section now: the
    // carried copy must not be written a second time.
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    const retry = runScript(NOTES, args, { cwd: seed });
    assert.equal(retry.status, 0, retry.stderr);
    git(seed, ['fetch', '-q', 'origin', 'bump']);
    assert.equal(
      git(seed, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.md']),
      '# Kilo App Changelog\n\n## 1.0.12 (build 42)\n\n- a (#91)\n\n'
    );
    assert.equal(git(seed, ['ls-remote', '--heads', 'origin', 'kilo-app-changelog-pending']), '');
  } finally {
    cleanup(root);
  }
});

test('splitSections keeps every carried section and its heading', () => {
  assert.deepEqual(splitSections(''), []);
  assert.deepEqual(splitSections('## 1.0.12 (build 42)\n\n- new (#91)\n\n'), [
    '## 1.0.12 (build 42)\n\n- new (#91)\n\n',
  ]);
  assert.deepEqual(
    splitSections(
      '## 1.0.13 (build 43)\n\n- next (#92)\n\n## 1.0.12 (build 42)\n\n- new (#91)\n\n'
    ),
    ['## 1.0.13 (build 43)\n\n- next (#92)\n\n', '## 1.0.12 (build 42)\n\n- new (#91)\n\n']
  );
});

test('notes usage errors exit 2', () => {
  assert.equal(runScript(NOTES, ['write']).status, 2);
  assert.equal(runScript(NOTES, ['unknown']).status, 2);
});

const NOW = '2026-09-23T06:44:56Z';
const NOW_MS = Date.parse(NOW);
const NOW_S = Math.floor(NOW_MS / 1000);
const WINDOW_START_S = Math.floor((NOW_MS - 24 * 3_600_000) / 1000);

test('the cap window counts a tag exactly at now and drops one at the window start', () => {
  const dir = initRepo('kilo-cap-edge-');
  try {
    commit(dir, { 'README.md': 'x\n' }, 'chore: seed');
    tagAt(dir, 'kilo-app-upload/at-window-start', WINDOW_START_S);
    tagAt(dir, 'kilo-app-upload/just-inside', WINDOW_START_S + 1);
    tagAt(dir, 'kilo-app-upload/at-now', NOW_S);
    const result = runScript(CAP, ['--cap', '10', '--now', NOW], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trimEnd().split('\n');
    assert.equal(
      lines[0],
      'kilo-app release upload cap: 2 App Store Connect uploads in the last 24h (cap 10, window 2026-09-22T06:44:56Z..2026-09-23T06:44:56Z)'
    );
    assert.equal(lines[1], 'kilo-app release upload cap: 2 of 10 slots used - proceeding');
    assert.equal(lines[2], 'allowed=true');
  } finally {
    cleanup(dir);
  }
});

test('21 uploads in the window hold the release; a different now sees none', () => {
  const dir = initRepo('kilo-cap-hold-');
  try {
    commit(dir, { 'README.md': 'x\n' }, 'chore: seed');
    const base = Math.floor(Date.parse('2026-09-23T00:00:00Z') / 1000);
    for (let index = 0; index < 21; index += 1) {
      tagAt(dir, `kilo-app-upload/2026-09-23-${String(index).padStart(3, '0')}`, base + index * 60);
    }
    const held = runScript(CAP, ['--cap', '10', '--now', NOW], { cwd: dir });
    assert.equal(held.status, 0, held.stderr);
    const lines = held.stdout.trimEnd().split('\n');
    assert.equal(
      lines[0],
      'kilo-app release upload cap: 21 App Store Connect uploads in the last 24h (cap 10, window 2026-09-22T06:44:56Z..2026-09-23T06:44:56Z)'
    );
    assert.equal(
      lines[1],
      'kilo-app release upload cap: HOLD - nothing is built; 21 of 10 slots used, the oldest upload in the window (kilo-app-upload/2026-09-23-000, 2026-09-23T00:00:00Z) frees a slot at 2026-09-24T00:00:00Z'
    );
    assert.equal(lines[2], 'allowed=false');

    const earlier = runScript(CAP, ['--cap', '10', '--now', '2026-09-21T00:00:00Z'], {
      cwd: dir,
    });
    assert.equal(earlier.status, 0, earlier.stderr);
    const earlierLines = earlier.stdout.trimEnd().split('\n');
    assert.equal(
      earlierLines[0],
      'kilo-app release upload cap: 0 App Store Connect uploads in the last 24h (cap 10, window 2026-09-20T00:00:00Z..2026-09-21T00:00:00Z)'
    );
    assert.equal(earlierLines[1], 'kilo-app release upload cap: 0 of 10 slots used - proceeding');
    assert.equal(earlierLines[2], 'allowed=true');
  } finally {
    cleanup(dir);
  }
});

test('no tags at all proceeds and an unreadable tag history exits 1', () => {
  const dir = initRepo('kilo-cap-empty-');
  try {
    commit(dir, { 'README.md': 'x\n' }, 'chore: seed');
    const empty = runScript(CAP, ['--now', NOW], { cwd: dir });
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(empty.stdout.trimEnd().split('\n')[2], 'allowed=true');
  } finally {
    cleanup(dir);
  }

  const outside = tempDir('kilo-cap-nogit-');
  try {
    const result = runScript(CAP, ['--now', NOW], { cwd: outside });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot list the upload markers/);
  } finally {
    cleanup(outside);
  }
});

test('the cap counts iOS upload markers and ignores release tags', () => {
  const dir = initRepo('kilo-cap-markers-');
  try {
    commit(dir, { 'README.md': 'x\n' }, 'chore: seed');
    const base = Math.floor(Date.parse('2026-09-23T00:00:00Z') / 1000);
    // A release tag is written only after Submit iOS *and* Submit Android, so a
    // partial run has an upload marker and no release tag: only markers count.
    for (let index = 0; index < 9; index += 1) {
      tagAt(dir, `kilo-app-upload/2026-09-23-${index}`, base + index * 60);
    }
    for (let index = 0; index < 2; index += 1) {
      tagAt(dir, `kilo-app-release/2026-09-23-${index}`, base + 600 + index * 60);
    }
    const result = runScript(CAP, ['--cap', '10', '--now', NOW], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trimEnd().split('\n');
    assert.equal(
      lines[0],
      'kilo-app release upload cap: 9 App Store Connect uploads in the last 24h (cap 10, window 2026-09-22T06:44:56Z..2026-09-23T06:44:56Z)'
    );
    assert.equal(lines[1], 'kilo-app release upload cap: 9 of 10 slots used - proceeding');
    assert.equal(lines[2], 'allowed=true');

    // Nine markers plus the two release tags stay under the cap: only the
    // markers count. A tenth marker is the upload that holds the gate.
    tagAt(dir, 'kilo-app-upload/2026-09-23-tenth', base + 1200);
    const held = runScript(CAP, ['--cap', '10', '--now', NOW], { cwd: dir });
    assert.equal(held.status, 0, held.stderr);
    assert.equal(held.stdout.trimEnd().split('\n')[2], 'allowed=false');
  } finally {
    cleanup(dir);
  }
});

test('--prefix narrows the count to the named marker prefix', () => {
  const dir = initRepo('kilo-cap-prefix-');
  try {
    commit(dir, { 'README.md': 'x\n' }, 'chore: seed');
    const base = Math.floor(Date.parse('2026-09-23T00:00:00Z') / 1000);
    tagAt(dir, 'kilo-app-upload/2026-09-23-000', base);
    tagAt(dir, 'other-prefix/2026-09-23-000', base + 60);
    const result = runScript(CAP, ['--cap', '10', '--now', NOW, '--prefix', 'other-prefix/'], {
      cwd: dir,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trimEnd().split('\n')[2], 'allowed=true');
    assert.match(result.stdout, /1 App Store Connect uploads in the last 24h/);
  } finally {
    cleanup(dir);
  }
});

test('cap usage errors exit 2', () => {
  assert.equal(runScript(CAP, ['--cap', 'nope']).status, 2);
  assert.equal(runScript(CAP, ['--now', 'not-a-date']).status, 2);
  assert.equal(runScript(CAP, ['--unknown']).status, 2);
});

// `--cap 9.5` would admit a run with nine markers and raise the count to ten,
// above the count the caller asked to hold, so a fractional cap is a usage
// error rather than a rounded one.
test('a fractional cap exits 2 instead of admitting one upload too many', () => {
  const dir = initRepo('kilo-cap-fraction-');
  try {
    commit(dir, { 'README.md': 'x\n' }, 'chore: seed');
    for (let index = 0; index < 9; index += 1) {
      tagAt(dir, `kilo-app-upload/marker-${index}`, NOW_S - 60);
    }
    const result = runScript(CAP, ['--cap', '9.5', '--now', NOW], { cwd: dir });
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /--cap must be a positive whole number/);
    assert.equal(result.stdout.includes('allowed=true'), false);
  } finally {
    cleanup(dir);
  }
});
