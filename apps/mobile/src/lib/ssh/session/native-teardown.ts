import type * as SshPackage from '../../../../modules/kilo-ssh/src';

type SshModule = typeof SshPackage;
type ForwardInfo = SshPackage.ForwardInfo;
type SessionInfo = SshPackage.SessionInfo;

let activeClear: Promise<void> | null = null;
let activeClearId = 0;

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
      if (previous !== null) {
        await previous;
      }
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
  const referencedAsHop = new Set<string>();
  for (const session of sessions) {
    if (session.viaSessionId !== null) {
      referencedAsHop.add(session.viaSessionId);
    }
  }
  const ordered: string[] = [];
  const visited = new Set<string>();

  const visit = (sessionId: string): void => {
    if (visited.has(sessionId)) {
      return;
    }
    visited.add(sessionId);
    ordered.push(sessionId);
    const via = byId.get(sessionId)?.viaSessionId ?? null;
    if (via !== null && byId.has(via)) {
      visit(via);
    }
  };

  for (const session of sessions) {
    if (!referencedAsHop.has(session.sessionId)) {
      visit(session.sessionId);
    }
  }
  for (const session of sessions) {
    visit(session.sessionId);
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

export async function disconnectQuietly(ssh: SshModule, sessionId: string): Promise<void> {
  try {
    await ssh.disconnect(sessionId);
  } catch {
    // Connection already gone or native disconnect failed; never stop remaining cleanup.
  }
}

/** Disconnects native session ids in order (target before jump hops), never throwing. */
export async function disconnectSequentially(
  ssh: SshModule,
  sessionIds: readonly string[],
  index = 0
): Promise<void> {
  const sessionId = sessionIds[index];
  if (sessionId === undefined) {
    return;
  }
  await disconnectQuietly(ssh, sessionId);
  await disconnectSequentially(ssh, sessionIds, index + 1);
}

async function closeSftpQuietly(ssh: SshModule, sftpId: string): Promise<void> {
  try {
    await ssh.closeSftp(sftpId);
  } catch {
    // SFTP channel already closed or native method unavailable.
  }
}

async function stopForwardQuietly(ssh: SshModule, forwardId: string): Promise<void> {
  try {
    await ssh.stopForwardById(forwardId);
  } catch {
    // Forward listener already gone or native method unavailable.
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
): Promise<void> {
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

  await Promise.all([
    ...[...forwardIds].map(forwardId => stopForwardQuietly(ssh, forwardId)),
    ...[...sftpIds].map(sftpId => closeSftpQuietly(ssh, sftpId)),
  ]);

  await disconnectSequentially(ssh, orderSessionsForDisconnect(sessions));
}
