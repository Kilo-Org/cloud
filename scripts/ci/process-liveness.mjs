import fs from 'node:fs';
import path from 'node:path';

const ZOMBIE_STATES = new Set(['Z', 'X', 'x']);

function signalAlive(target) {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function readProcStat(pid, procRoot) {
  let stat;
  try {
    stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return { kind: 'gone' };
    return { kind: 'unreadable' };
  }
  const close = stat.lastIndexOf(')');
  if (close === -1) return { kind: 'unreadable' };
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const pgrp = Number(fields[2]);
  if (!state || !Number.isInteger(pgrp)) return { kind: 'unreadable' };
  if (ZOMBIE_STATES.has(state)) return { kind: 'zombie' };
  return { kind: 'live', pgrp };
}

export function isLiveProcess(pid, procRoot = '/proc') {
  const info = readProcStat(pid, procRoot);
  if (info.kind === 'live') return true;
  if (info.kind === 'zombie') return false;
  return signalAlive(pid);
}

export function processGroupHasLiveMember(pgid, procRoot = '/proc') {
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return signalAlive(-pgid);
  }
  let sawUnreadable = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const info = readProcStat(Number(entry), procRoot);
    if (info.kind === 'unreadable') {
      sawUnreadable = true;
      continue;
    }
    if (info.kind === 'live' && info.pgrp === pgid) return true;
  }
  return sawUnreadable ? signalAlive(-pgid) : false;
}

export function processEntryUnreadable(pid, procRoot = '/proc') {
  return readProcStat(pid, procRoot).kind === 'unreadable';
}
