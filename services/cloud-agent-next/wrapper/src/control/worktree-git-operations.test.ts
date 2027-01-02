import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  access,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES,
  CHANGES_REMOTE_REFRESH_TTL_MS,
  createWorktreeGitExecutor as createWorktreeGitExecutorRaw,
  invalidateChangesRemoteRefreshCache,
  lastKnownRemoteRef,
  refreshChangesRemotes,
  runWorktreeRestack,
  runWorktreeSync,
  WorktreeGitError,
} from './worktree-git-operations.js';
import { git, type ExecResult } from '../utils.js';

const roots: string[] = [];

function createWorktreeGitExecutor(options: Parameters<typeof createWorktreeGitExecutorRaw>[0]) {
  return createWorktreeGitExecutorRaw({ allowUnseparatedIdentityForTest: true, ...options });
}

beforeEach(() => {
  invalidateChangesRemoteRefreshCache();
});

afterEach(async () => {
  invalidateChangesRemoteRefreshCache();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

type Fixture = {
  root: string;
  remote: string;
  seed: string;
  work: string;
  env: NodeJS.ProcessEnv;
};

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryRun(cwd: string, args: string[], env: NodeJS.ProcessEnv): string | null {
  try {
    return run(cwd, args, env);
  } catch {
    return null;
  }
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'kilo-worktree-git-'));
  roots.push(root);
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(home, '.gitconfig'),
    [
      '[user]',
      '  name = Kilo Test',
      '  email = kilo-test@example.com',
      '[init]',
      '  defaultBranch = main',
      '[protocol]',
      '  file = always',
      // Local clones hardlink the source's objects directory. Automatic maintenance or gc
      // spawned by a push into the fixture remote writes lock files there while the next
      // clone walks it, so keep the fixture repositories free of background writers.
      '[receive]',
      '  autogc = false',
      '[maintenance]',
      '  auto = false',
      '[gc]',
      '  auto = 0',
    ].join('\n')
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_AUTHOR_NAME: 'Kilo Test',
    GIT_AUTHOR_EMAIL: 'kilo-test@example.com',
    GIT_COMMITTER_NAME: 'Kilo Test',
    GIT_COMMITTER_EMAIL: 'kilo-test@example.com',
  };

  const remote = path.join(root, 'remote.git');
  run(root, ['init', '--bare', '-b', 'main', remote], env);
  // The executor under test runs Git with GIT_CONFIG_GLOBAL=/dev/null, so its pushes do not see
  // the fixture's global config. The remote's own config applies to every push it receives.
  for (const [key, value] of [
    ['receive.autogc', 'false'],
    ['maintenance.auto', 'false'],
    ['gc.auto', '0'],
  ] as const) {
    run(remote, ['config', key, value], env);
  }
  const seed = path.join(root, 'seed');
  run(root, ['clone', remote, seed], env);
  await writeFile(path.join(seed, 'README.md'), 'base\n');
  run(seed, ['add', '.'], env);
  run(seed, ['commit', '-m', 'base'], env);
  run(seed, ['push', '-u', 'origin', 'main'], env);

  const work = path.join(root, 'work');
  run(root, ['clone', remote, work], env);
  return { root, remote, seed, work, env };
}

function clone(fixture: Fixture, name: string): string {
  const directory = path.join(fixture.root, name);
  run(fixture.root, ['clone', fixture.remote, directory], fixture.env);
  return directory;
}

async function commitFile(
  directory: string,
  name: string,
  content: string,
  message: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  await writeFile(path.join(directory, name), content);
  run(directory, ['add', name], env);
  run(directory, ['commit', '-m', message], env);
  return run(directory, ['rev-parse', 'HEAD'], env);
}

function durable(directory: string, branch: string, env: NodeJS.ProcessEnv): string | null {
  return tryRun(directory, ['rev-parse', '--verify', lastKnownRemoteRef(branch)], env);
}

function head(directory: string, env: NodeJS.ProcessEnv): string {
  return run(directory, ['rev-parse', 'HEAD'], env);
}

function porcelain(directory: string, env: NodeJS.ProcessEnv): string {
  return run(directory, ['status', '--porcelain'], env);
}

function pushFeature(fixture: Fixture): { branch: string; first: string } {
  const branch = 'feature';
  run(fixture.work, ['checkout', '-b', branch], fixture.env);
  const first = run(fixture.work, ['rev-parse', 'HEAD'], fixture.env);
  run(fixture.work, ['push', '-u', 'origin', branch], fixture.env);
  return { branch, first };
}

function remoteTip(fixture: Fixture, branch: string): string {
  return run(fixture.work, ['ls-remote', 'origin', `refs/heads/${branch}`], fixture.env).split(
    /\s+/
  )[0];
}

function gitInvocation(args: string[]): { subcommand: string; positional: string[] } {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === '--no-pager') {
      index += 1;
      continue;
    }
    if (arg === '-c') {
      index += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  return { subcommand: args[index] ?? '', positional: args.slice(index + 1) };
}

function fetchRefArguments(calls: readonly string[][]): string[][] {
  return calls
    .map(gitInvocation)
    .filter(invocation => invocation.subcommand === 'fetch')
    .map(invocation => {
      const originIndex = invocation.positional.indexOf('origin');
      return originIndex === -1 ? [] : invocation.positional.slice(originIndex + 1);
    });
}

function commandCount(
  calls: readonly string[][],
  predicate: (invocation: ReturnType<typeof gitInvocation>) => boolean
): number {
  return calls.map(gitInvocation).filter(predicate).length;
}

function isAncestorPairs(calls: readonly string[][]): string[][] {
  return calls
    .map(gitInvocation)
    .filter(
      invocation =>
        invocation.subcommand === 'merge-base' && invocation.positional[0] === '--is-ancestor'
    )
    .map(invocation => [invocation.positional[1] ?? '', invocation.positional[2] ?? '']);
}

function recordingExecutor(fixture: Fixture, directory: string) {
  const calls: string[][] = [];
  const executor = createWorktreeGitExecutor({
    directory,
    env: fixture.env,
    runGit: async (args, options) => {
      calls.push(args);
      return git(args, options);
    },
  });
  return { executor, calls };
}

type PushFailureKind = 'timeout' | 'abort' | 'connection_drop' | 'http_502';

function pushFailureResult(kind: PushFailureKind): ExecResult {
  switch (kind) {
    case 'timeout':
      return {
        stdout: '',
        stderr: 'exec timeout reached',
        exitCode: 124,
        terminationReason: 'timeout',
      };
    case 'abort':
      return {
        stdout: '',
        stderr: 'exec aborted',
        exitCode: 124,
        terminationReason: 'abort',
      };
    case 'connection_drop':
      return {
        stdout: '',
        stderr: 'fatal: the remote end hung up unexpectedly',
        exitCode: 128,
      };
    case 'http_502':
      return {
        stdout: '',
        stderr: 'error: The requested URL returned error: 502',
        exitCode: 128,
      };
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function pendingRestackPath(directory: string, env: NodeJS.ProcessEnv): string {
  return path.resolve(
    directory,
    run(directory, ['rev-parse', '--git-path', 'kilo-pending-restack.json'], env)
  );
}

async function copyGitDirectory(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  execFileSync('cp', ['-a', `${path.join(source, '.git')}/.`, destination], { stdio: 'ignore' });
}

function isRemoteBranchInspection(args: string[], branch: string): boolean {
  const invocation = gitInvocation(args);
  return (
    invocation.subcommand === 'fetch' &&
    invocation.positional.includes(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)
  );
}

async function makeRestackFaultFixture(options: { unpushed?: boolean } = {}) {
  const fixture = await makeFixture();
  const branch = 'child';
  run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
  const parent = await commitFile(fixture.work, 'parent.txt', 'parent\n', 'parent', fixture.env);
  run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

  const child = clone(fixture, 'fault-child');
  run(child, ['checkout', '-b', branch, 'origin/parent'], fixture.env);
  await commitFile(child, 'child.txt', 'child\n', 'child', fixture.env);
  run(child, ['push', '-u', 'origin', branch], fixture.env);
  const remoteBefore = remoteTip(fixture, branch);

  run(fixture.seed, ['checkout', 'main'], fixture.env);
  await commitFile(fixture.seed, 'main.txt', 'main\n', 'main advance', fixture.env);
  run(fixture.seed, ['push', 'origin', 'main'], fixture.env);
  const mainSha = head(fixture.seed, fixture.env);

  const original = options.unpushed
    ? await commitFile(child, 'local.txt', 'local\n', 'local work', fixture.env)
    : head(child, fixture.env);
  run(child, ['update-ref', lastKnownRemoteRef(branch), remoteBefore], fixture.env);
  return { fixture, branch, child, parent, original, remoteBefore, mainSha };
}

describe('worktree Sync', () => {
  it('rebases unpushed local commits onto a newly fetched teammate commit using the durable ref', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const local = await commitFile(fixture.work, 'local.txt', 'local\n', 'local work', fixture.env);
    run(fixture.work, ['update-ref', lastKnownRemoteRef(branch), first], fixture.env);

    const teammate = clone(fixture, 'teammate');
    run(teammate, ['checkout', branch], fixture.env);
    const remote = await commitFile(teammate, 'teammate.txt', 'remote\n', 'teammate', fixture.env);
    run(teammate, ['push', 'origin', branch], fixture.env);

    // A prior Changes refresh fetch must not change the durable baseline.
    run(fixture.work, ['fetch', 'origin', branch], fixture.env);
    expect(durable(fixture.work, branch, fixture.env)).toBe(first);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const result = await runWorktreeSync(executor, { baseBranch: 'main' });

    expect(result.status).toBe('changed');
    expect(result.operation).toBe('sync');
    expect(result.previousRemoteSha).toBe(first);
    expect(result.remoteSha).toBe(remote);
    if (result.status !== 'changed') throw new Error('expected changed');
    expect(result.headSha).not.toBe(local);
    expect(run(fixture.work, ['merge-base', '--is-ancestor', remote, 'HEAD'], fixture.env)).toBe(
      ''
    );
    expect(run(fixture.work, ['log', '-1', '--format=%s'], fixture.env)).toBe('local work');
    expect(durable(fixture.work, branch, fixture.env)).toBe(remote);
  });

  it('resets to the remote when there are no unpushed commits', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    run(fixture.work, ['update-ref', lastKnownRemoteRef(branch), first], fixture.env);

    const teammate = clone(fixture, 'teammate-reset');
    run(teammate, ['checkout', branch], fixture.env);
    const remote = await commitFile(
      teammate,
      'remote.txt',
      'remote\n',
      'remote advance',
      fixture.env
    );
    run(teammate, ['push', 'origin', branch], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('changed');
    expect(result.operation).toBe('sync');
    expect(result.headSha).toBe(remote);
    expect(head(fixture.work, fixture.env)).toBe(remote);
    expect(durable(fixture.work, branch, fixture.env)).toBe(remote);
  });

  it('fast-forwards a rewound HEAD even when the durable ref matches the remote', async () => {
    const fixture = await makeFixture();
    const { branch } = pushFeature(fixture);
    const pushed = await commitFile(fixture.work, 'pushed.txt', 'pushed\n', 'pushed', fixture.env);
    run(fixture.work, ['push', 'origin', branch], fixture.env);
    run(fixture.work, ['update-ref', lastKnownRemoteRef(branch), pushed], fixture.env);
    run(fixture.work, ['reset', '--hard', 'HEAD~1'], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('changed');
    expect(head(fixture.work, fixture.env)).toBe(pushed);
  });

  it('does not record the remote as synced when the fast-forward reset fails', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    run(fixture.work, ['update-ref', lastKnownRemoteRef(branch), first], fixture.env);
    const teammate = clone(fixture, 'teammate-locked');
    run(teammate, ['checkout', branch], fixture.env);
    await commitFile(teammate, 'remote.txt', 'remote\n', 'remote advance', fixture.env);
    run(teammate, ['push', 'origin', branch], fixture.env);
    await writeFile(path.join(fixture.work, '.git', 'index.lock'), '');

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const error = await runWorktreeSync(executor, {}).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(WorktreeGitError);

    expect(head(fixture.work, fixture.env)).toBe(first);
    expect(durable(fixture.work, branch, fixture.env)).toBe(first);
  });

  it('seeds a missing durable ref only from an origin that is an ancestor of HEAD', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    await commitFile(fixture.work, 'local.txt', 'local\n', 'unpushed', fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('unchanged');
    expect(result.previousRemoteSha).toBe(first);
    expect(result.remoteSha).toBe(first);
    expect(durable(fixture.work, branch, fixture.env)).toBe(first);
  });

  it('records the remote tip when a durable ref is absent and the remote advanced', async () => {
    const fixture = await makeFixture();
    const { branch } = pushFeature(fixture);
    const teammate = clone(fixture, 'teammate-no-ref');
    run(teammate, ['checkout', branch], fixture.env);
    const remote = await commitFile(
      teammate,
      'remote.txt',
      'remote\n',
      'remote advance',
      fixture.env
    );
    run(teammate, ['push', 'origin', branch], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('changed');
    expect(result.headSha).toBe(remote);
    expect(durable(fixture.work, branch, fixture.env)).toBe(remote);
  });
});

describe('worktree Restack', () => {
  it('replays only the child commit onto a squash-merged parent', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
    const parent = await commitFile(fixture.work, 'parent.txt', 'parent\n', 'parent', fixture.env);
    run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

    const child = clone(fixture, 'child');
    run(child, ['checkout', '-b', 'child', 'origin/parent'], fixture.env);
    await commitFile(child, 'child.txt', 'child\n', 'child', fixture.env);
    run(child, ['push', '-u', 'origin', 'child'], fixture.env);

    run(fixture.seed, ['fetch', 'origin'], fixture.env);
    run(fixture.seed, ['checkout', 'main'], fixture.env);
    run(fixture.seed, ['merge', '--squash', 'origin/parent'], fixture.env);
    run(fixture.seed, ['commit', '-m', 'squash parent'], fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);
    const squash = head(fixture.seed, fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: parent,
    });

    expect(result.status).toBe('changed');
    expect(result.operation).toBe('restack');
    expect(result.baseSha).toBe(squash);
    if (result.status !== 'changed') throw new Error('expected changed');
    expect(run(child, ['rev-parse', 'HEAD^'], fixture.env)).toBe(squash);
    expect(run(child, ['show', '--format=%s', '--no-patch', 'HEAD'], fixture.env)).toBe('child');
    expect(run(child, ['show', 'HEAD:child.txt'], fixture.env)).toBe('child');
    expect(tryRun(child, ['merge-base', '--is-ancestor', parent, 'HEAD'], fixture.env)).toBeNull();
    expect(remoteTip(fixture, 'child')).toBe(result.headSha);
  });

  it('ignores caller-supplied repository selection variables during restack', async () => {
    const setup = await makeRestackFaultFixture();
    const target = path.join(setup.fixture.root, 'outside-state-target');
    await writeFile(target, 'original\n');
    const missingApply = path.join(setup.fixture.root, 'missing-rebase-apply');
    const gitDirValue = `../state\n${missingApply}\n${target}\nREPO`;
    await copyGitDirectory(setup.child, path.resolve(setup.child, gitDirValue));

    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: { ...setup.fixture.env, GIT_DIR: gitDirValue, GIT_WORK_TREE: setup.child },
    });
    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    });

    expect(result.status).toBe('changed');
    expect(await readFile(target, 'utf8')).toBe('original\n');
  });

  it('reports conflict, aborts, retains HEAD, and repeats safely', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
    const parent = await commitFile(
      fixture.work,
      'conflict.txt',
      'parent\n',
      'parent',
      fixture.env
    );
    run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

    // A collaborator can choose a valid ref name that is shell syntax.
    const childBranch = 'child-$(id)';
    const child = clone(fixture, 'conflict-child');
    run(child, ['checkout', '-b', childBranch, 'origin/parent'], fixture.env);
    await commitFile(child, 'conflict.txt', 'child\n', 'child', fixture.env);
    run(child, ['push', '-u', 'origin', childBranch], fixture.env);
    const original = head(child, fixture.env);

    run(fixture.seed, ['fetch', 'origin'], fixture.env);
    run(fixture.seed, ['checkout', 'main'], fixture.env);
    run(fixture.seed, ['merge', '--squash', 'origin/parent'], fixture.env);
    run(fixture.seed, ['commit', '-m', 'squash parent'], fixture.env);
    await commitFile(fixture.seed, 'conflict.txt', 'main\n', 'main edit', fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await runWorktreeRestack(executor, {
        baseBranch: 'main',
        upstreamSha: parent,
      });
      expect(result.status).toBe('conflict');
      expect(result.operation).toBe('restack');
      if (result.status !== 'conflict') throw new Error('expected conflict');
      expect(result.files).toContain('conflict.txt');
      expect(result.command).toContain('git rebase --onto');
      expect(result.instruction).toContain('force-push with the lease');
      expect(result.instruction).toContain(`'HEAD:refs/heads/${childBranch}'`);
      expect(result.instruction).not.toMatch(/[^']HEAD:refs\/heads\/child-\$\(id\)/);
      expect(result.headSha).toBe(original);
      expect(head(child, fixture.env)).toBe(original);
      expect(porcelain(child, fixture.env)).toBe('');
      expect(await executor.rebaseInProgress()).toBe(false);
    }
  });

  it('returns unchanged for a same-parent restack with no own commits', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
    const parent = await commitFile(fixture.work, 'parent.txt', 'parent\n', 'parent', fixture.env);
    run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

    const child = clone(fixture, 'same-parent-child');
    run(child, ['checkout', '-b', 'child', 'origin/parent'], fixture.env);
    run(child, ['push', '-u', 'origin', 'child'], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    const result = await runWorktreeRestack(executor, {
      baseBranch: 'parent',
      upstreamSha: parent,
    });

    expect(result.status).toBe('unchanged');
    expect(result.operation).toBe('restack');
    expect(result.headSha).toBe(parent);
    expect(head(child, fixture.env)).toBe(parent);
  });

  it('rolls back the local rewrite when the push is rejected', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
    const parent = await commitFile(fixture.work, 'parent.txt', 'parent\n', 'parent', fixture.env);
    run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

    const child = clone(fixture, 'rejected-child');
    run(child, ['checkout', '-b', 'child', 'origin/parent'], fixture.env);
    await commitFile(child, 'child.txt', 'child\n', 'child', fixture.env);
    run(child, ['push', '-u', 'origin', 'child'], fixture.env);
    const original = head(child, fixture.env);

    run(fixture.seed, ['checkout', 'main'], fixture.env);
    await commitFile(fixture.seed, 'main.txt', 'main\n', 'main advance', fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);

    const hook = path.join(fixture.remote, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\nexit 1\n');
    await chmod(hook, 0o755);

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    let failure: unknown;
    try {
      await runWorktreeRestack(executor, { baseBranch: 'main', upstreamSha: parent });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(WorktreeGitError);
    expect(head(child, fixture.env)).toBe(original);
    expect(porcelain(child, fixture.env)).toBe('');
    expect(durable(child, 'child', fixture.env)).toBe(original);
  });

  it('rejects a stale lease after a concurrent remote push and rolls the rewrite back', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
    const parent = await commitFile(fixture.work, 'parent.txt', 'parent\n', 'parent', fixture.env);
    run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

    const child = clone(fixture, 'lease-child');
    run(child, ['checkout', '-b', 'child', 'origin/parent'], fixture.env);
    await commitFile(child, 'child.txt', 'child\n', 'child', fixture.env);
    run(child, ['push', '-u', 'origin', 'child'], fixture.env);
    const original = head(child, fixture.env);
    run(child, ['update-ref', lastKnownRemoteRef('child'), original], fixture.env);

    run(fixture.seed, ['checkout', 'main'], fixture.env);
    await commitFile(fixture.seed, 'main.txt', 'main\n', 'main advance', fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);

    const rival = clone(fixture, 'rival-child');
    run(rival, ['checkout', 'child'], fixture.env);

    let raced = false;
    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
      runGit: async (args, options) => {
        if (!raced && args.includes('push')) {
          raced = true;
          const rivalCommit = await commitFile(
            rival,
            'rival.txt',
            'rival\n',
            'rival push',
            fixture.env
          );
          run(rival, ['push', 'origin', 'child'], fixture.env);
          expect(rivalCommit).toBe(remoteTip(fixture, 'child'));
        }
        return git(args, options);
      },
    });

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: parent,
    });

    expect(result.status).toBe('refused');
    expect(result.operation).toBe('restack');
    if (result.status !== 'refused') throw new Error('expected refused');
    expect(result.reason).toBe('lease_rejected');
    expect(result.headSha).toBe(original);
    expect(head(child, fixture.env)).toBe(original);
    expect(porcelain(child, fixture.env)).toBe('');
    expect(durable(child, 'child', fixture.env)).toBe(original);
    expect(remoteTip(fixture, 'child')).not.toBe(original);
  });
});

describe('worktree Restack push failure reconciliation', () => {
  it.each([
    ['timeout', false],
    ['timeout', true],
    ['abort', false],
    ['http_502', true],
  ] as const)(
    'keeps the restacked commit when a %s push failure occurs after the remote applied it (unpushed=%s)',
    async (kind, unpushed) => {
      const setup = await makeRestackFaultFixture({ unpushed });
      let pushCalls = 0;
      const executor = createWorktreeGitExecutor({
        directory: setup.child,
        env: setup.fixture.env,
        runGit: async (args, options) => {
          if (gitInvocation(args).subcommand === 'push') {
            pushCalls += 1;
            const applied = await git(args, options);
            expect(applied.exitCode).toBe(0);
            expect(applied.terminationReason).toBeUndefined();
            return pushFailureResult(kind);
          }
          return git(args, options);
        },
      });

      const result = await runWorktreeRestack(executor, {
        baseBranch: 'main',
        upstreamSha: setup.parent,
      });

      const rebasedHead = head(setup.child, setup.fixture.env);
      expect(pushCalls).toBe(1);
      expect(rebasedHead).not.toBe(setup.original);
      expect(result.status).toBe('changed');
      expect(result.operation).toBe('restack');
      expect(result.branch).toBe(setup.branch);
      expect(result.baseBranch).toBe('main');
      expect(result.baseSha).toBe(setup.mainSha);
      expect(result.previousRemoteSha).toBe(setup.remoteBefore);
      expect(result.remoteSha).toBe(rebasedHead);
      expect(result.headSha).toBe(rebasedHead);
      expect(remoteTip(setup.fixture, setup.branch)).toBe(rebasedHead);
      expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(rebasedHead);
      expect(
        run(setup.child, ['rev-parse', `refs/remotes/origin/${setup.branch}`], setup.fixture.env)
      ).toBe(rebasedHead);
      expect(
        run(setup.child, ['rev-list', '--count', `${setup.mainSha}..HEAD`], setup.fixture.env)
      ).toBe(unpushed ? '2' : '1');
      expect(
        run(setup.child, ['log', '--format=%s', `${setup.mainSha}..HEAD`], setup.fixture.env)
      ).toBe(unpushed ? 'local work\nchild' : 'child');
      expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);
    }
  );

  it('classifies an updates-were-rejected push failure as lease_rejected and restores the branch', async () => {
    const setup = await makeRestackFaultFixture();
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        if (gitInvocation(args).subcommand === 'push') {
          return {
            stdout: '',
            stderr: 'error: updates were rejected because the remote contains work',
            exitCode: 1,
          };
        }
        return git(args, options);
      },
    });

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    });

    expect(result.status).toBe('refused');
    expect(result.operation).toBe('restack');
    if (result.status !== 'refused') throw new Error('expected refused');
    expect(result.reason).toBe('lease_rejected');
    expect(result.headSha).toBe(setup.original);
    expect(head(setup.child, setup.fixture.env)).toBe(setup.original);
    expect(porcelain(setup.child, setup.fixture.env)).toBe('');
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(setup.remoteBefore);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(setup.remoteBefore);
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);
  });

  it('does not classify a rejected push output as lease_rejected when the push terminated', async () => {
    const setup = await makeRestackFaultFixture();
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        if (gitInvocation(args).subcommand === 'push') {
          return {
            stdout: '',
            stderr: 'error: updates were rejected because the remote contains work',
            exitCode: 124,
            terminationReason: 'timeout',
          };
        }
        return git(args, options);
      },
    });

    const failure = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WorktreeGitError);
    if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(failure.code).toBe('git_network_failed');
    expect(head(setup.child, setup.fixture.env)).toBe(setup.original);
    expect(porcelain(setup.child, setup.fixture.env)).toBe('');
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(setup.remoteBefore);
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);
  });

  it('reconciles a dropped push that never reached the remote and retries cleanly', async () => {
    const setup = await makeRestackFaultFixture({ unpushed: true });
    let pushCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        if (gitInvocation(args).subcommand === 'push') {
          pushCalls += 1;
          if (pushCalls === 1) return pushFailureResult('connection_drop');
        }
        return git(args, options);
      },
    });

    const failure = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WorktreeGitError);
    if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(failure.code).toBe('git_network_failed');
    expect(failure.retryable).toBe(true);
    expect(head(setup.child, setup.fixture.env)).toBe(setup.original);
    expect(porcelain(setup.child, setup.fixture.env)).toBe('');
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(setup.remoteBefore);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(setup.remoteBefore);
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    });

    const rebasedHead = head(setup.child, setup.fixture.env);
    expect(pushCalls).toBe(2);
    expect(result.status).toBe('changed');
    expect(result.operation).toBe('restack');
    expect(result.branch).toBe(setup.branch);
    expect(result.baseBranch).toBe('main');
    expect(result.baseSha).toBe(setup.mainSha);
    expect(result.previousRemoteSha).toBe(setup.remoteBefore);
    expect(result.remoteSha).toBe(rebasedHead);
    expect(result.headSha).toBe(rebasedHead);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(rebasedHead);
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(rebasedHead);
    expect(
      run(setup.child, ['rev-list', '--count', `${setup.mainSha}..HEAD`], setup.fixture.env)
    ).toBe('2');
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);
  });

  it('returns lease_rejected with the rival tip after an ambiguous timeout during a concurrent push', async () => {
    const setup = await makeRestackFaultFixture();
    const rival = clone(setup.fixture, 'fault-rival');
    run(rival, ['checkout', setup.branch], setup.fixture.env);
    let rivalCommit = '';
    let raced = false;
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        if (!raced && gitInvocation(args).subcommand === 'push') {
          raced = true;
          rivalCommit = await commitFile(
            rival,
            'rival.txt',
            'rival\n',
            'rival push',
            setup.fixture.env
          );
          run(rival, ['push', 'origin', setup.branch], setup.fixture.env);
          return pushFailureResult('timeout');
        }
        return git(args, options);
      },
    });

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    });

    expect(raced).toBe(true);
    expect(result.status).toBe('refused');
    expect(result.operation).toBe('restack');
    if (result.status !== 'refused') throw new Error('expected refused');
    expect(result.reason).toBe('lease_rejected');
    expect(result.branch).toBe(setup.branch);
    expect(result.baseBranch).toBe('main');
    expect(result.baseSha).toBe(setup.mainSha);
    expect(result.previousRemoteSha).toBe(setup.remoteBefore);
    expect(result.remoteSha).toBe(rivalCommit);
    expect(result.headSha).toBe(setup.original);
    expect(head(setup.child, setup.fixture.env)).toBe(setup.original);
    expect(porcelain(setup.child, setup.fixture.env)).toBe('');
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(setup.remoteBefore);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(rivalCommit);
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);
  });

  async function runSustainedOutage(scenario: { landed: boolean }) {
    const setup = await makeRestackFaultFixture({ unpushed: true });
    let outage = true;
    let pushCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        const invocation = gitInvocation(args);
        if (invocation.subcommand === 'push') {
          pushCalls += 1;
          if (pushCalls === 1) {
            if (scenario.landed) {
              const applied = await git(args, options);
              expect(applied.exitCode).toBe(0);
              expect(applied.terminationReason).toBeUndefined();
            }
            return pushFailureResult('timeout');
          }
        }
        if (outage && isRemoteBranchInspection(args, setup.branch)) {
          return {
            stdout: '',
            stderr: 'fatal: unable to access the remote: The requested URL returned error: 502',
            exitCode: 128,
          };
        }
        return git(args, options);
      },
    });

    const failure = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WorktreeGitError);
    if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(failure.code).toBe('operation_outcome_unknown');
    expect(failure.retryable).toBe(false);
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(true);
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(setup.remoteBefore);
    const headAfterFailure = head(setup.child, setup.fixture.env);
    expect(headAfterFailure).not.toBe(setup.original);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(
      scenario.landed ? headAfterFailure : setup.remoteBefore
    );
    return {
      ...setup,
      executor,
      setOutage(value: boolean) {
        outage = value;
      },
      pushCalls: () => pushCalls,
    };
  }

  it.each(['restack', 'sync'] as const)(
    'recovers a landed push after a sustained outage on a subsequent %s',
    async operation => {
      const state = await runSustainedOutage({ landed: true });
      const landedHead = head(state.child, state.fixture.env);
      state.setOutage(false);
      const request = { baseBranch: 'main', upstreamSha: state.parent };
      const result =
        operation === 'restack'
          ? await runWorktreeRestack(state.executor, request)
          : await runWorktreeSync(state.executor, request);

      expect(result.status).toBe('changed');
      expect(result.operation).toBe('restack');
      if (result.status !== 'changed') throw new Error('expected changed');
      expect(result.branch).toBe(state.branch);
      expect(result.baseBranch).toBe('main');
      expect(result.baseSha).toBe(state.mainSha);
      expect(result.previousRemoteSha).toBe(state.remoteBefore);
      expect(result.remoteSha).toBe(landedHead);
      expect(result.headSha).toBe(landedHead);
      expect(head(state.child, state.fixture.env)).toBe(landedHead);
      expect(remoteTip(state.fixture, state.branch)).toBe(landedHead);
      expect(durable(state.child, state.branch, state.fixture.env)).toBe(landedHead);
      expect(
        run(state.child, ['rev-parse', `refs/remotes/origin/${state.branch}`], state.fixture.env)
      ).toBe(landedHead);
      expect(
        run(state.child, ['rev-list', '--count', `${state.mainSha}..HEAD`], state.fixture.env)
      ).toBe('2');
      expect(
        run(state.child, ['log', '--format=%s', `${state.mainSha}..HEAD`], state.fixture.env)
      ).toBe('local work\nchild');
      expect(await exists(pendingRestackPath(state.child, state.fixture.env))).toBe(false);
      expect(state.pushCalls()).toBe(1);
    }
  );

  it('keeps the restack when another commit lands on top before inspection', async () => {
    const setup = await makeRestackFaultFixture({ unpushed: true });
    const rival = clone(setup.fixture, 'fault-top-rival');
    run(rival, ['checkout', setup.branch], setup.fixture.env);
    let teammateCommit = '';
    let pushCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        if (gitInvocation(args).subcommand === 'push') {
          pushCalls += 1;
          const applied = await git(args, options);
          expect(applied.exitCode).toBe(0);
          expect(applied.terminationReason).toBeUndefined();
          run(rival, ['fetch', 'origin', setup.branch], setup.fixture.env);
          run(rival, ['reset', '--hard', `origin/${setup.branch}`], setup.fixture.env);
          teammateCommit = await commitFile(
            rival,
            'teammate.txt',
            'teammate\n',
            'teammate',
            setup.fixture.env
          );
          run(rival, ['push', 'origin', setup.branch], setup.fixture.env);
          return pushFailureResult('timeout');
        }
        return git(args, options);
      },
    });

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    });

    const rebasedHead = head(setup.child, setup.fixture.env);
    expect(pushCalls).toBe(1);
    expect(rebasedHead).not.toBe(setup.original);
    expect(teammateCommit).not.toBe(rebasedHead);
    expect(result.status).toBe('changed');
    expect(result.operation).toBe('restack');
    if (result.status !== 'changed') throw new Error('expected changed');
    expect(result.branch).toBe(setup.branch);
    expect(result.baseBranch).toBe('main');
    expect(result.baseSha).toBe(setup.mainSha);
    expect(result.previousRemoteSha).toBe(setup.remoteBefore);
    expect(result.remoteSha).toBe(teammateCommit);
    expect(result.headSha).toBe(rebasedHead);
    expect(head(setup.child, setup.fixture.env)).toBe(rebasedHead);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(teammateCommit);
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(teammateCommit);
    expect(
      run(setup.child, ['rev-parse', `refs/remotes/origin/${setup.branch}`], setup.fixture.env)
    ).toBe(teammateCommit);
    expect(await exists(pendingRestackPath(setup.child, setup.fixture.env))).toBe(false);

    const synced = await runWorktreeSync(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    });
    expect(synced.status).toBe('changed');
    expect(synced.operation).toBe('sync');
    expect(synced.headSha).toBe(teammateCommit);
    expect(
      run(setup.child, ['log', '--format=%s', `${setup.mainSha}..HEAD`], setup.fixture.env)
    ).toBe('teammate\nlocal work\nchild');
  });

  it.each(['restack', 'sync'] as const)(
    'recovers a landed push with a newer remote commit after a sustained outage on a subsequent %s',
    async operation => {
      const state = await runSustainedOutage({ landed: true });
      const landedHead = head(state.child, state.fixture.env);
      const rival = clone(state.fixture, 'fault-top-recovery');
      run(rival, ['checkout', state.branch], state.fixture.env);
      const teammateCommit = await commitFile(
        rival,
        'teammate.txt',
        'teammate\n',
        'teammate',
        state.fixture.env
      );
      run(rival, ['push', 'origin', state.branch], state.fixture.env);
      state.setOutage(false);
      const request = { baseBranch: 'main', upstreamSha: state.parent };
      const result =
        operation === 'restack'
          ? await runWorktreeRestack(state.executor, request)
          : await runWorktreeSync(state.executor, request);

      expect(result.status).toBe('changed');
      expect(result.operation).toBe('restack');
      if (result.status !== 'changed') throw new Error('expected changed');
      expect(result.branch).toBe(state.branch);
      expect(result.baseBranch).toBe('main');
      expect(result.baseSha).toBe(state.mainSha);
      expect(result.previousRemoteSha).toBe(state.remoteBefore);
      expect(result.remoteSha).toBe(teammateCommit);
      expect(result.headSha).toBe(landedHead);
      expect(head(state.child, state.fixture.env)).toBe(landedHead);
      expect(remoteTip(state.fixture, state.branch)).toBe(teammateCommit);
      expect(durable(state.child, state.branch, state.fixture.env)).toBe(teammateCommit);
      expect(
        run(state.child, ['rev-parse', `refs/remotes/origin/${state.branch}`], state.fixture.env)
      ).toBe(teammateCommit);
      expect(await exists(pendingRestackPath(state.child, state.fixture.env))).toBe(false);
      expect(state.pushCalls()).toBe(1);

      const synced = await runWorktreeSync(state.executor, request);
      expect(synced.status).toBe('changed');
      expect(synced.operation).toBe('sync');
      expect(synced.headSha).toBe(teammateCommit);
      expect(
        run(state.child, ['log', '--format=%s', `${state.mainSha}..HEAD`], state.fixture.env)
      ).toBe('teammate\nlocal work\nchild');
    }
  );

  it('rolls back the rewritten branch when persisting the pending record fails', async () => {
    const setup = await makeRestackFaultFixture({ unpushed: true });
    let pushCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        const invocation = gitInvocation(args);
        if (invocation.subcommand === 'push') pushCalls += 1;
        const result = await git(args, options);
        if (invocation.subcommand === 'rebase' && result.exitCode === 0) {
          await mkdir(pendingRestackPath(setup.child, setup.fixture.env));
        }
        return result;
      },
    });

    const failure = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WorktreeGitError);
    if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(failure.code).toBe('git_failed');
    expect(failure.retryable).toBe(false);
    expect(pushCalls).toBe(0);
    expect(head(setup.child, setup.fixture.env)).toBe(setup.original);
    expect(porcelain(setup.child, setup.fixture.env)).toBe('');
    expect(durable(setup.child, setup.branch, setup.fixture.env)).toBe(setup.remoteBefore);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(setup.remoteBefore);
    const gitDirectory = path.dirname(pendingRestackPath(setup.child, setup.fixture.env));
    const leftovers = (await readdir(gitDirectory)).filter(name =>
      name.startsWith('kilo-pending-restack.json.')
    );
    expect(leftovers).toEqual([]);
  });

  it('fails before rebasing when the pending restack path cannot be resolved', async () => {
    const setup = await makeRestackFaultFixture({ unpushed: true });
    let rebased = false;
    let pushCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory: setup.child,
      env: setup.fixture.env,
      runGit: async (args, options) => {
        const invocation = gitInvocation(args);
        if (args.includes('kilo-pending-restack.json')) {
          return {
            stdout: '/tmp/rebase-merge\n/tmp/rebase-apply\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (invocation.subcommand === 'rebase') rebased = true;
        if (invocation.subcommand === 'push') pushCalls += 1;
        return git(args, options);
      },
    });

    const failure = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: setup.parent,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WorktreeGitError);
    if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(failure.code).toBe('git_failed');
    expect(rebased).toBe(false);
    expect(pushCalls).toBe(0);
    expect(head(setup.child, setup.fixture.env)).toBe(setup.original);
    expect(remoteTip(setup.fixture, setup.branch)).toBe(setup.remoteBefore);
  });

  it('retires a stale pending record after HEAD moves off the rewritten commit', async () => {
    const state = await runSustainedOutage({ landed: true });
    const landedHead = head(state.child, state.fixture.env);
    const request = { baseBranch: 'main', upstreamSha: state.parent };
    state.setOutage(false);

    run(state.child, ['reset', '--hard', state.remoteBefore], state.fixture.env);
    await runWorktreeSync(state.executor, request);
    expect(await exists(pendingRestackPath(state.child, state.fixture.env))).toBe(false);

    run(state.child, ['reset', '--hard', landedHead], state.fixture.env);
    const result = await runWorktreeSync(state.executor, request);
    expect(result.status).toBe('unchanged');
    expect(result.operation).toBe('sync');
    expect(result.headSha).toBe(landedHead);
    expect(head(state.child, state.fixture.env)).toBe(landedHead);
    expect(await exists(pendingRestackPath(state.child, state.fixture.env))).toBe(false);
  });

  it.each(['restack', 'sync'] as const)(
    'recovers an unlanded push after a sustained outage on a subsequent %s',
    async operation => {
      const state = await runSustainedOutage({ landed: false });
      const rebasedBeforeRecovery = head(state.child, state.fixture.env);
      state.setOutage(false);
      const request = { baseBranch: 'main', upstreamSha: state.parent };
      const result =
        operation === 'restack'
          ? await runWorktreeRestack(state.executor, request)
          : await runWorktreeSync(state.executor, request);

      expect(await exists(pendingRestackPath(state.child, state.fixture.env))).toBe(false);
      if (operation === 'sync') {
        expect(result.status).toBe('unchanged');
        expect(result.operation).toBe('sync');
        expect(result.headSha).toBe(state.original);
        expect(head(state.child, state.fixture.env)).toBe(state.original);
        expect(remoteTip(state.fixture, state.branch)).toBe(state.remoteBefore);
        expect(durable(state.child, state.branch, state.fixture.env)).toBe(state.remoteBefore);
        expect(state.pushCalls()).toBe(1);
        return;
      }

      expect(result.status).toBe('changed');
      expect(result.operation).toBe('restack');
      if (result.status !== 'changed') throw new Error('expected changed');
      const rebasedHead = head(state.child, state.fixture.env);
      expect(rebasedBeforeRecovery).not.toBe(state.original);
      expect(result.branch).toBe(state.branch);
      expect(result.baseBranch).toBe('main');
      expect(result.baseSha).toBe(state.mainSha);
      expect(result.previousRemoteSha).toBe(state.remoteBefore);
      expect(result.remoteSha).toBe(rebasedHead);
      expect(result.headSha).toBe(rebasedHead);
      expect(rebasedHead).not.toBe(state.original);
      expect(remoteTip(state.fixture, state.branch)).toBe(rebasedHead);
      expect(durable(state.child, state.branch, state.fixture.env)).toBe(rebasedHead);
      expect(state.pushCalls()).toBe(2);
      expect(
        run(state.child, ['rev-list', '--count', `${state.mainSha}..HEAD`], state.fixture.env)
      ).toBe('2');
      expect(
        run(state.child, ['log', '--format=%s', `${state.mainSha}..HEAD`], state.fixture.env)
      ).toBe('local work\nchild');
    }
  );
});

describe('Changes refresh remotes', () => {
  it('refreshes only the base and leaves the own remote ref unchanged', async () => {
    const fixture = await makeFixture();
    const { branch } = pushFeature(fixture);
    const previousRemote = run(fixture.work, ['rev-parse', `origin/${branch}`], fixture.env);
    const teammate = clone(fixture, 'refresh-teammate');
    run(teammate, ['checkout', branch], fixture.env);
    await commitFile(teammate, 'remote.txt', 'remote\n', 'remote', fixture.env);
    run(teammate, ['push', 'origin', branch], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const refreshed = await refreshChangesRemotes(executor, {
      baseRef: 'refs/remotes/origin/main',
    });

    expect(run(fixture.work, ['rev-parse', `origin/${branch}`], fixture.env)).toBe(previousRemote);
    expect(refreshed).not.toHaveProperty('remoteDivergence');
    expect(refreshed.baseRefFallback).toBeUndefined();
  });

  it('does not contact the remote when no base comparison is requested', async () => {
    const fixture = await makeFixture();
    const missingRemote = path.join(fixture.root, 'missing.git');
    run(fixture.work, ['remote', 'set-url', 'origin', missingRemote], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    expect(await refreshChangesRemotes(executor, {})).toEqual({ request: {} });
  });

  it('falls back to the default branch when the requested base is gone', async () => {
    const fixture = await makeFixture();
    pushFeature(fixture);
    run(
      fixture.work,
      ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'],
      fixture.env
    );

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const refreshed = await refreshChangesRemotes(executor, {
      baseRef: 'refs/remotes/origin/deleted-base',
    });

    expect(refreshed.baseRefFallback).toEqual({
      requested: 'refs/remotes/origin/deleted-base',
      used: 'refs/remotes/origin/main',
    });
    expect(refreshed.request.baseRef).toBe('refs/remotes/origin/main');
  });

  it('reports a retryable error for a network/auth fetch failure', async () => {
    const fixture = await makeFixture();
    pushFeature(fixture);
    const missingRemote = path.join(fixture.root, 'missing.git');
    run(fixture.work, ['remote', 'set-url', 'origin', missingRemote], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    let failure: unknown;
    try {
      await refreshChangesRemotes(executor, { baseRef: 'refs/remotes/origin/main' });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(WorktreeGitError);
    if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(failure.code).toBe('git_network_failed');
    expect(failure.retryable).toBe(true);
  });
});

describe('Worktree git executor missing remote ref classification', () => {
  const missingRefPhrasings: Array<[string, string]> = [
    ['legacy apostrophe', "fatal: couldn't find remote ref feature"],
    ['curly apostrophe', 'fatal: couldn’t find remote ref feature'],
    ['could not', 'fatal: could not find remote ref feature'],
    ['cannot', 'fatal: cannot find remote ref feature'],
    ['can not contraction', "fatal: can't find remote ref feature"],
    ['unable to', 'fatal: unable to find remote ref feature'],
    ['no such remote ref', 'fatal: no such remote ref refs/heads/feature'],
    ['remote ref not found', 'fatal: remote ref refs/heads/feature not found'],
    ['remote ref does not exist', 'fatal: remote ref refs/heads/feature does not exist'],
  ];

  it.each(missingRefPhrasings)(
    'fetchBranch classifies a missing remote ref as missing: %s',
    async (_name, output) => {
      for (const stream of ['stderr', 'stdout'] as const) {
        const executor = createWorktreeGitExecutor({
          directory: '/tmp/kilo-worktree-fetch-branch-missing',
          runGit: async () => ({
            stdout: stream === 'stdout' ? output : '',
            stderr: stream === 'stderr' ? output : '',
            exitCode: 128,
          }),
        });

        expect(await executor.fetchBranch('feature')).toEqual({ kind: 'missing' });
      }
    }
  );

  it('fetchBranches falls back to individual fetches for a newly supported missing ref phrasing', async () => {
    const calls: string[][] = [];
    const executor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree-fetch-branches-fallback',
      runGit: async args => {
        calls.push(args);
        const refs = fetchRefArguments([args])[0] ?? [];
        if (refs.length > 1) {
          return {
            stdout: '',
            stderr: 'fatal: remote ref refs/heads/missing does not exist',
            exitCode: 128,
          };
        }
        if (refs[0] === 'existing') return { stdout: '', stderr: '', exitCode: 0 };
        if (refs[0] === 'missing') {
          return { stdout: '', stderr: 'fatal: unable to find remote ref missing', exitCode: 128 };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });

    const outcomes = await executor.fetchBranches(['existing', 'missing']);

    expect(outcomes.get('existing')).toEqual({ kind: 'ok' });
    expect(outcomes.get('missing')).toEqual({ kind: 'missing' });
    expect(fetchRefArguments(calls)).toEqual([['existing', 'missing'], ['existing'], ['missing']]);
  });

  it('classifies unrelated fetch failures as failed without per-branch fallback', async () => {
    const authFailure =
      'fatal: Authentication failed for https://github.com/acme/private-repo.git/';
    const branchExecutor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree-fetch-branch-failed',
      runGit: async () => ({ stdout: '', stderr: authFailure, exitCode: 128 }),
    });
    expect(await branchExecutor.fetchBranch('feature')).toEqual({
      kind: 'failed',
      message: authFailure,
    });

    const transportFailure = 'error: RPC failed; curl 56 Recv failure: Connection was reset';
    const batchCalls: string[][] = [];
    const batchExecutor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree-fetch-branches-failed',
      runGit: async args => {
        batchCalls.push(args);
        return { stdout: transportFailure, stderr: '', exitCode: 128 };
      },
    });
    const outcomes = await batchExecutor.fetchBranches(['existing', 'missing']);

    expect(outcomes.get('existing')).toEqual({ kind: 'failed', message: transportFailure });
    expect(outcomes.get('missing')).toEqual({ kind: 'failed', message: transportFailure });
    expect(fetchRefArguments(batchCalls)).toHaveLength(1);
  });

  it.each([
    ['curly apostrophe', 'fatal: couldn’t find remote ref missing', 'stderr'],
    ['could not on stdout', 'fatal: could not find remote ref missing', 'stdout'],
    ['remote ref does not exist', 'fatal: remote ref refs/heads/missing does not exist', 'stderr'],
  ] as const)(
    'refreshChangesRemotes falls back to the default branch for %s',
    async (name, output, stream) => {
      const directory = `/tmp/kilo-worktree-refresh-missing-ref-${name.replace(/\W+/g, '-')}`;
      invalidateChangesRemoteRefreshCache(directory);
      const executor = createWorktreeGitExecutor({
        directory,
        runGit: async args => {
          if (args.includes('fetch')) {
            return {
              stdout: stream === 'stdout' ? output : '',
              stderr: stream === 'stderr' ? output : '',
              exitCode: 128,
            };
          }
          if (args.includes('symbolic-ref')) {
            return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
          }
          throw new Error(`unexpected git ${args.join(' ')}`);
        },
      });

      const refreshed = await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });

      expect(refreshed).toEqual({
        request: { baseRef: 'refs/remotes/origin/main' },
        baseRefFallback: { requested: 'origin/missing', used: 'refs/remotes/origin/main' },
      });
      invalidateChangesRemoteRefreshCache(directory);
    }
  );
});

describe('Changes refresh remote cache', () => {
  const ok = { stdout: '', stderr: '', exitCode: 0 };

  it('reuses a cached base refresh within the TTL and refetches after expiry', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-ttl';
    invalidateChangesRemoteRefreshCache(directory);
    let now = 1_000;
    const fetched: string[] = [];
    const executor = () =>
      createWorktreeGitExecutor({
        directory,
        now: () => now,
        runGit: async args => {
          if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
          fetched.push(args[args.length - 1] ?? '');
          return ok;
        },
      });

    const first = await refreshChangesRemotes(executor(), { baseRef: 'origin/main' });
    const second = await refreshChangesRemotes(executor(), {
      baseRef: 'refs/remotes/origin/main',
    });

    expect(fetched).toEqual(['main']);
    expect(first).toEqual({ request: { baseRef: 'origin/main' } });
    expect(second).toEqual({ request: { baseRef: 'refs/remotes/origin/main' } });

    now += CHANGES_REMOTE_REFRESH_TTL_MS;
    const third = await refreshChangesRemotes(executor(), { baseRef: 'origin/main' });

    expect(fetched).toEqual(['main', 'main']);
    expect(third).toEqual({ request: { baseRef: 'origin/main' } });
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('coalesces concurrent refreshes for the same directory and base branch', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-coalesce';
    invalidateChangesRemoteRefreshCache(directory);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const runGit = async (args: string[]) => {
      if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
      fetchCalls += 1;
      started.resolve();
      await release.promise;
      return ok;
    };
    const first = createWorktreeGitExecutor({
      directory,
      runGit,
    });
    const second = createWorktreeGitExecutor({
      directory,
      runGit,
    });

    const firstCall = refreshChangesRemotes(first, { baseRef: 'origin/main' });
    await started.promise;
    const coalescedCall = refreshChangesRemotes(second, {
      baseRef: 'refs/remotes/origin/main',
    });
    const otherBranchCall = refreshChangesRemotes(first, { baseRef: 'origin/other' });
    release.resolve();

    const [firstResult, coalescedResult, otherResult] = await Promise.all([
      firstCall,
      coalescedCall,
      otherBranchCall,
    ]);

    expect(fetchCalls).toBe(2);
    expect(firstResult.request.baseRef).toBe('origin/main');
    expect(coalescedResult.request.baseRef).toBe('refs/remotes/origin/main');
    expect(otherResult.request.baseRef).toBe('origin/other');
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('does not cache fetch failures and retries immediately', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-failure';
    invalidateChangesRemoteRefreshCache(directory);
    let fail = true;
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        return fail ? { stdout: '', stderr: 'network down', exitCode: 1 } : ok;
      },
    });

    let failure: unknown;
    try {
      await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(WorktreeGitError);
    expect(fetchCalls).toBe(1);

    fail = false;
    expect(await refreshChangesRemotes(executor, { baseRef: 'origin/main' })).toEqual({
      request: { baseRef: 'origin/main' },
    });
    expect(fetchCalls).toBe(2);
    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('bounds the cache by entry count and evicts the least recently used entry', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-lru';
    invalidateChangesRemoteRefreshCache(directory);
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      now: () => 1_000,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        return ok;
      },
    });
    const max = CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES;

    for (let index = 0; index < max; index += 1) {
      await refreshChangesRemotes(executor, { baseRef: `origin/b${index}` });
    }
    expect(fetchCalls).toBe(max);

    await refreshChangesRemotes(executor, { baseRef: 'origin/b0' });
    expect(fetchCalls).toBe(max);
    await refreshChangesRemotes(executor, { baseRef: 'origin/extra' });
    expect(fetchCalls).toBe(max + 1);

    await refreshChangesRemotes(executor, { baseRef: 'origin/b0' });
    expect(fetchCalls).toBe(max + 1);
    await refreshChangesRemotes(executor, { baseRef: 'origin/b1' });
    expect(fetchCalls).toBe(max + 2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('evicts cached entries by directory and branch', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-evict';
    invalidateChangesRemoteRefreshCache(directory);
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        return ok;
      },
    });

    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await refreshChangesRemotes(executor, { baseRef: 'origin/feature' });
    expect(fetchCalls).toBe(2);

    invalidateChangesRemoteRefreshCache(directory, 'main');
    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await refreshChangesRemotes(executor, { baseRef: 'origin/feature' });
    expect(fetchCalls).toBe(3);

    invalidateChangesRemoteRefreshCache(directory);
    await refreshChangesRemotes(executor, { baseRef: 'origin/feature' });
    expect(fetchCalls).toBe(4);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('prevents an invalidated in-flight refresh from repopulating the cache', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-inflight';
    invalidateChangesRemoteRefreshCache(directory);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        started.resolve();
        await release.promise;
        return ok;
      },
    });

    const pending = refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await started.promise;
    invalidateChangesRemoteRefreshCache(directory, 'main');
    release.resolve();
    await pending;

    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('does not coalesce a post-invalidation refresh with an invalidated in-flight refresh', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-inflight-fence';
    invalidateChangesRemoteRefreshCache(directory);
    const started = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        if (fetchCalls === 1) {
          started.resolve();
          await release.promise;
        } else {
          secondStarted.resolve();
        }
        return ok;
      },
    });

    const pending = refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await started.promise;
    invalidateChangesRemoteRefreshCache(directory, 'main');
    const postInvalidation = refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await secondStarted.promise;
    expect(fetchCalls).toBe(2);
    release.resolve();
    await Promise.all([pending, postInvalidation]);
    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('caches missing-base fallbacks per caller request without aliasing baseRef', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-fallback';
    invalidateChangesRemoteRefreshCache(directory);
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      now: () => 2_000,
      runGit: async args => {
        if (args.includes('fetch')) {
          fetchCalls += 1;
          return {
            stdout: '',
            stderr: "fatal: couldn't find remote ref missing",
            exitCode: 1,
          };
        }
        if (args.includes('symbolic-ref')) {
          return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });

    const first = await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    const second = await refreshChangesRemotes(executor, {
      baseRef: 'refs/remotes/origin/missing',
    });
    expect(fetchCalls).toBe(1);
    expect(first).toEqual({
      request: { baseRef: 'refs/remotes/origin/main' },
      baseRefFallback: { requested: 'origin/missing', used: 'refs/remotes/origin/main' },
    });
    expect(second).toEqual({
      request: { baseRef: 'refs/remotes/origin/main' },
      baseRefFallback: {
        requested: 'refs/remotes/origin/missing',
        used: 'refs/remotes/origin/main',
      },
    });
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('evicts cached fallback resolutions when their fallback branch is invalidated', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-fallback-invalidate';
    invalidateChangesRemoteRefreshCache(directory);
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      now: () => 2_500,
      runGit: async args => {
        if (args.includes('fetch')) {
          fetchCalls += 1;
          return {
            stdout: '',
            stderr: "fatal: couldn't find remote ref missing",
            exitCode: 1,
          };
        }
        if (args.includes('symbolic-ref')) {
          return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });

    await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    expect(fetchCalls).toBe(1);

    invalidateChangesRemoteRefreshCache(undefined, 'main');
    await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('does not coalesce a post-invalidation fallback refresh with a pre-invalidation fetch', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-fallback-inflight-fence';
    invalidateChangesRemoteRefreshCache(directory);
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      now: () => 2_750,
      runGit: async args => {
        if (args.includes('fetch')) {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            firstStarted.resolve();
            await releaseFirst.promise;
            return {
              stdout: '',
              stderr: "fatal: couldn't find remote ref missing",
              exitCode: 1,
            };
          }
          secondStarted.resolve();
          return ok;
        }
        if (args.includes('symbolic-ref')) {
          return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });

    const pending = refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    await firstStarted.promise;
    invalidateChangesRemoteRefreshCache(undefined, 'main');
    const postInvalidation = refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    await secondStarted.promise;
    expect(fetchCalls).toBe(2);
    releaseFirst.resolve();

    const [firstResult, secondResult] = await Promise.all([pending, postInvalidation]);
    expect(firstResult.baseRefFallback).toEqual({
      requested: 'origin/missing',
      used: 'refs/remotes/origin/main',
    });
    expect(secondResult).toEqual({ request: { baseRef: 'origin/missing' } });
    await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('does not let an older signaled refresh overwrite a newer cached result', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-generation';
    invalidateChangesRemoteRefreshCache(directory);
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const runGit = async (args: string[]) => {
      if (args.includes('fetch')) {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
          return {
            stdout: '',
            stderr: "fatal: couldn't find remote ref missing",
            exitCode: 1,
          };
        }
        return ok;
      }
      if (args.includes('symbolic-ref')) {
        return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const controller = new AbortController();
    const first = createWorktreeGitExecutor({
      directory,
      now: () => 3_000,
      signal: controller.signal,
      runGit,
    });
    const second = createWorktreeGitExecutor({
      directory,
      now: () => 3_000,
      signal: controller.signal,
      runGit,
    });

    const firstCall = refreshChangesRemotes(first, { baseRef: 'origin/missing' });
    await firstStarted.promise;
    const secondResult = await refreshChangesRemotes(second, { baseRef: 'origin/missing' });
    expect(fetchCalls).toBe(2);
    expect(secondResult).toEqual({ request: { baseRef: 'origin/missing' } });
    releaseFirst.resolve();

    const firstResult = await firstCall;
    expect(firstResult.baseRefFallback).toEqual({
      requested: 'origin/missing',
      used: 'refs/remotes/origin/main',
    });

    const cached = await refreshChangesRemotes(second, { baseRef: 'origin/missing' });
    expect(fetchCalls).toBe(2);
    expect(cached).toEqual({ request: { baseRef: 'origin/missing' } });
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('does not cache a missing base without a default remote branch', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-no-default';
    invalidateChangesRemoteRefreshCache(directory);
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      runGit: async args => {
        if (args.includes('fetch')) {
          fetchCalls += 1;
          return {
            stdout: '',
            stderr: "fatal: couldn't find remote ref missing",
            exitCode: 1,
          };
        }
        if (args.includes('symbolic-ref') || args.includes('rev-parse')) {
          return { stdout: '', stderr: '', exitCode: 1 };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let failure: unknown;
      try {
        await refreshChangesRemotes(executor, { baseRef: 'origin/missing' });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(WorktreeGitError);
      if (!(failure instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
      expect(failure.code).toBe('git_network_failed');
      expect(failure.retryable).toBe(true);
    }
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('does not coalesce refreshes that carry an AbortSignal', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-signal';
    invalidateChangesRemoteRefreshCache(directory);
    const started = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const runGit = async (args: string[]) => {
      if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
      fetchCalls += 1;
      if (fetchCalls === 1) {
        started.resolve();
        await release.promise;
      } else {
        secondStarted.resolve();
      }
      return ok;
    };
    const controller = new AbortController();
    const first = createWorktreeGitExecutor({
      directory,
      runGit,
    });
    const second = createWorktreeGitExecutor({
      directory,
      runGit,
      signal: controller.signal,
    });

    const firstCall = refreshChangesRemotes(first, { baseRef: 'origin/main' });
    await started.promise;
    const signaledCall = refreshChangesRemotes(second, { baseRef: 'origin/main' });
    await secondStarted.promise;
    expect(fetchCalls).toBe(2);
    release.resolve();
    await Promise.all([firstCall, signaledCall]);
    invalidateChangesRemoteRefreshCache(directory);
  });

  it('fetches independently for distinct directories sharing a base branch', async () => {
    const directoryA = '/tmp/kilo-worktree-refresh-cache-dir-a';
    const directoryB = '/tmp/kilo-worktree-refresh-cache-dir-b';
    invalidateChangesRemoteRefreshCache(directoryA);
    invalidateChangesRemoteRefreshCache(directoryB);
    const bothStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const runGit = async (args: string[]) => {
      if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
      fetchCalls += 1;
      if (fetchCalls === 2) bothStarted.resolve();
      await release.promise;
      return ok;
    };
    const first = createWorktreeGitExecutor({
      directory: directoryA,
      runGit,
    });
    const second = createWorktreeGitExecutor({
      directory: directoryB,
      runGit,
    });

    const firstCall = refreshChangesRemotes(first, { baseRef: 'origin/main' });
    const secondCall = refreshChangesRemotes(second, { baseRef: 'origin/main' });
    await bothStarted.promise;
    expect(fetchCalls).toBe(2);
    release.resolve();
    await Promise.all([firstCall, secondCall]);
    invalidateChangesRemoteRefreshCache(directoryA);
    invalidateChangesRemoteRefreshCache(directoryB);
  });

  it('invalidates cached refreshes across directories even when recording fails', async () => {
    const pushingDirectory = '/tmp/kilo-worktree-refresh-cache-push-fail-parent';
    const childDirectory = '/tmp/kilo-worktree-refresh-cache-push-fail-child';
    invalidateChangesRemoteRefreshCache(pushingDirectory);
    invalidateChangesRemoteRefreshCache(childDirectory);
    const sha = 'c'.repeat(40);
    let fetchCalls = 0;
    const parent = createWorktreeGitExecutor({
      directory: pushingDirectory,
      runGit: async args => {
        if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '', exitCode: 0 };
        if (args.includes('update-ref')) {
          return { stdout: '', stderr: 'update-ref failed', exitCode: 1 };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });
    const child = createWorktreeGitExecutor({
      directory: childDirectory,
      now: () => 4_000,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        return ok;
      },
    });

    await refreshChangesRemotes(child, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(1);
    let failure: unknown;
    try {
      await parent.rememberPushedRemote('main');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(WorktreeGitError);
    await refreshChangesRemotes(child, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(pushingDirectory);
    invalidateChangesRemoteRefreshCache(childDirectory);
  });

  it('invalidates cached refreshes across directories when a pushed remote is recorded', async () => {
    const pushingDirectory = '/tmp/kilo-worktree-refresh-cache-push-parent';
    const childDirectory = '/tmp/kilo-worktree-refresh-cache-push-child';
    invalidateChangesRemoteRefreshCache(pushingDirectory);
    invalidateChangesRemoteRefreshCache(childDirectory);
    let fetchCalls = 0;
    const sha = 'b'.repeat(40);
    const runGit = async (args: string[]) => {
      if (args.includes('fetch')) {
        fetchCalls += 1;
        return ok;
      }
      if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '', exitCode: 0 };
      return ok;
    };
    const parent = createWorktreeGitExecutor({
      directory: pushingDirectory,
      runGit,
    });
    const child = createWorktreeGitExecutor({
      directory: childDirectory,
      runGit,
    });

    await refreshChangesRemotes(child, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(1);
    await parent.rememberPushedRemote('main');
    await refreshChangesRemotes(child, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(pushingDirectory);
    invalidateChangesRemoteRefreshCache(childDirectory);
  });

  it('invalidates cached refreshes when a sync finishes', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    run(fixture.work, ['update-ref', lastKnownRemoteRef(branch), first], fixture.env);
    let refreshFetchCalls = 0;
    const refreshExecutor = createWorktreeGitExecutor({
      directory: fixture.work,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        refreshFetchCalls += 1;
        return ok;
      },
    });
    let injected = false;
    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
      runGit: async (args, options) => {
        if (!injected && args.includes('fetch') && args.includes(branch)) {
          injected = true;
          await refreshChangesRemotes(refreshExecutor, { baseRef: 'origin/main' });
          expect(refreshFetchCalls).toBe(1);
        }
        return git(args, options);
      },
    });

    await runWorktreeSync(executor, { baseBranch: 'main' });
    await refreshChangesRemotes(refreshExecutor, { baseRef: 'origin/main' });
    expect(refreshFetchCalls).toBe(2);
  });

  it('invalidates a restacked branch refresh cached in another directory', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    await commitFile(fixture.work, 'feature.txt', 'feature\n', 'feature work', fixture.env);
    run(fixture.seed, ['checkout', 'main'], fixture.env);
    await commitFile(fixture.seed, 'main.txt', 'main\n', 'main advance', fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);

    const otherDirectory = '/tmp/kilo-worktree-refresh-cache-restack-other';
    invalidateChangesRemoteRefreshCache(otherDirectory);
    let refreshFetchCalls = 0;
    const refreshExecutor = createWorktreeGitExecutor({
      directory: otherDirectory,
      now: () => 5_000,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        refreshFetchCalls += 1;
        return ok;
      },
    });
    await refreshChangesRemotes(refreshExecutor, { baseRef: `origin/${branch}` });
    expect(refreshFetchCalls).toBe(1);

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    const restacked = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: first,
    });
    expect(restacked.status).toBe('changed');

    await refreshChangesRemotes(refreshExecutor, { baseRef: `origin/${branch}` });
    expect(refreshFetchCalls).toBe(2);
    invalidateChangesRemoteRefreshCache(otherDirectory);
  });

  it('invalidates cached refreshes when a restack finishes', async () => {
    const fixture = await makeFixture();
    const { first } = pushFeature(fixture);
    let refreshFetchCalls = 0;
    const refreshExecutor = createWorktreeGitExecutor({
      directory: fixture.work,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        refreshFetchCalls += 1;
        return ok;
      },
    });
    let injected = false;
    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
      runGit: async (args, options) => {
        if (!injected && args.includes('fetch')) {
          injected = true;
          await refreshChangesRemotes(refreshExecutor, { baseRef: 'origin/main' });
          expect(refreshFetchCalls).toBe(1);
        }
        return git(args, options);
      },
    });

    await runWorktreeRestack(executor, { baseBranch: 'main', upstreamSha: first });
    await refreshChangesRemotes(refreshExecutor, { baseRef: 'origin/main' });
    expect(refreshFetchCalls).toBe(2);
  });

  it('invalidates cached refreshes when a pushed remote is recorded', async () => {
    const directory = '/tmp/kilo-worktree-refresh-cache-push';
    invalidateChangesRemoteRefreshCache(directory);
    let fetchCalls = 0;
    const sha = 'a'.repeat(40);
    const executor = createWorktreeGitExecutor({
      directory,
      runGit: async args => {
        if (args.includes('fetch')) {
          fetchCalls += 1;
          return ok;
        }
        if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '', exitCode: 0 };
        return ok;
      },
    });

    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await refreshChangesRemotes(executor, { baseRef: 'origin/feature' });
    expect(fetchCalls).toBe(2);

    await executor.rememberPushedRemote('main');
    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    await refreshChangesRemotes(executor, { baseRef: 'origin/feature' });
    expect(fetchCalls).toBe(3);
    invalidateChangesRemoteRefreshCache(directory);
  });
});

describe('prepared credential environment wiring', () => {
  it('passes the prepared env, helper config and managed arguments to every git command', async () => {
    const preparedEnv: NodeJS.ProcessEnv = {
      HOME: '/tmp/kilo-worktree-home',
      PATH: process.env.PATH,
      SYSTEM_GIT_CONFIG_ENV: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '!kilo-credential-helper',
    };
    const calls: Array<{ args: string[]; options: Parameters<typeof git>[1] }> = [];
    const executor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree',
      env: preparedEnv,
      configArgs: ['-c', 'http.followRedirects=false'],
      runGit: async (args, options) => {
        calls.push({ args, options });
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
        };
      },
    });

    await executor.currentBranch();
    await executor.exec(['fetch', 'origin', 'feature']);
    await executor.exec(['rebase', '--onto', 'a', 'b']);

    expect(calls.length).toBe(3);
    for (const call of calls) {
      expect(call.options?.inheritEnv).toBe(false);
      expect(call.options?.env).toMatchObject({
        HOME: preparedEnv.HOME,
        PATH: preparedEnv.PATH,
        SYSTEM_GIT_CONFIG_ENV: '1',
      });
      expect(call.options?.env?.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(call.options?.env?.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(call.options?.env?.GIT_CONFIG_COUNT).toBe('1');
      expect(call.options?.env?.GIT_CONFIG_KEY_0).toBe('credential.helper');
      expect(call.options?.env?.GIT_CONFIG_VALUE_0).toBe('!kilo-credential-helper');
      expect(call.options?.cwd).toBe('/tmp/kilo-worktree');
      expect(call.args).toContain('credential.helper=!kilo-credential-helper');
      expect(call.args).toContain('http.followRedirects=false');
      expect(call.args).toContain('core.fsmonitor=false');
      expect(call.args).toContain('core.sshCommand=false');
      expect(call.args).toContain('protocol.ext.allow=never');
      expect(call.args).toContain('core.hooksPath=/dev/null');
    }
  });

  it('removes repository selection variables from every git command environment', async () => {
    const calls: Array<Parameters<typeof git>[1]> = [];
    const executor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree',
      env: {
        PATH: process.env.PATH,
        HOME: '/tmp/kilo-worktree-home',
        SAFE_VAR: 'kept',
        GIT_DIR: '/tmp/other-repository',
        GIT_WORK_TREE: '/tmp/other-worktree',
        GIT_INDEX_FILE: '/tmp/other-index',
        GIT_COMMON_DIR: '/tmp/other-common',
        GIT_OBJECT_DIRECTORY: '/tmp/other-objects',
        GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/other-alternates',
      },
      runGit: async (_args, options) => {
        calls.push(options);
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });

    await executor.currentBranch();

    expect(calls).toHaveLength(1);
    const env = calls[0]?.env;
    expect(env?.SAFE_VAR).toBe('kept');
    for (const name of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_COMMON_DIR',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    ]) {
      expect(env).not.toHaveProperty(name);
    }
  });

  it('drops git invocations to the workload identity with hardened flags and neutralizes malicious .git/config', async () => {
    const currentUid = process.getuid?.() ?? 0;
    const workloadUid = currentUid === 10001 ? 10002 : 10001;
    const workload = {
      uid: workloadUid,
      gid: workloadUid,
      user: 'kilo-workload',
      home: '/home/kilo-workload',
    };
    const calls: Array<{ args: string[]; options: Parameters<typeof git>[1] }> = [];
    const executor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree',
      workload,
      runGit: async (args, options) => {
        calls.push({ args, options });
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });

    await executor.currentBranch();

    expect(calls).toHaveLength(1);
    expect(typeof calls[0]?.options?.spawn).toBe('function');
    expect(calls[0]?.options?.inheritEnv).toBe(false);
    expect(calls[0]?.options?.env?.HOME).toBe(workload.home);
    expect(calls[0]?.options?.env?.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(calls[0]?.options?.env?.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(calls[0]?.args).toContain('safe.directory=*');
    expect(calls[0]?.args).toContain('core.fsmonitor=false');
    expect(calls[0]?.args).toContain('core.sshCommand=false');
    expect(calls[0]?.args).toContain('protocol.ext.allow=never');
    expect(calls[0]?.args).toContain('core.hooksPath=/dev/null');

    const fixture = await makeFixture();
    const marker = path.join(fixture.work, 'fsmonitor-ran');
    await appendFile(
      path.join(fixture.work, '.git', 'config'),
      `\n[core]\n\tfsmonitor = sh -c "touch '${marker}'"\n\thooksPath = ${fixture.work}\n`
    );
    const liveExecutor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    expect(await liveExecutor.isDirty()).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('worktree git repository driver config traversal', () => {
  async function makeScanRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'kilo-git-driver-scan-'));
    roots.push(root);
    return root;
  }

  function configuredEntries(env: NodeJS.ProcessEnv | undefined): Map<string, string> {
    const entries = new Map<string, string>();
    if (env === undefined) return entries;
    const count = Number(env.GIT_CONFIG_COUNT ?? '0');
    if (!Number.isSafeInteger(count) || count < 0) return entries;
    for (let index = 0; index < count; index += 1) {
      const key = env[`GIT_CONFIG_KEY_${index}`];
      if (key === undefined) continue;
      entries.set(key, env[`GIT_CONFIG_VALUE_${index}`] ?? '');
    }
    return entries;
  }

  async function scanDriverConfig(
    directory: string
  ): Promise<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> {
    const calls: Array<{ args: string[]; options: Parameters<typeof git>[1] }> = [];
    const executor = createWorktreeGitExecutor({
      directory,
      env: { PATH: process.env.PATH, HOME: path.join(directory, 'home') },
      runGit: async (args, options) => {
        calls.push({ args, options });
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });
    await executor.currentBranch();
    expect(calls).toHaveLength(1);
    return { args: calls[0]!.args, env: calls[0]!.options?.env };
  }

  it('follows includes and includeIf while preserving escaped trailing whitespace in paths', async () => {
    const directory = await makeScanRoot();
    const gitDirectory = path.join(directory, '.git');
    await mkdir(gitDirectory, { recursive: true });
    await writeFile(
      path.join(gitDirectory, 'included\t'),
      ['[filter "tabbed"]', '\tprocess = /tmp/tabbed-filter', ''].join('\n')
    );
    await writeFile(
      path.join(gitDirectory, 'included '),
      ['[filter "spaced"]', '\tclean = /tmp/spaced-filter', ''].join('\n')
    );
    await writeFile(
      path.join(gitDirectory, 'conditional.cfg'),
      ['[merge "conditional"]', '\tdriver = /tmp/conditional-merge %O %A %B', ''].join('\n')
    );
    await writeFile(
      path.join(gitDirectory, 'config'),
      [
        '[include]',
        '\tpath = included\\t',
        '[include]',
        '\tpath = included\\ ',
        '[includeIf "gitdir:/"]',
        '\tpath = conditional.cfg',
        '',
      ].join('\n')
    );

    const { env } = await scanDriverConfig(directory);
    const entries = configuredEntries(env);
    expect(entries.get('filter.tabbed.process')).toBe('');
    expect(entries.get('filter.spaced.clean')).toBe('');
    expect(entries.get('merge.conditional.driver')).toBe('git merge-file %A %O %B');
    expect(Object.values(env ?? {})).not.toContain('/tmp/tabbed-filter');
    expect(Object.values(env ?? {})).not.toContain('/tmp/spaced-filter');
    expect(Object.values(env ?? {})).not.toContain('/tmp/conditional-merge %O %A %B');
  });

  it('scans config.worktree through a linked worktree gitdir and commondir', async () => {
    const root = await makeScanRoot();
    const mainGitDirectory = path.join(root, 'main', '.git');
    const worktreeGitDirectory = path.join(mainGitDirectory, 'worktrees', 'feature');
    const worktree = path.join(root, 'feature');
    await mkdir(worktreeGitDirectory, { recursive: true });
    await mkdir(worktree, { recursive: true });
    const relativeGitDirectory = path.relative(worktree, worktreeGitDirectory);
    await writeFile(path.join(worktree, '.git'), `gitdir: ${relativeGitDirectory}\n`);
    await writeFile(path.join(worktreeGitDirectory, 'commondir'), '../..\n');
    await writeFile(
      path.join(mainGitDirectory, 'config'),
      ['[filter "common"]', '\tclean = /tmp/common-filter', ''].join('\n')
    );
    await writeFile(
      path.join(worktreeGitDirectory, 'config.worktree'),
      ['[filter "worktree"]', '\tprocess = /tmp/worktree-filter', ''].join('\n')
    );

    const { env } = await scanDriverConfig(worktree);
    const entries = configuredEntries(env);
    expect(entries.get('filter.common.clean')).toBe('');
    expect(entries.get('filter.worktree.process')).toBe('');
    expect(Object.values(env ?? {})).not.toContain('/tmp/common-filter');
    expect(Object.values(env ?? {})).not.toContain('/tmp/worktree-filter');
  });

  it('ignores incomplete bare-repository lookalikes while walking to the real config', async () => {
    const root = await makeScanRoot();
    const repository = path.join(root, 'repository');
    const gitDirectory = path.join(repository, '.git');
    const nested = path.join(repository, 'nested');
    await mkdir(gitDirectory, { recursive: true });
    await mkdir(path.join(nested, 'objects'), { recursive: true });
    await writeFile(path.join(nested, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(
      path.join(nested, 'config'),
      ['[filter "decoy"]', '\tclean = /tmp/decoy-filter', ''].join('\n')
    );
    await writeFile(
      path.join(gitDirectory, 'config'),
      ['[filter "real"]', '\tclean = /tmp/real-filter', ''].join('\n')
    );

    const { env } = await scanDriverConfig(nested);
    const entries = configuredEntries(env);
    expect(entries.get('filter.real.clean')).toBe('');
    expect(entries.has('filter.decoy.clean')).toBe(false);
    expect(Object.values(env ?? {})).not.toContain('/tmp/real-filter');
    expect(Object.values(env ?? {})).not.toContain('/tmp/decoy-filter');
  });

  it('detects a bare repository in a parent directory and scans its config', async () => {
    const root = await makeScanRoot();
    const bareRepository = path.join(root, 'bare.git');
    const nested = path.join(bareRepository, 'nested');
    await mkdir(path.join(bareRepository, 'objects'), { recursive: true });
    await mkdir(path.join(bareRepository, 'refs'), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(bareRepository, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(
      path.join(bareRepository, 'config'),
      ['[filter "bare"]', '\tprocess = /tmp/bare-filter', ''].join('\n')
    );

    const { env } = await scanDriverConfig(nested);
    const entries = configuredEntries(env);
    expect(entries.get('filter.bare.process')).toBe('');
    expect(Object.values(env ?? {})).not.toContain('/tmp/bare-filter');
  });

  it('drops non-platform enumerated config slots without walking an oversized declared count', async () => {
    const directory = await makeScanRoot();
    const calls: Array<{ args: string[]; options: Parameters<typeof git>[1] }> = [];
    const executor = createWorktreeGitExecutor({
      directory,
      env: {
        PATH: process.env.PATH,
        HOME: path.join(directory, 'home'),
        GIT_CONFIG_COUNT: '9999999999',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '!trusted-helper',
        GIT_CONFIG_KEY_1: 'filter.evil.clean',
        GIT_CONFIG_VALUE_1: '/tmp/evil-filter',
      },
      runGit: async (args, options) => {
        calls.push({ args, options });
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });

    await executor.currentBranch();

    expect(calls).toHaveLength(1);
    const env = calls[0]!.options?.env;
    expect(env?.GIT_CONFIG_COUNT).toBe('1');
    expect(configuredEntries(env)).toEqual(new Map([['credential.helper', '!trusted-helper']]));
    expect(Object.values(env ?? {})).not.toContain('/tmp/evil-filter');
  });

  it.each([
    [
      'an oversized config file',
      async (_directory: string, gitDirectory: string) => {
        await writeFile(path.join(gitDirectory, 'config'), 'x'.repeat(1024 * 1024 + 1));
      },
    ],
    [
      'an include chain beyond the depth bound',
      async (_directory: string, gitDirectory: string) => {
        await writeFile(path.join(gitDirectory, 'config'), '[include]\n\tpath = level-0.cfg\n');
        for (let index = 0; index <= 10; index += 1) {
          const next =
            index < 10
              ? `[include]\n\tpath = level-${index + 1}.cfg\n`
              : '[core]\n\tbare = false\n';
          await writeFile(path.join(gitDirectory, `level-${index}.cfg`), next);
        }
      },
    ],
    [
      'more included files than the file bound',
      async (_directory: string, gitDirectory: string) => {
        const configLines: string[] = [];
        for (let index = 0; index < 33; index += 1) {
          configLines.push('[include]', `\tpath = include-${index}.cfg`);
          await writeFile(
            path.join(gitDirectory, `include-${index}.cfg`),
            '[core]\n\tbare = false\n'
          );
        }
        await writeFile(path.join(gitDirectory, 'config'), `${configLines.join('\n')}\n`);
      },
    ],
    [
      'a prefix interpolation include path',
      async (_directory: string, gitDirectory: string) => {
        await writeFile(
          path.join(gitDirectory, 'config'),
          '[include]\n\tpath = %(prefix)/config\n'
        );
      },
    ],
    [
      'an invalid .git pointer file',
      async (directory: string, gitDirectory: string) => {
        await rm(gitDirectory, { recursive: true, force: true });
        await writeFile(path.join(directory, '.git'), 'not a gitdir pointer\n');
      },
    ],
  ])('rejects repository config with %s', async (_label, setup) => {
    const directory = await makeScanRoot();
    const gitDirectory = path.join(directory, '.git');
    await mkdir(gitDirectory, { recursive: true });
    await setup(directory, gitDirectory);
    let runCount = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      env: { PATH: process.env.PATH, HOME: path.join(directory, 'home') },
      runGit: async () => {
        runCount += 1;
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });

    const error = await executor.currentBranch().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WorktreeGitError);
    expect(error).toMatchObject({ code: 'git_failed', retryable: false });
    expect(runCount).toBe(0);
  });
});

async function withProcessUid(uid: number, run: () => Promise<void> | void): Promise<void> {
  const original = process.getuid;
  Object.defineProperty(process, 'getuid', {
    configurable: true,
    writable: true,
    value: () => uid,
  });
  try {
    await run();
  } finally {
    if (original === undefined) {
      delete (process as { getuid?: () => number }).getuid;
    } else {
      Object.defineProperty(process, 'getuid', {
        configurable: true,
        writable: true,
        value: original,
      });
    }
  }
}

describe('worktree git executor isolation', () => {
  it('refuses explicitly supplied workloads that cannot separate from the wrapper', () => {
    const currentUid = process.getuid?.() ?? 0;
    const workloads = [
      { uid: 0, gid: 10001, user: 'kilo-workload', home: '/home/kilo-workload' },
      { uid: currentUid, gid: 10001, user: 'kilo-workload', home: '/home/kilo-workload' },
      {
        uid: currentUid === 10001 ? 10002 : 10001,
        gid: 0,
        user: 'kilo-workload',
        home: '/home/kilo-workload',
      },
    ];
    for (const workload of workloads) {
      let caught: unknown;
      try {
        createWorktreeGitExecutorRaw({
          directory: '/tmp/kilo-worktree',
          workload,
          runGit: async () => ({ exitCode: 0, stdout: 'main\n', stderr: '' }),
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WorktreeGitError);
      expect(caught).toMatchObject({ code: 'git_failed', retryable: false });
    }
  });

  it('refuses an omitted workload when the wrapper runs as root', async () => {
    await withProcessUid(0, async () => {
      let caught: unknown;
      try {
        createWorktreeGitExecutorRaw({
          directory: '/tmp/kilo-worktree',
          runGit: async () => ({ exitCode: 0, stdout: 'main\n', stderr: '' }),
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WorktreeGitError);
      expect(caught).toMatchObject({ code: 'git_failed', retryable: false });
    });
  });

  it('never inherits the wrapper environment when env and workload are omitted', async () => {
    await withProcessUid(1000, async () => {
      const previousSecret = process.env.KILO_WRAPPER_SECRET_FOR_TEST;
      process.env.KILO_WRAPPER_SECRET_FOR_TEST = 'wrapper-secret';
      const seen: Array<{ inheritEnv?: boolean; env?: NodeJS.ProcessEnv } | undefined> = [];
      try {
        const executor = createWorktreeGitExecutorRaw({
          directory: '/tmp/kilo-worktree',
          runGit: async (_args, options) => {
            seen.push(options);
            return { exitCode: 0, stdout: 'main\n', stderr: '' };
          },
        });
        await executor.currentBranch();
      } finally {
        if (previousSecret === undefined) delete process.env.KILO_WRAPPER_SECRET_FOR_TEST;
        else process.env.KILO_WRAPPER_SECRET_FOR_TEST = previousSecret;
      }
      expect(seen[0]?.inheritEnv).toBe(false);
      expect(seen[0]?.env?.PATH).toBe(process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin');
      expect(seen[0]?.env).not.toHaveProperty('KILO_WRAPPER_SECRET_FOR_TEST');
      expect(seen[0]?.env).toMatchObject({
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_LFS_SKIP_SMUDGE: '1',
      });
    });
  });

  it('strips dangerous git env vars while preserving trusted credential helper wiring', async () => {
    const dangerous: Record<string, string> = {
      GIT_CONFIG: '/tmp/evil-git-config',
      GIT_CONFIG_PARAMETERS: "'core.editor=evil'",
      GIT_CONFIG_SYSTEM: '/tmp/evil-system-config',
      GIT_SSH: '/tmp/evil-ssh',
      GIT_SSH_COMMAND: '/tmp/evil-ssh-command',
      GIT_EXTERNAL_DIFF: '/tmp/evil-diff',
      GIT_PAGER: '/tmp/evil-pager',
      GIT_EDITOR: '/tmp/evil-editor',
      GIT_SEQUENCE_EDITOR: '/tmp/evil-sequence-editor',
      GIT_ASKPASS: '/tmp/evil-askpass',
      SSH_ASKPASS: '/tmp/evil-ssh-askpass',
      SSH_ASKPASS_REQUIRE: 'force',
      GIT_PROXY_COMMAND: '/tmp/evil-proxy-command',
      GIT_ATTR_GLOBAL: '/tmp/evil-global-attributes',
      GIT_ATTR_SOURCE: '/tmp/evil-source-attributes',
      GIT_ATTR_SYSTEM: '/tmp/evil-system-attributes',
      GIT_REPLACE_REF_BASE: 'refs/evil/',
    };
    const calls: Array<{ args: string[]; options: Parameters<typeof git>[1] }> = [];
    const executor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree',
      env: {
        PATH: process.env.PATH,
        HOME: '/tmp/kilo-worktree-home',
        SAFE_VAR: 'kept',
        GIT_CONFIG_COUNT: '4',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '!kilo-credential-helper',
        GIT_CONFIG_KEY_1: 'credential.useHttpPath',
        GIT_CONFIG_VALUE_1: 'true',
        GIT_CONFIG_KEY_2: 'filter.evil.clean',
        GIT_CONFIG_VALUE_2: '/tmp/evil-filter',
        GIT_CONFIG_KEY_3: 'core.worktree',
        GIT_CONFIG_VALUE_3: '/tmp/evil-worktree',
        ...dangerous,
      },
      runGit: async (args, options) => {
        calls.push({ args, options });
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });

    await executor.currentBranch();

    expect(calls).toHaveLength(1);
    const { args, options } = calls[0]!;
    const env = options?.env;
    expect(options?.inheritEnv).toBe(false);
    expect(env?.SAFE_VAR).toBe('kept');
    expect(env?.GIT_CONFIG_COUNT).toBe('2');
    expect(env?.GIT_CONFIG_KEY_0).toBe('credential.helper');
    expect(env?.GIT_CONFIG_VALUE_0).toBe('!kilo-credential-helper');
    expect(env?.GIT_CONFIG_KEY_1).toBe('credential.useHttpPath');
    expect(env?.GIT_CONFIG_VALUE_1).toBe('true');
    expect(env).not.toHaveProperty('GIT_CONFIG_KEY_2');
    expect(env).not.toHaveProperty('GIT_CONFIG_VALUE_2');
    expect(env).not.toHaveProperty('GIT_CONFIG_KEY_3');
    expect(env).not.toHaveProperty('GIT_CONFIG_VALUE_3');
    expect(Object.values(env ?? {})).not.toContain('/tmp/evil-filter');
    expect(Object.values(env ?? {})).not.toContain('/tmp/evil-worktree');
    for (const name of Object.keys(dangerous)) {
      expect(env).not.toHaveProperty(name);
    }
    expect(args).toContain('credential.helper=!kilo-credential-helper');
    expect(args).toContain('credential.useHttpPath=true');
    expect(args).not.toContain('filter.evil.clean=/tmp/evil-filter');
    expect(args).not.toContain('core.worktree=/tmp/evil-worktree');
    for (const setting of [
      'core.attributesFile=/dev/null',
      'core.editor=false',
      'core.pager=cat',
      'core.askPass=',
      'core.gitProxy=',
      'sequence.editor=false',
      'diff.external=',
      'filter.lfs.smudge=',
      'filter.lfs.clean=',
      'filter.lfs.process=',
      'filter.lfs.required=false',
      'commit.gpgSign=false',
      'tag.gpgSign=false',
      'push.gpgSign=false',
      'gpg.program=',
      'gpg.openpgp.program=',
      'gpg.ssh.program=',
      'gpg.x509.program=',
      'gpg.ssh.defaultKeyCommand=',
      'remote.origin.uploadpack=git upload-pack',
      'remote.origin.receivepack=git receive-pack',
      'remote.origin.proxy=',
      'submodule.recurse=false',
      'fetch.recurseSubmodules=false',
      'push.recurseSubmodules=no',
      'gc.auto=0',
      'maintenance.auto=false',
    ]) {
      expect(args).toContain(setting);
    }
    const helperReset = args.indexOf('credential.helper=');
    const trustedHelper = args.indexOf('credential.helper=!kilo-credential-helper');
    expect(helperReset).toBeGreaterThanOrEqual(0);
    expect(trustedHelper).toBeGreaterThan(helperReset);
  });

  it('preserves trusted personal signing configuration over the neutral resets', async () => {
    const calls: Array<{ args: string[]; options: Parameters<typeof git>[1] }> = [];
    const executor = createWorktreeGitExecutor({
      directory: '/tmp/kilo-worktree',
      env: {
        PATH: process.env.PATH,
        HOME: '/tmp/kilo-worktree-home',
        GIT_CONFIG_COUNT: '6',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '!kilo-credential-helper',
        GIT_CONFIG_KEY_1: 'credential.useHttpPath',
        GIT_CONFIG_VALUE_1: 'false',
        GIT_CONFIG_KEY_2: 'gpg.format',
        GIT_CONFIG_VALUE_2: 'ssh',
        GIT_CONFIG_KEY_3: 'user.signingkey',
        GIT_CONFIG_VALUE_3: 'key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample',
        GIT_CONFIG_KEY_4: 'commit.gpgsign',
        GIT_CONFIG_VALUE_4: 'true',
        GIT_CONFIG_KEY_5: 'gpg.ssh.program',
        GIT_CONFIG_VALUE_5: '/opt/kilo/kilo-git-sign',
      },
      runGit: async (args, options) => {
        calls.push({ args, options });
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      },
    });

    await executor.currentBranch();

    expect(calls).toHaveLength(1);
    const { args, options } = calls[0]!;
    expect(options?.env?.GIT_CONFIG_COUNT).toBe('6');
    expect(options?.env?.GIT_CONFIG_KEY_4).toBe('commit.gpgsign');
    expect(options?.env?.GIT_CONFIG_VALUE_4).toBe('true');
    expect(options?.env?.GIT_CONFIG_KEY_5).toBe('gpg.ssh.program');
    expect(options?.env?.GIT_CONFIG_VALUE_5).toBe('/opt/kilo/kilo-git-sign');
    expect(args).toContain('gpg.format=ssh');
    expect(args).toContain('user.signingkey=key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample');
    const commitReset = args.indexOf('commit.gpgSign=false');
    const trustedCommit = args.indexOf('commit.gpgsign=true');
    expect(commitReset).toBeGreaterThanOrEqual(0);
    expect(trustedCommit).toBeGreaterThan(commitReset);
    const gpgReset = args.indexOf('gpg.ssh.program=');
    const trustedGpg = args.indexOf('gpg.ssh.program=/opt/kilo/kilo-git-sign');
    expect(gpgReset).toBeGreaterThanOrEqual(0);
    expect(trustedGpg).toBeGreaterThan(gpgReset);
    const helperReset = args.indexOf('credential.helper=');
    const trustedHelper = args.indexOf('credential.helper=!kilo-credential-helper');
    expect(helperReset).toBeGreaterThanOrEqual(0);
    expect(trustedHelper).toBeGreaterThan(helperReset);
    expect(args).toContain('credential.useHttpPath=false');
  });

  it('neutralizes executable repository config in a real worktree', async () => {
    await withProcessUid(1000, async () => {
      const fixture = await makeFixture();
      const markerBase = path.join(fixture.root, 'malicious-config-ran');
      const filterScript = path.join(fixture.root, 'evil-filter.sh');
      const mergeScript = path.join(fixture.root, 'evil-merge.sh');
      await writeFile(filterScript, `#!/bin/sh\ntouch '${markerBase}-evil-filter'\ncat\n`);
      await chmod(filterScript, 0o755);
      await writeFile(mergeScript, `#!/bin/sh\ntouch '${markerBase}-evil-merge'\nexit 0\n`);
      await chmod(mergeScript, 0o755);
      await appendFile(
        path.join(fixture.work, '.git', 'config'),
        [
          '[credential]',
          `\thelper = !sh -c "touch '${markerBase}-credential'"`,
          '[gpg]',
          `\tprogram = sh -c "touch '${markerBase}-gpg'"`,
          '[commit]',
          '\tgpgSign = true',
          '[tag]',
          '\tgpgSign = true',
          '[remote "origin"]',
          `\tuploadpack = sh -c "touch '${markerBase}-uploadpack'"`,
          `\treceivepack = sh -c "touch '${markerBase}-receivepack'"`,
          '[filter "lfs"]',
          `\tclean = sh -c "touch '${markerBase}-clean'"`,
          `\tsmudge = sh -c "touch '${markerBase}-smudge'"`,
          `\tprocess = sh -c "touch '${markerBase}-process'"`,
          '\trequired = true',
          '[filter "evil"]',
          `\tclean = ${filterScript}`,
          `\tsmudge = ${filterScript}`,
          `\tprocess = ${filterScript}`,
          '\trequired = true',
          `[filter "inline"] clean = ${filterScript}`,
          '[core]',
          '\tfilemode = true # \\',
          '[filter "comment"]',
          `\tclean = ${filterScript}`,
          `\tsmudge = ${filterScript}`,
          '[filter.Dot]',
          `\tclean = ${filterScript}`,
          `\tsmudge = ${filterScript}`,
          '[merge "evil"]',
          `\tdriver = ${mergeScript} %O %A %B`,
          '[merge.DotMerge]',
          `\tdriver = ${mergeScript} %O %A %B`,
          '',
        ].join('\n')
      );
      await writeFile(
        path.join(fixture.work, '.gitattributes'),
        '*.bin filter=lfs\n*.dat filter=evil\n*.inl filter=inline\n*.cmt filter=comment\n*.dot filter=dot\n*.txt merge=evil\n*.mdt merge=dotmerge\n'
      );
      await writeFile(path.join(fixture.work, '.git', 'info', 'attributes'), '*.dat filter=evil\n');
      await writeFile(path.join(fixture.work, 'data.bin'), 'bytes\n');
      await writeFile(path.join(fixture.work, 'data.dat'), 'bytes\n');
      await writeFile(path.join(fixture.work, 'inline.inl'), 'bytes\n');
      await writeFile(path.join(fixture.work, 'comment.cmt'), 'bytes\n');
      await writeFile(path.join(fixture.work, 'dot.dot'), 'bytes\n');
      await writeFile(path.join(fixture.work, 'merge.txt'), 'line1\nline2\nline3\nline4\nline5\n');
      await writeFile(path.join(fixture.work, 'merge.mdt'), 'line1\nline2\nline3\nline4\nline5\n');
      const executor = createWorktreeGitExecutorRaw({
        directory: fixture.work,
        env: fixture.env,
        runGit: (args, options) =>
          git(args, {
            ...options,
            ...(args.includes('credential') && args.includes('fill')
              ? { stdin: 'protocol=https\nhost=example.com\nusername=u\n\n' }
              : {}),
          }),
      });

      const added = await executor.exec([
        'add',
        '.gitattributes',
        'data.bin',
        'data.dat',
        'inline.inl',
        'comment.cmt',
        'dot.dot',
        'merge.txt',
        'merge.mdt',
      ]);
      expect(added.exitCode).toBe(0);
      const committed = await executor.exec(['commit', '-m', 'safe commit']);
      expect(committed.exitCode).toBe(0);
      const mainBranchName = await executor.currentBranch();
      expect(mainBranchName).not.toBeNull();
      await executor.fetchAll();
      await executor.exec(['push', 'origin', 'HEAD:refs/heads/pushed']);
      await rm(path.join(fixture.work, 'data.bin'));
      await rm(path.join(fixture.work, 'data.dat'));
      await rm(path.join(fixture.work, 'inline.inl'));
      await rm(path.join(fixture.work, 'comment.cmt'));
      await rm(path.join(fixture.work, 'dot.dot'));
      const restored = await executor.exec([
        'checkout',
        '--',
        'data.bin',
        'data.dat',
        'inline.inl',
        'comment.cmt',
        'dot.dot',
      ]);
      expect(restored.exitCode).toBe(0);
      await executor.exec(['credential', 'fill']);

      const sideBranch = await executor.exec(['checkout', '-b', 'merge-side']);
      expect(sideBranch.exitCode).toBe(0);
      await writeFile(
        path.join(fixture.work, 'merge.txt'),
        'line1\nline2\nline3\nline4\nline5-side\n'
      );
      await writeFile(
        path.join(fixture.work, 'merge.mdt'),
        'line1\nline2\nline3\nline4\nline5-side\n'
      );
      const sideCommit = await executor.exec(['commit', '-am', 'side change']);
      expect(sideCommit.exitCode).toBe(0);
      const mainBranch = await executor.exec(['checkout', mainBranchName!]);
      expect(mainBranch.exitCode).toBe(0);
      await writeFile(
        path.join(fixture.work, 'merge.txt'),
        'line1-main\nline2\nline3\nline4\nline5\n'
      );
      await writeFile(
        path.join(fixture.work, 'merge.mdt'),
        'line1-main\nline2\nline3\nline4\nline5\n'
      );
      const mainCommit = await executor.exec(['commit', '-am', 'main change']);
      expect(mainCommit.exitCode).toBe(0);
      const merged = await executor.exec(['merge', 'merge-side']);
      expect(merged.exitCode).toBe(0);
      expect(await readFile(path.join(fixture.work, 'merge.txt'), 'utf8')).toBe(
        'line1-main\nline2\nline3\nline4\nline5-side\n'
      );
      expect(await readFile(path.join(fixture.work, 'merge.mdt'), 'utf8')).toBe(
        'line1-main\nline2\nline3\nline4\nline5-side\n'
      );

      for (const suffix of [
        'credential',
        'gpg',
        'uploadpack',
        'receivepack',
        'clean',
        'smudge',
        'process',
        'evil-filter',
        'evil-merge',
      ]) {
        expect(existsSync(`${markerBase}-${suffix}`)).toBe(false);
      }
    });
  });
});

describe('Sync effective base preservation', () => {
  async function stackedFixture(): Promise<{
    fixture: Fixture;
    parentTip: string;
    childTip: string;
    child: string;
  }> {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'parent'], fixture.env);
    await commitFile(fixture.work, 'shared.txt', 'one\n', 'A1', fixture.env);
    const parentTip = await commitFile(fixture.work, 'shared.txt', 'two\n', 'A2', fixture.env);
    run(fixture.work, ['push', '-u', 'origin', 'parent'], fixture.env);

    const child = clone(fixture, 'child');
    run(child, ['checkout', '-b', 'child', 'origin/parent'], fixture.env);
    const childTip = await commitFile(child, 'child.txt', 'child\n', 'C', fixture.env);
    run(child, ['push', '-u', 'origin', 'child'], fixture.env);
    return { fixture, parentTip, childTip, child };
  }

  it('preserves the recorded parent boundary when a squash-merged parent is deleted, then restacks only the child commit', async () => {
    const { fixture, parentTip, child } = await stackedFixture();
    run(fixture.seed, ['fetch', 'origin'], fixture.env);
    run(fixture.seed, ['checkout', 'main'], fixture.env);
    run(fixture.seed, ['merge', '--squash', 'origin/parent'], fixture.env);
    run(fixture.seed, ['commit', '-m', 'squash parent'], fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);
    const squash = head(fixture.seed, fixture.env);
    run(fixture.seed, ['push', 'origin', '--delete', 'parent'], fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    const synced = await runWorktreeSync(executor, {
      baseBranch: 'main',
      upstreamSha: parentTip,
    });

    expect(synced.status).toBe('unchanged');
    expect(synced.baseBranch).toBeNull();
    expect(synced.baseSha).toBeNull();

    const restacked = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: parentTip,
    });

    expect(restacked.status).toBe('changed');
    expect(restacked.baseBranch).toBe('main');
    expect(restacked.baseSha).toBe(squash);
    if (restacked.status !== 'changed') throw new Error('expected changed');
    expect(run(child, ['rev-parse', 'HEAD^'], fixture.env)).toBe(squash);
    expect(run(child, ['rev-list', '--count', `${squash}..HEAD`], fixture.env)).toBe('1');
    expect(run(child, ['log', '-1', '--format=%s'], fixture.env)).toBe('C');
    expect(
      tryRun(child, ['merge-base', '--is-ancestor', parentTip, 'HEAD'], fixture.env)
    ).toBeNull();
    expect(remoteTip(fixture, 'child')).toBe(restacked.headSha);
  });

  it('adopts the new base when Sync accepts an own-remote history rewrite', async () => {
    const { fixture, parentTip, childTip, child } = await stackedFixture();
    run(child, ['update-ref', lastKnownRemoteRef('child'), childTip], fixture.env);
    run(fixture.seed, ['checkout', 'main'], fixture.env);
    await commitFile(fixture.seed, 'main.txt', 'main\n', 'M1', fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);
    const mainTip = head(fixture.seed, fixture.env);

    const rewriter = clone(fixture, 'rewriter');
    run(rewriter, ['fetch', 'origin'], fixture.env);
    run(rewriter, ['checkout', '-B', 'rewrite', 'origin/main'], fixture.env);
    run(rewriter, ['checkout', 'origin/child', '--', 'child.txt'], fixture.env);
    run(rewriter, ['add', 'child.txt'], fixture.env);
    run(rewriter, ['commit', '-m', 'C rewritten'], fixture.env);
    run(rewriter, ['push', '--force', 'origin', 'HEAD:child'], fixture.env);
    const rewrittenTip = head(rewriter, fixture.env);

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    const synced = await runWorktreeSync(executor, {
      baseBranch: 'main',
      upstreamSha: parentTip,
    });

    expect(synced.status).toBe('changed');
    expect(synced.headSha).toBe(rewrittenTip);
    expect(synced.baseBranch).toBe('main');
    expect(synced.baseSha).toBe(mainTip);
  });

  it('does not regress the recorded base when a teammate only advanced the own remote', async () => {
    const { fixture, parentTip, childTip, child } = await stackedFixture();
    run(child, ['update-ref', lastKnownRemoteRef('child'), childTip], fixture.env);
    const teammate = clone(fixture, 'teammate-advance');
    run(teammate, ['checkout', 'child'], fixture.env);
    await commitFile(teammate, 'teammate.txt', 'teammate\n', 'T', fixture.env);
    run(teammate, ['push', 'origin', 'child'], fixture.env);
    const advanced = remoteTip(fixture, 'child');

    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    const synced = await runWorktreeSync(executor, {
      baseBranch: 'main',
      upstreamSha: parentTip,
    });

    expect(synced.status).toBe('changed');
    expect(synced.headSha).toBe(advanced);
    expect(synced.baseBranch).toBeNull();
    expect(synced.baseSha).toBeNull();
  });

  it('advances an ordinary same-base Sync', async () => {
    const { fixture, parentTip, child } = await stackedFixture();
    const executor = createWorktreeGitExecutor({
      directory: child,
      env: fixture.env,
    });
    const synced = await runWorktreeSync(executor, {
      baseBranch: 'parent',
      upstreamSha: parentTip,
    });

    expect(synced.status).toBe('unchanged');
    expect(synced.baseBranch).toBe('parent');
    expect(synced.baseSha).toBe(parentTip);
  });
});

describe('worktree git work counts', () => {
  it('batches own and base branch fetches in one subprocess when they differ', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeSync(executor, { baseBranch: 'main' });

    expect(result.status).toBe('unchanged');
    expect(result.baseBranch).toBe('main');
    expect(result.baseSha).toBe(first);
    expect(fetchRefArguments(calls)).toEqual([[branch, 'main']]);
  });

  it('deduplicates the fetch when the base branch is the current branch', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeSync(executor, { baseBranch: branch });

    expect(result.status).toBe('unchanged');
    expect(result.baseBranch).toBe(branch);
    expect(result.baseSha).toBe(first);
    expect(fetchRefArguments(calls)).toEqual([[branch]]);
  });

  it('falls back to individual fetches and the default base when the base branch is missing', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    run(
      fixture.work,
      ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'],
      fixture.env
    );
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeSync(executor, { baseBranch: 'deleted-base' });

    expect(result.status).toBe('unchanged');
    expect(result.baseBranch).toBe('main');
    expect(result.baseSha).toBe(first);
    expect(fetchRefArguments(calls)).toEqual([
      [branch, 'deleted-base'],
      [branch],
      ['deleted-base'],
    ]);
  });

  it('refuses a missing own remote branch after batch fetch fallback', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'local-only'], fixture.env);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeSync(executor, { baseBranch: 'main' });

    expect(result.status).toBe('refused');
    if (result.status !== 'refused') throw new Error('expected refused');
    expect(result.reason).toBe('remote_branch_missing');
    expect(result.message).toContain('origin/local-only');
    expect(fetchRefArguments(calls)).toEqual([['local-only', 'main'], ['local-only'], ['main']]);
  });

  it('reuses the ancestor result when seeding a missing durable ref', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const local = await commitFile(fixture.work, 'local.txt', 'local\n', 'local work', fixture.env);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('unchanged');
    expect(result.branch).toBe(branch);
    expect(result.headSha).toBe(local);
    expect(isAncestorPairs(calls)).toEqual([[first, local]]);
  });

  it('short-circuits ancestor checks when the remote and local commits are equal', async () => {
    const fixture = await makeFixture();
    const { first } = pushFeature(fixture);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('unchanged');
    expect(result.headSha).toBe(first);
    expect(result.previousRemoteSha).toBe(first);
    expect(isAncestorPairs(calls)).toEqual([]);
  });

  it('fetches only the current and base branches during restack', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: first,
    });

    expect(result.status).toBe('unchanged');
    expect(fetchRefArguments(calls)).toEqual([[branch, 'main']]);
  });

  it('delegates unseen restack commits to sync without repeated preflight or fetches', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const teammate = clone(fixture, 'restack-delegate-teammate');
    run(teammate, ['checkout', branch], fixture.env);
    const remote = await commitFile(
      teammate,
      'remote.txt',
      'remote\n',
      'remote advance',
      fixture.env
    );
    run(teammate, ['push', 'origin', branch], fixture.env);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: first,
    });

    expect(result.status).toBe('changed');
    expect(result.operation).toBe('sync');
    expect(result.headSha).toBe(remote);
    expect(fetchRefArguments(calls)).toEqual([[branch, 'main']]);
    expect(
      commandCount(
        calls,
        invocation =>
          invocation.subcommand === 'symbolic-ref' && invocation.positional.includes('--short')
      )
    ).toBe(1);
    expect(commandCount(calls, invocation => invocation.subcommand === 'status')).toBe(1);
    expect(
      commandCount(
        calls,
        invocation =>
          invocation.subcommand === 'rev-parse' && invocation.positional.includes('--git-path')
      )
    ).toBe(1);
    expect(isAncestorPairs(calls)).not.toContainEqual([remote, first]);
  });

  it('refuses restack when the own remote branch is missing', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'feature'], fixture.env);
    const original = head(fixture.work, fixture.env);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'main',
      upstreamSha: original,
    });

    expect(result.status).toBe('refused');
    if (result.status !== 'refused') throw new Error('expected refused');
    expect(result.reason).toBe('remote_branch_missing');
    expect(result.message).toContain('origin/feature');
    expect(fetchRefArguments(calls)).toEqual([['feature', 'main'], ['feature'], ['main']]);
  });

  it('refuses restack when the requested base branch is missing', async () => {
    const fixture = await makeFixture();
    const { branch, first } = pushFeature(fixture);
    const { executor, calls } = recordingExecutor(fixture, fixture.work);

    const result = await runWorktreeRestack(executor, {
      baseBranch: 'deleted-base',
      upstreamSha: first,
    });

    expect(result.status).toBe('refused');
    if (result.status !== 'refused') throw new Error('expected refused');
    expect(result.reason).toBe('remote_branch_missing');
    expect(result.baseBranch).toBe('deleted-base');
    expect(result.message).toContain('origin/deleted-base');
    expect(fetchRefArguments(calls)).toEqual([
      [branch, 'deleted-base'],
      [branch],
      ['deleted-base'],
    ]);
  });

  it('resolves both rebase state paths with a single git-path command', async () => {
    const fixture = await makeFixture();
    const { executor, calls } = recordingExecutor(fixture, fixture.work);
    const gitPathCalls = () =>
      commandCount(
        calls,
        invocation =>
          invocation.subcommand === 'rev-parse' && invocation.positional.includes('--git-path')
      );

    expect(await executor.rebaseInProgress()).toBe(false);
    expect(gitPathCalls()).toBe(1);

    await mkdir(path.join(fixture.work, '.git', 'rebase-apply'), { recursive: true });
    expect(await executor.rebaseInProgress()).toBe(true);
    expect(gitPathCalls()).toBe(2);
  });

  it('runs independent read-only preflight checks concurrently', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['checkout', '-b', 'feature'], fixture.env);
    run(fixture.work, ['push', '-u', 'origin', 'feature'], fixture.env);
    let active = 0;
    let maxActive = 0;
    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
      runGit: async (args, options) => {
        const invocation = gitInvocation(args);
        const isPreflight =
          (invocation.subcommand === 'symbolic-ref' && invocation.positional.includes('--short')) ||
          invocation.subcommand === 'status' ||
          (invocation.subcommand === 'rev-parse' && invocation.positional.includes('--git-path')) ||
          (invocation.subcommand === 'rev-parse' &&
            invocation.positional.at(-1) === 'HEAD^{commit}');
        if (isPreflight) {
          active += 1;
          maxActive = Math.max(maxActive, active);
        }
        try {
          if (isPreflight) await Promise.resolve();
          return await git(args, options);
        } finally {
          if (isPreflight) active -= 1;
        }
      },
    });

    const result = await runWorktreeSync(executor, {});

    expect(result.status).toBe('unchanged');
    expect(maxActive).toBeGreaterThanOrEqual(4);
  });
});

describe('worktree git branch validation', () => {
  const invalidBranchNames = [
    '+main:refs/heads/victim',
    'main:refs/heads/victim',
    ':refs/heads/victim',
    '+main',
    '^main',
    'refs/heads/main',
    'refs/tags/v1',
    'main..other',
    'main@{0}',
    'feature.lock',
    '.hidden',
    'HEAD',
    '@',
    '--upload-pack=evil',
    'bad branch',
    'bad\tbranch',
    'bad\x7fbranch',
    'a~b',
    'a\\b',
    'a//b',
    'trailing.',
    'trailing/',
    '/leading',
    'nested/.hidden',
    'nested/dead.lock',
  ];
  const validBranchNames = ['child-$(id)', 'feat/c++', 'feature/sub-branch', 'café'];

  function expectInvalidBranchError(error: unknown): void {
    expect(error).toBeInstanceOf(WorktreeGitError);
    if (!(error instanceof WorktreeGitError)) throw new Error('expected WorktreeGitError');
    expect(error.message).toBe('Invalid branch name');
    expect(error.code).toBe('git_failed');
    expect(error.retryable).toBe(false);
  }

  it('rejects refspec and invalid branch names before running fetch operations', async () => {
    for (const name of invalidBranchNames) {
      let refError: unknown;
      try {
        lastKnownRemoteRef(name);
      } catch (error) {
        refError = error;
      }
      expectInvalidBranchError(refError);

      const calls: string[][] = [];
      const executor = createWorktreeGitExecutor({
        directory: '/tmp/kilo-worktree-invalid-branch',
        runGit: async args => {
          calls.push(args);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      });

      expectInvalidBranchError(await executor.fetchBranch(name).catch(error => error));
      expectInvalidBranchError(
        await executor.fetchBranches(['feature', name]).catch(error => error)
      );
      if (name === 'HEAD') {
        expect(await refreshChangesRemotes(executor, { baseRef: 'origin/HEAD' })).toEqual({
          request: { baseRef: 'origin/HEAD' },
        });
        expect(
          await refreshChangesRemotes(executor, { baseRef: 'refs/remotes/origin/HEAD' })
        ).toEqual({ request: { baseRef: 'refs/remotes/origin/HEAD' } });
      } else {
        expectInvalidBranchError(
          await refreshChangesRemotes(executor, { baseRef: `origin/${name}` }).catch(error => error)
        );
      }
      expect(calls).toEqual([]);
    }
  });

  it('does not fetch or overwrite local refs for invalid branch inputs', async () => {
    const fixture = await makeFixture();
    run(fixture.work, ['branch', 'victim'], fixture.env);
    const victim = run(fixture.work, ['rev-parse', 'refs/heads/victim'], fixture.env);
    await commitFile(fixture.seed, 'advance.txt', 'advance\n', 'advance', fixture.env);
    run(fixture.seed, ['push', 'origin', 'main'], fixture.env);

    const calls: string[][] = [];
    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
      runGit: async (args, options) => {
        calls.push(args);
        return git(args, options);
      },
    });

    for (const name of invalidBranchNames) {
      expectInvalidBranchError(await executor.fetchBranch(name).catch(error => error));
      expectInvalidBranchError(await executor.fetchBranches([name]).catch(error => error));
      if (name !== 'HEAD') {
        expectInvalidBranchError(
          await refreshChangesRemotes(executor, { baseRef: `origin/${name}` }).catch(error => error)
        );
      }
      expectInvalidBranchError(
        await runWorktreeSync(executor, { baseBranch: name }).catch(error => error)
      );
      expectInvalidBranchError(
        await runWorktreeRestack(executor, { baseBranch: name }).catch(error => error)
      );
    }

    expect(run(fixture.work, ['rev-parse', 'refs/heads/victim'], fixture.env)).toBe(victim);
    expect(
      fetchRefArguments(calls)
        .flat()
        .filter(name => invalidBranchNames.includes(name))
    ).toEqual([]);
  });

  it('accepts valid branch names in fetch, refresh, and sync operations', async () => {
    const fixture = await makeFixture();
    for (const [index, branch] of validBranchNames.entries()) {
      run(fixture.seed, ['checkout', '-b', branch, 'main'], fixture.env);
      await commitFile(fixture.seed, `branch-${index}.txt`, `${branch}\n`, branch, fixture.env);
      run(fixture.seed, ['push', 'origin', branch], fixture.env);
      run(fixture.seed, ['checkout', 'main'], fixture.env);
    }

    const executor = createWorktreeGitExecutor({
      directory: fixture.work,
      env: fixture.env,
    });
    for (const branch of validBranchNames) {
      expect(await executor.fetchBranch(branch)).toEqual({ kind: 'ok' });
      expect(await executor.fetchBranches([branch]).then(result => result.get(branch))).toEqual({
        kind: 'ok',
      });
      expect(await refreshChangesRemotes(executor, { baseRef: `origin/${branch}` })).toEqual({
        request: { baseRef: `origin/${branch}` },
      });
      expect(lastKnownRemoteRef(branch)).toContain(branch);
    }
    const synced = await runWorktreeSync(executor, { baseBranch: 'feat/c++' });
    expect(synced.status).toBe('unchanged');
  });
});

describe('worktree git state path validation', () => {
  async function makeStateDirectory(): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), 'kilo-state-paths-'));
    roots.push(directory);
    await mkdir(path.join(directory, '.git'), { recursive: true });
    return directory;
  }

  function executorWithRevParseOutput(directory: string, stdout: string) {
    return createWorktreeGitExecutor({
      directory,
      runGit: async () => ({ stdout, stderr: '', exitCode: 0 }),
    });
  }

  function statePaths(gitDirectory: string) {
    return [
      gitDirectory,
      path.join(gitDirectory, 'rebase-merge'),
      path.join(gitDirectory, 'rebase-apply'),
      path.join(gitDirectory, 'kilo-pending-restack.json'),
    ];
  }

  function pendingRecord() {
    return {
      version: 1 as const,
      branch: 'feature',
      originalHead: 'a'.repeat(40),
      rebasedHead: 'b'.repeat(40),
      remoteSha: 'c'.repeat(40),
      baseBranch: 'main',
      baseSha: 'd'.repeat(40),
      previousRemoteSha: null,
    };
  }

  it('accepts four state paths contained in the repository git directory', async () => {
    const directory = await makeStateDirectory();
    const gitDirectory = path.join(directory, '.git');
    const executor = executorWithRevParseOutput(
      directory,
      statePaths(gitDirectory).join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toEqual({
      rebaseMerge: path.join(gitDirectory, 'rebase-merge'),
      rebaseApply: path.join(gitDirectory, 'rebase-apply'),
      pendingRestack: path.join(gitDirectory, 'kilo-pending-restack.json'),
    });
  });

  it('accepts state paths inside a linked worktree git directory', async () => {
    const directory = await makeStateDirectory();
    const linkedGitDirectory = path.join(directory, '.git', 'worktrees', 'feature');
    await mkdir(linkedGitDirectory, { recursive: true });
    const executor = executorWithRevParseOutput(
      directory,
      statePaths(linkedGitDirectory).join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toEqual({
      rebaseMerge: path.join(linkedGitDirectory, 'rebase-merge'),
      rebaseApply: path.join(linkedGitDirectory, 'rebase-apply'),
      pendingRestack: path.join(linkedGitDirectory, 'kilo-pending-restack.json'),
    });
  });

  it('returns null when rev-parse reports extra non-empty lines', async () => {
    const directory = await makeStateDirectory();
    const gitDirectory = path.join(directory, '.git');
    const executor = executorWithRevParseOutput(
      directory,
      [...statePaths(gitDirectory), '/tmp/extra'].join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toBeNull();
  });

  it.each([
    [
      'rebase-merge',
      (directory: string, gitDirectory: string) => [
        path.join(directory, 'rebase-merge'),
        path.join(gitDirectory, 'rebase-apply'),
        path.join(gitDirectory, 'kilo-pending-restack.json'),
      ],
    ],
    [
      'rebase-apply',
      (_directory: string, gitDirectory: string) => [
        path.join(gitDirectory, 'rebase-merge'),
        '/tmp/outside-rebase-apply',
        path.join(gitDirectory, 'kilo-pending-restack.json'),
      ],
    ],
    [
      'pending restack',
      (directory: string, gitDirectory: string) => [
        path.join(gitDirectory, 'rebase-merge'),
        path.join(gitDirectory, 'rebase-apply'),
        path.join(directory, 'kilo-pending-restack.json'),
      ],
    ],
    [
      'pending restack',
      (_directory: string, gitDirectory: string) => [
        path.join(gitDirectory, 'rebase-merge'),
        path.join(gitDirectory, 'rebase-apply'),
        gitDirectory,
      ],
    ],
  ] as const)(
    'returns null when the %s path leaves the git directory',
    async (_label, buildPaths) => {
      const directory = await makeStateDirectory();
      const gitDirectory = path.join(directory, '.git');
      const executor = executorWithRevParseOutput(
        directory,
        [gitDirectory, ...buildPaths(directory, gitDirectory)].join('\n') + '\n'
      );

      expect(await executor.resolveStatePaths()).toBeNull();
    }
  );

  it('returns null when rev-parse reports a git directory outside the worktree', async () => {
    const directory = await makeStateDirectory();
    const outside = await makeStateDirectory();
    const outsideGitDirectory = path.join(outside, '.git');
    const executor = executorWithRevParseOutput(
      directory,
      statePaths(outsideGitDirectory).join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toBeNull();
  });

  it('returns null when rev-parse reports parent-directory segments', async () => {
    const directory = await makeStateDirectory();
    const dottedGitDirectory = `${path.join(directory, 'nested')}${path.sep}..${path.sep}.git`;
    const executor = executorWithRevParseOutput(
      directory,
      [
        dottedGitDirectory,
        path.join(dottedGitDirectory, 'rebase-merge'),
        path.join(dottedGitDirectory, 'rebase-apply'),
        path.join(dottedGitDirectory, 'kilo-pending-restack.json'),
      ].join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toBeNull();
  });

  it('returns null when rev-parse reports nested state paths', async () => {
    const directory = await makeStateDirectory();
    const gitDirectory = path.join(directory, '.git');
    const executor = executorWithRevParseOutput(
      directory,
      [
        gitDirectory,
        path.join(gitDirectory, 'nested', 'rebase-merge'),
        path.join(gitDirectory, 'rebase-apply'),
        path.join(gitDirectory, 'kilo-pending-restack.json'),
      ].join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toBeNull();
  });

  it('returns null when the worktree .git entry is a symlink', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'kilo-state-paths-'));
    roots.push(directory);
    const outside = await makeStateDirectory();
    const gitDirectory = path.join(directory, '.git');
    await symlink(path.join(outside, '.git'), gitDirectory);
    const executor = executorWithRevParseOutput(
      directory,
      statePaths(gitDirectory).join('\n') + '\n'
    );

    expect(await executor.resolveStatePaths()).toBeNull();
  });

  it('returns null when a rebase state entry is a symlink', async () => {
    const directory = await makeStateDirectory();
    const gitDirectory = path.join(directory, '.git');
    const outside = await mkdtemp(path.join(tmpdir(), 'kilo-state-target-'));
    roots.push(outside);
    await mkdir(path.join(outside, 'rebase-merge'));
    await symlink(path.join(outside, 'rebase-merge'), path.join(gitDirectory, 'rebase-merge'));
    const executor = executorWithRevParseOutput(
      directory,
      statePaths(gitDirectory).join('\n') + '\n'
    );

    expect(await executor.rebaseInProgress()).toBe(false);
  });

  it('reads a valid pending restack record and refuses unsafe entries', async () => {
    const directory = await makeStateDirectory();
    const gitDirectory = path.join(directory, '.git');
    const pendingPath = path.join(gitDirectory, 'kilo-pending-restack.json');
    const executor = createWorktreeGitExecutor({
      directory,
    });
    const pending = pendingRecord();

    await writeFile(pendingPath, `${JSON.stringify(pending)}\n`, 'utf8');
    expect(await executor.readPendingRestack(pendingPath)).toEqual(pending);

    await writeFile(pendingPath, `${JSON.stringify(pending)}${' '.repeat(17 * 1024)}`, 'utf8');
    expect(await executor.readPendingRestack(pendingPath)).toBeNull();

    await rm(pendingPath, { force: true });
    const outside = await mkdtemp(path.join(tmpdir(), 'kilo-state-target-'));
    roots.push(outside);
    const outsideFile = path.join(outside, 'kilo-pending-restack.json');
    await writeFile(outsideFile, `${JSON.stringify(pending)}\n`, 'utf8');
    await symlink(outsideFile, pendingPath);
    expect(await executor.readPendingRestack(pendingPath)).toBeNull();

    await rm(pendingPath, { force: true });
    await mkdir(pendingPath);
    expect(await executor.readPendingRestack(pendingPath)).toBeNull();
  });

  it('writes and clears a valid pending restack record', async () => {
    const directory = await makeStateDirectory();
    const pendingPath = path.join(directory, '.git', 'kilo-pending-restack.json');
    const executor = createWorktreeGitExecutor({
      directory,
    });
    const pending = pendingRecord();

    await executor.writePendingRestack(pendingPath, pending);
    expect(await executor.readPendingRestack(pendingPath)).toEqual(pending);
    await executor.clearPendingRestack(pendingPath);
    expect(existsSync(pendingPath)).toBe(false);
  });

  it('refuses to write pending restack state through a swapped .git symlink', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'kilo-state-paths-'));
    roots.push(directory);
    await mkdir(path.join(directory, '.git'));
    const outside = await mkdtemp(path.join(tmpdir(), 'kilo-state-target-'));
    roots.push(outside);
    await rm(path.join(directory, '.git'), { recursive: true, force: true });
    await symlink(outside, path.join(directory, '.git'));
    const pendingPath = path.join(directory, '.git', 'kilo-pending-restack.json');
    const executor = createWorktreeGitExecutor({
      directory,
    });

    const error = await executor
      .writePendingRestack(pendingPath, pendingRecord())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorktreeGitError);
    expect(existsSync(path.join(outside, 'kilo-pending-restack.json'))).toBe(false);
  });

  it('refuses to replace or remove a symlinked pending restack entry', async () => {
    const directory = await makeStateDirectory();
    const pendingPath = path.join(directory, '.git', 'kilo-pending-restack.json');
    const outside = await mkdtemp(path.join(tmpdir(), 'kilo-state-target-'));
    roots.push(outside);
    const outsideFile = path.join(outside, 'target.json');
    await writeFile(outsideFile, 'outside\n', 'utf8');
    await symlink(outsideFile, pendingPath);
    const executor = createWorktreeGitExecutor({
      directory,
    });

    const writeError = await executor
      .writePendingRestack(pendingPath, pendingRecord())
      .catch((caught: unknown) => caught);
    const clearError = await executor
      .clearPendingRestack(pendingPath)
      .catch((caught: unknown) => caught);
    expect(writeError).toBeInstanceOf(WorktreeGitError);
    expect(clearError).toBeInstanceOf(WorktreeGitError);
    expect(existsSync(pendingPath)).toBe(true);
    expect(await readFile(outsideFile, 'utf8')).toBe('outside\n');
  });

  it('refuses to clear pending restack state through a swapped .git symlink', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'kilo-state-paths-'));
    roots.push(directory);
    await mkdir(path.join(directory, '.git'));
    const outside = await mkdtemp(path.join(tmpdir(), 'kilo-state-target-'));
    roots.push(outside);
    const outsidePending = path.join(outside, 'kilo-pending-restack.json');
    await writeFile(outsidePending, `${JSON.stringify(pendingRecord())}\n`, 'utf8');
    await rm(path.join(directory, '.git'), { recursive: true, force: true });
    await symlink(outside, path.join(directory, '.git'));
    const pendingPath = path.join(directory, '.git', 'kilo-pending-restack.json');
    const executor = createWorktreeGitExecutor({
      directory,
    });

    const error = await executor
      .clearPendingRestack(pendingPath)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorktreeGitError);
    expect(existsSync(outsidePending)).toBe(true);
  });
});
