/**
 * Shared /proc helpers and kilo-server process classification used by the
 * wrapper's workload cgroup, owned-process, and preview-service modules.
 */

import { readFileSync } from 'fs';
import { readFile, readdir, readlink } from 'fs/promises';
import { join, posix } from 'path';
import { RUNTIME_HARNESSES } from '../../src/shared/control-plane-runtime-contract.js';

export function readMemTotalBytes(procRoot: string): number | undefined {
  try {
    const meminfo = readFileSync(join(procRoot, 'meminfo'), 'utf8');
    const match = meminfo.match(/^MemTotal:\s+(\d+)\s*kB/m);
    if (!match) return undefined;
    return parseInt(match[1], 10) * 1024;
  } catch {
    return undefined;
  }
}

export type ProcessEntry = {
  pid: number;
  ppid: number;
  argv: string[];
  exe?: string;
  startTime?: string;
  /** True when only `/proc/<pid>/stat` fields were read. Never a verified full entry. */
  statOnly?: true;
};

/** Maximum number of /proc entries read concurrently to bound open descriptors. */
export const PROC_READ_CONCURRENCY = 16;

export type ProcessReadOptions = {
  concurrency?: number;
  /** Read only stat fields (pid, ppid, startTime) and skip cmdline/exe. */
  statOnly?: boolean;
  readFile?: (path: string) => Promise<string>;
  readLink?: (path: string) => Promise<string>;
  readDirectory?: (path: string) => Promise<string[]>;
  /** Throws to cancel the read; cancellation is never swallowed as an exited process. */
  check?: () => void;
};

const defaultReadFile = (path: string) => readFile(path, 'utf8');
const defaultReadLink = (path: string) => readlink(path);

async function readProcessEntry(
  procRoot: string,
  pid: number,
  options: ProcessReadOptions = {}
): Promise<ProcessEntry | undefined> {
  const read = options.readFile ?? defaultReadFile;
  const readLink = options.readLink ?? defaultReadLink;
  const check = options.check;
  check?.();
  try {
    const stat = await read(join(procRoot, String(pid), 'stat'));
    check?.();
    // Format: `pid (comm) state ppid ...` — comm may contain spaces/parens.
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
    const fields = afterComm.trim().split(/\s+/);
    const ppid = parseInt(fields[1], 10);
    if (isNaN(ppid)) return undefined;
    const startTime = fields[19];
    const validStartTime = startTime !== undefined && /^\d+$/.test(startTime) ? { startTime } : {};
    if (options.statOnly) {
      return { pid, ppid, argv: [], statOnly: true, ...validStartTime };
    }
    const cmdline = await read(join(procRoot, String(pid), 'cmdline'));
    check?.();
    let exe: string | undefined;
    try {
      exe = await readLink(join(procRoot, String(pid), 'exe'));
      check?.();
    } catch {
      check?.();
      exe = undefined;
    }
    return {
      pid,
      ppid,
      argv: cmdline.split('\0').filter(Boolean),
      ...(exe === undefined ? {} : { exe }),
      ...validStartTime,
    };
  } catch {
    check?.();
    return undefined; // process exited mid-read
  }
}

/** Reads only the requested process entries, avoiding a container-wide /proc scan. */
export async function readProcessEntries(
  procRoot: string,
  pids: Iterable<number>,
  options: ProcessReadOptions = {}
): Promise<Map<number, ProcessEntry>> {
  const table = new Map<number, ProcessEntry>();
  const uniquePids = [...new Set(pids)];
  const requested = options.concurrency ?? PROC_READ_CONCURRENCY;
  const concurrency =
    Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : PROC_READ_CONCURRENCY;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < uniquePids.length) {
      options.check?.();
      const pid = uniquePids[next++];
      const entry = await readProcessEntry(procRoot, pid, options);
      options.check?.();
      if (entry) table.set(entry.pid, entry);
    }
  };
  const workers = Math.min(concurrency, uniquePids.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return table;
}

/** Async so the periodic sweep never blocks the wrapper's single event-loop thread. */
export async function readProcessTable(
  procRoot: string,
  options: ProcessReadOptions = {}
): Promise<Map<number, ProcessEntry>> {
  const readDirectory = options.readDirectory ?? (path => readdir(path));
  let names: string[];
  options.check?.();
  try {
    names = await readDirectory(procRoot);
  } catch {
    options.check?.();
    return new Map();
  }
  options.check?.();
  const pids = names.filter(name => /^\d+$/.test(name)).map(name => parseInt(name, 10));
  return readProcessEntries(procRoot, pids, options);
}

export type TcpListenerSocket = { inode: number; port: number };
/** Parses listening TCP sockets from one `/proc/net/tcp{,6}` table. */
export function parseTcpListeners(text: string): TcpListenerSocket[] {
  const listeners: TcpListenerSocket[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== '0A') continue;
    const local = fields[1] ?? '';
    const separator = local.lastIndexOf(':');
    if (separator === -1) continue;
    const port = Number.parseInt(local.slice(separator + 1), 16);
    const inode = Number(fields[9]);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) continue;
    if (Number.isSafeInteger(inode) && inode > 0) listeners.push({ inode, port });
  }
  return listeners;
}

/** Socket inodes listening on `port` in this proc root's TCP tables. */
export async function readListeningSocketInodes(
  procRoot: string,
  port: number
): Promise<Set<number>> {
  const inodes = new Set<number>();
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return inodes;
  for (const file of ['tcp', 'tcp6']) {
    let text: string;
    try {
      text = await readFile(join(procRoot, 'net', file), 'utf8');
    } catch {
      continue;
    }
    for (const listener of parseTcpListeners(text)) {
      if (listener.port === port) inodes.add(listener.inode);
    }
  }
  return inodes;
}

export type ListenerIdentityOptions = {
  procRoot: string;
  port: number;
  rootPid: number;
  table: ReadonlyMap<number, ProcessEntry>;
  readDirectory?: (path: string) => Promise<string[]>;
  readLink?: (path: string) => Promise<string>;
  check?: () => void;
};

export type ListenerOwnership = {
  identities: string[];
  rootOwnsListener: boolean;
  ambiguous: boolean;
};

/**
 * Inspects descendants of `rootPid` holding a listening socket for `port`.
 * Callers record descendant identities while the runtime starts, so later
 * membership decisions rely on process identity rather than argv or executable
 * paths. A root-owned listener needs no descendant identity because the root
 * already belongs to the server group.
 */
export async function readListenerOwnership(
  input: ListenerIdentityOptions
): Promise<ListenerOwnership> {
  const none: ListenerOwnership = { identities: [], rootOwnsListener: false, ambiguous: false };
  if (!input.table.has(input.rootPid)) return none;
  const descendants = new Set<number>([input.rootPid]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const entry of input.table.values()) {
      if (descendants.has(entry.pid) || !descendants.has(entry.ppid)) continue;
      descendants.add(entry.pid);
      expanded = true;
    }
  }
  const inodes = await readListeningSocketInodes(input.procRoot, input.port);
  if (inodes.size === 0) return none;
  const readDirectory = input.readDirectory ?? (directory => readdir(directory));
  const readLink = input.readLink ?? (file => readlink(file));
  const holdsListener = async (pid: number): Promise<boolean> => {
    let descriptors: string[];
    try {
      descriptors = await readDirectory(join(input.procRoot, String(pid), 'fd'));
    } catch {
      input.check?.();
      return false;
    }
    for (const descriptor of descriptors) {
      input.check?.();
      try {
        const target = await readLink(join(input.procRoot, String(pid), 'fd', descriptor));
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match && inodes.has(Number(match[1]))) return true;
      } catch {
        input.check?.();
        // The descriptor closed while scanning.
      }
    }
    return false;
  };
  const rootOwnsListener = await holdsListener(input.rootPid);
  const identities: string[] = [];
  for (const pid of [...descendants].sort((left, right) => left - right)) {
    if (pid === input.rootPid) continue;
    const entry = input.table.get(pid);
    if (entry?.startTime === undefined) continue;
    if (!(await holdsListener(pid))) continue;
    identities.push(`${pid}:${entry.startTime}`);
    if (identities.length > 1) return { identities: [], rootOwnsListener, ambiguous: true };
  }
  return { identities, rootOwnsListener, ambiguous: false };
}

/**
 * Returns `<pid>:<startTime>` identities of descendants of `rootPid` holding a
 * listening socket for `port`.
 */
export async function readListenerIdentities(input: ListenerIdentityOptions): Promise<string[]> {
  return (await readListenerOwnership(input)).identities;
}

/**
 * Basenames of the real kilo server entrypoint (script or re-exec shim),
 * derived from the shared runtime harness contract so each harness is
 * recognized under both its bare and dot-prefixed forms.
 */
export function kiloServerBasenames(
  harnesses: readonly string[] = RUNTIME_HARNESSES
): ReadonlySet<string> {
  return new Set(harnesses.flatMap(harness => [harness, `.${harness}`]));
}

const KILO_SERVER_BASENAMES = kiloServerBasenames();

const TRUSTED_KILO_SERVER_PREFIXES = [
  '/opt/kilo-cloud/cli/',
  '/usr/local/bin/',
  '/usr/local/lib/',
  '/usr/bin/',
  '/usr/lib/',
] as const;

function hasKiloServerBasename(value: string): boolean {
  return KILO_SERVER_BASENAMES.has(value.slice(value.lastIndexOf('/') + 1));
}

/**
 * True only for a normalized absolute kernel-resolved `/proc/<pid>/exe`
 * target naming a Kilo server binary inside a platform-owned install prefix.
 * The kernel-resolved value cannot be changed through argv, `process.title`,
 * or `exec -a`; deleted executables, NUL bytes, dot segments, and paths in
 * user-writable locations are rejected.
 */
export function isTrustedKiloServerExe(exe: string | undefined): boolean {
  if (
    typeof exe !== 'string' ||
    exe.length === 0 ||
    !exe.startsWith('/') ||
    exe.includes('\0') ||
    exe.endsWith(' (deleted)') ||
    exe.endsWith('/') ||
    exe.split('/').some(segment => segment === '.' || segment === '..') ||
    posix.normalize(exe) !== exe
  ) {
    return false;
  }
  const trusted = TRUSTED_KILO_SERVER_PREFIXES.some(prefix => exe.startsWith(prefix));
  return trusted && hasKiloServerBasename(exe);
}

/**
 * The kilo-server chain must never be group-killed under the tool cap: an OOM
 * group kill there would take the session runtime down with the tool. Requires
 * the kernel-resolved executable to be a platform Kilo server binary and argv[0]
 * to have an exact Kilo server basename followed immediately by `serve`.
 * Interpreters (`node`, `bun`, `sh`), argv overrides such as `exec -a` or
 * `process.title`, and binaries under `/tmp` or `/workspace` all return false.
 */
export function isKiloServerProcess(argv: string[], exe: string | undefined): boolean {
  return (
    isTrustedKiloServerExe(exe) &&
    argv.length >= 2 &&
    hasKiloServerBasename(argv[0]) &&
    argv[1] === 'serve'
  );
}

/**
 * True when /proc still shows the same (ppid, argv, exe) for `snapshot.pid`.
 * Checked immediately before migrating a pid: it may have exited after the
 * sweep's /proc snapshot and been reused by an unrelated process, which the
 * cgroup.procs write would then silently capture into the wrong slice. An
 * identical (ppid, argv) replacement would classify identically, so equality
 * suffices; a process that exec()ed since the snapshot is skipped and picked
 * up on the next sweep under its new argv. The residual read→write race is
 * accepted — reuse that fast would mean cycling the whole pid space in
 * microseconds, and a wrongly captured wrapper descendant is re-migrated to
 * its correct slice by the next sweep anyway.
 */
export async function pidStillMatches(procRoot: string, snapshot: ProcessEntry): Promise<boolean> {
  if (snapshot.statOnly) return false;
  const fresh = await readProcessEntry(procRoot, snapshot.pid);
  return (
    fresh !== undefined &&
    fresh.ppid === snapshot.ppid &&
    fresh.exe === snapshot.exe &&
    (snapshot.startTime === undefined || fresh.startTime === snapshot.startTime) &&
    fresh.argv.length === snapshot.argv.length &&
    fresh.argv.every((arg, index) => arg === snapshot.argv[index])
  );
}
