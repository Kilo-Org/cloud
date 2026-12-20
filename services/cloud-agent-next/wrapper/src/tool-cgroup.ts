/**
 * Shared /proc helpers and kilo-server process classification used by the
 * wrapper's workload cgroup, owned-process, and preview-service modules.
 */

import { readFileSync } from 'fs';
import { readFile, readdir, readlink } from 'fs/promises';
import { join, posix } from 'path';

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

export type ProcessEntry = { pid: number; ppid: number; argv: string[]; exe?: string };

async function readProcessEntry(procRoot: string, pid: number): Promise<ProcessEntry | undefined> {
  try {
    const stat = await readFile(join(procRoot, String(pid), 'stat'), 'utf8');
    // Format: `pid (comm) state ppid ...` — comm may contain spaces/parens.
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
    const ppid = parseInt(afterComm.split(' ')[1], 10);
    if (isNaN(ppid)) return undefined;
    const cmdline = await readFile(join(procRoot, String(pid), 'cmdline'), 'utf8');
    let exe: string | undefined;
    try {
      exe = await readlink(join(procRoot, String(pid), 'exe'));
    } catch {
      exe = undefined;
    }
    return {
      pid,
      ppid,
      argv: cmdline.split('\0').filter(Boolean),
      ...(exe === undefined ? {} : { exe }),
    };
  } catch {
    return undefined; // process exited mid-read
  }
}

/** Reads only the requested process entries, avoiding a container-wide /proc scan. */
export async function readProcessEntries(
  procRoot: string,
  pids: Iterable<number>
): Promise<Map<number, ProcessEntry>> {
  const table = new Map<number, ProcessEntry>();
  const uniquePids = [...new Set(pids)];
  const entries = await Promise.all(uniquePids.map(pid => readProcessEntry(procRoot, pid)));
  for (const entry of entries) {
    if (entry) table.set(entry.pid, entry);
  }
  return table;
}

/** Async so the periodic sweep never blocks the wrapper's single event-loop thread. */
export async function readProcessTable(procRoot: string): Promise<Map<number, ProcessEntry>> {
  let names: string[];
  try {
    names = await readdir(procRoot);
  } catch {
    return new Map();
  }
  const pids = names.filter(name => /^\d+$/.test(name)).map(name => parseInt(name, 10));
  return readProcessEntries(procRoot, pids);
}

/** Basenames of the real kilo server entrypoint (script or re-exec shim). */
const KILO_SERVER_BASENAMES = new Set(['kilo', '.kilo', 'kilo2', '.kilo2']);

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
 * The kernel-resolved exe cannot be forged via argv, `process.title`, or
 * `exec -a`; deleted executables, NUL bytes, dot segments, and paths in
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
 * the kernel-resolved executable to be a trusted Kilo server binary and argv[0]
 * to have an exact Kilo server basename followed immediately by `serve`.
 * Interpreters (`node`, `bun`, `sh`), `exec -a`/`process.title` spoofing, and
 * user-writable binaries under `/tmp` or `/workspace` all fail closed.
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
  const fresh = await readProcessEntry(procRoot, snapshot.pid);
  return (
    fresh !== undefined &&
    fresh.ppid === snapshot.ppid &&
    fresh.exe === snapshot.exe &&
    fresh.argv.length === snapshot.argv.length &&
    fresh.argv.every((arg, index) => arg === snapshot.argv[index])
  );
}
