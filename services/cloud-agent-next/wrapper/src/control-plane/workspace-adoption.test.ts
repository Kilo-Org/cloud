import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  refreshAdoptedRepository,
  stripGitCredentials,
  truncateWrapperLog,
} from './workspace-adoption.js';
import type { WorkspaceGit } from './workspace-adoption.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

let root: string;
let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, env: GIT_ENV, encoding: 'utf8' }).trim();
}

const run: WorkspaceGit = async args => {
  try {
    const stdout = execFileSync('git', args, { cwd: repo, env: GIT_ENV, encoding: 'utf8' });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (error) {
    const failed = error as { status?: number; stderr?: Buffer };
    return { stdout: '', stderr: String(failed.stderr ?? ''), exitCode: failed.status ?? 1 };
  }
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'adoption-'));
  repo = path.join(root, 'app');
  await fs.mkdir(repo);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://x-access-token:SECRETTOKEN@github.com/acme/repo.git');
  git('commit', '-q', '--allow-empty', '-m', 'first');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function rejection(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  return undefined;
}

async function filesContaining(directory: string, needle: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await filesContaining(entryPath, needle)));
    else if ((await fs.readFile(entryPath)).includes(needle)) found.push(entryPath);
  }
  return found;
}

const MISSING_REF_PHRASINGS = [
  'fatal: could not find remote ref refs/heads/missing',
  'fatal: cannot find remote ref refs/heads/missing',
  "fatal: can't find remote ref refs/heads/missing",
  'fatal: can’t find remote ref refs/heads/missing',
  'fatal: unable to find remote ref refs/heads/missing',
  'fatal: no such remote ref refs/heads/missing',
  'fatal: remote ref refs/heads/missing not found',
  'fatal: remote ref refs/heads/missing does not exist',
];

function withOutput(output: string, stream: 'stderr' | 'stdout') {
  return {
    stdout: stream === 'stdout' ? `${output}\n` : '',
    stderr: stream === 'stderr' ? `${output}\n` : '',
    exitCode: 128,
  };
}

describe('refreshAdoptedRepository targeted fetches', () => {
  const ok = { stdout: '', stderr: '', exitCode: 0 };
  const resolvedHead = (branch = 'main') => ({
    stdout: `refs/remotes/origin/${branch}\n`,
    stderr: '',
    exitCode: 0,
  });

  it('resolves origin HEAD and fetches only the default branch', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      git: async args => {
        calls.push(args);
        if (args[0] === 'symbolic-ref') return resolvedHead();
        return ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/HEAD');
    expect(calls).toEqual([
      ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      ['fetch', '--no-tags', 'origin', 'refs/heads/main'],
    ]);
  });

  it('falls back to a full fetch when set-head cannot resolve a renamed default branch', async () => {
    const calls: string[][] = [];
    let setHeads = 0;
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      git: async args => {
        calls.push(args);
        if (args[0] === 'remote' && args[1] === 'set-head') {
          setHeads += 1;
          if (setHeads === 1) {
            return {
              stdout: '',
              stderr: 'error: Not a valid ref: refs/remotes/origin/trunk\n',
              exitCode: 1,
            };
          }
        }
        return ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/HEAD');
    expect(calls).toEqual([
      ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['fetch', '--prune', 'origin'],
      ['remote', 'set-head', 'origin', '--auto'],
    ]);
  });

  it('falls back to a full fetch only when origin HEAD does not resolve a branch', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      git: async args => {
        calls.push(args);
        if (args[0] === 'symbolic-ref') return { stdout: '', stderr: '', exitCode: 1 };
        return ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/HEAD');
    expect(calls).toEqual([
      ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      ['fetch', '--prune', 'origin'],
      ['remote', 'set-head', 'origin', '--auto'],
    ]);
  });

  it('fetches an explicit branch without resolving the default branch', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      branch: 'feature/x',
      git: async args => {
        calls.push(args);
        return ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/feature/x');
    expect(calls).toEqual([
      ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
      ['fetch', '--no-tags', 'origin', 'refs/heads/feature/x'],
    ]);
  });

  it('throws git_branch_missing when an explicit branch has no remote ref', async () => {
    const calls: string[][] = [];
    const failure = await rejection(
      refreshAdoptedRepository({
        remoteUrl: 'https://github.com/acme/repo.git',
        route: 'managed',
        redact: text => text,
        branch: 'missing',
        git: async args => {
          calls.push(args);
          return args[0] === 'fetch'
            ? {
                stdout: '',
                stderr: "fatal: couldn't find remote ref refs/heads/missing\n",
                exitCode: 128,
              }
            : ok;
        },
      })
    );

    expect(failure).toMatchObject({ subtype: 'git_branch_missing', retryable: false });
    expect(calls.some(args => args[0] === 'remote' && args[1] === 'set-head')).toBe(false);
    expect(calls.filter(args => args[0] === 'fetch')).toEqual([
      ['fetch', '--no-tags', 'origin', 'refs/heads/missing'],
    ]);
  });

  it('skips fetching a synthetic review ref that checkout fetches itself', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      branch: 'refs/pull/12/head',
      git: async args => {
        calls.push(args);
        return ok;
      },
    });

    expect(start).toBeUndefined();
    expect(calls).toEqual([['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git']]);
  });

  it('skips fetching an observed branch that exists locally', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      branch: 'feature/ahead',
      branchMode: 'observed',
      git: async args => {
        calls.push(args);
        return ok;
      },
    });

    expect(start).toBe('refs/heads/feature/ahead');
    expect(calls.some(args => args[0] === 'fetch')).toBe(false);
    expect(calls.some(args => args[0] === 'remote' && args[1] === 'set-head')).toBe(false);
  });

  it('returns origin HEAD for stacked adoption without resolving the default branch', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      branchMode: 'working',
      baseBranch: 'main',
      git: async args => {
        calls.push(args);
        return ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/HEAD');
    expect(calls).toEqual([['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git']]);
  });

  it('removes a stale tracking ref and returns origin HEAD for a stacked missing branch', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      branch: 'session/unpushed',
      branchMode: 'working',
      baseBranch: 'main',
      git: async args => {
        calls.push(args);
        return args[0] === 'fetch'
          ? {
              stdout: '',
              stderr: "fatal: couldn't find remote ref session/unpushed\n",
              exitCode: 128,
            }
          : ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/HEAD');
    expect(calls).toEqual([
      ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
      ['fetch', '--no-tags', 'origin', 'refs/heads/session/unpushed'],
      ['update-ref', '-d', 'refs/remotes/origin/session/unpushed'],
    ]);
  });

  it('falls back to the targeted default branch for a missing working branch', async () => {
    const calls: string[][] = [];
    const start = await refreshAdoptedRepository({
      remoteUrl: 'https://github.com/acme/repo.git',
      route: 'managed',
      redact: text => text,
      branch: 'session/unpushed',
      branchMode: 'working',
      git: async args => {
        calls.push(args);
        if (args[0] === 'fetch' && args[3] === 'refs/heads/session/unpushed') {
          return {
            stdout: '',
            stderr: "fatal: couldn't find remote ref session/unpushed\n",
            exitCode: 128,
          };
        }
        if (args[0] === 'symbolic-ref') return resolvedHead();
        return ok;
      },
    });

    expect(start).toBe('refs/remotes/origin/HEAD');
    expect(calls).toEqual([
      ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
      ['fetch', '--no-tags', 'origin', 'refs/heads/session/unpushed'],
      ['update-ref', '-d', 'refs/remotes/origin/session/unpushed'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      ['fetch', '--no-tags', 'origin', 'refs/heads/main'],
    ]);
  });

  it('classifies a non-missing targeted fetch failure as a clone failure', async () => {
    const failure = await rejection(
      refreshAdoptedRepository({
        remoteUrl: 'https://github.com/acme/repo.git',
        route: 'managed',
        redact: text => text,
        branch: 'feature/x',
        git: async args =>
          args[0] === 'fetch'
            ? { stdout: '', stderr: '', exitCode: 124, terminationReason: 'timeout' }
            : ok,
      })
    );

    expect(failure).toMatchObject({
      subtype: 'git_clone_timeout',
      message: 'Repository clone timed out (git fetch)',
      gitFailure: 'matcher=timeout http=none operation=clone route=managed termination=timeout',
    });
  });

  it.each(MISSING_REF_PHRASINGS)(
    'throws git_branch_missing for an explicit branch on any missing-ref phrasing: %s',
    async output => {
      for (const stream of ['stderr', 'stdout'] as const) {
        const calls: string[][] = [];
        const failure = await rejection(
          refreshAdoptedRepository({
            remoteUrl: 'https://github.com/acme/repo.git',
            route: 'managed',
            redact: text => text,
            branch: 'missing',
            git: async args => {
              calls.push(args);
              return args[0] === 'fetch' ? withOutput(output, stream) : ok;
            },
          })
        );

        expect(failure).toMatchObject({ subtype: 'git_branch_missing', retryable: false });
        expect(calls.some(args => args[0] === 'remote' && args[1] === 'set-head')).toBe(false);
        expect(calls.filter(args => args[0] === 'fetch')).toEqual([
          ['fetch', '--no-tags', 'origin', 'refs/heads/missing'],
        ]);
      }
    }
  );

  it('removes the stale tracking ref and falls back for any missing-ref phrasing on stderr or stdout', async () => {
    for (const output of MISSING_REF_PHRASINGS) {
      for (const stream of ['stderr', 'stdout'] as const) {
        const calls: string[][] = [];
        const start = await refreshAdoptedRepository({
          remoteUrl: 'https://github.com/acme/repo.git',
          route: 'managed',
          redact: text => text,
          branch: 'session/unpushed',
          branchMode: 'working',
          git: async args => {
            calls.push(args);
            if (args[0] === 'fetch' && args[3] === 'refs/heads/session/unpushed') {
              return withOutput(output, stream);
            }
            if (args[0] === 'symbolic-ref') return resolvedHead();
            return ok;
          },
        });

        expect(start).toBe('refs/remotes/origin/HEAD');
        expect(calls).toEqual([
          ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
          ['fetch', '--no-tags', 'origin', 'refs/heads/session/unpushed'],
          ['update-ref', '-d', 'refs/remotes/origin/session/unpushed'],
          ['remote', 'set-head', 'origin', '--auto'],
          ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
          ['fetch', '--no-tags', 'origin', 'refs/heads/main'],
        ]);
      }
    }
  });

  it('cleans up and returns origin HEAD for stacked working branches missing with any phrasing', async () => {
    for (const output of MISSING_REF_PHRASINGS) {
      for (const stream of ['stderr', 'stdout'] as const) {
        const calls: string[][] = [];
        const start = await refreshAdoptedRepository({
          remoteUrl: 'https://github.com/acme/repo.git',
          route: 'managed',
          redact: text => text,
          branch: 'session/unpushed',
          branchMode: 'working',
          baseBranch: 'main',
          git: async args => {
            calls.push(args);
            return args[0] === 'fetch' ? withOutput(output, stream) : ok;
          },
        });

        expect(start).toBe('refs/remotes/origin/HEAD');
        expect(calls).toEqual([
          ['remote', 'set-url', 'origin', 'https://github.com/acme/repo.git'],
          ['fetch', '--no-tags', 'origin', 'refs/heads/session/unpushed'],
          ['update-ref', '-d', 'refs/remotes/origin/session/unpushed'],
        ]);
      }
    }
  });

  it('falls back in observed mode when the local branch is absent and the remote ref is missing', async () => {
    for (const output of MISSING_REF_PHRASINGS) {
      for (const stream of ['stderr', 'stdout'] as const) {
        const calls: string[][] = [];
        const start = await refreshAdoptedRepository({
          remoteUrl: 'https://github.com/acme/repo.git',
          route: 'managed',
          redact: text => text,
          branch: 'session/unpushed',
          branchMode: 'observed',
          git: async args => {
            calls.push(args);
            if (args[0] === 'show-ref') return { stdout: '', stderr: '', exitCode: 1 };
            if (args[0] === 'fetch' && args[3] === 'refs/heads/session/unpushed') {
              return withOutput(output, stream);
            }
            if (args[0] === 'symbolic-ref') return resolvedHead();
            return ok;
          },
        });

        expect(start).toBe('refs/remotes/origin/HEAD');
        expect(calls).toContainEqual(['update-ref', '-d', 'refs/remotes/origin/session/unpushed']);
      }
    }
  });

  it.each([
    [
      'authentication',
      "fatal: Authentication failed for 'https://github.com/acme/repo.git/'",
      'git_authentication_failed',
      'matcher=git_authentication_failed http=none operation=clone route=managed termination=nonzero_exit',
    ],
    [
      'transport',
      'error: RPC failed; curl 56 Recv failure: Connection was reset',
      'workspace_setup_unknown',
      'matcher=unmatched http=none operation=clone route=managed termination=nonzero_exit errorClass=transport',
    ],
    [
      'unrecognized',
      'fatal: some brand new git failure nobody classified',
      'workspace_setup_unknown',
      'matcher=unmatched http=none operation=clone route=managed termination=nonzero_exit errorClass=other',
    ],
  ])(
    'keeps classifying %s fetch failures as clone failures instead of missing refs',
    async (_label, output, subtype, gitFailure) => {
      for (const branchMode of [undefined, 'working'] as const) {
        const calls: string[][] = [];
        const failure = await rejection(
          refreshAdoptedRepository({
            remoteUrl: 'https://github.com/acme/repo.git',
            route: 'managed',
            redact: text => text,
            branch: 'feature/x',
            branchMode,
            git: async args => {
              calls.push(args);
              return args[0] === 'fetch' ? { stdout: '', stderr: output, exitCode: 128 } : ok;
            },
          })
        );

        expect(failure).toMatchObject({ subtype, gitFailure });
        expect(failure?.message.endsWith(' (git fetch)')).toBe(true);
        expect(calls.some(args => args[0] === 'update-ref')).toBe(false);
      }
    }
  );
});

describe('refreshAdoptedRepository failures', () => {
  for (const command of ['remote set-url', 'remote set-head', 'symbolic-ref', 'fetch']) {
    it(`classifies ${command} timeouts as repository preparation failures`, async () => {
      const failure = await rejection(
        refreshAdoptedRepository({
          remoteUrl: 'https://github.com/acme/repo.git',
          route: 'managed',
          redact: text => text,
          git: async args => {
            const operation = args[0] === 'remote' ? `remote ${args[1]}` : args[0];
            if (operation === command) {
              return { stdout: '', stderr: '', exitCode: 124, terminationReason: 'timeout' };
            }
            if (args[0] === 'symbolic-ref') {
              return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
          },
        })
      );

      expect(failure).toMatchObject({
        subtype: 'git_clone_timeout',
        message: `Repository clone timed out (git ${command})`,
        gitFailure: 'matcher=timeout http=none operation=clone route=managed termination=timeout',
      });
    });
  }
});

describe('stripGitCredentials', () => {
  it('leaves no credential in the remote, the reflogs or FETCH_HEAD', async () => {
    await fs.writeFile(
      path.join(repo, '.git', 'FETCH_HEAD'),
      'abc\t\tbranch main of https://x-access-token:SECRETTOKEN@github.com/acme/repo\n'
    );
    await fs.appendFile(
      path.join(repo, '.git', 'logs', 'HEAD'),
      '0000 1111 Test <t@e.c> 1 +0000\tclone: from https://x-access-token:SECRETTOKEN@github.com/acme/repo.git\n'
    );

    const bare = await stripGitCredentials({
      git: run,
      directory: repo,
      bareUrl: 'https://github.com/acme/repo.git',
    });

    expect(bare).toBe(true);
    expect(git('remote', 'get-url', 'origin')).toBe('https://github.com/acme/repo.git');
    expect(await filesContaining(path.join(repo, '.git'), 'SECRETTOKEN')).toEqual([]);
  });

  it('reports false, and does not touch the reflogs, when origin cannot be made bare', async () => {
    const failing: WorkspaceGit = async args =>
      args[0] === 'remote' ? { stdout: '', stderr: 'no', exitCode: 1 } : run(args);

    expect(
      await stripGitCredentials({
        git: failing,
        directory: repo,
        bareUrl: 'https://github.com/a/b.git',
      })
    ).toBe(false);
    expect(git('reflog').length).toBeGreaterThan(0);
  });

  it('reports false when FETCH_HEAD cannot be removed', async () => {
    const fetchHead = path.join(repo, '.git', 'FETCH_HEAD');
    await fs.mkdir(fetchHead);
    await fs.writeFile(path.join(fetchHead, 'keep'), 'x');

    expect(
      await stripGitCredentials({
        git: run,
        directory: repo,
        bareUrl: 'https://github.com/acme/repo.git',
      })
    ).toBe(false);
  });
});

describe('truncateWrapperLog', () => {
  it('empties the log in place so later appends continue in the same file', async () => {
    const log = path.join(root, 'wrapper.log');
    await fs.writeFile(log, 'old line\nolder line\n');

    await truncateWrapperLog(log);
    await fs.appendFile(log, 'new line\n');

    expect(await fs.readFile(log, 'utf8')).toBe('new line\n');
  });

  it('ignores a missing path or a missing file', async () => {
    expect(await rejection(truncateWrapperLog(undefined))).toBeUndefined();
    expect(await rejection(truncateWrapperLog(path.join(root, 'absent.log')))).toBeUndefined();
  });

  it('rejects when the log cannot be truncated', async () => {
    const directoryAtLogPath = path.join(root, 'not-a-log');
    await fs.mkdir(directoryAtLogPath);

    const error = await rejection(truncateWrapperLog(directoryAtLogPath));

    expect((error as NodeJS.ErrnoException).code).toBe('EISDIR');
  });
});
