import type { Env } from './env';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import {
  SessionStatusSchema,
  type SessionEventPayload,
  type SessionEventV2Row,
} from './types/user-connection-protocol';

export type SessionEventDbRow = {
  session_id: string;
  created_at: string | Date;
  updated_at: string | Date;
  title: string | null;
  created_on_platform: string | null;
  organization_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  parent_session_id: string | null;
  cloud_agent_worktree_id: string | null;
  status: string | null;
  status_updated_at: string | Date | null;
};

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoString(value: string | Date | null): string | null {
  return value === null ? null : toIsoString(value);
}

export function mapSessionEventRow(row: SessionEventDbRow): SessionEventV2Row {
  return {
    source: 'v2',
    sessionId: row.session_id,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    title: row.title,
    createdOnPlatform: row.created_on_platform,
    organizationId: row.organization_id,
    gitUrl: row.git_url,
    gitBranch: row.git_branch,
    parentSessionId: row.parent_session_id,
    worktreeId: row.cloud_agent_worktree_id ?? null,
    status: SessionStatusSchema.nullable().parse(row.status),
    statusUpdatedAt: toNullableIsoString(row.status_updated_at),
  };
}

/** The part of a Worker invocation context a session-event notification needs. */
export type SessionEventExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export function notifyUserSessionEvent(
  env: Env,
  kiloUserId: string,
  event: SessionEventPayload,
  ctx?: SessionEventExecutionContext,
  retireSession?: true
): void {
  const notify = async () => {
    const session =
      'session' in event.data
        ? event.data.session
        : event.type === 'session.deleted'
          ? event.data
          : undefined;
    const events: SessionEventPayload[] = [event];
    if (session?.parentSessionId === null && session.worktreeId) {
      events.push({ type: 'workspace.updated', data: { worktreeId: session.worktreeId } });
    }
    for (const notification of events) {
      try {
        const stub = getUserConnectionDO(env, { kiloUserId });
        if (retireSession && notification === event) {
          await stub.notifySessionEvent(notification, retireSession);
        } else {
          await stub.notifySessionEvent(notification);
        }
      } catch (error) {
        console.error('Failed to notify session event (non-fatal)', {
          event: notification.type,
          ...('session' in notification.data
            ? { sessionId: notification.data.session.sessionId }
            : notification.type === 'cloud.roster.changed'
              ? { organizationId: notification.data.organizationId }
              : 'sessionId' in notification.data
                ? { sessionId: notification.data.sessionId }
                : 'cloudAgentSessionId' in notification.data
                  ? { sessionId: notification.data.cloudAgentSessionId }
                  : { worktreeId: notification.data.worktreeId }),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const promise = notify();
  if (ctx) {
    ctx.waitUntil(promise);
  }
}
