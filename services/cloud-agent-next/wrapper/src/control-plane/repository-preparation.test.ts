import { describe, expect, it } from 'bun:test';
import type { ExecResult } from '../utils.js';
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
