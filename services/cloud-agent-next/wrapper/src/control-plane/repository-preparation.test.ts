import { describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ControlPlaneSetupEvent } from '../../../src/shared/control-plane-protocol.js';
import { git, type ExecResult } from '../utils.js';
import { createRepositoryPreparation } from './repository-preparation.js';

function result(exitCode: number): ExecResult {
  return { stdout: '', stderr: '', exitCode };
}

function preparation(headCommitTimeoutSubtype?: 'commit_read_timeout') {
  return createRepositoryPreparation({
    runGit: async () => ({ ...result(124), terminationReason: 'timeout' }),
    runSetup: async () => result(0),
    sleep: async () => undefined,
    mkdir: async () => undefined,
    hasGit: async () => true,
    log: () => undefined,
    ...(headCommitTimeoutSubtype === undefined ? {} : { headCommitTimeoutSubtype }),
  });
}

describe('createRepositoryPreparation remote retry diagnostics', () => {
  it('logs the real subcommand of a retried remote command, not fetch', async () => {
    const logs: string[] = [];
    let calls = 0;
    const repository = createRepositoryPreparation({
      runGit: async () =>
        ++calls === 1
          ? {
              stdout: '',
              stderr:
                "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 503",
              exitCode: 128,
            }
          : result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: message => logs.push(message),
    });

    const completed = await repository.runNetworkGit(
      [
        '-c',
        'http.https://github.com/.proactiveAuth=basic',
        '-c',
        'http.https://github.com/.followRedirects=false',
        'ls-remote',
        '--symref',
        '--',
        'https://github.com/o/r.git',
        'HEAD',
      ],
      { cwd: '/workspace/repo' },
      text => text,
      new AbortController().signal
    );

    expect(completed.exitCode).toBe(0);
    expect(logs).toEqual([
      'control-plane remote git retry operation=ls-remote attempt=2 of=3 subtype=git_remote_server_error',
    ]);
  });
});

describe('createRepositoryPreparation headCommit timeout subtype', () => {
  it('keeps the legacy subtype when the caller selects none', async () => {
    // The environment builder omits the option, so it must keep the legacy value.
    const error = await preparation()
      .headCommit('/workspace/repo', {}, new AbortController().signal)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'workspace_setup_unknown',
      message: 'Reading the repository commit timed out',
      retryable: true,
    });
  });

  it('reports the selected subtype and keeps the timeout and retry semantics', async () => {
    const calls: Array<{ timeoutMs?: number } | undefined> = [];
    const repository = createRepositoryPreparation({
      runGit: async (_args, options) => {
        calls.push(options);
        return { ...result(124), terminationReason: 'timeout' };
      },
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      headCommitTimeoutSubtype: 'commit_read_timeout',
    });

    const error = await repository
      .headCommit('/workspace/repo', {}, new AbortController().signal)
      .catch((caught: unknown) => caught);

    expect(calls).toEqual([expect.objectContaining({ timeoutMs: 30_000 })]);
    expect(error).toMatchObject({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'commit_read_timeout',
      message: 'Reading the repository commit timed out',
      retryable: true,
    });
  });

  it('returns the trimmed commit when the read succeeds', async () => {
    const repository = createRepositoryPreparation({
      runGit: async () => ({ stdout: 'abc123\n', stderr: '', exitCode: 0 }),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      headCommitTimeoutSubtype: 'commit_read_timeout',
    });

    const commit = await repository.headCommit('/workspace/repo', {}, new AbortController().signal);
    expect(commit).toBe('abc123');
  });
});

describe('createRepositoryPreparation setup command output logging', () => {
  it('logs output once per command while streaming every output event', async () => {
    const logs: string[] = [];
    const events: ControlPlaneSetupEvent[] = [];
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: message => logs.push(message),
    });

    await repository.runSetupCommands(
      {
        commands: ['first', 'second'],
        kind: 'build',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
        logContext: 'environmentId=env buildId=build',
      },
      async (_command, _directory, _env, onOutput) => {
        onOutput?.('stdout', 'one\ntwo\n');
        onOutput?.('stderr', 'three\n');
        onOutput?.('stdout', `${'x'.repeat(5000)}\n`);
        return result(0);
      }
    );

    expect(logs.filter(line => line.includes('produced output'))).toEqual([
      'control-plane build command 1 produced output',
      'control-plane build command 2 produced output',
    ]);
    const outputEvents = events.filter(event => event.type === 'session.setup.output');
    expect(outputEvents.map(event => event.properties.command)).toEqual([
      1, 1, 1, 1, 1, 2, 2, 2, 2, 2,
    ]);
  });
});

describe('createRepositoryPreparation real-git single-branch refspec restoration', () => {
  it('skips unrelated branches and tags during clone while restoring full fetch and tag behavior afterwards', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-prep-single-branch-'));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_TERMINAL_PROMPT: '0',
    };
    const run = async (cwd: string, args: string[]) => {
      const res = await git(args, { cwd, env, inheritEnv: false });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res.stdout.trim();
    };
    try {
      const bare = path.join(tmp, 'remote.git');
      const seed = path.join(tmp, 'seed');
      const target = path.join(tmp, 'target');
      await fs.mkdir(bare, { recursive: true });
      await fs.mkdir(seed, { recursive: true });
      await run(bare, ['init', '--bare', '--initial-branch=main']);
      await run(bare, ['config', 'uploadpack.allowFilter', 'true']);
      await run(seed, ['init', '--initial-branch=main']);
      await fs.writeFile(path.join(seed, 'README.md'), 'main-1\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'commit 1']);
      await fs.writeFile(path.join(seed, 'README.md'), 'main-2\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'commit 2']);
      await fs.writeFile(path.join(seed, 'README.md'), 'main-3\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'commit 3']);
      await run(seed, ['tag', 'v1.0.0']);
      await run(seed, ['remote', 'add', 'origin', pathToFileURL(bare).href]);
      await run(seed, ['push', 'origin', 'main', 'v1.0.0']);
      await run(seed, ['checkout', '-b', 'kwf/unrelated']);
      await fs.writeFile(path.join(seed, 'other.txt'), 'other\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'other branch']);
      await run(seed, ['push', 'origin', 'kwf/unrelated']);

      const repository = createRepositoryPreparation({
        runGit: (args, options) => git(args, options),
        runSetup: async () => result(0),
        sleep: async () => undefined,
        mkdir: async dir => {
          await fs.mkdir(dir, { recursive: true });
        },
        hasGit: async dir => {
          try {
            await fs.stat(path.join(dir, '.git'));
            return true;
          } catch {
            return false;
          }
        },
        log: () => undefined,
      });

      const cloned = await repository.cloneRepository({
        git: { url: pathToFileURL(bare).href, platform: 'github' },
        sessionId: 'ses_real_git_test',
        createdOnPlatform: 'webhook',
        branch: 'session/resumed',
        branchMode: 'working',
        directory: target,
        cloneCwd: tmp,
        env,
        redact: text => text,
        signal: new AbortController().signal,
        onProgress: () => undefined,
      });

      expect(cloned.singleBranch).toBe(true);
      // Two-step bitmap clone + blobless unshallow yields full commit history with promisor set.
      expect(await run(target, ['rev-parse', '--is-shallow-repository'])).toBe('false');
      expect(await run(target, ['rev-list', '--count', 'HEAD'])).toBe('3');
      expect(await run(target, ['config', '--get', 'remote.origin.promisor'])).toBe('true');
      // Unrelated branch and tag were NOT downloaded during clone or single-branch unshallow.
      expect(
        (
          await git(['show-ref', '--verify', '--quiet', 'refs/remotes/origin/kwf/unrelated'], {
            cwd: target,
            env,
            inheritEnv: false,
          })
        ).exitCode
      ).toBe(1);
      expect(await run(target, ['tag'])).toBe('');

      // Restored refspec & tagOpt allow subsequent fetches to populate tracking refs and tags.
      expect(await run(target, ['config', '--get', 'remote.origin.fetch'])).toBe(
        '+refs/heads/*:refs/remotes/origin/*'
      );
      await run(target, ['fetch', '--no-tags', 'origin', 'kwf/unrelated']);
      expect(
        (
          await git(['show-ref', '--verify', '--quiet', 'refs/remotes/origin/kwf/unrelated'], {
            cwd: target,
            env,
            inheritEnv: false,
          })
        ).exitCode
      ).toBe(0);
      await run(target, ['fetch', 'origin', '--tags']);
      expect(await run(target, ['tag'])).toBe('v1.0.0');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
