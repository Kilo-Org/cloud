import { localSessionSchema, type LocalSession } from './local-session';

const LOCAL_SESSIONS_STORAGE_PREFIX = 'cloud-agent:local-sessions:';

/**
 * Local sessions are kept per tab in `sessionStorage`, so a reload during a
 * create can send the same request again. Closing the tab drops them.
 */
export function localSessionsStorageKey(userId: string, organizationId: string | null): string {
  return `${LOCAL_SESSIONS_STORAGE_PREFIX}${userId}:${organizationId ?? 'personal'}`;
}

export function readStoredLocalSessions(key: string): LocalSession[] {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    const sessions: LocalSession[] = [];
    for (const entry of parsed) {
      const session = localSessionSchema.safeParse(entry);
      if (session.success) sessions.push(session.data);
    }
    return sessions;
  } catch {
    return [];
  }
}

export function writeStoredLocalSessions(key: string, sessions: readonly LocalSession[]): void {
  try {
    const kept = sessions.filter(session => session.sync.state !== 'synced');
    if (kept.length === 0) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(kept));
  } catch {
    // Storage can be full or blocked; the session still syncs in this page.
  }
}

/** Drops every stored local session in this tab, across accounts and organizations. */
export function clearStoredLocalSessions(): void {
  try {
    const storage = window.sessionStorage;
    if (!storage) return;
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(LOCAL_SESSIONS_STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage can be blocked; navigation still signs the browser out.
  }
}
