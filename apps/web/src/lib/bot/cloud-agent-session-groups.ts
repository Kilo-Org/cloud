import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import {
  bot_request_cloud_agent_sessions,
  type BotRequestCloudAgentSession,
  type BotRequestCloudAgentSessionStatus,
} from '@kilocode/db/schema';

export type TerminalBotRequestCloudAgentSessionStatus = Extract<
  BotRequestCloudAgentSessionStatus,
  'completed' | 'failed' | 'interrupted'
>;

function isTerminalBotRequestCloudAgentSessionStatus(
  status: BotRequestCloudAgentSessionStatus
): status is TerminalBotRequestCloudAgentSessionStatus {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

type BotRequestCloudAgentSessionGroup = {
  triggerSession: BotRequestCloudAgentSession | undefined;
  sessions: BotRequestCloudAgentSession[];
};

export type BotRequestCloudAgentSessionGroupReadiness =
  | { status: 'untracked'; sessions: [] }
  | {
      status: 'waiting-for-terminal';
      sessions: BotRequestCloudAgentSession[];
      waitingSessions: BotRequestCloudAgentSession[];
    }
  | {
      status: 'waiting-for-result';
      sessions: BotRequestCloudAgentSession[];
      missingResultSessions: BotRequestCloudAgentSession[];
    }
  | {
      status: 'result-error';
      sessions: BotRequestCloudAgentSession[];
      resultErrorSessions: BotRequestCloudAgentSession[];
    }
  | {
      status: 'terminal-failure';
      sessions: BotRequestCloudAgentSession[];
      failedSessions: BotRequestCloudAgentSession[];
    }
  | { status: 'ready'; sessions: BotRequestCloudAgentSession[] };

export type BotRequestCloudAgentSessionGroupContinuation =
  | { status: 'untracked' }
  | { status: 'waiting'; sessions: BotRequestCloudAgentSession[] }
  | { status: 'already-claimed'; sessions: BotRequestCloudAgentSession[] }
  | { status: 'claimed'; sessions: BotRequestCloudAgentSession[] };

export async function getBotRequestCloudAgentSession(params: {
  botRequestId: string;
  cloudAgentSessionId: string;
}): Promise<BotRequestCloudAgentSession | undefined> {
  const [session] = await db
    .select()
    .from(bot_request_cloud_agent_sessions)
    .where(
      and(
        eq(bot_request_cloud_agent_sessions.bot_request_id, params.botRequestId),
        eq(bot_request_cloud_agent_sessions.cloud_agent_session_id, params.cloudAgentSessionId)
      )
    )
    .limit(1);

  return session;
}

export async function getBotRequestCloudAgentSessionGroup(params: {
  botRequestId: string;
  cloudAgentSessionId: string;
  spawnGroupId?: string | null;
}): Promise<BotRequestCloudAgentSessionGroup> {
  if (params.spawnGroupId) {
    const sessions = await db
      .select()
      .from(bot_request_cloud_agent_sessions)
      .where(
        and(
          eq(bot_request_cloud_agent_sessions.bot_request_id, params.botRequestId),
          eq(bot_request_cloud_agent_sessions.spawn_group_id, params.spawnGroupId)
        )
      )
      .orderBy(
        asc(bot_request_cloud_agent_sessions.callback_step),
        asc(bot_request_cloud_agent_sessions.created_at),
        asc(bot_request_cloud_agent_sessions.cloud_agent_session_id)
      );
    const triggerSession = sessions.find(
      session => session.cloud_agent_session_id === params.cloudAgentSessionId
    );
    return triggerSession
      ? { triggerSession, sessions }
      : { triggerSession: undefined, sessions: [] };
  }

  const { rows } = await db.execute<BotRequestCloudAgentSession>(sql`
    WITH t AS (
      SELECT spawn_group_id
      FROM bot_request_cloud_agent_sessions
      WHERE bot_request_id = ${params.botRequestId}
        AND cloud_agent_session_id = ${params.cloudAgentSessionId}
      LIMIT 1
    )
    SELECT s.*
    FROM bot_request_cloud_agent_sessions s
    CROSS JOIN t
    WHERE s.bot_request_id = ${params.botRequestId}
      AND (
        (t.spawn_group_id IS NOT NULL AND s.spawn_group_id = t.spawn_group_id)
        OR (
          t.spawn_group_id IS NULL
          AND s.cloud_agent_session_id = ${params.cloudAgentSessionId}
        )
      )
    ORDER BY s.callback_step ASC, s.created_at ASC, s.cloud_agent_session_id ASC
  `);
  const sessions = rows as BotRequestCloudAgentSession[];
  const triggerSession = sessions.find(
    session => session.cloud_agent_session_id === params.cloudAgentSessionId
  );
  return triggerSession
    ? { triggerSession, sessions }
    : { triggerSession: undefined, sessions: [] };
}

function evaluateGroupReadiness(
  sessions: BotRequestCloudAgentSession[]
): BotRequestCloudAgentSessionGroupReadiness {
  if (sessions.length === 0) {
    return { status: 'untracked', sessions: [] };
  }

  const waitingSessions = sessions.filter(
    session => !isTerminalBotRequestCloudAgentSessionStatus(session.status)
  );
  if (waitingSessions.length > 0) {
    return { status: 'waiting-for-terminal', sessions, waitingSessions };
  }

  const failedSessions = sessions.filter(session => session.status !== 'completed');
  if (failedSessions.length > 0) {
    return { status: 'terminal-failure', sessions, failedSessions };
  }

  const missingResultSessions = sessions.filter(
    session =>
      session.status === 'completed' && !session.final_message && !session.final_message_error
  );
  if (missingResultSessions.length > 0) {
    return { status: 'waiting-for-result', sessions, missingResultSessions };
  }

  const resultErrorSessions = sessions.filter(
    session => session.status === 'completed' && session.final_message_error
  );
  if (resultErrorSessions.length > 0) {
    return { status: 'result-error', sessions, resultErrorSessions };
  }

  return { status: 'ready', sessions };
}

export async function getBotRequestCloudAgentSessionGroupReadiness(params: {
  botRequestId: string;
  cloudAgentSessionId: string;
  spawnGroupId?: string | null;
}): Promise<BotRequestCloudAgentSessionGroupReadiness> {
  const group = await getBotRequestCloudAgentSessionGroup(params);
  if (!group.triggerSession) {
    return { status: 'untracked', sessions: [] };
  }

  return evaluateGroupReadiness(group.sessions);
}

export async function tryClaimBotRequestCloudAgentSessionGroupContinuation(params: {
  botRequestId: string;
  cloudAgentSessionId: string;
  spawnGroupId?: string | null;
}): Promise<BotRequestCloudAgentSessionGroupContinuation> {
  const group = await getBotRequestCloudAgentSessionGroup(params);
  if (!group.triggerSession) {
    return { status: 'untracked' };
  }

  const readiness = evaluateGroupReadiness(group.sessions);
  if (readiness.status === 'untracked') {
    return { status: 'untracked' };
  }
  if (readiness.status === 'waiting-for-terminal' || readiness.status === 'waiting-for-result') {
    return { status: 'waiting', sessions: group.sessions };
  }
  if (group.sessions.some(session => session.continuation_started_at)) {
    return { status: 'already-claimed', sessions: group.sessions };
  }

  const updated = await db
    .update(bot_request_cloud_agent_sessions)
    .set({ continuation_started_at: new Date().toISOString() })
    .where(
      and(
        eq(bot_request_cloud_agent_sessions.bot_request_id, params.botRequestId),
        group.triggerSession.spawn_group_id
          ? eq(
              bot_request_cloud_agent_sessions.spawn_group_id,
              group.triggerSession.spawn_group_id
            )
          : eq(
              bot_request_cloud_agent_sessions.cloud_agent_session_id,
              group.triggerSession.cloud_agent_session_id
            ),
        isNull(bot_request_cloud_agent_sessions.continuation_started_at)
      )
    )
    .returning({ id: bot_request_cloud_agent_sessions.id });

  return updated.length === group.sessions.length
    ? { status: 'claimed', sessions: group.sessions }
    : { status: 'already-claimed', sessions: group.sessions };
}

export async function claimBotRequestCloudAgentSessionGroupContinuation(params: {
  botRequestId: string;
  cloudAgentSessionId: string;
  spawnGroupId?: string | null;
}): Promise<boolean> {
  const result = await tryClaimBotRequestCloudAgentSessionGroupContinuation(params);
  return result.status === 'claimed';
}
