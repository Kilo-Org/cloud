import * as z from 'zod';
import { clientKiloSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { cloudSessionMetadataSchema } from '@kilocode/cloud-agent-sdk/schemas';
import { localSessionSyncSchema, type LocalSession } from './local-session';
import { localSessionRequestSchema } from './local-session-request';

/**
 * Local sessions are kept per tab in `sessionStorage`, so a reload during a
 * create can send the same request again. Closing the tab drops them.
 */
export function localSessionsStorageKey(userId: string, organizationId: string | null): string {
  return `cloud-agent:local-sessions:${userId}:${organizationId ?? 'personal'}`;
}

const storedLocalSessionSchema = z.object({
  kiloSessionId: clientKiloSessionIdSchema,
  operationKey: z.uuid(),
  organizationId: z.string().nullable(),
  worktreeId: z.string().nullable(),
  request: localSessionRequestSchema,
  repository: z.string(),
  branch: z.string().nullable(),
  composer: z
    .object({
      mode: z.string(),
      model: z.string(),
      variant: z.string().nullable(),
      runtimeAgents: cloudSessionMetadataSchema.shape.runtimeAgents,
    })
    .nullable(),
  firstMessage: z
    .object({ id: z.string(), prompt: z.string(), attachmentNames: z.array(z.string()) })
    .nullable(),
  createdAt: z.string(),
  sync: localSessionSyncSchema,
});

export function readStoredLocalSessions(key: string): LocalSession[] {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    const sessions: LocalSession[] = [];
    for (const entry of parsed) {
      const session = storedLocalSessionSchema.safeParse(entry);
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
