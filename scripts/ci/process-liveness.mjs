import fs from 'node:fs';

const ZOMBIE_STATES = new Set(['Z', 'X', 'x']);

function readProcStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close === -1) return undefined;
    const fields = stat
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    return { state: fields[0], pgrp: Number(fields[2]) };
  } catch {
    return undefined;
  }
}

export function isLiveProcess(pid) {
  const stat = readProcStat(pid);
  return stat !== undefined && !ZOMBIE_STATES.has(stat.state);
}

export function processGroupHasLiveMember(pgid) {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readProcStat(Number(entry));
    if (stat !== undefined && !ZOMBIE_STATES.has(stat.state) && stat.pgrp === pgid) {
      return true;
    }
  }
  return false;
}
