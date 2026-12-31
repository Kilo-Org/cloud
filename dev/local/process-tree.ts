import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

/**
 * Process-tree inspection for tmux panes.
 *
 * A pane shell always has children of its own kind: the service wrapper is
 * `$SHELL -lc '<cmd>; exec $SHELL -l'`, ctrl-c and dashboard clicks can leave
 * an extra login shell parented to the pane, and pnpm runs package scripts
 * through an intermediate `sh -c`. "Has any child" therefore cannot tell a
 * dying service from an idle pane — the question is whether the tree below the
 * pane contains a process that is *not* a shell.
 */

type ProcessRow = {
  pid: number;
  ppid: number;
  command: string;
};

// Interactive shells only. A pane whose tree is all shells is idle: anything a
// user or the CLI typed has already exited.
const SHELL_COMMANDS = new Set([
  'ash',
  'bash',
  'csh',
  'dash',
  'fish',
  'ksh',
  'login',
  'nu',
  'sh',
  'tcsh',
  'zsh',
]);

/** `ps` prints login shells as `-zsh`, and paths for non-PATH binaries. */
function normalizeCommand(command: string): string {
  return path.basename(command.trim()).replace(/^-/, '');
}

function isShellCommand(command: string): boolean {
  return SHELL_COMMANDS.has(normalizeCommand(command));
}

/** Parse `ps -Ao pid=,ppid=,comm=` output. Malformed lines are skipped. */
function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3],
    });
  }
  return rows;
}

/** Parse one `/proc/<pid>/stat` line. Malformed lines are skipped. */
function parseProcStat(pid: number, stat: string): ProcessRow | undefined {
  const commandStart = stat.indexOf('(');
  const commandEnd = stat.lastIndexOf(')');
  if (commandStart === -1 || commandEnd <= commandStart) return undefined;
  // Fields after the command: state, ppid, ... Start at state so index 1 is ppid.
  // Split on any whitespace and validate digits so consecutive spaces cannot
  // produce an empty field that `Number` would coerce to 0.
  const fields = stat
    .slice(commandEnd + 2)
    .trim()
    .split(/\s+/);
  const ppidField = fields[1];
  if (ppidField === undefined || !/^\d+$/.test(ppidField)) return undefined;
  return {
    pid,
    ppid: Number(ppidField),
    command: stat.slice(commandStart + 1, commandEnd),
  };
}

type ProcFileSystemSources = {
  procRoot?: string;
  readDir?: (root: string) => string[];
  readFile?: (file: string) => string;
};

/** Linux fallback for minimal containers that lack procps. */
function snapshotProcFileSystem({
  procRoot = '/proc',
  readDir = root => readdirSync(root),
  readFile = file => readFileSync(file, 'utf8'),
}: ProcFileSystemSources = {}): ProcessRow[] {
  let entries: string[];
  try {
    entries = readDir(procRoot);
  } catch {
    return [];
  }
  const rows: ProcessRow[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const row = parseProcStat(Number(entry), readFile(`${procRoot}/${entry}/stat`));
      if (row !== undefined) rows.push(row);
    } catch {
      // The process may exit between readdir and stat; skip it.
    }
  }
  return rows;
}

type ProcessTableSources = ProcFileSystemSources & {
  platform?: NodeJS.Platform;
  ps?: () => string;
};

/**
 * One snapshot of the whole table, not one `ps` per pid: restart polls this
 * every 500ms against a tree that is actively dying, and per-pid calls would
 * read a half-consistent tree.
 */
function snapshotProcessTable(sources: ProcessTableSources = {}): ProcessRow[] {
  const platform = sources.platform ?? process.platform;
  try {
    const output = sources.ps
      ? sources.ps()
      : execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], {
          encoding: 'utf-8',
          maxBuffer: 8 * 1024 * 1024,
          timeout: 2000, // restart polls this every 500ms; never let it wedge
        });
    const rows = parseProcessTable(output);
    if (rows.length > 0) return rows;
  } catch {
    // Minimal containers can lack procps while still exposing /proc.
  }
  if (platform !== 'linux') return [];
  return snapshotProcFileSystem({
    procRoot: sources.procRoot,
    readDir: sources.readDir,
    readFile: sources.readFile,
  });
}

function childrenByParent(rows: ProcessRow[]): Map<number, ProcessRow[]> {
  const byParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const siblings = byParent.get(row.ppid);
    if (siblings) siblings.push(row);
    else byParent.set(row.ppid, [row]);
  }
  return byParent;
}

/**
 * Whether any descendant of `rootPid` is a non-shell process. Walks the full
 * tree: a live `pnpm run dev` sits under one or more shell layers, so stopping
 * at the first shell child would call a running service idle.
 *
 * `rootPid` itself is excluded — it is the pane's own shell.
 */
function hasNonShellDescendant(rows: ProcessRow[], rootPid: number): boolean {
  const byParent = childrenByParent(rows);
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue; // defensive: ps snapshots can contain cycles after reparenting
      seen.add(child.pid);
      if (!isShellCommand(child.command)) return true;
      queue.push(child.pid);
    }
  }
  return false;
}

/** Whether `rootPid`'s tree currently runs something other than shells. */
function hasRunningService(rootPid: number): boolean {
  return hasNonShellDescendant(snapshotProcessTable(), rootPid);
}

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

/** `ps -o lstart=` identity, the only portable start-time source off Linux. */
function psProcessIdentity(pid: number): string | undefined {
  if (!isValidPid(pid)) return undefined;
  try {
    const identity = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    })
      .replace(/\s+/g, ' ')
      .trim();
    return identity || undefined;
  } catch {
    // ps is unavailable; no other portable start-time source remains.
    return undefined;
  }
}

/** Canonical Linux identity from `/proc/<pid>/stat` field 22 (starttime). */
function procProcessIdentity(pid: number): string | undefined {
  if (!isValidPid(pid)) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commandStart = stat.indexOf('(');
    const commandEnd = stat.lastIndexOf(')');
    if (commandStart === -1 || commandEnd <= commandStart) return undefined;
    // Fields after the command name start with state, then ppid; starttime is
    // field 22 overall, which is index 19 after the command name.
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/);
    const startTime = fields[19];
    return startTime !== undefined && /^\d+$/.test(startTime) ? `proc:${startTime}` : undefined;
  } catch {
    return undefined;
  }
}

/** Canonical process-start identity: `/proc` starttime on Linux, `ps lstart` elsewhere. */
function processIdentity(pid: number): string | undefined {
  if (!isValidPid(pid)) return undefined;
  return process.platform === 'linux' ? procProcessIdentity(pid) : psProcessIdentity(pid);
}

/**
 * Whether `identity` names `pid` now. Lock files written before the canonical
 * `/proc` format carry a Linux `ps lstart` identity; accept those too so an
 * in-flight lock is not mistaken for a stale one during an upgrade.
 */
function processIdentityMatches(
  pid: number,
  identity: string,
  probe?: (pid: number) => string | undefined
): boolean {
  const current = (probe ?? processIdentity)(pid);
  if (current !== undefined && current === identity) return true;
  if (probe !== undefined || process.platform !== 'linux' || identity.startsWith('proc:')) {
    return false;
  }
  return psProcessIdentity(pid) === identity;
}

export {
  hasNonShellDescendant,
  hasRunningService,
  isShellCommand,
  parseProcStat,
  processIdentity,
  processIdentityMatches,
  parseProcessTable,
  snapshotProcFileSystem,
  snapshotProcessTable,
};
export type { ProcessRow };
