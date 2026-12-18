import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecResult, ProcessOptions } from '../utils.js';

type Git = (args: string[], options: ProcessOptions) => Promise<ExecResult>;

const SEED_REF_PREFIX = 'refs/kilo/have/';
const SEED_MAX_TIPS = 512;
const LOCAL_OBJECT_ID = /^[0-9a-f]{40}$/;

type LocalSeed = {
  objects: string;
  commits: string[];
};

function validateObjectsPath(objects: string, workspace: string): boolean {
  try {
    if (!path.isAbsolute(objects) || fs.realpathSync(objects) !== objects) return false;
    if (!objects.startsWith(`${workspace}${path.sep}`)) return false;
    if (!fs.lstatSync(objects).isDirectory()) return false;
    const info = path.join(objects, 'info');
    const pack = path.join(objects, 'pack');
    for (const directory of [info, pack]) {
      if (fs.realpathSync(directory) !== directory) return false;
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory()) return false;
    }
    for (const name of ['alternates', 'http-alternates']) {
      try {
        fs.lstatSync(path.join(info, name));
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }
    const entries = fs.readdirSync(pack);
    if (entries.some(entry => entry.endsWith('.promisor'))) return false;
    return true;
  } catch {
    return false;
  }
}

async function readLocalSeed(input: IsolatedWorkspaceGit): Promise<LocalSeed | null> {
  const local = async (args: string[]): Promise<string | null> => {
    const result = await input.runLocal(args, input.options);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  };
  try {
    if (input.options.cwd === undefined) return null;
    const workspace = fs.realpathSync(input.options.cwd);
    const layout = await local([
      'rev-parse',
      '--is-shallow-repository',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ]);
    const [shallow, objects, ...extra] = layout?.split('\n') ?? [];
    if (shallow !== 'false' || !objects || extra.length > 0) return null;
    if (!validateObjectsPath(objects, workspace)) return null;
    const refs = await local([
      'for-each-ref',
      '--sort=-creatordate',
      `--count=${SEED_MAX_TIPS}`,
      '--format=%(objecttype) %(objectname) %(*objecttype) %(*objectname)',
    ]);
    if (refs === null) return null;
    const commits: string[] = [];
    const seen = new Set<string>();
    for (const line of refs.split('\n')) {
      const [type, name, peeledType, peeled] = line.trim().split(/\s+/);
      const commit = type === 'commit' ? name : peeledType === 'commit' ? peeled : undefined;
      if (commit === undefined || !LOCAL_OBJECT_ID.test(commit) || seen.has(commit)) continue;
      seen.add(commit);
      commits.push(commit);
    }
    return commits.length === 0 ? null : { objects, commits };
  } catch {
    return null;
  }
}

function createBareRepository(bare: string): void {
  fs.mkdirSync(path.join(bare, 'objects', 'info'), { recursive: true });
  fs.mkdirSync(path.join(bare, 'objects', 'pack'), { recursive: true });
  fs.mkdirSync(path.join(bare, 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(bare, 'refs', 'tags'), { recursive: true });
  fs.writeFileSync(path.join(bare, 'HEAD'), 'ref: refs/heads/master\n');
  fs.writeFileSync(
    path.join(bare, 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n'
  );
}

function seedBareRepository(bare: string, seed: LocalSeed): void {
  fs.writeFileSync(path.join(bare, 'objects', 'info', 'alternates'), `${seed.objects}\n`);
  const lines = ['# pack-refs with: peeled fully-peeled sorted '];
  const width = String(SEED_MAX_TIPS).length;
  for (const [index, commit] of seed.commits.entries()) {
    lines.push(`${commit} ${SEED_REF_PREFIX}${String(index + 1).padStart(width, '0')}`);
  }
  fs.writeFileSync(path.join(bare, 'packed-refs'), `${lines.join('\n')}\n`);
}

function grantWorkloadReadAccess(scratch: string, bare: string, gid: number): void {
  const visit = (directory: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        fs.unlinkSync(child);
        continue;
      }
      if (entry.isDirectory()) {
        visit(child);
        fs.chownSync(child, -1, gid);
        fs.chmodSync(child, 0o750);
      } else if (entry.isFile()) {
        fs.chownSync(child, -1, gid);
        fs.chmodSync(child, 0o640);
      }
    }
  };
  visit(bare);
  fs.chownSync(bare, -1, gid);
  fs.chmodSync(bare, 0o750);
  fs.chownSync(scratch, -1, gid);
  fs.chmodSync(scratch, 0o750);
}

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
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-git-fetch-'));
  const bare = path.join(scratch, 'repository');
  const remoteOptions = {
    ...input.options,
    cwd: scratch,
    env: { ...input.remoteEnv, GIT_CEILING_DIRECTORIES: path.dirname(scratch) },
  };
  const branches = ref === undefined;
  const branch = ref === undefined || ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
  const fetchRef = branches ? '+refs/heads/*:refs/heads/*' : `${branch}:refs/kilo/fetched`;
  try {
    const seed = await readLocalSeed(input);
    createBareRepository(bare);
    if (seed !== null) seedBareRepository(bare, seed);
    const fetched = await input.runRemote(
      [
        ...input.remoteConfig,
        'fetch',
        '--no-write-fetch-head',
        ...(branches ? [] : ['--no-tags']),
        '--',
        input.remoteUrl,
        fetchRef,
      ],
      { ...remoteOptions, cwd: bare }
    );
    if (fetched.exitCode !== 0) return fetched;
    grantWorkloadReadAccess(scratch, bare, input.workloadGid);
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
        '--upload-pack',
        "git -c safe.directory='*' -c uploadpack.hideRefs=refs/kilo/have/ upload-pack",
        '--',
        bare,
        localRef,
      ],
      input.options
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Discovers the default branch without loading the checkout's remote config. */
export async function setIsolatedWorkspaceHead(input: IsolatedWorkspaceGit): Promise<ExecResult> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-git-head-'));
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
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
