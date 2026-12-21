import { z } from 'zod';
import { fetchCatalogCall } from './call';
import { JSON_RPC_ERROR_CODES } from './json-rpc-codes';
import {
  JsonRpcFailure,
  ProtocolAuthorityFailure,
  type Catalog,
  type ForwardedAuth,
} from './types';
import type { TraceContext } from './trace';
import { isCloudAgentAuthorityBound } from './auth';

/**
 * MCP Tasks (`io.modelcontextprotocol/tasks`, SEP-1686) backed directly by
 * Cloud Agent child sessions (`cloudAgentNext` / `organizations.cloudAgentNext`).
 *
 * Advertised only on parent-scoped Cloud Agent connections (`auth.cloudAgentAuthority`)
 * so every task maps 1:1 onto a real persistent child session using the exact
 * upstream tRPC output schemas:
 * - `listChildSessions`: `{ sessions: [{ cloudAgentSessionId, initialMessageId? }], nextCursor? }`
 * - `getSession`: `{ sessionId, title?, initialMessageId?, execution: { status: 'pending' | 'running', ... } | null }`
 * - `getMessageResult`: authoritative terminal status (`queued | running | completed | failed | interrupted`),
 *   `assistant` outcome, and `failure` details keyed by `initialMessageId`
 * - `interruptSession`: `{ success, message, processesFound }`
 */

const { INVALID_PARAMS, INTERNAL_ERROR } = JSON_RPC_ERROR_CODES;

export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';
export const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';

export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

export type McpTask = {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttl: number | null;
  pollInterval?: number;
};

export const tasksListParamsSchema = z
  .object({
    cursor: z.string().uuid().optional(),
  })
  .passthrough()
  .optional();

export const taskIdParamsSchema = z
  .object({
    taskId: z.string().trim().min(1).max(256),
  })
  .passthrough();

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const RESULT_WAIT_POLL_MS = 1_000;
const RESULT_WAIT_MAX_MS = 25_000;

/** Matches `listChildSessionsOutput` in `services/cloud-agent-next/src/router/handlers/list-child-sessions.ts`. */
const ListChildSessionsOutputSchema = z.looseObject({
  sessions: z.array(
    z.looseObject({
      cloudAgentSessionId: z.string().min(1),
      initialMessageId: z.string().optional(),
      worktreeId: z.string().optional(),
    })
  ),
  nextCursor: z.string().optional(),
});

/**
 * Matches `baseGetSessionNextOutputSchema` in `apps/web/src/routers/cloud-agent-next-schemas.ts`.
 * Note: `getSession` builds `execution` only from active `currentMessage` (`pending` | `running`)
 * or `null` when idle; terminal outcomes live on `getMessageResult`.
 */
const GetSessionOutputSchema = z.looseObject({
  sessionId: z.string().min(1),
  title: z.string().nullable().optional(),
  initialMessageId: z.string().optional(),
  execution: z
    .looseObject({
      id: z.string(),
      status: z.enum(['pending', 'running', 'completed', 'failed', 'interrupted']),
      startedAt: z.number(),
      lastHeartbeat: z.number().nullable(),
      error: z.string().nullable(),
    })
    .nullable()
    .optional(),
});

/** Matches `GetMessageResultOutput` in `services/cloud-agent-next/src/router/schemas.ts`. */
const GetMessageResultOutputSchema = z.looseObject({
  cloudAgentSessionId: z.string().min(1),
  messageId: z.string().min(1),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'interrupted']),
  createdAt: z.number().optional(),
  queuedAt: z.number().optional(),
  acceptedAt: z.number().optional(),
  terminalAt: z.number().optional(),
  assistant: z
    .looseObject({
      messageId: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
  failure: z
    .looseObject({
      stage: z.string(),
      code: z.string(),
      retryable: z.boolean(),
      attempts: z.number().optional(),
    })
    .optional(),
});

/** Matches `interruptSession` output `{ success, message, processesFound }`. */
const InterruptSessionOutputSchema = z.looseObject({
  success: z.boolean().optional(),
  message: z.string().optional(),
});

const GetSessionMessagesPageOutputSchema = z.looseObject({
  messages: z.array(z.record(z.string(), z.unknown())).optional(),
});

const MESSAGE_ID_REGEX = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractMessageIdFromPage(
  messages: ReadonlyArray<Record<string, unknown>>
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (!entry) continue;
    const info = asRecord(entry['info']);
    const message = asRecord(entry['message']);
    // Support both v1 `{ info: { id, role } }` and native Kilo v2
    // `{ message: { id, type } }` page entries. SessionDO.getMessageResult
    // only indexes submitted user prompts, never assistant reply IDs.
    const role = entry['role'] ?? info?.['role'] ?? message?.['type'] ?? message?.['role'];
    if (role !== 'user') continue;
    for (const candidate of [
      entry['messageId'],
      entry['id'],
      info?.['id'],
      info?.['messageId'],
      message?.['id'],
      message?.['messageId'],
    ]) {
      if (typeof candidate === 'string' && MESSAGE_ID_REGEX.test(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

type HistoryFallbackOutcome = {
  status: McpTaskStatus;
  statusMessage?: string;
};

/**
 * Derive a terminal status from the latest persisted history entry when
 * `getMessageResult` is unavailable, so failed or interrupted sibling runs are
 * not masked as `'completed'`.
 */
function deriveHistoryOutcome(
  messages: ReadonlyArray<Record<string, unknown>>
): HistoryFallbackOutcome {
  // Check only the latest persisted entry so an older failed attempt does not
  // override a newer successful retry.
  const entry = messages[messages.length - 1];
  if (!entry) return { status: 'completed' };
  const info = asRecord(entry['info']);
  const message = asRecord(entry['message']);
  const statusRaw = message?.['status'] ?? info?.['status'] ?? entry['status'];
  const finishRaw = message?.['finish'] ?? info?.['finish'] ?? entry['finish'];
  const errorVal = message?.['error'] ?? info?.['error'] ?? entry['error'];

  const errorRecord = asRecord(errorVal);
  const errorData = asRecord(errorRecord?.['data']);
  const errorText =
    typeof errorVal === 'string' && errorVal.length > 0
      ? errorVal
      : typeof errorRecord?.['message'] === 'string' && errorRecord['message'].length > 0
        ? errorRecord['message']
        : typeof errorData?.['message'] === 'string' && errorData['message'].length > 0
          ? errorData['message']
          : typeof errorRecord?.['name'] === 'string' && errorRecord['name'].length > 0
            ? errorRecord['name']
            : undefined;

  if (
    statusRaw === 'interrupted' ||
    statusRaw === 'cancelled' ||
    statusRaw === 'aborted' ||
    finishRaw === 'cancelled' ||
    finishRaw === 'aborted' ||
    errorRecord?.['type'] === 'aborted' ||
    errorRecord?.['name'] === 'MessageAbortedError'
  ) {
    return { status: 'cancelled', ...(errorText ? { statusMessage: errorText } : {}) };
  }
  if (
    statusRaw === 'failed' ||
    statusRaw === 'error' ||
    finishRaw === 'error' ||
    (errorVal !== undefined && errorVal !== null && errorVal !== false)
  ) {
    return { status: 'failed', ...(errorText ? { statusMessage: errorText } : {}) };
  }
  return { status: 'completed' };
}

export function isTerminalTaskStatus(status: McpTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Map a Cloud Agent `getMessageResult` / `execution` status onto SEP-1686 `TaskStatus`. */
export function mapExecutionStatus(raw: unknown): McpTaskStatus {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  switch (normalized) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'interrupted':
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'waiting_for_input':
    case 'input_required':
      return 'input_required';
    default:
      return 'working';
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof JsonRpcFailure &&
    (error.data?.['trpcCode'] === 'NOT_FOUND' || error.data?.['httpStatus'] === 404)
  );
}

function epochMsToIso(value: number | null | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(value).toISOString();
}

function messageResultToTask(
  taskId: string,
  msg: z.infer<typeof GetMessageResultOutputSchema>,
  title?: string | null
): McpTask {
  const status = mapExecutionStatus(msg.status);
  const failureSummary = msg.failure ? `${msg.failure.stage}: ${msg.failure.code}` : undefined;
  const statusMessage =
    failureSummary ?? (typeof title === 'string' && title.length > 0 ? title : undefined);
  const createdAt = epochMsToIso(msg.createdAt ?? msg.queuedAt ?? msg.acceptedAt);
  const lastUpdatedAt = epochMsToIso(msg.terminalAt ?? msg.acceptedAt ?? msg.queuedAt) ?? createdAt;
  return {
    taskId,
    status,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
    ttl: null,
    ...(!isTerminalTaskStatus(status) ? { pollInterval: DEFAULT_POLL_INTERVAL_MS } : {}),
  };
}

function sessionFallbackToTask(
  session: z.infer<typeof GetSessionOutputSchema>,
  historyOutcome?: HistoryFallbackOutcome
): McpTask {
  const exec = session.execution ?? null;
  // When execution is null and there is no initialMessageId:
  // - If the session already has persisted messages, use the outcome derived
  //   from history (completed / failed / cancelled).
  // - If the session has zero messages (clone-only / pre-dispatch), stay 'working'.
  const status: McpTaskStatus =
    exec === null ? (historyOutcome?.status ?? 'working') : mapExecutionStatus(exec.status);
  const statusMessage =
    historyOutcome?.statusMessage ??
    (typeof exec?.error === 'string' && exec.error.length > 0 ? exec.error : undefined) ??
    (typeof session.title === 'string' && session.title.length > 0 ? session.title : undefined);
  const createdAt = epochMsToIso(exec?.startedAt);
  const lastUpdatedAt = epochMsToIso(exec?.lastHeartbeat) ?? createdAt;
  return {
    taskId: session.sessionId,
    status,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
    ttl: null,
    ...(!isTerminalTaskStatus(status) ? { pollInterval: DEFAULT_POLL_INTERVAL_MS } : {}),
  };
}

type TaskExecOptions = {
  auth: ForwardedAuth;
  catalog: Catalog;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  trace?: TraceContext;
  signal?: AbortSignal;
  resultPollIntervalMs?: number;
  resultMaxWaitMs?: number;
};

function assertValidCloudAgentAuthority(auth: ForwardedAuth) {
  const authority = auth.cloudAgentAuthority;
  if (!isCloudAgentAuthorityBound(authority, auth)) {
    throw new ProtocolAuthorityFailure('Cloud Agent authority does not permit this request');
  }
  return authority;
}

async function fetchChildProcedure(
  options: TaskExecOptions,
  procedure:
    | 'listChildSessions'
    | 'getSession'
    | 'getMessageResult'
    | 'getSessionMessagesPage'
    | 'interruptSession',
  args: Record<string, unknown>
): Promise<unknown> {
  const authority = assertValidCloudAgentAuthority(options.auth);
  const prefix =
    authority.organizationId === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
  const path = `${prefix}.${procedure}`;
  const row = Object.prototype.hasOwnProperty.call(options.catalog, path)
    ? options.catalog[path]
    : undefined;
  if (!row) {
    throw new JsonRpcFailure(INTERNAL_ERROR, `Child session procedure "${path}" is unavailable.`);
  }
  return await fetchCatalogCall({
    row,
    input: {
      ...args,
      ...(authority.organizationId === null ? {} : { organizationId: authority.organizationId }),
    },
    auth: options.auth,
    webBaseUrl: options.webBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
  });
}

type ResolvedTaskSnapshot = {
  task: McpTask;
  session?: z.infer<typeof GetSessionOutputSchema>;
  messageResult?: z.infer<typeof GetMessageResultOutputSchema>;
};

async function resolveTaskSnapshot(
  options: TaskExecOptions,
  taskId: string,
  knownInitialMessageId?: string
): Promise<ResolvedTaskSnapshot> {
  let messageId = knownInitialMessageId;
  let session: z.infer<typeof GetSessionOutputSchema> | undefined;

  if (messageId === undefined) {
    let rawSession: unknown;
    try {
      rawSession = await fetchChildProcedure(options, 'getSession', {
        cloudAgentSessionId: taskId,
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new JsonRpcFailure(INVALID_PARAMS, `Task not found: "${taskId}".`, {
          trpcCode: 'NOT_FOUND',
          httpStatus: 404,
        });
      }
      throw error;
    }
    const parsedSession = GetSessionOutputSchema.safeParse(rawSession);
    if (!parsedSession.success) {
      throw new JsonRpcFailure(INTERNAL_ERROR, 'Unexpected response shape from getSession.');
    }
    session = parsedSession.data;
    messageId = session.initialMessageId;
  }

  // Hosted sibling chats (e.g. create_child_chat + send_message) may queue and
  // finish turns without setting metadata.initialMessageId. When execution is
  // idle (null), inspect the first page of persisted messages to either recover
  // a msg_* ID for getMessageResult or distinguish a finished run from an
  // unstarted pre-dispatch session.
  let historyOutcome: HistoryFallbackOutcome | undefined;
  let recoveredFromPage = false;
  if (messageId === undefined && session && (session.execution ?? null) === null) {
    try {
      const rawPage = await fetchChildProcedure(options, 'getSessionMessagesPage', {
        sessionId: taskId,
        limit: 5,
        toolDisplay: 'preview',
      });
      const parsedPage = GetSessionMessagesPageOutputSchema.safeParse(rawPage);
      const pageMessages = parsedPage.success ? (parsedPage.data.messages ?? []) : [];
      if (pageMessages.length > 0) {
        historyOutcome = deriveHistoryOutcome(pageMessages);
      }
      const recovered = extractMessageIdFromPage(pageMessages);
      if (recovered !== undefined) {
        messageId = recovered;
        recoveredFromPage = true;
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        historyOutcome = undefined;
      } else {
        throw error;
      }
    }
  }

  if (messageId !== undefined) {
    let rawMsg: unknown;
    let recoveredNotFound = false;
    try {
      rawMsg = await fetchChildProcedure(options, 'getMessageResult', {
        cloudAgentSessionId: taskId,
        messageId,
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        if (recoveredFromPage && session) {
          recoveredNotFound = true;
        } else {
          throw new JsonRpcFailure(INVALID_PARAMS, `Task not found: "${taskId}".`, {
            trpcCode: 'NOT_FOUND',
            httpStatus: 404,
          });
        }
      } else {
        throw error;
      }
    }
    if (!recoveredNotFound) {
      const parsedMsg = GetMessageResultOutputSchema.safeParse(rawMsg);
      if (!parsedMsg.success) {
        throw new JsonRpcFailure(
          INTERNAL_ERROR,
          'Unexpected response shape from getMessageResult.'
        );
      }
      return {
        task: messageResultToTask(taskId, parsedMsg.data, session?.title),
        ...(session ? { session } : {}),
        messageResult: parsedMsg.data,
      };
    }
  }

  if (!session) {
    throw new JsonRpcFailure(INVALID_PARAMS, `Task not found: "${taskId}".`);
  }
  return {
    task: sessionFallbackToTask(session, historyOutcome),
    session,
  };
}

export async function listMcpTasks(
  options: TaskExecOptions,
  cursor?: string
): Promise<{ tasks: McpTask[]; nextCursor?: string }> {
  const raw = await fetchChildProcedure(
    options,
    'listChildSessions',
    cursor !== undefined ? { cursor } : {}
  );
  const parsed = ListChildSessionsOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new JsonRpcFailure(INTERNAL_ERROR, 'Unexpected response shape from listChildSessions.');
  }
  const hydrated = await Promise.all(
    parsed.data.sessions.map(async entry => {
      try {
        return (
          await resolveTaskSnapshot(options, entry.cloudAgentSessionId, entry.initialMessageId)
        ).task;
      } catch (error) {
        if (isNotFoundError(error)) {
          return null;
        }
        throw error;
      }
    })
  );
  const tasks = hydrated.filter((task): task is McpTask => task !== null);
  return {
    tasks,
    ...(parsed.data.nextCursor !== undefined ? { nextCursor: parsed.data.nextCursor } : {}),
  };
}

export async function getMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  return (await resolveTaskSnapshot(options, taskId)).task;
}

export async function cancelMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  const current = await getMcpTask(options, taskId);
  if (isTerminalTaskStatus(current.status)) {
    throw new JsonRpcFailure(
      INVALID_PARAMS,
      `Cannot cancel task "${taskId}" because it is already in terminal status "${current.status}".`
    );
  }
  const raw = await fetchChildProcedure(options, 'interruptSession', { sessionId: taskId });
  const parsed = InterruptSessionOutputSchema.safeParse(raw);
  if (!parsed.success || parsed.data.success !== true) {
    throw new JsonRpcFailure(
      INTERNAL_ERROR,
      (parsed.success ? parsed.data.message : undefined) ??
        `Could not interrupt child session "${taskId}".`
    );
  }
  return {
    ...current,
    status: 'cancelled',
    statusMessage: parsed.data.message ?? 'Child session interrupted.',
    lastUpdatedAt: new Date().toISOString(),
    pollInterval: undefined,
  };
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new JsonRpcFailure(INTERNAL_ERROR, 'Request cancelled while waiting for task result.')
      );
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new JsonRpcFailure(INTERNAL_ERROR, 'Request cancelled while waiting for task result.')
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * SEP-1686 `tasks/result`: polls `getMessageResult` (via `initialMessageId`) until
 * the child reaches a terminal status (`completed`, `failed`, or `cancelled`) within
 * the Worker request wait budget, returning the assistant text or structured failure.
 */
export async function getMcpTaskResult(
  options: TaskExecOptions,
  taskId: string
): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  _meta: { [RELATED_TASK_META_KEY]: { taskId: string } };
}> {
  const pollMs = Math.max(10, options.resultPollIntervalMs ?? RESULT_WAIT_POLL_MS);
  const maxWaitMs = Math.max(0, options.resultMaxWaitMs ?? RESULT_WAIT_MAX_MS);
  const deadline = Date.now() + maxWaitMs;
  let knownMessageId: string | undefined;

  while (true) {
    const snapshot = await resolveTaskSnapshot(options, taskId, knownMessageId);
    knownMessageId = snapshot.messageResult?.messageId ?? snapshot.session?.initialMessageId;
    if (isTerminalTaskStatus(snapshot.task.status)) {
      const msg = snapshot.messageResult;
      const text =
        snapshot.task.status === 'completed' && typeof msg?.assistant?.text === 'string'
          ? msg.assistant.text
          : JSON.stringify({
              sessionId: taskId,
              status: snapshot.task.status,
              ...(msg?.assistant ? { assistant: msg.assistant } : {}),
              ...(msg?.failure ? { failure: msg.failure } : {}),
              ...(snapshot.session?.title ? { title: snapshot.session.title } : {}),
            });
      return {
        content: [{ type: 'text', text }],
        ...(snapshot.task.status === 'failed' ? { isError: true } : {}),
        _meta: { [RELATED_TASK_META_KEY]: { taskId } },
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        `Task "${taskId}" is still "${snapshot.task.status}" after waiting. Retry tasks/result or poll tasks/get.`,
        { taskId, status: snapshot.task.status, retryable: true }
      );
    }
    await delayMs(Math.min(pollMs, remaining), options.signal);
  }
}
