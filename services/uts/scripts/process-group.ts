import { setTimeout as delay } from 'node:timers/promises';
import { processGroupHasLiveMember } from '../../../scripts/ci/process-liveness.mjs';

export function processGroupAlive(pid: number, procRoot = '/proc'): boolean {
  return processGroupHasLiveMember(pid, procRoot);
}

export type StopProcessGroupOptions = {
  termTimeoutMs?: number;
  killTimeoutMs?: number;
  pollMs?: number;
  procRoot?: string;
};

export async function stopProcessGroup(
  pid: number,
  leaderExited: Promise<void>,
  {
    termTimeoutMs = 5_000,
    killTimeoutMs = 2_000,
    pollMs = 50,
    procRoot = '/proc',
  }: StopProcessGroupOptions = {}
): Promise<void> {
  const deadline = Date.now() + termTimeoutMs;
  if (processGroupAlive(pid, procRoot)) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // The group exited between the check and the signal.
    }
  }
  let termTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      leaderExited,
      new Promise<void>(resolve => {
        termTimer = setTimeout(resolve, termTimeoutMs);
      }),
    ]);
  } finally {
    if (termTimer !== undefined) clearTimeout(termTimer);
  }
  while (processGroupAlive(pid, procRoot) && Date.now() < deadline) {
    await delay(pollMs);
  }
  if (processGroupAlive(pid, procRoot)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The group exited between the check and the signal.
    }
    const killDeadline = Date.now() + killTimeoutMs;
    while (processGroupAlive(pid, procRoot) && Date.now() < killDeadline) {
      await delay(pollMs);
    }
  }
  if (processGroupAlive(pid, procRoot)) {
    throw new Error(`process group ${pid} is still running after SIGKILL`);
  }
}
