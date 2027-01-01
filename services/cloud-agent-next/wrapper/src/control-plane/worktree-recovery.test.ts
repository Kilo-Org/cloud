import { describe, expect, it, setSystemTime } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { restoreWorktreeRecovery } from './worktree-recovery.js';

const exec = promisify(execFile);
const added = (file: string, text = 'recovered') =>
  `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${text}\n`;

async function createGitShim() {
  const shim = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-shim-'));
  const log = path.join(shim, 'git.log');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitPath = path.join(shim, 'git');
  await fs.writeFile(
    gitPath,
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$GIT_SHIM_LOG"\nexec "$GIT_SHIM_REAL" "$@"\n',
    { mode: 0o755 }
  );
  return {
    env: {
      ...process.env,
      PATH: `${shim}:${process.env.PATH ?? ''}`,
      GIT_SHIM_LOG: log,
      GIT_SHIM_REAL: realGit,
    },
    lines: async () => (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean),
    cleanup: () => fs.rm(shim, { recursive: true, force: true }),
  };
}

function countLstat() {
  const original = fs.lstat;
  const calls: string[] = [];
  fs.lstat = (async (candidate: string) => {
    calls.push(candidate);
    return original(candidate);
  }) as unknown as typeof fs.lstat;
  return {
    calls,
    restore: () => {
      fs.lstat = original;
    },
  };
}

describe('local worktree recovery', () => {
  it('restores additions, modifications and deletions without changing the index', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    try {
      await exec('git', ['init', root]);
      await fs.writeFile(path.join(root, 'modified.txt'), 'before\n');
      await fs.writeFile(path.join(root, 'deleted.txt'), 'delete\n');
      await exec('git', ['add', '.'], { cwd: root });
      const diff = await restoreWorktreeRecovery(
        root,
        {
          files: [
            { path: 'added.txt', status: 'added', patch: added('added.txt') },
            {
              path: 'modified.txt',
              status: 'modified',
              patch:
                'diff --git a/modified.txt b/modified.txt\n--- a/modified.txt\n+++ b/modified.txt\n@@ -1 +1 @@\n-before\n+after\n',
            },
            {
              path: 'deleted.txt',
              status: 'deleted',
              patch:
                'diff --git a/deleted.txt b/deleted.txt\ndeleted file mode 100644\n--- a/deleted.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-delete\n',
            },
          ],
        },
        process.env,
        AbortSignal.timeout(10_000)
      );
      expect(diff.applied).toBe(3);
      expect(await fs.readFile(path.join(root, 'added.txt'), 'utf8')).toBe('recovered\n');
      expect(await fs.readFile(path.join(root, 'modified.txt'), 'utf8')).toBe('after\n');
      expect(
        await fs.access(path.join(root, 'deleted.txt')).then(
          () => true,
          () => false
        )
      ).toBe(false);
      expect((await exec('git', ['show', ':modified.txt'], { cwd: root })).stdout).toBe('before\n');
      const repeated = await restoreWorktreeRecovery(
        root,
        {
          files: [
            { path: 'added.txt', status: 'added', patch: added('added.txt') },
            {
              path: 'modified.txt',
              status: 'modified',
              patch:
                'diff --git a/modified.txt b/modified.txt\n--- a/modified.txt\n+++ b/modified.txt\n@@ -1 +1 @@\n-before\n+after\n',
            },
            {
              path: 'deleted.txt',
              status: 'deleted',
              patch:
                'diff --git a/deleted.txt b/deleted.txt\ndeleted file mode 100644\n--- a/deleted.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-delete\n',
            },
          ],
        },
        process.env,
        AbortSignal.timeout(10_000)
      );
      expect(repeated.applied).toBe(3);
      expect(repeated.skipped).toBe(0);
      expect(await fs.readFile(path.join(root, 'modified.txt'), 'utf8')).toBe('after\n');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('ignores caller-supplied repository selection variables', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-outside-'));
    try {
      await exec('git', ['init', root]);
      const diff = await restoreWorktreeRecovery(
        root,
        { files: [{ path: 'added.txt', status: 'added', patch: added('added.txt', 'kept') }] },
        {
          ...process.env,
          GIT_DIR: path.join(root, '.git'),
          GIT_WORK_TREE: outside,
        },
        AbortSignal.timeout(10_000)
      );
      expect(diff).toMatchObject({ applied: 1, skipped: 0, total: 1 });
      expect(await fs.readFile(path.join(root, 'added.txt'), 'utf8')).toBe('kept\n');
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('ignores caller-supplied git configuration when applying patches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-outside-'));
    const marker = path.join(outside, 'filter-ran');
    const config = path.join(root, 'global.gitconfig');
    try {
      await exec('git', ['init', root]);
      await fs.writeFile(path.join(root, '.gitattributes'), '*.txt filter=outside\n');
      await fs.writeFile(
        config,
        `[filter "outside"]\n\tsmudge = touch "${marker}"\n\tclean = cat\n`
      );
      const diff = await restoreWorktreeRecovery(
        root,
        { files: [{ path: 'added.txt', status: 'added', patch: added('added.txt', 'kept') }] },
        { ...process.env, GIT_CONFIG_GLOBAL: config },
        AbortSignal.timeout(10_000)
      );
      expect(diff).toMatchObject({ applied: 1, skipped: 0, total: 1 });
      expect(await fs.readFile(path.join(root, 'added.txt'), 'utf8')).toBe('kept\n');
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('applies a patch without a redundant pre-check subprocess', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const shim = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-shim-'));
    const log = path.join(shim, 'git.log');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    try {
      await exec('git', ['init', root]);
      const gitPath = path.join(shim, 'git');
      await fs.writeFile(
        gitPath,
        '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$GIT_SHIM_LOG"\nexec "$GIT_SHIM_REAL" "$@"\n',
        { mode: 0o755 }
      );
      const diff = await restoreWorktreeRecovery(
        root,
        { files: [{ path: 'added.txt', status: 'added', patch: added('added.txt') }] },
        {
          ...process.env,
          PATH: `${shim}:${process.env.PATH ?? ''}`,
          GIT_SHIM_LOG: log,
          GIT_SHIM_REAL: realGit,
        },
        AbortSignal.timeout(10_000)
      );
      expect(diff.applied).toBe(1);
      const lines = (await fs.readFile(log, 'utf8')).trim().split('\n');
      expect(lines.some(line => line.startsWith('apply --check '))).toBe(false);
      expect(lines.some(line => line.startsWith('apply --whitespace=nowarn '))).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(shim, { recursive: true, force: true });
    }
  });

  it('skips conflicts, missing patches, traversal, symlinks and multi-file patches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-outside-'));
    try {
      await exec('git', ['init', root]);
      await fs.writeFile(path.join(root, 'exists.txt'), 'surviving\n');
      await fs.writeFile(path.join(root, 'conflict.txt'), 'older ingest\n');
      await fs.symlink(outside, path.join(root, 'link'));
      const diff = await restoreWorktreeRecovery(
        root,
        {
          files: [
            { path: 'exists.txt', status: 'added', patch: added('exists.txt') },
            {
              path: 'conflict.txt',
              status: 'modified',
              patch:
                'diff --git a/conflict.txt b/conflict.txt\n--- a/conflict.txt\n+++ b/conflict.txt\n@@ -1 +1 @@\n-base\n+newer local\n',
            },
            { path: 'missing.txt', status: 'modified' },
            { path: '../escape.txt', status: 'added', patch: added('../escape.txt') },
            { path: 'link/escape.txt', status: 'added', patch: added('link/escape.txt') },
            { path: 'safe.txt', status: 'added', patch: added('safe.txt') + added('other.txt') },
            { path: '.git/config', status: 'modified', patch: added('.git/config') },
            {
              path: 'symlink',
              status: 'added',
              patch: added('symlink').replace('100644', '120000'),
            },
          ],
        },
        process.env,
        AbortSignal.timeout(10_000)
      );
      expect(diff.applied).toBe(0);
      expect(diff.skipped).toBe(8);
      expect(await fs.readFile(path.join(root, 'exists.txt'), 'utf8')).toBe('surviving\n');
      expect(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8')).toBe('older ingest\n');
      expect(await fs.readdir(outside)).toEqual([]);
      expect(
        await fs.access(path.join(root, 'safe.txt')).then(
          () => true,
          () => false
        )
      ).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('batches independent patches while memoizing shared ancestor checks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const shim = await createGitShim();
    const files = Array.from({ length: 6 }, (_, index) => ({
      path: `deep/one/two/three/four/file-${index}.txt`,
      status: 'added' as const,
      patch: added(`deep/one/two/three/four/file-${index}.txt`, `value-${index}`),
    }));
    const lstat = countLstat();
    // Freeze wall-clock time so cached ancestor checks cannot expire mid-test
    // on a slow runner while git subprocesses are spawned.
    setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    try {
      await exec('git', ['init', root]);
      const diff = await restoreWorktreeRecovery(
        root,
        { files },
        shim.env,
        AbortSignal.timeout(10_000)
      );
      expect(diff).toMatchObject({ applied: 6, skipped: 0, total: 6 });
      const sharedAncestor = path.join(root, 'deep/one/two/three/four');
      expect(lstat.calls.filter(call => call === sharedAncestor)).toHaveLength(1);
      for (const file of files) {
        expect(lstat.calls.filter(call => call === path.join(root, file.path))).toHaveLength(1);
        expect(await fs.readFile(path.join(root, file.path), 'utf8')).toBe(
          `value-${files.indexOf(file)}\n`
        );
      }
      // Five shared ancestors plus one fresh leaf check per file.
      expect(lstat.calls).toHaveLength(11);
      const lines = await shim.lines();
      expect(lines.filter(line => line.startsWith('apply --numstat '))).toHaveLength(6);
      expect(lines.filter(line => line.startsWith('apply --reverse '))).toHaveLength(6);
      expect(lines.filter(line => line.startsWith('apply --whitespace=nowarn '))).toHaveLength(1);
    } finally {
      setSystemTime();
      lstat.restore();
      await shim.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps mixed already-applied, conflicting and unsafe patches isolated in order', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const escape = path.join(path.dirname(root), `escape-${path.basename(root)}.txt`);
    try {
      await exec('git', ['init', root]);
      await fs.writeFile(path.join(root, 'applied.txt'), 'old\n');
      await fs.writeFile(path.join(root, 'conflict.txt'), 'local\n');
      await exec('git', ['add', '.'], { cwd: root });
      await fs.writeFile(path.join(root, 'applied.txt'), 'new\n');
      const diff = await restoreWorktreeRecovery(
        root,
        {
          files: [
            { path: 'fresh-a.txt', status: 'added', patch: added('fresh-a.txt', 'a') },
            {
              path: 'applied.txt',
              status: 'modified',
              patch:
                'diff --git a/applied.txt b/applied.txt\n--- a/applied.txt\n+++ b/applied.txt\n@@ -1 +1 @@\n-old\n+new\n',
            },
            {
              path: `../${path.basename(escape)}`,
              status: 'added',
              patch: added(path.basename(escape)),
            },
            {
              path: 'conflict.txt',
              status: 'modified',
              patch:
                'diff --git a/conflict.txt b/conflict.txt\n--- a/conflict.txt\n+++ b/conflict.txt\n@@ -1 +1 @@\n-base\n+newer\n',
            },
            { path: 'fresh-b.txt', status: 'added', patch: added('fresh-b.txt', 'b') },
          ],
        },
        process.env,
        AbortSignal.timeout(10_000)
      );
      expect(diff).toMatchObject({ applied: 3, skipped: 2, total: 5 });
      expect(diff.skippedDiffs).toEqual([
        { file: `../${path.basename(escape)}`, reason: 'outside_workspace' },
        { file: 'conflict.txt', reason: 'patch_apply_failed' },
      ]);
      expect(await fs.readFile(path.join(root, 'fresh-a.txt'), 'utf8')).toBe('a\n');
      expect(await fs.readFile(path.join(root, 'fresh-b.txt'), 'utf8')).toBe('b\n');
      expect(await fs.readFile(path.join(root, 'applied.txt'), 'utf8')).toBe('new\n');
      expect(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8')).toBe('local\n');
      expect((await exec('git', ['show', ':applied.txt'], { cwd: root })).stdout).toBe('old\n');
      expect(
        await fs.access(escape).then(
          () => true,
          () => false
        )
      ).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('flushes dependent paths and rechecks cached ancestors after a mutation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const lstat = countLstat();
    // Freeze wall-clock time so cached ancestor checks cannot expire mid-test.
    setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    try {
      await exec('git', ['init', root]);
      const diff = await restoreWorktreeRecovery(
        root,
        {
          files: [
            { path: 'top/sub/a', status: 'added', patch: added('top/sub/a', 'a') },
            { path: 'top/sub/a/b', status: 'added', patch: added('top/sub/a/b', 'b') },
          ],
        },
        process.env,
        AbortSignal.timeout(10_000)
      );
      expect(diff).toMatchObject({ applied: 1, skipped: 1, total: 2 });
      expect(diff.skippedDiffs).toEqual([{ file: 'top/sub/a/b', reason: 'patch_apply_failed' }]);
      expect(await fs.readFile(path.join(root, 'top/sub/a'), 'utf8')).toBe('a\n');
      expect(lstat.calls.filter(call => call === path.join(root, 'top/sub'))).toHaveLength(2);
    } finally {
      setSystemTime();
      lstat.restore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('overlaps independent preflights within a bounded concurrency limit', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const shim = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-shim-'));
    const active = path.join(shim, 'active');
    const log = path.join(shim, 'git.log');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const files = Array.from({ length: 8 }, (_, index) => ({
      path: `file-${index}.txt`,
      status: 'added' as const,
      patch: added(`file-${index}.txt`, `value-${index}`),
    }));
    try {
      await exec('git', ['init', root]);
      await fs.mkdir(active);
      await fs.writeFile(
        path.join(shim, 'git'),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_SHIM_LOG"
if [ "$1" = "apply" ] && [ "$2" = "--numstat" ]; then
  touch "$GIT_SHIM_ACTIVE/$$"
  i=0
  count=$(ls "$GIT_SHIM_ACTIVE" | wc -l | tr -d ' ')
  while [ "$count" -lt 8 ] && [ "$i" -lt 20 ]; do
    sleep 0.01
    count=$(ls "$GIT_SHIM_ACTIVE" | wc -l | tr -d ' ')
    i=$((i+1))
  done
  printf 'active %s\\n' "$count" >> "$GIT_SHIM_LOG"
  rm -f "$GIT_SHIM_ACTIVE/$$"
fi
exec "$GIT_SHIM_REAL" "$@"
`,
        { mode: 0o755 }
      );
      const diff = await restoreWorktreeRecovery(
        root,
        { files },
        {
          ...process.env,
          PATH: `${shim}:${process.env.PATH ?? ''}`,
          GIT_SHIM_LOG: log,
          GIT_SHIM_REAL: realGit,
          GIT_SHIM_ACTIVE: active,
        },
        AbortSignal.timeout(15_000)
      );
      expect(diff).toMatchObject({ applied: 8, skipped: 0, total: 8 });
      for (const file of files) {
        expect(await fs.readFile(path.join(root, file.path), 'utf8')).toBe(
          `value-${files.indexOf(file)}\n`
        );
      }
      const activeCounts = (await fs.readFile(log, 'utf8'))
        .split('\n')
        .filter(line => line.startsWith('active '))
        .map(line => Number(line.slice('active '.length)));
      expect(activeCounts).toHaveLength(8);
      expect(Math.max(...activeCounts)).toBeGreaterThanOrEqual(2);
      expect(Math.max(...activeCounts)).toBeLessThanOrEqual(4);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(shim, { recursive: true, force: true });
    }
  });

  it('writes each prepared patch once when falling back to individual application', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const originalWriteFile = fs.writeFile;
    const patchWrites: string[] = [];
    fs.writeFile = (async (...args: unknown[]) => {
      const [file] = args;
      if (typeof file === 'string' && file.endsWith('.patch')) patchWrites.push(file);
      return (originalWriteFile as (...input: unknown[]) => Promise<void>)(...args);
    }) as unknown as typeof fs.writeFile;
    try {
      await exec('git', ['init', root]);
      await fs.writeFile(path.join(root, 'conflict.txt'), 'local\n');
      const files = [
        {
          path: 'conflict.txt',
          status: 'modified' as const,
          patch:
            'diff --git a/conflict.txt b/conflict.txt\n--- a/conflict.txt\n+++ b/conflict.txt\n@@ -1 +1 @@\n-base\n+newer\n',
        },
        { path: 'fresh-a.txt', status: 'added' as const, patch: added('fresh-a.txt', 'a') },
        { path: 'fresh-b.txt', status: 'added' as const, patch: added('fresh-b.txt', 'b') },
      ];
      const diff = await restoreWorktreeRecovery(
        root,
        { files },
        process.env,
        AbortSignal.timeout(10_000)
      );
      expect(diff).toMatchObject({ applied: 2, skipped: 1, total: 3 });
      expect(diff.skippedDiffs).toEqual([{ file: 'conflict.txt', reason: 'patch_apply_failed' }]);
      expect(await fs.readFile(path.join(root, 'fresh-a.txt'), 'utf8')).toBe('a\n');
      expect(await fs.readFile(path.join(root, 'fresh-b.txt'), 'utf8')).toBe('b\n');
      expect(await fs.readFile(path.join(root, 'conflict.txt'), 'utf8')).toBe('local\n');
      expect(patchWrites).toHaveLength(files.length + 1);
    } finally {
      fs.writeFile = originalWriteFile;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('waits for pending preflights and cleans up its temporary directory on abort', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    const shim = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-shim-'));
    const ready = path.join(shim, 'ready');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const before = (await fs.readdir(os.tmpdir())).filter(name =>
      name.startsWith('kilo-worktree-recovery-')
    );
    try {
      await exec('git', ['init', root]);
      await fs.mkdir(ready);
      await fs.writeFile(
        path.join(shim, 'git'),
        `#!/bin/sh
if [ "$1" = "apply" ] && [ "$2" = "--numstat" ]; then
  touch "$GIT_SHIM_READY/$$"
  i=0
  while [ "$i" -lt 500 ]; do
    sleep 0.01
    i=$((i+1))
  done
fi
exec "$GIT_SHIM_REAL" "$@"
`,
        { mode: 0o755 }
      );
      const controller = new AbortController();
      const reason = new Error('recovery cancelled mid-flight');
      const recovery = restoreWorktreeRecovery(
        root,
        {
          files: [
            { path: 'a.txt', status: 'added', patch: added('a.txt', 'a') },
            { path: 'b.txt', status: 'added', patch: added('b.txt', 'b') },
          ],
        },
        {
          ...process.env,
          PATH: `${shim}:${process.env.PATH ?? ''}`,
          GIT_SHIM_REAL: realGit,
          GIT_SHIM_READY: ready,
        },
        controller.signal
      );
      let started = 0;
      while (started < 2) {
        started = (await fs.readdir(ready)).length;
        if (started < 2) await new Promise(resolve => setTimeout(resolve, 5));
      }
      controller.abort(reason);
      const rejection = await recovery.then(
        () => undefined,
        error => error
      );
      expect(rejection).toBe(reason);
      expect(
        await fs.access(path.join(root, 'a.txt')).then(
          () => true,
          () => false
        )
      ).toBe(false);
      const after = (await fs.readdir(os.tmpdir())).filter(
        name => name.startsWith('kilo-worktree-recovery-') && !before.includes(name)
      );
      expect(after).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(shim, { recursive: true, force: true });
    }
  });

  it('rejects when the recovery signal is already aborted', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-recovery-test-'));
    try {
      await exec('git', ['init', root]);
      const controller = new AbortController();
      const reason = new Error('recovery cancelled');
      controller.abort(reason);
      const rejection = await restoreWorktreeRecovery(
        root,
        { files: [{ path: 'added.txt', status: 'added', patch: added('added.txt') }] },
        process.env,
        controller.signal
      ).then(
        () => undefined,
        error => error
      );
      expect(rejection).toBe(reason);
      expect(
        await fs.access(path.join(root, 'added.txt')).then(
          () => true,
          () => false
        )
      ).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
