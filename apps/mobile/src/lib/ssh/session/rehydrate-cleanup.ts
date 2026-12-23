import { resetSessionForwards } from '../forwards-runtime';
import { sshPackage } from '../native';
import { forgetIdleNotify } from './idle-notify';
import { live } from './live';
import { patchSession } from './session-store';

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
    nativeSessionId: null,
    pendingCommand: null,
  });
  forgetIdleNotify(id);
  void resetSessionForwards(id);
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
