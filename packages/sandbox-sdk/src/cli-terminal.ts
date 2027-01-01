import type { Client } from './index.js';
import type { Terminal, TerminalExit } from './terminal.js';

export type TerminalTarget = {
  sandboxId: string;
  cols: number;
  rows: number;
  cwd?: string;
  /** Attach to this terminal without waking compute. */
  terminalId?: string;
  onStarting: () => void;
};

/** Creates a terminal (waking a stopped sandbox) or attaches to an existing one without waking it. */
export async function openTerminal(client: Client, target: TerminalTarget): Promise<Terminal> {
  if (target.terminalId !== undefined) {
    return client.sandboxes.terminal(target.sandboxId, target.terminalId);
  }
  const sandbox = await client.sandboxes.get(target.sandboxId);
  const ready = sandbox.info.status === 'running' && sandbox.info.deletionState === 'active';
  if (!ready) {
    if (sandbox.info.status !== 'running') target.onStarting();
    await sandbox.waitReady({ timeoutMs: 10 * 60_000 });
  }
  return sandbox.terminals.create({
    cols: target.cols,
    rows: target.rows,
    ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
  });
}

/** Consecutive failed attempts before the command gives up. */
export const MAX_RECONNECTS = 5;
/** A connection that stayed open this long resets the consecutive-failure count. */
export const STABLE_CONNECTION_MS = 5_000;

export function nextReconnectFailureCount(
  failures: number,
  connectedAt: number | null,
  endedAt: number
): number {
  const stable = connectedAt !== null && endedAt - connectedAt >= STABLE_CONNECTION_MS;
  return (stable ? 0 : failures) + 1;
}

export function reconnectDelayMs(failures: number): number {
  return 500 * 2 ** (Math.max(1, failures) - 1);
}

/** Linux signal numbers, since the shell runs in the Linux sandbox regardless of the CLI host. */
const SANDBOX_SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGSTKFLT: 16,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPWR: 30,
  SIGSYS: 31,
};

/** A shell killed by a signal exits as the shell would: 128 + the signal number. */
export function exitStatusOf(exit: TerminalExit): number {
  if (exit.exitCode !== null) return exit.exitCode;
  const number = exit.signal === null ? undefined : SANDBOX_SIGNAL_NUMBERS[exit.signal];
  return number === undefined ? 1 : 128 + number;
}
