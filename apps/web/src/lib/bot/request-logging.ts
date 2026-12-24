import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { and, eq, sql } from 'drizzle-orm';
import { after } from 'next/server';
import {
  bot_request_cloud_agent_sessions,
  bot_requests,
  type BotRequestStatus,
  type BotRequestStep,
} from '@kilocode/db/schema';
import type { TerminalBotRequestCloudAgentSessionStatus } from '@/lib/bot/cloud-agent-session-groups';

type CreateBotRequestParams = {
  createdBy: string;
  organizationId: string | null;
  platformIntegrationId: string;
  platform: string;
  platformThreadId: string;
  platformMessageId: string;
  platformUserId: string;
  userMessage: string;
  modelUsed: string | undefined;
};

/**
 * Insert a pending bot_requests row at the start of message handling.
 * Throws on DB failure so the caller can capture context-rich Sentry
 * events and surface a user-facing error — the callback pipeline depends
 * on this row existing, so a silent failure here would drop the result.
 */
export async function createBotRequest(params: CreateBotRequestParams): Promise<string> {
  const [row] = await db
    .insert(bot_requests)
    .values({
      created_by: params.createdBy,
      organization_id: params.organizationId,
      platform_integration_id: params.platformIntegrationId,
      platform: params.platform,
      platform_thread_id: params.platformThreadId,
      platform_message_id: params.platformMessageId,
      platform_user_id: params.platformUserId,
      user_message: params.userMessage,
      model_used: params.modelUsed ?? null,
      status: 'pending',
    })
    .returning({ id: bot_requests.id });

  if (!row) {
    throw new Error('createBotRequest: insert returned no row');
  }

  return row.id;
}

type UpdateBotRequestParams = {
  status?: BotRequestStatus;
  errorMessage?: string;
  modelUsed?: string;
  steps?: BotRequestStep[];
  responseTimeMs?: number;
};

type RecordBotRequestCloudAgentSessionParams = {
  botRequestId: string;
  spawnGroupId: string;
  cloudAgentSessionId: string;
  kiloSessionId?: string;
  mode?: 'code' | 'ask';
  githubRepo?: string;
  gitlabProject?: string;
  callbackStep?: number;
};

type MarkBotRequestCloudAgentSessionTerminalParams = {
  botRequestId: string;
  cloudAgentSessionId: string;
  status: TerminalBotRequestCloudAgentSessionStatus;
  executionId?: string;
  kiloSessionId?: string;
  errorMessage?: string;
  terminalAt?: string;
  finalMessage?: string;
  resultError?: string;
  fetchedAt?: string;
};

type RecordBotRequestCloudAgentSessionResultParams = {
  botRequestId: string;
  cloudAgentSessionId: string;
  finalMessage: string;
  resultError?: string;
  fetchedAt?: string;
};

type RecordBotRequestCloudAgentSessionResultErrorParams = {
  botRequestId: string;
  cloudAgentSessionId: string;
  errorMessage: string;
};

const MAX_FINAL_MESSAGE_ERROR_LENGTH = 4000;

function truncateFinalMessageError(errorMessage: string): string {
  if (errorMessage.length <= MAX_FINAL_MESSAGE_ERROR_LENGTH) {
    return errorMessage;
  }

  return errorMessage.slice(0, MAX_FINAL_MESSAGE_ERROR_LENGTH);
}

async function performUpdate(id: string, params: UpdateBotRequestParams): Promise<void> {
  try {
    await db
      .update(bot_requests)
      .set({
        ...(params.status !== undefined && { status: params.status }),
        ...(params.errorMessage !== undefined && { error_message: params.errorMessage }),
        ...(params.modelUsed !== undefined && { model_used: params.modelUsed }),
        ...(params.steps !== undefined && { steps: params.steps }),
        ...(params.responseTimeMs !== undefined && { response_time_ms: params.responseTimeMs }),
      })
      .where(eq(bot_requests.id, id));
  } catch (error) {
    captureException(error, { tags: { component: 'bot-request-log', op: 'update' } });
  }
}

type PendingBotRequestUpdate = {
  params: UpdateBotRequestParams;
  active: boolean;
};

const pendingBotRequestUpdates = new Map<string, PendingBotRequestUpdate>();

function mergeBotRequestUpdateParams(
  target: UpdateBotRequestParams,
  params: UpdateBotRequestParams
): void {
  if (params.status !== undefined) target.status = params.status;
  if (params.errorMessage !== undefined) target.errorMessage = params.errorMessage;
  if (params.modelUsed !== undefined) target.modelUsed = params.modelUsed;
  if (params.steps !== undefined) target.steps = params.steps;
  if (params.responseTimeMs !== undefined) target.responseTimeMs = params.responseTimeMs;
}

function hasBotRequestUpdateParams(params: UpdateBotRequestParams): boolean {
  return (
    params.status !== undefined ||
    params.errorMessage !== undefined ||
    params.modelUsed !== undefined ||
    params.steps !== undefined ||
    params.responseTimeMs !== undefined
  );
}

async function flushBotRequestUpdates(id: string, state: PendingBotRequestUpdate): Promise<void> {
  try {
    while (hasBotRequestUpdateParams(state.params)) {
      const params = state.params;
      state.params = {};
      await performUpdate(id, params);
    }
  } finally {
    // Only remove the entry if it is still ours; a patch arriving during the
    // final update is either drained above or dropped here on error.
    if (pendingBotRequestUpdates.get(id) === state) {
      pendingBotRequestUpdates.delete(id);
    }
  }
}

/**
 * Schedule an update to an existing bot_requests row via `after()`.
 * The write is deferred so it never blocks bot message processing.
 * Multiple patches for the same row are coalesced and serialized per id so
 * concurrent `after()` callbacks never contend on the same row.
 */
export function updateBotRequest(id: string, params: UpdateBotRequestParams): void {
  let state = pendingBotRequestUpdates.get(id);
  if (!state) {
    state = { params: {}, active: false };
    pendingBotRequestUpdates.set(id, state);
  }

  mergeBotRequestUpdateParams(state.params, params);
  if (state.active) {
    return;
  }

  state.active = true;
  try {
    after(() => flushBotRequestUpdates(id, state));
  } catch (error) {
    if (pendingBotRequestUpdates.get(id) === state) {
      pendingBotRequestUpdates.delete(id);
    }
    throw error;
  }
}

const RECORD_BOT_REQUEST_CLOUD_AGENT_SESSION_ATTEMPTS = 2;
const RECORD_BOT_REQUEST_CLOUD_AGENT_SESSION_RETRY_DELAY_MS = 100;

function waitForSessionInsertRetry(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function insertBotRequestCloudAgentSession(
  params: RecordBotRequestCloudAgentSessionParams
): Promise<void> {
  await db
    .insert(bot_request_cloud_agent_sessions)
    .values({
      bot_request_id: params.botRequestId,
      spawn_group_id: params.spawnGroupId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      kilo_session_id: params.kiloSessionId ?? null,
      mode: params.mode ?? null,
      github_repo: params.githubRepo ?? null,
      gitlab_project: params.gitlabProject ?? null,
      callback_step: params.callbackStep ?? 0,
    })
    .onConflictDoUpdate({
      target: bot_request_cloud_agent_sessions.cloud_agent_session_id,
      set: {
        bot_request_id: params.botRequestId,
        spawn_group_id: params.spawnGroupId,
        ...(params.kiloSessionId !== undefined && { kilo_session_id: params.kiloSessionId }),
        ...(params.mode !== undefined && { mode: params.mode }),
        ...(params.githubRepo !== undefined && { github_repo: params.githubRepo }),
        ...(params.gitlabProject !== undefined && { gitlab_project: params.gitlabProject }),
        ...(params.callbackStep !== undefined && { callback_step: params.callbackStep }),
      },
    });
}

/**
 * Persist the child Cloud Agent session link synchronously so callbacks can
 * correlate immediately. The callback route only recognizes tracked child
 * sessions, so a transient insert failure is retried once and persistent
 * failures propagate to the caller instead of leaving the request pending.
 */
export async function recordBotRequestCloudAgentSession(
  params: RecordBotRequestCloudAgentSessionParams
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await insertBotRequestCloudAgentSession(params);
      return;
    } catch (error) {
      if (attempt >= RECORD_BOT_REQUEST_CLOUD_AGENT_SESSION_ATTEMPTS) {
        captureException(error, {
          tags: { component: 'bot-request-log', op: 'record-child-session' },
          extra: {
            botRequestId: params.botRequestId,
            spawnGroupId: params.spawnGroupId,
            cloudAgentSessionId: params.cloudAgentSessionId,
          },
        });
        throw error;
      }
      await waitForSessionInsertRetry(RECORD_BOT_REQUEST_CLOUD_AGENT_SESSION_RETRY_DELAY_MS);
    }
  }
}

export async function markBotRequestCloudAgentSessionTerminalStrict(
  params: MarkBotRequestCloudAgentSessionTerminalParams
): Promise<boolean> {
  const resultError = params.resultError ? truncateFinalMessageError(params.resultError) : null;
  const resultFetchCondition = sql`
    ${bot_request_cloud_agent_sessions.final_message} IS NULL
    AND ${bot_request_cloud_agent_sessions.final_message_error} IS NULL
  `;
  const [row] = await db
    .update(bot_request_cloud_agent_sessions)
    .set({
      status: params.status,
      terminal_at: params.terminalAt ?? new Date().toISOString(),
      error_message: params.errorMessage ?? null,
      ...(params.executionId !== undefined && { execution_id: params.executionId }),
      ...(params.kiloSessionId !== undefined && { kilo_session_id: params.kiloSessionId }),
      ...(params.finalMessage !== undefined && {
        final_message: sql<string>`
          CASE WHEN ${resultFetchCondition}
          THEN ${params.finalMessage}::text
          ELSE ${bot_request_cloud_agent_sessions.final_message}
          END
        `,
        final_message_fetched_at: sql<string | null>`
          CASE WHEN ${resultFetchCondition}
          THEN ${params.fetchedAt ?? new Date().toISOString()}::timestamptz
          ELSE ${bot_request_cloud_agent_sessions.final_message_fetched_at}
          END
        `,
        final_message_error: sql<string | null>`
          CASE WHEN ${resultFetchCondition}
          THEN ${resultError}::text
          ELSE ${bot_request_cloud_agent_sessions.final_message_error}
          END
        `,
      }),
    })
    .where(
      and(
        eq(bot_request_cloud_agent_sessions.bot_request_id, params.botRequestId),
        eq(bot_request_cloud_agent_sessions.cloud_agent_session_id, params.cloudAgentSessionId)
      )
    )
    .returning({ id: bot_request_cloud_agent_sessions.id });

  return Boolean(row);
}

export async function markBotRequestCloudAgentSessionTerminal(
  params: MarkBotRequestCloudAgentSessionTerminalParams
): Promise<void> {
  try {
    await markBotRequestCloudAgentSessionTerminalStrict(params);
  } catch (error) {
    captureException(error, {
      tags: { component: 'bot-request-log', op: 'mark-child-session-terminal' },
      extra: {
        botRequestId: params.botRequestId,
        cloudAgentSessionId: params.cloudAgentSessionId,
        status: params.status,
      },
    });
  }
}

export async function recordBotRequestCloudAgentSessionResultStrict(
  params: RecordBotRequestCloudAgentSessionResultParams
): Promise<boolean> {
  const [row] = await db
    .update(bot_request_cloud_agent_sessions)
    .set({
      final_message: params.finalMessage,
      final_message_fetched_at: params.fetchedAt ?? new Date().toISOString(),
      final_message_error: params.resultError
        ? truncateFinalMessageError(params.resultError)
        : null,
    })
    .where(
      and(
        eq(bot_request_cloud_agent_sessions.bot_request_id, params.botRequestId),
        eq(bot_request_cloud_agent_sessions.cloud_agent_session_id, params.cloudAgentSessionId)
      )
    )
    .returning({ id: bot_request_cloud_agent_sessions.id });

  return Boolean(row);
}

export async function recordBotRequestCloudAgentSessionResult(
  params: RecordBotRequestCloudAgentSessionResultParams
): Promise<void> {
  try {
    await recordBotRequestCloudAgentSessionResultStrict(params);
  } catch (error) {
    captureException(error, {
      tags: { component: 'bot-request-log', op: 'record-child-session-result' },
      extra: {
        botRequestId: params.botRequestId,
        cloudAgentSessionId: params.cloudAgentSessionId,
      },
    });
  }
}

export async function recordBotRequestCloudAgentSessionResultErrorStrict(
  params: RecordBotRequestCloudAgentSessionResultErrorParams
): Promise<boolean> {
  const [row] = await db
    .update(bot_request_cloud_agent_sessions)
    .set({
      final_message: null,
      final_message_fetched_at: null,
      final_message_error: truncateFinalMessageError(params.errorMessage),
    })
    .where(
      and(
        eq(bot_request_cloud_agent_sessions.bot_request_id, params.botRequestId),
        eq(bot_request_cloud_agent_sessions.cloud_agent_session_id, params.cloudAgentSessionId)
      )
    )
    .returning({ id: bot_request_cloud_agent_sessions.id });

  return Boolean(row);
}

export async function recordBotRequestCloudAgentSessionResultError(
  params: RecordBotRequestCloudAgentSessionResultErrorParams
): Promise<void> {
  try {
    await recordBotRequestCloudAgentSessionResultErrorStrict(params);
  } catch (error) {
    captureException(error, {
      tags: { component: 'bot-request-log', op: 'record-child-session-result-error' },
      extra: {
        botRequestId: params.botRequestId,
        cloudAgentSessionId: params.cloudAgentSessionId,
      },
    });
  }
}
