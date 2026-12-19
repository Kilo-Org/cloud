/**
 * Shared /proc helpers and kilo-server process classification used by the
 * wrapper's workload cgroup, owned-process, and preview-service modules.
 */

import { readFileSync } from 'fs';
import { readFile, readdir } from 'fs/promises';
import { join } from 'path';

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

export type ProcessEntry = { pid: number; ppid: number; argv: string[] };

async function readProcessEntry(procRoot: string, pid: number): Promise<ProcessEntry | undefined> {
  try {
    const stat = await readFile(join(procRoot, String(pid), 'stat'), 'utf8');
    // Format: `pid (comm) state ppid ...` — comm may contain spaces/parens.
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
    const ppid = parseInt(afterComm.split(' ')[1], 10);
    if (isNaN(ppid)) return undefined;
    const cmdline = await readFile(join(procRoot, String(pid), 'cmdline'), 'utf8');
    return { pid, ppid, argv: cmdline.split('\0').filter(Boolean) };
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

/**
 * The kilo-server chain must never be group-killed under the tool cap: an OOM
 * group kill there would take the session runtime down with the tool. Matches
 * `kilo serve` invocations through interpreter shims and re-execs (`node
 * /usr/local/bin/kilo serve …`, `.kilo serve …`). Requires an exact basename
 * match on the executable/script argv positions with `serve` as the
 * immediately following token — a substring or "serve anywhere in argv" check
 * would let a tool command merely named/mentioning kilo escape the tool
 * cgroup.
 */
export function isKiloServerProcess(argv: string[]): boolean {
  const candidateIndex = argv
    .slice(0, 3)
    .findIndex(arg => KILO_SERVER_BASENAMES.has(arg.slice(arg.lastIndexOf('/') + 1)));
  return candidateIndex !== -1 && argv[candidateIndex + 1] === 'serve';
}

/**
 * True when /proc still shows the same (ppid, argv) for `snapshot.pid`.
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
    fresh.argv.length === snapshot.argv.length &&
    fresh.argv.every((arg, index) => arg === snapshot.argv[index])
  );
}
