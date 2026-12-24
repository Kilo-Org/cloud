import type * as SshPackage from '../../../../modules/kilo-ssh/src';

type SshModule = typeof SshPackage;
type ForwardInfo = SshPackage.ForwardInfo;
type SessionInfo = SshPackage.SessionInfo;

let activeClear: Promise<void> | null = null;
let activeClearId = 0;
const inFlightConnects = new Set<Promise<unknown>>();

/**
 * Serializes an SSH teardown pass onto the active clear barrier so new
 * connection attempts and rehydration wait for native cleanup to settle before
 * touching the native registry. Never rejects.
 */
export function enqueueSshClear(task: () => Promise<void>): Promise<void> {
  const previous = activeClear;
  activeClearId += 1;
  const clearId = activeClearId;
  const run: Promise<void> = (async () => {
    try {
      await (previous ?? Promise.resolve());
      try {
        await task();
      } catch {
        // Teardown is best-effort and must never surface an unhandled rejection.
      }
    } finally {
      if (activeClearId === clearId) {
        activeClear = null;
      }
    }
  })();
  activeClear = run;
  return run;
}

/**
 * Tracks an in-flight native `connect` / `connectVia` promise so teardown can
 * wait (bounded) for it to settle before sweeping the native registry.
 */
export function trackInFlightConnect<T>(promise: Promise<T>): Promise<T> {
  inFlightConnects.add(promise);
  const untrack = async (): Promise<void> => {
    try {
      await promise;
    } catch {
      // Rejection is handled by the caller awaiting `promise`.
    } finally {
      inFlightConnects.delete(promise);
    }
  };
  void untrack();
  return promise;
}

/**
 * Waits up to `timeoutMs` for tracked in-flight native connect attempts to
 * settle, repeating while new connects are added. Any connect that outlives
 * this cap is still closed by `abandonOpened` when its attempt settles.
 */
export function drainInFlightConnects(timeoutMs = 2000): Promise<boolean> {
  return drainInFlightRound(Date.now() + timeoutMs);
}

async function drainInFlightRound(deadline: number): Promise<boolean> {
  if (inFlightConnects.size === 0) {
    return true;
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return false;
  }
  const pending = Promise.allSettled(inFlightConnects);
  const { promise: timeout, resolve } = Promise.withResolvers<undefined>();
  const timerId = setTimeout(() => {
    resolve(undefined);
  }, remaining);
  try {
    await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timerId);
  }
  return drainInFlightRound(deadline);
}

/** Waits for any in-flight SSH teardown pass to finish before reading or opening native sessions. */
export async function waitForSshClear(): Promise<void> {
  const current = activeClear;
  if (current === null) {
    return;
  }
  await current;
  await waitForSshClear();
}

/**
 * Orders native sessions so target connections disconnect before the jump hops
 * they tunnel through.
 */
function orderSessionsForDisconnect(sessions: readonly SessionInfo[]): string[] {
  const byId = new Map(sessions.map(session => [session.sessionId, session]));
  const dependentCounts = new Map<string, number>();
  for (const sessionId of byId.keys()) {
    dependentCounts.set(sessionId, 0);
  }
  for (const session of byId.values()) {
    const via = session.viaSessionId;
    if (via !== null && via !== session.sessionId && byId.has(via)) {
      dependentCounts.set(via, (dependentCounts.get(via) ?? 0) + 1);
    }
  }

  const ordered: string[] = [];
  const emitted = new Set<string>();
  const queue: string[] = [];
  for (const [sessionId, count] of dependentCounts) {
    if (count === 0) {
      queue.push(sessionId);
    }
  }

  let index = 0;
  while (index < queue.length) {
    const sessionId = queue[index];
    index += 1;
    if (sessionId !== undefined && !emitted.has(sessionId)) {
      emitted.add(sessionId);
      ordered.push(sessionId);
      const via = byId.get(sessionId)?.viaSessionId ?? null;
      if (via !== null && via !== sessionId && byId.has(via)) {
        const remaining = (dependentCounts.get(via) ?? 0) - 1;
        dependentCounts.set(via, remaining);
        if (remaining === 0 && !emitted.has(via)) {
          queue.push(via);
        }
      }
    }
  }

  // Malformed cyclic references still disconnect every unique session once.
  for (const sessionId of byId.keys()) {
    if (!emitted.has(sessionId)) {
      ordered.push(sessionId);
    }
  }
  return ordered;
}

export function closeShellQuietlySync(ssh: SshModule, shellId: string): void {
  try {
    ssh.closeShell(shellId);
  } catch {
    // Shell already closed or native method unavailable.
  }
}

export function rejectHostKeyQuietlySync(ssh: SshModule, requestId: string): void {
  try {
    ssh.answerHostKey(requestId, false);
  } catch {
    // Host-key request already answered or native method unavailable.
  }
}

export function cancelPromptsQuietlySync(ssh: SshModule, requestId: string): void {
  try {
    ssh.answerPrompts(requestId, null);
  } catch {
    // Keyboard-interactive request already answered or native method unavailable.
  }
}

export async function disconnectQuietly(ssh: SshModule, sessionId: string): Promise<boolean> {
  try {
    await ssh.disconnect(sessionId);
    return true;
  } catch {
    // Connection already gone or native disconnect failed; never stop remaining cleanup.
    return false;
  }
}

/** Disconnects native session ids in order (target before jump hops), never throwing. */
export function disconnectSequentially(
  ssh: SshModule,
  sessionIds: readonly string[],
  succeeded?: Set<string>
): Promise<void> {
  const step = async (index: number): Promise<void> => {
    const sessionId = sessionIds[index];
    if (sessionId === undefined) {
      return;
    }
    if (await disconnectQuietly(ssh, sessionId)) {
      succeeded?.add(sessionId);
    }
    await step(index + 1);
  };
  return step(0);
}

async function closeSftpQuietly(ssh: SshModule, sftpId: string): Promise<boolean> {
  try {
    await ssh.closeSftp(sftpId);
    return true;
  } catch {
    // SFTP channel already closed or native method unavailable.
    return false;
  }
}

async function stopForwardQuietly(ssh: SshModule, forwardId: string): Promise<boolean> {
  try {
    await ssh.stopForwardById(forwardId);
    return true;
  } catch {
    // Forward listener already gone or native method unavailable.
    return false;
  }
}

/**
 * Best-effort disconnection of native SSH sessions, shells, SFTP channels, and
 * port forwards. Never throws, and a failure on one handle never skips the rest.
 */
export async function disconnectNativeSessions(
  sessions: readonly SessionInfo[],
  forwards: readonly ForwardInfo[],
  ssh: SshModule
): Promise<boolean> {
  const sessionIds = new Set(sessions.map(session => session.sessionId));
  const forwardIds = new Set<string>();
  for (const forward of forwards) {
    forwardIds.add(forward.forwardId);
  }
  const sftpIds = new Set<string>();
  for (const session of sessions) {
    for (const forwardId of session.forwardIds) {
      forwardIds.add(forwardId);
    }
    for (const shellId of session.shellIds) {
      closeShellQuietlySync(ssh, shellId);
    }
    for (const sftpId of session.sftpIds) {
      sftpIds.add(sftpId);
    }
  }

  const forwardResults: boolean[] = [];
  const sftpResults: boolean[] = [];
  await Promise.all([
    ...[...forwardIds].map(async forwardId => {
      forwardResults.push(await stopForwardQuietly(ssh, forwardId));
    }),
    ...[...sftpIds].map(async sftpId => {
      sftpResults.push(await closeSftpQuietly(ssh, sftpId));
    }),
  ]);
  const forwardsStopped = forwardResults.every(Boolean);
  const sftpsClosed = sftpResults.every(Boolean);

  let forwardsVerified = false;
  if (forwardIds.size === 0) {
    forwardsVerified = true;
  } else if (forwardsStopped) {
    try {
      const remainingForwards = await ssh.listForwards();
      forwardsVerified = !remainingForwards.some(forward => forwardIds.has(forward.forwardId));
    } catch {
      forwardsVerified = false;
    }
  }

  let sessionsVerified = true;
  if (sessionIds.size > 0) {
    const succeeded = new Set<string>();
    const ordered = orderSessionsForDisconnect(sessions);
    await disconnectSequentially(ssh, ordered, succeeded);
    if (ordered.some(sessionId => !succeeded.has(sessionId))) {
      sessionsVerified = false;
    } else {
      try {
        const remaining = await ssh.listSessions();
        sessionsVerified = !remaining.some(session => sessionIds.has(session.sessionId));
      } catch {
        sessionsVerified = false;
      }
    }
  }

  return forwardsStopped && sftpsClosed && forwardsVerified && sessionsVerified;
}
