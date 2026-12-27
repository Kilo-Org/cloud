import { setTimeout as delay } from 'node:timers/promises';

export function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

export type StopProcessGroupOptions = {
  termTimeoutMs?: number;
  killTimeoutMs?: number;
  pollMs?: number;
};

export async function stopProcessGroup(
  pid: number,
  leaderExited: Promise<void>,
  { termTimeoutMs = 5_000, killTimeoutMs = 2_000, pollMs = 50 }: StopProcessGroupOptions = {}
): Promise<void> {
  const deadline = Date.now() + termTimeoutMs;
  if (processGroupAlive(pid)) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // The group exited between the check and the signal.
    }
  }
  await Promise.race([leaderExited, delay(termTimeoutMs)]);
  while (processGroupAlive(pid) && Date.now() < deadline) {
    await delay(pollMs);
  }
  if (processGroupAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The group exited between the check and the signal.
    }
    const killDeadline = Date.now() + killTimeoutMs;
    while (processGroupAlive(pid) && Date.now() < killDeadline) {
      await delay(pollMs);
    }
  }
  if (processGroupAlive(pid)) {
    throw new Error(`process group ${pid} is still running after SIGKILL`);
  }
}
