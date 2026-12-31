import { resetSessionForwards } from '../forwards-runtime';
import { sshPackage } from '../native';
import { forgetIdleNotify } from './idle-notify';
import { clearLiveSessionRuntime, live } from './live';
import { cancelPromptsQuietlySync, rejectHostKeyQuietlySync } from './native-teardown';
import { patchSession, refreshSession } from './session-store';

async function releasePendingRequests(
  hostKeyRequestId: string | null,
  promptsRequestId: string | null
): Promise<void> {
  if (hostKeyRequestId === null && promptsRequestId === null) {
    return;
  }
  try {
    const ssh = await sshPackage();
    if (hostKeyRequestId !== null) {
      rejectHostKeyQuietlySync(ssh, hostKeyRequestId);
    }
    if (promptsRequestId !== null) {
      cancelPromptsQuietlySync(ssh, promptsRequestId);
    }
  } catch {
    // Build without the native SSH module: no native request is left waiting.
  }
}

/**
 * A session whose socket died while nothing was listening: the app keeps its
 * screen, but nothing in it may still claim a connection.
 */
export async function closeStale(id: string): Promise<void> {
  const entry = live.get(id);
  const hostKeyRequestId = entry?.hostKey?.requestId ?? null;
  const promptsRequestId = entry?.prompts?.requestId ?? null;
  if (entry !== undefined) {
    clearLiveSessionRuntime(entry);
  }
  patchSession(id, {
    phase: { kind: 'closed', reason: 'disconnected', retryable: false },
    shellId: null,
    pendingCommand: null,
  });
  refreshSession(id);
  forgetIdleNotify(id);
  void resetSessionForwards(id);
  await releasePendingRequests(hostKeyRequestId, promptsRequestId);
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

export async function closePreReadStale(
  preRead: ReadonlyMap<string, string>,
  alive?: ReadonlySet<string>
): Promise<number> {
  const staleIds: string[] = [];
  for (const entry of live.values()) {
    const nativeSessionId = entry.nativeSessionId;
    if (
      nativeSessionId !== null &&
      preRead.get(entry.id) === nativeSessionId &&
      alive?.has(nativeSessionId) !== true
    ) {
      staleIds.push(entry.id);
    }
  }
  await Promise.all(staleIds.map(id => closeStale(id)));
  return staleIds.length;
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
