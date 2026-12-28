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

export function toNullableIsoString(value: string | Date | null): string | null {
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
    const send = async (notification: SessionEventPayload, retire?: true) => {
      try {
        const stub = getUserConnectionDO(env, { kiloUserId });
        if (retire) {
          return await stub.notifySessionEvent(notification, retire);
        }
        return await stub.notifySessionEvent(notification);
      } catch (error) {
        console.error('Failed to notify session event (non-fatal)', {
          event: notification.type,
          ...('session' in notification.data
            ? { sessionId: notification.data.session.sessionId }
            : 'sessionId' in notification.data
              ? { sessionId: notification.data.sessionId }
              : 'cloudAgentSessionId' in notification.data
                ? { sessionId: notification.data.cloudAgentSessionId }
                : { worktreeId: notification.data.worktreeId }),
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    };

    const primary = await send(event, retireSession ? true : undefined);
    if (session?.parentSessionId !== null || !session.worktreeId) return;

    // An organization-scoped session must not leak a derived unscoped workspace
    // update when its primary event was refused or reached no socket.
    if (session.organizationId !== null && !(primary && primary.delivered > 0)) return;
    await send({
      type: 'workspace.updated',
      data: {
        worktreeId: session.worktreeId,
        ...(session.organizationId !== null && { organizationId: session.organizationId }),
      },
    });
  };

  const promise = notify();
  if (ctx) {
    ctx.waitUntil(promise);
  }
}
