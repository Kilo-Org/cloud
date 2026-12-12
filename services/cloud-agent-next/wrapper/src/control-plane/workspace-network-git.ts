import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExecResult, ProcessOptions } from '../utils.js';

type Git = (args: string[], options: ProcessOptions) => Promise<ExecResult>;

type IsolatedWorkspaceGit = {
  remoteUrl: string;
  remoteConfig: string[];
  remoteEnv: Record<string, string>;
  options: ProcessOptions;
  workloadGid: number;
  runRemote: Git;
  runLocal: Git;
};

/**
 * Fetches into a fresh wrapper-owned repository and imports its refs as the
 * workload. The wrapper never opens Git configuration from the checkout and
 * the workload only gets read access to the fetched objects and refs.
 */
export async function fetchIsolatedWorkspace(
  input: IsolatedWorkspaceGit,
  ref: string | undefined
): Promise<ExecResult> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-git-fetch-'));
  const bare = path.join(scratch, 'repository');
  const bundle = path.join(scratch, 'transfer.bundle');
  const remoteOptions = {
    ...input.options,
    cwd: scratch,
    env: { ...input.remoteEnv, GIT_CEILING_DIRECTORIES: path.dirname(scratch) },
  };
  const branches = ref === undefined;
  const branch = ref === undefined || ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
  const fetchRef = branches ? '+refs/heads/*:refs/heads/*' : `${branch}:refs/kilo/fetched`;
  try {
    const initialized = await input.runRemote(
      ['init', '--bare', '--template=', bare],
      remoteOptions
    );
    if (initialized.exitCode !== 0) return initialized;
    const fetched = await input.runRemote(
      [
        ...input.remoteConfig,
        'fetch',
        ...(branches ? [] : ['--no-tags']),
        '--',
        input.remoteUrl,
        fetchRef,
      ],
      { ...remoteOptions, cwd: bare }
    );
    if (fetched.exitCode !== 0) return fetched;
    const packed = await input.runRemote(
      [
        'bundle',
        'create',
        bundle,
        ...(branches ? ['--branches', '--tags'] : ['refs/kilo/fetched']),
      ],
      { ...remoteOptions, cwd: bare }
    );
    if (packed.exitCode !== 0) return packed;
    await fs.chmod(bare, 0o700);
    await fs.chown(bundle, -1, input.workloadGid);
    await fs.chmod(bundle, 0o640);
    await fs.chown(scratch, -1, input.workloadGid);
    await fs.chmod(scratch, 0o750);
    const localRef = branches
      ? '+refs/heads/*:refs/remotes/origin/*'
      : branch?.startsWith('refs/heads/')
        ? `+refs/kilo/fetched:refs/remotes/origin/${branch.slice('refs/heads/'.length)}`
        : 'refs/kilo/fetched';
    return await input.runLocal(
      [
        '-c',
        'protocol.file.allow=always',
        'fetch',
        ...(branches ? ['--prune'] : ['--no-tags']),
        '--',
        bundle,
        localRef,
      ],
      input.options
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/** Discovers the default branch without loading the checkout's remote config. */
export async function setIsolatedWorkspaceHead(input: IsolatedWorkspaceGit): Promise<ExecResult> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-git-head-'));
  try {
    const result = await input.runRemote(
      [...input.remoteConfig, 'ls-remote', '--symref', '--', input.remoteUrl, 'HEAD'],
      {
        ...input.options,
        cwd: scratch,
        env: { ...input.remoteEnv, GIT_CEILING_DIRECTORIES: path.dirname(scratch) },
      }
    );
    if (result.exitCode !== 0) return result;
    const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(result.stdout)?.[1];
    if (!branch) return { ...result, exitCode: 1, stderr: 'Remote default branch is unavailable' };
    return await input.runLocal(['remote', 'set-head', '--', 'origin', branch], input.options);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
