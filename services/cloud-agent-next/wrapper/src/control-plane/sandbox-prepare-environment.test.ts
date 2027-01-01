import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExecResult, ProcessOptions } from '../utils.js';
import { createRepositoryPreparation, withGitLfsDisabledEnv } from './repository-preparation.js';
import { sandboxPreparationEnvironments } from './sandbox-prepare-environment.js';

const PATH = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';

const GIT_ENV = {
  PATH,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const LFS_POINTER = [
  'version https://git-lfs.github.com/spec/v1',
  'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393',
  'size 12345',
  '',
].join('\n');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function cloneEnvForTest() {
  return sandboxPreparationEnvironments(
    { directory: '/workspace/repo', env: {} },
    { PATH },
    '/private-home',
    '/workload-home'
  ).cloneEnv;
}

function runGitWithOptions(args: string[], options?: ProcessOptions): Promise<ExecResult> {
  const completed = spawnSync('git', args, {
    cwd: options?.cwd,
    env: (options?.env ?? process.env) as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
  return Promise.resolve({
    stdout: completed.stdout ?? '',
    stderr: completed.stderr ?? '',
    exitCode: completed.status ?? 1,
  });
}

let root: string;
let marker: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-prepare-env-'));
  marker = path.join(root, 'filter-ran');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writePoisonedRepoConfig(): Promise<string> {
  const script = path.join(root, 'lfs-filter.sh');
  await fs.writeFile(script, `#!/bin/sh\nprintf ran > '${marker}'\nexit 1\n`, { mode: 0o755 });
  const config = path.join(root, 'system.gitconfig');
  await fs.writeFile(
    config,
    `[filter "lfs"]\n\tsmudge = '${script}'\n\tclean = '${script}'\n\trequired = true\n`
  );
  return config;
}

async function createUntrustedOrigin(): Promise<string> {
  const origin = path.join(root, 'origin.git');
  const author = path.join(root, 'author');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: GIT_ENV });
  execFileSync('git', ['clone', '-q', origin, author], { env: GIT_ENV });
  git(author, 'checkout', '-q', '-b', 'main');
  await fs.writeFile(path.join(author, '.gitattributes'), '*.bin filter=lfs\n');
  await fs.writeFile(
    path.join(author, '.lfsconfig'),
    '[lfs]\n\turl = https://example.test/lfs-should-not-contact\n'
  );
  await fs.writeFile(path.join(author, 'asset.bin'), LFS_POINTER);
  git(author, 'add', '.gitattributes', '.lfsconfig', 'asset.bin');
  git(author, 'commit', '-q', '-m', 'add lfs tracked pointer');
  git(author, 'push', '-q', 'origin', 'main');
  return origin;
}

describe('sandboxPreparationEnvironments cloneEnv', () => {
  it('disables system git config and LFS filters while keeping credential slots', () => {
    const { cloneEnv, setupEnv } = sandboxPreparationEnvironments(
      { directory: '/workspace/repo', env: {} },
      { PATH },
      '/private-home',
      '/workload-home'
    );

    expect(cloneEnv).toMatchObject({
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_LFS_SKIP_SMUDGE: '1',
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_KEY_2: 'filter.lfs.smudge',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'filter.lfs.clean',
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'filter.lfs.process',
      GIT_CONFIG_VALUE_4: '',
      GIT_CONFIG_KEY_5: 'filter.lfs.required',
      GIT_CONFIG_VALUE_5: 'false',
    });
    expect(withGitLfsDisabledEnv(cloneEnv)).toEqual(cloneEnv);
    expect(typeof cloneEnv.GIT_CONFIG_VALUE_0).toBe('string');
    expect(cloneEnv.GIT_CONFIG_VALUE_0.length).toBeGreaterThan(0);
    expect(cloneEnv.GIT_CONFIG_VALUE_1).toBe('false');
    expect(setupEnv.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(setupEnv).not.toHaveProperty('GIT_LFS_SKIP_SMUDGE');
    expect(setupEnv).toMatchObject({
      PWD: '/workspace/repo',
      HOME: '/workload-home',
      XDG_DATA_HOME: '/workload-home/.local/share',
      XDG_CONFIG_HOME: '/workload-home/.config',
      XDG_CACHE_HOME: '/workload-home/.cache',
      XDG_STATE_HOME: '/workload-home/.local/state',
      XDG_RUNTIME_DIR: '/workload-home/.run',
      KILO_PLATFORM: 'cloud-agent',
    });
  });

  it('clones an untrusted LFS repository without running system or local filters', async () => {
    const systemConfig = await writePoisonedRepoConfig();
    const origin = await createUntrustedOrigin();
    const directory = path.join(root, 'clone');
    const repository = createRepositoryPreparation({
      runGit: runGitWithOptions,
      runSetup: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      sleep: async () => undefined,
      mkdir: dir => fs.mkdir(dir, { recursive: true }).then(() => undefined),
      hasGit: async () => false,
      log: () => undefined,
      allowFileProtocolForTest: true,
    });

    await repository.cloneRepository({
      sessionId: 'ses_regression',
      git: { url: pathToFileURL(origin).toString() },
      directory,
      env: { ...cloneEnvForTest(), GIT_CONFIG_SYSTEM: systemConfig },
      redact: text => text,
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });

    expect(await fs.readFile(path.join(directory, 'asset.bin'), 'utf8')).toBe(LFS_POINTER);
    expect(await fs.stat(marker).catch(() => undefined)).toBeUndefined();
  });

  it('checks out a repository with local LFS filters without executing them', async () => {
    const repo = path.join(root, 'local');
    await fs.mkdir(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: GIT_ENV });
    await fs.writeFile(path.join(repo, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(path.join(repo, 'asset.bin'), LFS_POINTER);
    git(repo, 'add', '.gitattributes', 'asset.bin');
    git(repo, 'commit', '-q', '-m', 'pointer');
    const systemConfig = await writePoisonedRepoConfig();
    const localConfig = await fs.readFile(path.join(repo, '.git', 'config'), 'utf8');
    const script = path.join(root, 'lfs-filter.sh');
    await fs.writeFile(
      path.join(repo, '.git', 'config'),
      `${localConfig}\n[filter "lfs"]\n\tsmudge = '${script}'\n\tclean = '${script}'\n\trequired = true\n`
    );
    await fs.rm(path.join(repo, 'asset.bin'));

    const checkedOut = spawnSync('git', ['checkout', '--', 'asset.bin'], {
      cwd: repo,
      env: {
        ...cloneEnvForTest(),
        GIT_CONFIG_SYSTEM: systemConfig,
      } as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });

    expect(checkedOut.status).toBe(0);
    expect(await fs.readFile(path.join(repo, 'asset.bin'), 'utf8')).toBe(LFS_POINTER);
    expect(await fs.stat(marker).catch(() => undefined)).toBeUndefined();
  });
});
