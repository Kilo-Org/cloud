#!/usr/bin/env bun
import { dlopen, FFIType, ptr, read } from 'bun:ffi';
import { closeSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { REPLAY_SANDBOX_WORKSPACE_ENV } from '../../src/shared/replay-sandbox.js';
import { CONTROL_WRAPPER_LOG_PATH } from '../../src/shared/runtime-distribution.js';

/**
 * Replay-only shell launcher.
 *
 * Every replay bash command runs behind a Linux Landlock domain that allows
 * reads only in the workspace checkout and the read-only toolchain directories,
 * denies writes and TCP, and hides `/proc`, `/etc`, HOME and the wrapper auth
 * file. The launcher rebuilds the environment so session credentials never
 * reach the command, drops to the unprivileged workload identity when started
 * as root, and exits non-zero without starting a shell when any step fails.
 */

export const REPLAY_SHELL_FAILURE_EXIT_CODE = 126;
export const REPLAY_SANDBOX_REFUSAL_EVENT = 'replay_sandbox_refusal';
export const MINIMUM_LANDLOCK_ABI = 4;

export type ReplayRefusalCode =
  | 'launcher_invalid'
  | 'landlock_unsupported'
  | 'landlock_abi_too_old'
  | 'ruleset_failed'
  | 'privilege_drop_failed'
  | 'environ_probe_failed';

export class ReplayShellRefusalError extends Error {
  readonly code: ReplayRefusalCode;

  constructor(code: ReplayRefusalCode, message: string) {
    super(message);
    this.name = 'ReplayShellRefusalError';
    this.code = code;
  }
}

function refuse(code: ReplayRefusalCode, message: string): never {
  throw new ReplayShellRefusalError(code, message);
}

export function replayRefusalEvent(code: ReplayRefusalCode): string {
  return JSON.stringify({ event: REPLAY_SANDBOX_REFUSAL_EVENT, code });
}

const LANDLOCK_CREATE_RULESET = 444;
const LANDLOCK_ADD_RULE = 445;
const LANDLOCK_RESTRICT_SELF = 446;
const LANDLOCK_CREATE_RULESET_VERSION = 1;
const LANDLOCK_RULE_PATH_BENEATH = 1;
const PR_SET_NO_NEW_PRIVS = 38;

const O_RDONLY = 0;
const O_CLOEXEC = 0x80000;
const O_PATH = 0x200000;

const FS_EXECUTE = 1 << 0;
const FS_WRITE_FILE = 1 << 1;
const FS_READ_FILE = 1 << 2;
const FS_READ_DIR = 1 << 3;
const FS_REMOVE_DIR = 1 << 4;
const FS_REMOVE_FILE = 1 << 5;
const FS_MAKE_CHAR = 1 << 6;
const FS_MAKE_DIR = 1 << 7;
const FS_MAKE_REG = 1 << 8;
const FS_MAKE_SOCK = 1 << 9;
const FS_MAKE_FIFO = 1 << 10;
const FS_MAKE_BLOCK = 1 << 11;
const FS_MAKE_SYM = 1 << 12;
const FS_REFER = 1 << 13;
const FS_TRUNCATE = 1 << 14;
const FS_IOCTL_DEV = 1 << 15;
const FS_V1 =
  FS_EXECUTE |
  FS_WRITE_FILE |
  FS_READ_FILE |
  FS_READ_DIR |
  FS_REMOVE_DIR |
  FS_REMOVE_FILE |
  FS_MAKE_CHAR |
  FS_MAKE_DIR |
  FS_MAKE_REG |
  FS_MAKE_SOCK |
  FS_MAKE_FIFO |
  FS_MAKE_BLOCK |
  FS_MAKE_SYM;
const FS_FILE_ONLY = FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV;
const NET_BIND_TCP = 1 << 0;
const NET_CONNECT_TCP = 1 << 1;
const REQUIRED_FS_RIGHTS =
  FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_READ_DIR | FS_REFER | FS_TRUNCATE;
const REQUIRED_NET_RIGHTS = NET_BIND_TCP | NET_CONNECT_TCP;

const DEFAULT_WORKLOAD_UID = 10001;
const DEFAULT_WORKLOAD_GID = 10001;
const ENOENT = 2;

export type ReplayPathRule = {
  path: string;
  kind: 'dir' | 'file';
  access: number;
  required: boolean;
};

const READ_EXEC_DIRECTORIES = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32'] as const;
const DEVICE_FILES: readonly { path: string; access: number }[] = [
  { path: '/dev/null', access: FS_READ_FILE | FS_WRITE_FILE },
  { path: '/dev/zero', access: FS_READ_FILE | FS_WRITE_FILE },
  { path: '/dev/full', access: FS_READ_FILE | FS_WRITE_FILE },
  { path: '/dev/urandom', access: FS_READ_FILE },
  { path: '/dev/random', access: FS_READ_FILE },
];

export type ReplayShellInvocation = { command: string };

export function parseReplayShellArgs(args: readonly string[]): ReplayShellInvocation | null {
  if (args.length !== 2 || args[0] !== '-c' || typeof args[1] !== 'string') return null;
  return { command: args[1] };
}

export function isPathInsideWorkspace(workspaceReal: string, candidateReal: string): boolean {
  const relative = path.relative(workspaceReal, candidateReal);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function resolveReplayWorkspace(env: Record<string, string | undefined>): string {
  const workspace = env[REPLAY_SANDBOX_WORKSPACE_ENV];
  if (workspace === undefined || workspace.length === 0 || !path.isAbsolute(workspace)) {
    refuse('launcher_invalid', 'Replay workspace is unavailable');
  }
  let resolved: string;
  try {
    resolved = realpathSync(workspace);
  } catch {
    refuse('launcher_invalid', 'Replay workspace is unavailable');
  }
  if (resolved === path.parse(resolved).root) {
    refuse('launcher_invalid', 'Replay workspace is too broad');
  }
  let isDirectory: boolean;
  try {
    isDirectory = statSync(resolved).isDirectory();
  } catch {
    refuse('launcher_invalid', 'Replay workspace is unavailable');
  }
  if (!isDirectory) refuse('launcher_invalid', 'Replay workspace is not a directory');
  return resolved;
}

export function resolveReplayCwd(workspaceReal: string, cwd: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(cwd);
  } catch {
    refuse('launcher_invalid', 'Replay working directory is unavailable');
  }
  if (!isPathInsideWorkspace(workspaceReal, resolved)) {
    refuse('launcher_invalid', 'Replay working directory is outside the workspace');
  }
  return resolved;
}

const SAFE_ENV_TOKEN = /^[A-Za-z0-9_.-]+$/;

export function sanitizeReplayEnvironment(
  source: Record<string, string | undefined>,
  input: { workspaceReal: string; cwdReal: string }
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/nonexistent',
    SHELL: '/bin/bash',
    PWD: input.cwdReal,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: input.workspaceReal,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const name of ['LANG', 'LC_ALL', 'TZ', 'TERM'] as const) {
    const value = source[name];
    if (value !== undefined && SAFE_ENV_TOKEN.test(value)) env[name] = value;
  }
  return env;
}

export function workloadIdentityFromPasswd(passwd: string): { uid: number; gid: number } {
  for (const line of passwd.split('\n')) {
    const fields = line.split(':');
    if (fields[0] !== 'kilo-workload') continue;
    const uid = Number(fields[2]);
    const gid = Number(fields[3]);
    if (Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid >= 0) {
      return { uid, gid };
    }
  }
  return { uid: DEFAULT_WORKLOAD_UID, gid: DEFAULT_WORKLOAD_GID };
}

export function landlockHandledFs(abiVersion: number): number {
  let mask = FS_V1;
  if (abiVersion >= 2) mask |= FS_REFER;
  if (abiVersion >= 3) mask |= FS_TRUNCATE;
  if (abiVersion >= 5) mask |= FS_IOCTL_DEV;
  return mask;
}

export function replayPathRules(workspaceReal: string): ReplayPathRule[] {
  return [
    { path: workspaceReal, kind: 'dir', access: FS_READ_FILE | FS_READ_DIR, required: true },
    ...READ_EXEC_DIRECTORIES.map((directory): ReplayPathRule => ({
      path: directory,
      kind: 'dir',
      access: FS_EXECUTE | FS_READ_FILE | FS_READ_DIR,
      required: directory === '/usr',
    })),
    ...DEVICE_FILES.map((device): ReplayPathRule => ({
      path: device.path,
      kind: 'file',
      access: device.access,
      required: false,
    })),
  ];
}

export type ReplayBoundarySyscalls = {
  landlockAbiVersion(): number;
  createRuleset(handledFs: number, handledNet: number, abiVersion: number): number;
  addPathRule(rulesetFd: number, allowedAccess: number, parentFd: number): number;
  openPath(value: string, flags: number): number;
  closeFd(fd: number): number;
  setNoNewPrivs(): number;
  restrictSelf(rulesetFd: number): number;
  errno(): number;
};

export function applyReplayLandlock(syscalls: ReplayBoundarySyscalls, workspaceReal: string): void {
  const abiVersion = syscalls.landlockAbiVersion();
  if (!Number.isInteger(abiVersion) || abiVersion < 1) {
    refuse('landlock_unsupported', 'Linux Landlock is unavailable');
  }
  if (abiVersion < MINIMUM_LANDLOCK_ABI) {
    refuse('landlock_abi_too_old', `Linux Landlock ABI ${abiVersion} is too old`);
  }
  const handledFs = landlockHandledFs(abiVersion);
  const handledNet = NET_BIND_TCP | NET_CONNECT_TCP;
  if (
    (handledFs & REQUIRED_FS_RIGHTS) !== REQUIRED_FS_RIGHTS ||
    (handledNet & REQUIRED_NET_RIGHTS) !== REQUIRED_NET_RIGHTS
  ) {
    refuse('ruleset_failed', 'Landlock cannot handle the required filesystem and network rights');
  }
  const rulesetFd = syscalls.createRuleset(handledFs, handledNet, abiVersion);
  if (rulesetFd < 0) {
    refuse('ruleset_failed', 'Landlock ruleset creation failed');
  }
  try {
    for (const rule of replayPathRules(workspaceReal)) {
      const parentFd = syscalls.openPath(rule.path, O_PATH | O_CLOEXEC);
      if (parentFd < 0) {
        const failure = syscalls.errno();
        if (!rule.required && failure === ENOENT) continue;
        refuse('ruleset_failed', 'Landlock path is unavailable');
      }
      try {
        const allowed = rule.access & handledFs & (rule.kind === 'dir' ? handledFs : FS_FILE_ONLY);
        if (allowed === 0) continue;
        if (syscalls.addPathRule(rulesetFd, allowed, parentFd) !== 0) {
          refuse('ruleset_failed', 'Landlock rule failed');
        }
      } finally {
        syscalls.closeFd(parentFd);
      }
    }
    if (syscalls.setNoNewPrivs() !== 0) {
      refuse('ruleset_failed', 'Landlock no_new_privs failed');
    }
    if (syscalls.restrictSelf(rulesetFd) !== 0) {
      refuse('ruleset_failed', 'Landlock enforcement failed');
    }
  } finally {
    syscalls.closeFd(rulesetFd);
  }
  const probe = syscalls.openPath('/proc/self/environ', O_RDONLY | O_CLOEXEC);
  if (probe >= 0) {
    syscalls.closeFd(probe);
    refuse('environ_probe_failed', 'Landlock did not deny the out-of-workspace probe');
  }
}

type LibcSymbols = {
  syscall(...args: bigint[]): bigint;
  open(file: number, flags: number, mode: number): number;
  close(fd: number): number;
  prctl(option: number, a2: number, a3: number, a4: number, a5: number): number;
  setgroups(size: number, list: number): number;
  setgid(gid: number): number;
  setuid(uid: number): number;
  getuid(): number;
  geteuid(): number;
  chdir(directory: number): number;
  execve(file: number, argv: number, envp: number): number;
  __errno_location(): number;
};

function loadLibc(): LibcSymbols {
  const symbols = dlopen('libc.so.6', {
    syscall: {
      args: [
        FFIType.i64,
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
      ],
      returns: FFIType.i64,
    },
    open: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
    setgroups: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    setgid: { args: [FFIType.u32], returns: FFIType.i32 },
    setuid: { args: [FFIType.u32], returns: FFIType.i32 },
    getuid: { args: [], returns: FFIType.u32 },
    geteuid: { args: [], returns: FFIType.u32 },
    chdir: { args: [FFIType.ptr], returns: FFIType.i32 },
    execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
  return symbols.symbols as unknown as LibcSymbols;
}

function createBoundarySyscalls(libc: LibcSymbols): ReplayBoundarySyscalls {
  const call = (number: number, ...args: bigint[]): bigint =>
    libc.syscall(
      BigInt(number),
      args[0] ?? 0n,
      args[1] ?? 0n,
      args[2] ?? 0n,
      args[3] ?? 0n,
      args[4] ?? 0n,
      args[5] ?? 0n
    );
  return {
    landlockAbiVersion: () =>
      Number(call(LANDLOCK_CREATE_RULESET, 0n, 0n, BigInt(LANDLOCK_CREATE_RULESET_VERSION))),
    createRuleset: (handledFs, handledNet, abiVersion) => {
      const attr =
        abiVersion >= 4
          ? new BigUint64Array([BigInt(handledFs), BigInt(handledNet)])
          : new BigUint64Array([BigInt(handledFs)]);
      return Number(call(LANDLOCK_CREATE_RULESET, BigInt(ptr(attr)), BigInt(attr.byteLength), 0n));
    },
    addPathRule: (rulesetFd, allowedAccess, parentFd) => {
      const attr = Buffer.alloc(12);
      attr.writeBigUInt64LE(BigInt(allowedAccess), 0);
      attr.writeInt32LE(parentFd, 8);
      return Number(
        call(
          LANDLOCK_ADD_RULE,
          BigInt(rulesetFd),
          BigInt(LANDLOCK_RULE_PATH_BENEATH),
          BigInt(ptr(attr))
        )
      );
    },
    openPath: (value, flags) => {
      const buffer = Buffer.from(`${value}\0`, 'utf8');
      return libc.open(ptr(buffer), flags, 0);
    },
    closeFd: fd => libc.close(fd),
    setNoNewPrivs: () => libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0),
    restrictSelf: rulesetFd => Number(call(LANDLOCK_RESTRICT_SELF, BigInt(rulesetFd), 0n)),
    errno: () => read.i32(libc.__errno_location(), 0),
  };
}

function cstring(value: string): Buffer {
  return Buffer.from(`${value}\0`, 'utf8');
}

function pointerTable(values: readonly string[]): { buffers: Buffer[]; pointers: BigUint64Array } {
  const buffers = values.map(cstring);
  const pointers = new BigUint64Array(values.length + 1);
  for (const [index, buffer] of buffers.entries()) pointers[index] = BigInt(ptr(buffer));
  pointers[values.length] = 0n;
  return { buffers, pointers };
}

function dropPrivileges(
  libc: LibcSymbols,
  identity: { uid: number; gid: number },
  initialUid: number
): void {
  if (initialUid !== 0) return;
  if (libc.setgroups(0, 0) !== 0) {
    refuse('privilege_drop_failed', 'Could not drop supplementary groups');
  }
  if (libc.setgid(identity.gid) !== 0) {
    refuse('privilege_drop_failed', 'Could not drop group identity');
  }
  if (libc.setuid(identity.uid) !== 0) {
    refuse('privilege_drop_failed', 'Could not drop user identity');
  }
  if (libc.getuid() !== identity.uid || libc.geteuid() !== identity.uid) {
    refuse('privilege_drop_failed', 'Workload identity was not applied');
  }
}

function openWrapperLog(env: Record<string, string | undefined>): number | undefined {
  const logPath = env.WRAPPER_LOG_PATH || CONTROL_WRAPPER_LOG_PATH;
  if (!path.isAbsolute(logPath)) return undefined;
  try {
    // Node opens descriptors with O_CLOEXEC, so the descriptor closes on exec.
    return openSync(logPath, 'a', 0o600);
  } catch {
    return undefined;
  }
}

function emitRefusal(code: ReplayRefusalCode, logFd: number | undefined): void {
  const line = `${replayRefusalEvent(code)}\n`;
  process.stderr.write(line);
  if (logFd === undefined) return;
  try {
    writeSync(logFd, line);
    closeSync(logFd);
  } catch {
    // The structured refusal is still on stderr.
  }
}

export function runReplayShell(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  cwd: string
): void {
  if (process.platform !== 'linux') {
    refuse('launcher_invalid', 'Replay confinement requires Linux');
  }
  const invocation = parseReplayShellArgs(argv);
  if (invocation === null) refuse('launcher_invalid', 'Unsupported shell invocation');
  const workspaceReal = resolveReplayWorkspace(env);
  const cwdReal = resolveReplayCwd(workspaceReal, cwd);
  let libc: LibcSymbols;
  try {
    libc = loadLibc();
  } catch {
    refuse('landlock_unsupported', 'Linux Landlock is unavailable');
  }
  const initialUid = libc.getuid();
  let identity: { uid: number; gid: number };
  if (initialUid === 0) {
    let passwd: string;
    try {
      passwd = readFileSync('/etc/passwd', 'utf8');
    } catch {
      refuse('privilege_drop_failed', 'Could not resolve the workload identity');
    }
    identity = workloadIdentityFromPasswd(passwd);
  } else {
    identity = { uid: initialUid, gid: 0 };
  }
  applyReplayLandlock(createBoundarySyscalls(libc), workspaceReal);
  dropPrivileges(libc, identity, initialUid);
  const cwdBuffer = cstring(cwdReal);
  if (libc.chdir(ptr(cwdBuffer)) !== 0) {
    refuse('launcher_invalid', 'Could not enter the workspace');
  }
  const childEnv = sanitizeReplayEnvironment(env, { workspaceReal, cwdReal });
  const envTable = pointerTable(
    Object.entries(childEnv).map(([name, value]) => `${name}=${value}`)
  );
  const argvTable = pointerTable(['bash', '-c', invocation.command]);
  const bashPath = cstring('/bin/bash');
  libc.execve(ptr(bashPath), ptr(argvTable.pointers), ptr(envTable.pointers));
  refuse('launcher_invalid', 'Could not start the shell');
}

export function replayShellMain(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd()
): void {
  const logFd = openWrapperLog(env);
  try {
    runReplayShell(argv, env, cwd);
  } catch (error) {
    const code = error instanceof ReplayShellRefusalError ? error.code : 'launcher_invalid';
    emitRefusal(code, logFd);
    process.exit(REPLAY_SHELL_FAILURE_EXIT_CODE);
  }
}

if (import.meta.main) {
  replayShellMain(process.argv.slice(2));
}
