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

describe('refreshAdoptedRepository failures', () => {
  for (const command of ['remote set-url', 'fetch', 'remote set-head']) {
    it(`classifies ${command} timeouts as repository preparation failures`, async () => {
      const failure = await rejection(
        refreshAdoptedRepository({
          remoteUrl: 'https://github.com/acme/repo.git',
          route: 'managed',
          redact: text => text,
          git: async args => {
            const operation = args[0] === 'remote' ? `remote ${args[1]}` : args[0];
            return operation === command
              ? { stdout: '', stderr: '', exitCode: 124, terminationReason: 'timeout' }
              : { stdout: '', stderr: '', exitCode: 0 };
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
});
