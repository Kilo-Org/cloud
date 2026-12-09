import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** The unprivileged identity every workload process runs under. */
export type WorkloadIdentity = {
  uid: number;
  gid: number;
  user: string;
  /** Writable HOME for workload processes; never the wrapper's own home. */
  home: string;
};

const DEFAULT_USER = 'kilo-workload';
const DEFAULT_HOME = '/home/kilo-workload';
const DEFAULT_UID = 10001;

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
  if (
    run([
      'useradd',
      '-u',
      String(DEFAULT_UID),
      '-U',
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

/** Creates the workload HOME and gives it to the workload identity. */
export function ensureWorkloadHome(identity: WorkloadIdentity): void {
  fs.mkdirSync(identity.home, { recursive: true, mode: 0o700 });
  if (process.getuid?.() === 0) {
    try {
      fs.chownSync(identity.home, identity.uid, identity.gid);
    } catch {
      // A home the wrapper cannot own is still usable read-only; the workload
      // identity check below is what refuses execution.
    }
  }
  try {
    fs.chmodSync(identity.home, 0o700);
  } catch {
    // Best effort; the directory mode is not a containment boundary by itself.
  }
}

/**
 * Gives the workspace tree to the workload identity. Preparation runs as the
 * wrapper's user, so without this handover a workload command could not write
 * the checkout it was asked to run in.
 */
export async function handOverWorkspace(identity: WorkloadIdentity, root: string): Promise<void> {
  if (process.getuid?.() !== 0) return;
  const owned = run(['chown', '-R', `${identity.uid}:${identity.gid}`, root]);
  if (!owned) throw new Error('The workspace could not be handed to the workload identity');
}

/**
 * Protects wrapper-private state from the workload identity: the wrapper's own
 * HOME (credential records) and any state directory it reads must not be
 * readable by another user. A path outside the workspace that is already
 * restrictive is left as it is.
 */
export async function protectWrapperState(paths: readonly string[]): Promise<void> {
  for (const target of paths) {
    try {
      const stat = await fsp.stat(target);
      if (!stat.isDirectory()) continue;
      if ((stat.mode & 0o077) !== 0) await fsp.chmod(target, 0o700);
      const protectedStat = await fsp.stat(target);
      // Fail closed: a workload that can still read this directory can read the
      // wrapper's credential records.
      if ((protectedStat.mode & 0o077) !== 0)
        throw new Error('The wrapper state could not be protected');
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
        continue;
      throw error;
    }
  }
}

/** The canonical workload HOME a sandbox uses when the image names none. */
export function defaultWorkloadHome(): string {
  return path.resolve(DEFAULT_HOME);
}
