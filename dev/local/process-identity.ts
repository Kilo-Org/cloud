import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

function linuxProcessIdentity(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // Field 22 of proc(5) stat is the process start time in clock ticks since boot.
    const startTime = fields[19];
    if (!startTime) return undefined;
    let bootId = '';
    try {
      bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      // Without a boot id the start time still distinguishes PID reuse within a boot.
    }
    return `linux:${bootId}:${startTime}`;
  } catch {
    return undefined;
  }
}

function psProcessIdentity(pid: number): string | undefined {
  try {
    return (
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
      })
        .replace(/\s+/g, ' ')
        .trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/** Stable per-process identity used to detect PID reuse across lock claims. */
export function processIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return linuxProcessIdentity(pid) ?? psProcessIdentity(pid);
}
