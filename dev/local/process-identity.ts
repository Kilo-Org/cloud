import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';

/**
 * Stable identity for a live PID: the process start time, so a recycled PID is
 * not mistaken for the original owner. Prefer `ps` for a human-readable value,
 * and fall back to Linux procfs because minimal containers may not ship `ps`.
 */
export function processIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const identity = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
    })
      .replace(/\s+/g, ' ')
      .trim();
    if (identity) return identity;
  } catch {
    // Minimal containers may not ship `ps`; fall back to procfs below.
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 22 (starttime) follows the parenthesized command name, which can
    // itself contain spaces or parentheses.
    const fields = stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(/\s+/);
    const startTime = fields[19];
    if (startTime && /^\d+$/.test(startTime)) return `proc-start:${startTime}`;
  } catch {
    // Non-Linux hosts have no procfs.
  }
  return undefined;
}
