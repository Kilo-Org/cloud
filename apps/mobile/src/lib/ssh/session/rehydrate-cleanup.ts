import { resetSessionForwards } from '../forwards-runtime';
import { sshPackage } from '../native';
import { forgetIdleNotify } from './idle-notify';
import { live } from './live';
import { patchSession, refreshSession } from './session-store';

/**
 * A session whose socket died while nothing was listening: the app keeps its
 * screen, but nothing in it may still claim a connection.
 */
export function closeStale(id: string): void {
  const entry = live.get(id);
  if (entry !== undefined) {
    entry.nativeSessionId = null;
    entry.jumpSessionIds = [];
    entry.connecting = false;
  }
  patchSession(id, {
    phase: { kind: 'closed', reason: 'disconnected', retryable: false },
    shellId: null,
    pendingCommand: null,
  });
  refreshSession(id);
  forgetIdleNotify(id);
  void resetSessionForwards(id);
}

export function snapshotPreReadNativeIds(): Map<string, string> {
  const ids = new Map<string, string>();
  for (const entry of live.values()) {
    if (entry.nativeSessionId !== null) {
      ids.set(entry.id, entry.nativeSessionId);
    }
  }
  return ids;
}

export function closePreReadStale(
  preRead: ReadonlyMap<string, string>,
  alive?: ReadonlySet<string>
): number {
  let closed = 0;
  for (const entry of live.values()) {
    const nativeSessionId = entry.nativeSessionId;
    if (
      nativeSessionId !== null &&
      preRead.get(entry.id) === nativeSessionId &&
      alive?.has(nativeSessionId) !== true
    ) {
      closeStale(entry.id);
      closed += 1;
    }
  }
  return closed;
}

export async function stopOrphans(orphans: readonly string[]): Promise<void> {
  if (orphans.length === 0) {
    return;
  }
  try {
    const ssh = await sshPackage();
    await Promise.all(
      orphans.map(orphan =>
        ssh.stopForwardById(orphan).catch(() => {
          // The connection the listener ran on is already gone.
        })
      )
    );
  } catch {
    // Without the module there is nothing listening to stop.
  }
}
