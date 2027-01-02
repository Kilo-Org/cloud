import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { RUNTIME_DISTRIBUTION } from '../../../src/shared/runtime-distribution.js';
import { git, type ExecResult, type ProcessOptions, type ProcessSpawn } from '../utils.js';
import {
  chownTrustedEntryAt,
  closePinnedDescriptor,
  openTrustedChildDirectory,
  openTrustedFileAt,
  pinTrustedHome,
  pinWorkspaceDirectory,
} from './sandbox-files.js';

/** The unprivileged identity every workload process runs under. */
export type WorkloadIdentity = {
  uid: number;
  gid: number;
  user: string;
  /** Writable HOME for workload processes; never the wrapper's own home. */
  home: string;
};

const {
  user: DEFAULT_USER,
  home: DEFAULT_HOME,
  uid: DEFAULT_UID,
  gid: DEFAULT_GID,
} = RUNTIME_DISTRIBUTION.workload;

function parseId(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function run(command: string[]): boolean {
  try {
    const result = Bun.spawnSync({ cmd: command, stdout: 'ignore', stderr: 'ignore' });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

function lookupUser(user: string): { uid: number; gid: number } | null {
  try {
    const result = Bun.spawnSync({
      cmd: ['id', '-u', user],
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (result.exitCode !== 0) return null;
    const uid = Number(result.stdout.toString().trim());
    const group = Bun.spawnSync({
      cmd: ['id', '-g', user],
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (group.exitCode !== 0) return null;
    const gid = Number(group.stdout.toString().trim());
    return Number.isSafeInteger(uid) && Number.isSafeInteger(gid) ? { uid, gid } : null;
  } catch {
    return null;
  }
}

function createUser(): void {
  if (process.getuid?.() !== 0) return;
  run(['groupadd', '--gid', String(DEFAULT_GID), DEFAULT_USER]);
  if (
    run([
      'useradd',
      '-u',
      String(DEFAULT_UID),
      '-g',
      String(DEFAULT_GID),
      '-M',
      '-d',
      DEFAULT_HOME,
      '-s',
      '/usr/sbin/nologin',
      DEFAULT_USER,
    ])
  ) {
    return;
  }
  run([
    'adduser',
    '-D',
    '-u',
    String(DEFAULT_UID),
    '-H',
    '-h',
    DEFAULT_HOME,
    '-s',
    '/usr/sbin/nologin',
    DEFAULT_USER,
  ]);
}

/**
 * Resolves the identity workload commands run under.
 *
 * A sandbox image either ships `kilo-workload` or lets the wrapper create it as
 * root (the managed images do). An image that offers neither cannot isolate a
 * workload, so exec and spawn are refused rather than run as the wrapper.
 * `KILO_WORKLOAD_UID`/`KILO_WORKLOAD_GID` override the lookup and are the only
 * supported way to pin the identity in an image that already created it.
 */
export function resolveWorkloadIdentity(
  env: Record<string, string | undefined>
): WorkloadIdentity | null {
  const home = env.KILO_WORKLOAD_HOME || DEFAULT_HOME;
  const explicitUid = parseId(env.KILO_WORKLOAD_UID);
  const explicitGid = parseId(env.KILO_WORKLOAD_GID);
  if (explicitUid !== null) {
    const identity = {
      uid: explicitUid,
      gid: explicitGid ?? explicitUid,
      user: env.KILO_WORKLOAD_USER || DEFAULT_USER,
      home,
    };
    return separatesFromWrapper(identity) ? identity : null;
  }
  let found = lookupUser(env.KILO_WORKLOAD_USER || DEFAULT_USER);
  if (found === null) {
    createUser();
    found = lookupUser(env.KILO_WORKLOAD_USER || DEFAULT_USER);
  }
  if (found === null) return null;
  const identity = {
    uid: found.uid,
    gid: found.gid,
    user: env.KILO_WORKLOAD_USER || DEFAULT_USER,
    home,
  };
  return separatesFromWrapper(identity) ? identity : null;
}

/**
 * A workload identity that is root, or the wrapper's own identity, cannot be
 * separated from the wrapper's private state by file permissions.
 */
export function separatesFromWrapper(identity: { uid: number }): boolean {
  return identity.uid !== 0 && identity.uid !== process.getuid?.();
}

export async function workloadOwnsDirectory(directory: string, uid: number): Promise<boolean> {
  let candidate = path.resolve(directory);
  for (;;) {
    const stat = await fsp.lstat(candidate).catch(() => null);
    if (stat?.uid === uid) return true;
    const parent = path.dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
}

/**
 * Git `-c` flags that neutralize repository-local command execution hooks in
 * `.git/config` when inspecting or operating on an attacker-writable worktree.
 */
export const WORKLOAD_HARDENED_GIT_CONFIG_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.sshCommand=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'core.hooksPath=/dev/null',
] as const;

/**
 * Hardened Git environment shared by wrapper-constructed environments: ignore
 * system Git config and never block on interactive credential prompts.
 */
export const HARDENED_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
} as const;

/**
 * Hardened Git environment for wrapper-spawned internal Git commands: also
 * ignore the user's global Git config.
 */
export const HARDENED_GIT_COMMAND_ENV = {
  ...HARDENED_GIT_ENV,
  GIT_CONFIG_GLOBAL: '/dev/null',
} as const;

/** Wraps `node:child_process.spawn` to drop privileges to `workload`. */
export function createWorkloadSpawn(
  workload: WorkloadIdentity,
  spawnImpl: ProcessSpawn = spawn
): ProcessSpawn {
  return (command, argv, opts) =>
    spawnImpl(command, argv, { ...opts, uid: workload.uid, gid: workload.gid });
}

/**
 * The environment for one Git command that the wrapper starts. Git that keeps
 * the wrapper's identity also gets the wrapper's launch proxy and CA trust. That
 * proxy can carry credentials, so Git that drops to `workload` never gets it.
 */
export function withWrapperNetwork(
  env: NodeJS.ProcessEnv,
  wrapperNetwork: Record<string, string> | undefined,
  workload: WorkloadIdentity | undefined
): NodeJS.ProcessEnv {
  if (wrapperNetwork === undefined) return env;
  if (workload !== undefined && separatesFromWrapper(workload)) return env;
  return { ...wrapperNetwork, ...env };
}

/**
 * Shared hardened Git execution options for wrapper operations that inspect or mutate an
 * attacker-writable repository: neutralizes repo-local hooks/fsmonitor/sshCommand/ext protocol,
 * disables system/global git config and interactive prompts, and drops to the unprivileged
 * workload UID/GID when `workload` separates from the wrapper.
 */
export function hardenedWorkloadGitOptions(
  env: NodeJS.ProcessEnv | undefined,
  candidateWorkload: WorkloadIdentity | undefined
): {
  workload: WorkloadIdentity | undefined;
  configArgs: readonly string[];
  spawn: ProcessSpawn | undefined;
  env: NodeJS.ProcessEnv;
} {
  const workload =
    candidateWorkload !== undefined && separatesFromWrapper(candidateWorkload)
      ? candidateWorkload
      : undefined;
  const spawnImpl = workload === undefined ? undefined : createWorkloadSpawn(workload);
  const configArgs = [
    '--no-pager',
    ...WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
    ...(workload === undefined ? [] : ['-c', 'safe.directory=*']),
  ];
  const hardenedEnv: NodeJS.ProcessEnv =
    env !== undefined
      ? {
          ...env,
          ...(env.HOME === undefined && workload !== undefined ? { HOME: workload.home } : {}),
          ...HARDENED_GIT_COMMAND_ENV,
          GIT_SSH: undefined,
          GIT_SSH_COMMAND: undefined,
        }
      : workload !== undefined
        ? {
            PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            HOME: workload.home,
            ...HARDENED_GIT_COMMAND_ENV,
          }
        : {
            ...process.env,
            ...HARDENED_GIT_COMMAND_ENV,
            GIT_SSH: undefined,
            GIT_SSH_COMMAND: undefined,
          };
  return { workload, configArgs, spawn: spawnImpl, env: hardenedEnv };
}

export async function runWorkloadGit(
  workload: WorkloadIdentity,
  executablePath: string | undefined,
  args: string[],
  options?: ProcessOptions
): Promise<ExecResult> {
  const cwd = options?.cwd;
  const pin = cwd === undefined ? null : pinWorkspaceDirectory('/', path.relative('/', cwd));
  if (pin === null) throw new Error('The repository directory could not be opened');
  try {
    return await git(args, {
      ...options,
      cwd: pin.cwd,
      inheritEnv: false,
      env: {
        PATH: executablePath ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: workload.home,
        ...HARDENED_GIT_ENV,
      },
      spawn: createWorkloadSpawn(workload),
    });
  } finally {
    pin.close();
  }
}

/**
 * Assigns ownership of `target` (without following symlinks) and each parent
 * directory from `stopAt` down to `target` using descriptor-pinned `openat`
 * (`O_DIRECTORY | O_NOFOLLOW`) + `fchown`/`fchownat(AT_SYMLINK_NOFOLLOW)` so no
 * intermediate symlink can redirect a root `chown`.
 */
export async function chownPathToWorkload(
  identity: WorkloadIdentity,
  target: string,
  stopAt?: string
): Promise<void> {
  if (process.getuid?.() !== 0 || !separatesFromWrapper(identity)) return;
  const resolvedTarget = path.resolve(target);
  const resolvedStop = stopAt === undefined ? resolvedTarget : path.resolve(stopAt);
  if (resolvedTarget !== resolvedStop && !resolvedTarget.startsWith(`${resolvedStop}${path.sep}`)) {
    throw new Error(`Refusing chown outside root ${resolvedStop}`);
  }
  const owner = { uid: identity.uid, gid: identity.gid };
  const stopPin = pinTrustedHome(resolvedStop, { allowedUid: identity.uid });
  let currentFd = stopPin.fd;
  let currentPath = stopPin.path;
  try {
    fs.fchownSync(currentFd, owner.uid, owner.gid);
    const relative = path.relative(resolvedStop, resolvedTarget);
    if (relative === '') return;
    const segments = relative.split(path.sep).filter(segment => segment.length > 0);
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const isLeaf = index === segments.length - 1;
      if (isLeaf) {
        try {
          chownTrustedEntryAt(currentFd, segment, owner);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        return;
      }
      const nextFd = openTrustedChildDirectory(currentFd, segment, {
        lexicalParent: currentPath,
        allowedUid: identity.uid,
      });
      if (nextFd === null) return;
      if (currentFd !== stopPin.fd) closePinnedDescriptor(currentFd);
      currentFd = nextFd;
      currentPath = path.join(currentPath, segment);
      fs.fchownSync(currentFd, owner.uid, owner.gid);
    }
  } finally {
    if (currentFd !== stopPin.fd) closePinnedDescriptor(currentFd);
    closePinnedDescriptor(stopPin.fd);
  }
}

/**
 * Grants read/traverse-only group access (`root:identity.gid`, mode `0o750` on
 * directories and `0o640`/`0o750` on regular files) to `target` and each
 * directory from `stopAt` down to `target` using descriptor-pinned `openat`
 * (`O_NOFOLLOW`) + `fchown`/`fchmod`. Root retains exclusive write ownership so
 * the workload user can read staged files without gaining symlink-swap control
 * over wrapper-written directories.
 */
export async function grantWorkloadReadAccess(
  identity: WorkloadIdentity,
  target: string,
  stopAt?: string
): Promise<void> {
  if (process.getuid?.() !== 0 || !separatesFromWrapper(identity)) return;
  const resolvedTarget = path.resolve(target);
  const resolvedStop = stopAt === undefined ? resolvedTarget : path.resolve(stopAt);
  if (resolvedTarget !== resolvedStop && !resolvedTarget.startsWith(`${resolvedStop}${path.sep}`)) {
    throw new Error(`Refusing group read grant outside root ${resolvedStop}`);
  }
  const stopPin = pinTrustedHome(resolvedStop);
  let currentFd = stopPin.fd;
  let currentPath = stopPin.path;
  try {
    fs.fchownSync(currentFd, 0, identity.gid);
    fs.fchmodSync(currentFd, 0o750);
    const relative = path.relative(resolvedStop, resolvedTarget);
    if (relative === '') return;
    const segments = relative.split(path.sep).filter(segment => segment.length > 0);
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const isLeaf = index === segments.length - 1;
      if (isLeaf) {
        let leafFd: number;
        try {
          leafFd = openTrustedFileAt(currentFd, segment, {
            mode: 'read',
            lexicalParent: currentPath,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        try {
          const st = fs.fstatSync(leafFd);
          const nextMode = (st.mode & 0o100) !== 0 ? 0o750 : 0o640;
          fs.fchownSync(leafFd, 0, identity.gid);
          fs.fchmodSync(leafFd, nextMode);
        } finally {
          closePinnedDescriptor(leafFd);
        }
        return;
      }
      const nextFd = openTrustedChildDirectory(currentFd, segment, {
        lexicalParent: currentPath,
      });
      if (nextFd === null) return;
      if (currentFd !== stopPin.fd) closePinnedDescriptor(currentFd);
      currentFd = nextFd;
      currentPath = path.join(currentPath, segment);
      fs.fchownSync(currentFd, 0, identity.gid);
      fs.fchmodSync(currentFd, 0o750);
    }
  } finally {
    if (currentFd !== stopPin.fd) closePinnedDescriptor(currentFd);
    closePinnedDescriptor(stopPin.fd);
  }
}

/** Creates the workload HOME and gives it to the workload identity. */
export function ensureWorkloadHome(identity: WorkloadIdentity): void {
  fs.mkdirSync(identity.home, { recursive: true, mode: 0o700 });
  const directory = fs.openSync(
    identity.home,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
  );
  try {
    fs.fchownSync(directory, identity.uid, identity.gid);
    fs.fchmodSync(directory, 0o700);
  } finally {
    fs.closeSync(directory);
  }
}

/**
 * Gives the workspace tree to the workload identity. Preparation runs as the
 * wrapper's user, so without this handover a workload command could not write
 * the checkout it was asked to run in.
 */
export async function handOverWorkspace(
  identity: WorkloadIdentity,
  root: string,
  signal?: AbortSignal
): Promise<void> {
  const stat = await fsp.lstat(root);
  if (!stat.isDirectory()) throw new Error('The workspace is not a directory');
  if (stat.uid === identity.uid && stat.gid === identity.gid) return;
  signal?.throwIfAborted();
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn({
      cmd: ['chown', '-hR', '--', `${identity.uid}:${identity.gid}`, root],
      env: process.env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
  } catch {
    throw new Error('The workspace could not be handed to the workload identity');
  }
  const kill = () => child.kill();
  signal?.addEventListener('abort', kill, { once: true });
  let exitCode: number | undefined;
  try {
    exitCode = await child.exited;
  } catch (error) {
    if (!signal?.aborted) {
      throw new Error('The workspace could not be handed to the workload identity', {
        cause: error,
      });
    }
  } finally {
    signal?.removeEventListener('abort', kill);
  }
  signal?.throwIfAborted();
  if (exitCode !== 0) throw new Error('The workspace could not be handed to the workload identity');
}

/**
 * Protects wrapper-private state from the workload identity: the wrapper's own
 * HOME (credential records) and any state directory it reads must not be
 * readable by another user. A path outside the workspace that is already
 * restrictive is left as it is.
 */
export async function protectWrapperState(paths: readonly string[]): Promise<void> {
  for (const target of paths) {
    const directory = await fsp.open(
      target,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
    );
    try {
      const stat = await directory.stat();
      if (stat.uid !== process.getuid?.())
        throw new Error('The wrapper does not own its state directory');
      if ((stat.mode & 0o077) !== 0) await directory.chmod(0o700);
    } finally {
      await directory.close();
    }
  }
}

/** The canonical workload HOME a sandbox uses when the image names none. */
export function defaultWorkloadHome(): string {
  return path.resolve(DEFAULT_HOME);
}
