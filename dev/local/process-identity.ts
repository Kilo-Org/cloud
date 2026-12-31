import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';

let cachedBootId: string | undefined | null;

function linuxProcessIdentity(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commEnd = stat.lastIndexOf(')');
    if (commEnd === -1) return undefined;
    // After the comm field: state is field 3, so starttime (field 22) is index 19.
    const startTime = stat.slice(commEnd + 2).split(' ')[19];
    if (!startTime || !/^\d+$/.test(startTime)) return undefined;
    if (cachedBootId === undefined) {
      try {
        cachedBootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        cachedBootId = null;
      }
    }
    return `proc:${cachedBootId ?? 'unknown'}:${startTime}`;
  } catch {
    return undefined;
  }
}

/**
 * Stable identity for a running process so PID reuse can be detected.
 * Prefers `/proc` on Linux (works without `procps` installed) and falls back
 * to `ps lstart` on other platforms.
 */
export function processIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const linuxIdentity = linuxProcessIdentity(pid);
  if (linuxIdentity) return linuxIdentity;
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
