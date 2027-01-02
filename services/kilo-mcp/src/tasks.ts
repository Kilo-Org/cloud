import { z } from 'zod';
import { fetchCatalogCall, fetchCatalogQueriesBatch } from './call';
import { buildFormElicitationInputRequest, type FormElicitationInputRequests } from './elicitation';
import {
  JSON_RPC_ERROR_CODES,
  JsonRpcFailure,
  ProtocolAuthorityFailure,
  type Catalog,
  type CatalogRow,
  type ForwardedAuth,
} from './types';
import type { TraceContext } from './trace';
import { isCloudAgentAuthorityBound } from './auth';
import { MESSAGE_ID_PATTERN } from '../../../packages/session-ingest-contracts/src/message-id';
import {
  CloudAgentPendingInteractionEntrySchema,
  CloudAgentTaskGetMessageResultOutputSchema,
  CloudAgentTaskGetSessionMessagesPageOutputSchema,
  CloudAgentTaskGetSessionOutputSchema,
  CloudAgentTaskInterruptSessionOutputSchema,
  CloudAgentTaskListChildSessionsOutputSchema,
} from '../../../packages/session-ingest-contracts/src/cloud-agent-task-contracts';
import type { CloudAgentPendingQuestionItemSchema } from '../../../packages/session-ingest-contracts/src/cloud-agent-task-contracts';

/**
 * Dual-era MCP Tasks (`io.modelcontextprotocol/tasks`) backed directly by
 * Cloud Agent child sessions (`cloudAgentNext` / `organizations.cloudAgentNext`):
 *
 * - Legacy (`2025-11-25`, SEP-1686): `tasks/list`, `tasks/get`, `tasks/cancel`,
 *   `tasks/result` with `ttl` / `pollInterval` and `io.modelcontextprotocol/related-task`.
 * - Modern (`2026-07-28`, SEP-2663): `tasks/get` (inlining `DetailedTask`
 *   `result` / `error` / `inputRequests`), `tasks/update` (answering pending
 *   child questions via `answerQuestion` / `rejectQuestion`), `tasks/cancel`
 *   (empty acknowledgement), `CreateTaskResult` (`resultType: "task"`), and
 *   `ttlMs` / `pollIntervalMs` with required ISO-8601 `createdAt` / `lastUpdatedAt`.
 */

export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';
export const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';

export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/** Legacy SEP-1686 (`2025-11-25`) Task shape. */
export type McpTask = {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval?: number;
};

/** Modern SEP-2663 (`2026-07-28`) base Task metadata. */
export type ModernTaskBase = {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
};

export type ModernInputRequests = FormElicitationInputRequests;

/** Modern SEP-2663 (`2026-07-28`) DetailedTask union returned by `tasks/get`. */
export type ModernDetailedTask =
  | (ModernTaskBase & { status: 'working' })
  | (ModernTaskBase & { status: 'input_required'; inputRequests: ModernInputRequests })
  | (ModernTaskBase & {
      status: 'completed';
      result: { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
    })
  | (ModernTaskBase & {
      status: 'failed';
      error: { code: number; message: string; data?: Record<string, unknown> };
    })
  | (ModernTaskBase & { status: 'cancelled' });

export type ModernCreateTaskResult = ModernTaskBase & {
  resultType: 'task';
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

export const taskUpdateParamsSchema = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    inputResponses: z.record(
      z.string(),
      z
        .object({
          action: z.enum(['accept', 'decline', 'cancel']).optional(),
          content: z.record(z.string(), z.unknown()).optional(),
        })
        .passthrough()
    ),
  })
  .passthrough();

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const RESULT_WAIT_POLL_MS = 1_000;
const RESULT_WAIT_MAX_MS = 25_000;
const RESULT_WAIT_MAX_BACKOFF_MS = 5_000;
const NEGATIVE_HISTORY_DISCOVERY_TTL_MS = 2_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Whether `clientCapabilities` declares the SEP-2663 `io.modelcontextprotocol/tasks` extension. */
export function clientSupportsTasksExtension(
  clientCapabilities: Record<string, unknown> | undefined
): boolean {
  if (!clientCapabilities) return false;
  const extensions = asRecord(clientCapabilities['extensions']);
  if (!extensions) return false;
  return asRecord(extensions[TASKS_EXTENSION_ID]) !== undefined;
}

function extractMessageIdFromPage(
  messages: ReadonlyArray<Record<string, unknown>>
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (!entry) continue;
    const info = asRecord(entry['info']);
    const message = asRecord(entry['message']);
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
      if (typeof candidate === 'string' && MESSAGE_ID_PATTERN.test(candidate)) {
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

function deriveHistoryOutcome(
  messages: ReadonlyArray<Record<string, unknown>>
): HistoryFallbackOutcome {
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

/** Map a Cloud Agent `getMessageResult` / `execution` status onto MCP `TaskStatus`. */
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

const STABLE_UNKNOWN_TIMESTAMP = '1970-01-01T00:00:00.000Z';

function epochMsToIso(value: number | null | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(value).toISOString();
}

function messageResultToTask(
  taskId: string,
  msg: z.infer<typeof CloudAgentTaskGetMessageResultOutputSchema>,
  title?: string | null
): McpTask {
  const status = mapExecutionStatus(msg.status);
  const failureSummary = msg.failure ? `${msg.failure.stage}: ${msg.failure.code}` : undefined;
  const statusMessage =
    failureSummary ?? (typeof title === 'string' && title.length > 0 ? title : undefined);
  const createdAt =
    epochMsToIso(msg.createdAt ?? msg.queuedAt ?? msg.acceptedAt) ?? STABLE_UNKNOWN_TIMESTAMP;
  const lastUpdatedAt = epochMsToIso(msg.terminalAt ?? msg.acceptedAt ?? msg.queuedAt) ?? createdAt;
  return {
    taskId,
    status,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    createdAt,
    lastUpdatedAt,
    ttl: null,
    ...(!isTerminalTaskStatus(status) ? { pollInterval: DEFAULT_POLL_INTERVAL_MS } : {}),
  };
}

function sessionFallbackToTask(
  session: z.infer<typeof CloudAgentTaskGetSessionOutputSchema>,
  historyOutcome?: HistoryFallbackOutcome
): McpTask {
  const exec = session.execution ?? null;
  const status: McpTaskStatus =
    exec === null ? (historyOutcome?.status ?? 'working') : mapExecutionStatus(exec.status);
  const statusMessage =
    historyOutcome?.statusMessage ??
    (typeof exec?.error === 'string' && exec.error.length > 0 ? exec.error : undefined) ??
    (typeof session.title === 'string' && session.title.length > 0 ? session.title : undefined);
  const createdAt = epochMsToIso(exec?.startedAt) ?? STABLE_UNKNOWN_TIMESTAMP;
  const lastUpdatedAt = epochMsToIso(exec?.lastHeartbeat) ?? createdAt;
  return {
    taskId: session.sessionId,
    status,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    createdAt,
    lastUpdatedAt,
    ttl: null,
    ...(!isTerminalTaskStatus(status) ? { pollInterval: DEFAULT_POLL_INTERVAL_MS } : {}),
  };
}

/** Build a SEP-2663 `CreateTaskResult` from a `spawn_session` tool output payload, or `null` if no session ID is present. */
export function buildCreateTaskResultFromSpawnText(text: string): ModernCreateTaskResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  const taskId = record?.['cloudAgentSessionId'];
  if (typeof taskId !== 'string' || taskId.trim().length === 0) return null;
  const nowIso = new Date().toISOString();
  return {
    resultType: 'task',
    taskId,
    status: 'working',
    createdAt: nowIso,
    lastUpdatedAt: nowIso,
    ttlMs: null,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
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

type ChildProcedure =
  | 'listChildSessions'
  | 'getSession'
  | 'getMessageResult'
  | 'getSessionMessagesPage'
  | 'interruptSession'
  | 'getPendingInteractions'
  | 'answerQuestion'
  | 'rejectQuestion';

function childProcedureRequest(
  options: TaskExecOptions,
  procedure: ChildProcedure,
  args: Record<string, unknown>
): { row: CatalogRow; input: Record<string, unknown> } {
  const authority = assertValidCloudAgentAuthority(options.auth);
  const prefix =
    authority.organizationId === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
  const path = `${prefix}.${procedure}`;
  const row = Object.prototype.hasOwnProperty.call(options.catalog, path)
    ? options.catalog[path]
    : undefined;
  if (!row) {
    throw new JsonRpcFailure(
      JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      `Child session procedure "${path}" is unavailable.`
    );
  }
  return {
    row,
    input: {
      ...args,
      ...(authority.organizationId === null ? {} : { organizationId: authority.organizationId }),
    },
  };
}

async function fetchChildProcedure(
  options: TaskExecOptions,
  procedure: ChildProcedure,
  args: Record<string, unknown>
): Promise<unknown> {
  const request = childProcedureRequest(options, procedure, args);
  return await fetchCatalogCall({
    row: request.row,
    input: request.input,
    auth: options.auth,
    webBaseUrl: options.webBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
  });
}

type ChildProcedureBatchOutcome = { ok: true; data: unknown } | { ok: false; error: unknown };

async function fetchChildProceduresBatch(
  options: TaskExecOptions,
  calls: ReadonlyArray<{ procedure: ChildProcedure; args: Record<string, unknown> }>
): Promise<ChildProcedureBatchOutcome[]> {
  if (calls.length === 0) return [];
  const requests = calls.map(call => childProcedureRequest(options, call.procedure, call.args));
  const outcomes = await fetchCatalogQueriesBatch({
    queries: requests,
    auth: options.auth,
    webBaseUrl: options.webBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
  });
  return outcomes.map(outcome =>
    outcome.ok
      ? { ok: true as const, data: outcome.value }
      : { ok: false as const, error: outcome.error }
  );
}

type ResolvedTaskSnapshot = {
  task: McpTask;
  session?: z.infer<typeof CloudAgentTaskGetSessionOutputSchema>;
  messageResult?: z.infer<typeof CloudAgentTaskGetMessageResultOutputSchema>;
};

type HistoryDiscoveryCacheEntry = {
  taskId: string;
  identity: string;
  sessionKey: string;
  expiresAt: number;
};

type HistoryDiscoveryState = {
  entry?: HistoryDiscoveryCacheEntry;
  clear: () => void;
};

function historyDiscoveryIdentity(auth: ForwardedAuth): string {
  const authority = auth.cloudAgentAuthority;
  return [
    auth.kiloUserId,
    auth.organizationId ?? '',
    authority?.ownerId ?? '',
    authority?.organizationId ?? '',
  ].join('\u0000');
}

function sessionStateKey(session: z.infer<typeof CloudAgentTaskGetSessionOutputSchema>): string {
  const execution = session.execution ?? null;
  return JSON.stringify({
    sessionId: session.sessionId,
    initialMessageId: session.initialMessageId ?? null,
    execution:
      execution === null
        ? null
        : {
            id: execution.id,
            status: execution.status,
            startedAt: execution.startedAt,
            lastHeartbeat: execution.lastHeartbeat,
            error: execution.error,
          },
  });
}

async function resolveTaskSnapshot(
  options: TaskExecOptions,
  taskId: string,
  knownInitialMessageId?: string,
  historyDiscovery?: HistoryDiscoveryState
): Promise<ResolvedTaskSnapshot> {
  let messageId = knownInitialMessageId;
  let session: z.infer<typeof CloudAgentTaskGetSessionOutputSchema> | undefined;

  if (messageId === undefined) {
    let rawSession: unknown;
    try {
      rawSession = await fetchChildProcedure(options, 'getSession', {
        cloudAgentSessionId: taskId,
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          `Task not found: "${taskId}".`,
          {
            trpcCode: 'NOT_FOUND',
            httpStatus: 404,
          }
        );
      }
      throw error;
    }
    const parsedSession = CloudAgentTaskGetSessionOutputSchema.safeParse(rawSession);
    if (!parsedSession.success) {
      throw new JsonRpcFailure(
        JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        'Unexpected response shape from getSession.'
      );
    }
    session = parsedSession.data;
    messageId = session.initialMessageId;
  }

  if (messageId !== undefined) {
    historyDiscovery?.clear();
  }

  let historyOutcome: HistoryFallbackOutcome | undefined;
  let recoveredFromPage = false;
  if (messageId === undefined && session) {
    const identity = historyDiscovery ? historyDiscoveryIdentity(options.auth) : '';
    const sessionKey = historyDiscovery ? sessionStateKey(session) : '';
    if (historyDiscovery?.entry) {
      const cached = historyDiscovery.entry;
      if (
        cached.taskId !== taskId ||
        cached.identity !== identity ||
        cached.sessionKey !== sessionKey ||
        Date.now() >= cached.expiresAt ||
        options.signal?.aborted
      ) {
        historyDiscovery.clear();
      }
    }
    if ((session.execution ?? null) !== null) {
      historyDiscovery?.clear();
    } else {
      const cached = historyDiscovery?.entry;
      const reusable =
        cached !== undefined &&
        cached.taskId === taskId &&
        cached.identity === identity &&
        cached.sessionKey === sessionKey &&
        Date.now() < cached.expiresAt &&
        !options.signal?.aborted;
      if (!reusable) {
        try {
          const rawPage = await fetchChildProcedure(options, 'getSessionMessagesPage', {
            sessionId: taskId,
            limit: 5,
            toolDisplay: 'preview',
          });
          const parsedPage = CloudAgentTaskGetSessionMessagesPageOutputSchema.safeParse(rawPage);
          const pageMessages = parsedPage.success ? (parsedPage.data.messages ?? []) : [];
          if (pageMessages.length > 0) {
            historyOutcome = deriveHistoryOutcome(pageMessages);
          }
          const recovered = extractMessageIdFromPage(pageMessages);
          if (recovered !== undefined) {
            messageId = recovered;
            recoveredFromPage = true;
            historyDiscovery?.clear();
          } else if (historyDiscovery) {
            historyDiscovery.entry = {
              taskId,
              identity,
              sessionKey,
              expiresAt: Date.now() + NEGATIVE_HISTORY_DISCOVERY_TTL_MS,
            };
          }
        } catch (error) {
          historyDiscovery?.clear();
          if (isNotFoundError(error)) {
            historyOutcome = undefined;
          } else {
            throw error;
          }
        }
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
          throw new JsonRpcFailure(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Task not found: "${taskId}".`,
            {
              trpcCode: 'NOT_FOUND',
              httpStatus: 404,
            }
          );
        }
      } else {
        throw error;
      }
    }
    if (!recoveredNotFound) {
      const parsedMsg = CloudAgentTaskGetMessageResultOutputSchema.safeParse(rawMsg);
      if (!parsedMsg.success) {
        throw new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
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
    throw new JsonRpcFailure(JSON_RPC_ERROR_CODES.INVALID_PARAMS, `Task not found: "${taskId}".`);
  }
  return {
    task: sessionFallbackToTask(session, historyOutcome),
    session,
  };
}

type ParsedPendingInteraction = {
  id: string;
  questions: Array<z.infer<typeof CloudAgentPendingQuestionItemSchema>>;
};

function parsePendingInteractions(raw: unknown): ParsedPendingInteraction[] {
  const container = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(container?.['interactions'])
      ? (container['interactions'] as unknown[])
      : Array.isArray(container?.['questions'])
        ? (container['questions'] as unknown[])
        : [];
  const result: ParsedPendingInteraction[] = [];
  for (const item of list) {
    const parsed = CloudAgentPendingInteractionEntrySchema.safeParse(item);
    if (!parsed.success) continue;
    const id =
      parsed.data.questionId ??
      parsed.data.requestId ??
      parsed.data.interactionId ??
      parsed.data.id;
    if (!id) continue;
    const questions = parsed.data.questions ?? [];
    if (questions.length === 0) continue;
    result.push({ id, questions });
  }
  return result;
}

async function fetchPendingQuestionInteractions(
  options: TaskExecOptions,
  taskId: string,
  allowNotFoundAsEmpty: boolean
): Promise<ParsedPendingInteraction[]> {
  try {
    const raw = await fetchChildProcedure(options, 'getPendingInteractions', {
      cloudAgentSessionId: taskId,
    });
    return parsePendingInteractions(raw);
  } catch (error) {
    if (allowNotFoundAsEmpty && isNotFoundError(error)) {
      return [];
    }
    throw error;
  }
}

function interactionsToInputRequests(
  interactions: ReadonlyArray<ParsedPendingInteraction>
): ModernInputRequests {
  const requests: ModernInputRequests = {};
  for (const interaction of interactions) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    const promptLines: string[] = [];
    interaction.questions.forEach((q, idx) => {
      const key = `q_${idx}`;
      const label = q.question ?? q.header ?? `Question ${idx + 1}`;
      promptLines.push(`${idx + 1}. ${label}`);
      const optionLabels =
        q.options && q.options.length > 0 ? q.options.map(opt => opt.label) : undefined;
      // Per QuestionInfo contract, `custom` defaults to true unless explicitly false.
      const allowCustom = q.custom !== false;
      const title = q.header ?? `Question ${idx + 1}`;
      if (q.multiple === true && optionLabels !== undefined) {
        // MCP Elicitation (SEP-1330) permits arrays ONLY as multi-select enums
        // (`items: { type: 'string', enum: [...] }`); free-text answers use a
        // separate optional string field when `custom` is permitted.
        properties[key] = {
          type: 'array',
          title,
          description: label,
          items: { type: 'string', enum: optionLabels },
          ...(!allowCustom ? { minItems: 1 } : {}),
        };
        if (allowCustom) {
          properties[`${key}_custom`] = {
            type: 'string',
            title: `${title} (Custom)`,
            description: 'Optional custom answer in addition to or instead of the listed options.',
          };
        } else {
          required.push(key);
        }
      } else {
        const restrictToOptions = !allowCustom && optionLabels !== undefined;
        const description =
          !restrictToOptions && optionLabels !== undefined
            ? `${label} (Suggested options: ${optionLabels.join(', ')})`
            : label;
        properties[key] = {
          type: 'string',
          title,
          description,
          ...(restrictToOptions ? { enum: optionLabels } : {}),
        };
        required.push(key);
      }
    });
    requests[interaction.id] = buildFormElicitationInputRequest({
      message: promptLines.join('\n'),
      properties,
      required,
    });
  }
  return requests;
}

function formatTerminalTaskText(snapshot: ResolvedTaskSnapshot, taskId: string): string {
  const msg = snapshot.messageResult;
  return snapshot.task.status === 'completed' && typeof msg?.assistant?.text === 'string'
    ? msg.assistant.text
    : JSON.stringify({
        sessionId: taskId,
        status: snapshot.task.status,
        ...(msg?.assistant ? { assistant: msg.assistant } : {}),
        ...(msg?.failure ? { failure: msg.failure } : {}),
        ...(snapshot.session?.title ? { title: snapshot.session.title } : {}),
      });
}

type SnapshotState = {
  taskId: string;
  messageId?: string;
  session?: z.infer<typeof CloudAgentTaskGetSessionOutputSchema>;
  historyOutcome?: HistoryFallbackOutcome;
  recoveredFromPage: boolean;
  pending?: 'getSession' | 'getSessionMessagesPage' | 'getMessageResult';
  result?: ResolvedTaskSnapshot | null;
};

/**
 * Resolve many child task snapshots with batched, URL-size-limited tRPC reads.
 * Each discovery wave waits for the previous wave so children without an
 * initial message ID still discover their history and recovered message ID,
 * while retaining per-child NOT_FOUND skipping and failure propagation.
 */
async function resolveTaskSnapshots(
  options: TaskExecOptions,
  entries: ReadonlyArray<{ taskId: string; initialMessageId?: string }>
): Promise<Array<ResolvedTaskSnapshot | null>> {
  const states: SnapshotState[] = entries.map(entry => {
    const state: SnapshotState = {
      taskId: entry.taskId,
      recoveredFromPage: false,
    };
    if (entry.initialMessageId !== undefined) {
      state.messageId = entry.initialMessageId;
      state.pending = 'getMessageResult';
    } else {
      state.pending = 'getSession';
    }
    return state;
  });

  while (true) {
    const active = states.filter(state => state.pending !== undefined);
    if (active.length === 0) break;

    const calls = active.map(state => {
      if (state.pending === 'getSession') {
        return {
          procedure: 'getSession' as const,
          args: { cloudAgentSessionId: state.taskId },
        };
      }
      if (state.pending === 'getSessionMessagesPage') {
        return {
          procedure: 'getSessionMessagesPage' as const,
          args: { sessionId: state.taskId, limit: 5, toolDisplay: 'preview' },
        };
      }
      return {
        procedure: 'getMessageResult' as const,
        args: { cloudAgentSessionId: state.taskId, messageId: state.messageId },
      };
    });

    const outcomes = await fetchChildProceduresBatch(options, calls);

    for (let i = 0; i < active.length; i += 1) {
      const state = active[i];
      const outcome = outcomes[i];
      if (!state || !outcome) {
        throw new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          'Missing batched child procedure response.'
        );
      }
      const pending = state.pending;
      state.pending = undefined;

      if (pending === 'getSession') {
        if (!outcome.ok) {
          if (isNotFoundError(outcome.error)) {
            state.result = null;
            continue;
          }
          throw outcome.error;
        }
        const parsedSession = CloudAgentTaskGetSessionOutputSchema.safeParse(outcome.data);
        if (!parsedSession.success) {
          throw new JsonRpcFailure(
            JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
            'Unexpected response shape from getSession.'
          );
        }
        state.session = parsedSession.data;
        state.messageId = parsedSession.data.initialMessageId;
        if (state.messageId !== undefined) {
          state.pending = 'getMessageResult';
        } else if ((parsedSession.data.execution ?? null) === null) {
          state.pending = 'getSessionMessagesPage';
        } else {
          state.result = {
            task: sessionFallbackToTask(parsedSession.data),
            session: parsedSession.data,
          };
        }
        continue;
      }

      if (pending === 'getSessionMessagesPage') {
        if (!outcome.ok) {
          if (isNotFoundError(outcome.error)) {
            state.historyOutcome = undefined;
          } else {
            throw outcome.error;
          }
        } else {
          const parsedPage = CloudAgentTaskGetSessionMessagesPageOutputSchema.safeParse(
            outcome.data
          );
          const pageMessages = parsedPage.success ? (parsedPage.data.messages ?? []) : [];
          if (pageMessages.length > 0) {
            state.historyOutcome = deriveHistoryOutcome(pageMessages);
          }
          const recovered = extractMessageIdFromPage(pageMessages);
          if (recovered !== undefined) {
            state.messageId = recovered;
            state.recoveredFromPage = true;
          }
        }
        if (state.messageId !== undefined) {
          state.pending = 'getMessageResult';
        } else if (state.session) {
          state.result = {
            task: sessionFallbackToTask(state.session, state.historyOutcome),
            session: state.session,
          };
        } else {
          state.result = null;
        }
        continue;
      }

      if (!outcome.ok) {
        if (isNotFoundError(outcome.error)) {
          if (state.recoveredFromPage && state.session) {
            state.result = {
              task: sessionFallbackToTask(state.session, state.historyOutcome),
              session: state.session,
            };
          } else {
            state.result = null;
          }
          continue;
        }
        throw outcome.error;
      }
      const parsedMsg = CloudAgentTaskGetMessageResultOutputSchema.safeParse(outcome.data);
      if (!parsedMsg.success) {
        throw new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          'Unexpected response shape from getMessageResult.'
        );
      }
      state.result = {
        task: messageResultToTask(state.taskId, parsedMsg.data, state.session?.title),
        ...(state.session ? { session: state.session } : {}),
        messageResult: parsedMsg.data,
      };
    }
  }

  return states.map(state => state.result ?? null);
}

/** Legacy SEP-1686 `tasks/list`. */
export async function listMcpTasks(
  options: TaskExecOptions,
  cursor?: string
): Promise<{ tasks: McpTask[]; nextCursor?: string }> {
  const raw = await fetchChildProcedure(
    options,
    'listChildSessions',
    cursor !== undefined ? { cursor } : {}
  );
  const parsed = CloudAgentTaskListChildSessionsOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new JsonRpcFailure(
      JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      'Unexpected response shape from listChildSessions.'
    );
  }
  const hydrated = await resolveTaskSnapshots(
    options,
    parsed.data.sessions.map(entry => ({
      taskId: entry.cloudAgentSessionId,
      ...(entry.initialMessageId !== undefined ? { initialMessageId: entry.initialMessageId } : {}),
    }))
  );
  const tasks = hydrated
    .filter((snapshot): snapshot is ResolvedTaskSnapshot => snapshot !== null)
    .map(snapshot => snapshot.task);
  return {
    tasks,
    ...(parsed.data.nextCursor !== undefined ? { nextCursor: parsed.data.nextCursor } : {}),
  };
}

/** Legacy SEP-1686 `tasks/get`. */
export async function getMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  return (await resolveTaskSnapshot(options, taskId)).task;
}

/** Modern SEP-2663 (`2026-07-28`) `tasks/get` returning a `DetailedTask` with inlined payload. */
export async function getMcpTaskModern(
  options: TaskExecOptions,
  taskId: string
): Promise<ModernDetailedTask> {
  const snapshotPromise = resolveTaskSnapshot(options, taskId);
  const pendingPromise = fetchPendingQuestionInteractions(options, taskId, true);
  // The pending-question read is speculative until the snapshot proves the task
  // nonterminal. Attach a rejection handler immediately so a terminal snapshot or
  // snapshot error can win without leaving an unhandled rejection behind.
  void pendingPromise.catch(() => {});
  const snapshot = await snapshotPromise;
  const base: Omit<ModernTaskBase, 'status'> = {
    taskId: snapshot.task.taskId,
    ...(snapshot.task.statusMessage !== undefined
      ? { statusMessage: snapshot.task.statusMessage }
      : {}),
    createdAt: snapshot.task.createdAt,
    lastUpdatedAt: snapshot.task.lastUpdatedAt,
    ttlMs: null,
    ...(!isTerminalTaskStatus(snapshot.task.status)
      ? { pollIntervalMs: DEFAULT_POLL_INTERVAL_MS }
      : {}),
  };

  if (snapshot.task.status === 'completed') {
    return {
      ...base,
      status: 'completed',
      result: {
        content: [{ type: 'text', text: formatTerminalTaskText(snapshot, taskId) }],
      },
    };
  }
  // Per SEP-2663, `status: "failed"` is reserved strictly for JSON-RPC protocol
  // errors; tool-level execution failures complete with a `CallToolResult`
  // carrying `isError: true` so clients surface the outcome to the model.
  if (snapshot.task.status === 'failed') {
    return {
      ...base,
      status: 'completed',
      result: {
        content: [{ type: 'text', text: formatTerminalTaskText(snapshot, taskId) }],
        isError: true,
      },
    };
  }
  if (snapshot.task.status === 'cancelled') {
    return { ...base, status: 'cancelled' };
  }

  // Non-terminal: use the pending-question read that overlapped snapshot resolution.
  const pending = await pendingPromise;
  if (pending.length > 0) {
    return {
      ...base,
      status: 'input_required',
      statusMessage:
        snapshot.task.statusMessage ?? 'Child session is waiting for question answers.',
      inputRequests: interactionsToInputRequests(pending),
    };
  }

  return { ...base, status: 'working' };
}

/**
 * Modern SEP-2663 (`2026-07-28`) `tasks/update`: fulfill pending child questions
 * via `answerQuestion` / `rejectQuestion` and return an empty acknowledgement.
 * Unknown or already-answered request keys are ignored per SEP-2663.
 */
export async function updateMcpTaskModern(
  options: TaskExecOptions,
  taskId: string,
  inputResponses: Record<
    string,
    { action?: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }
  >
): Promise<Record<string, never>> {
  // Confirm task exists (throws INVALID_PARAMS if unknown).
  await resolveTaskSnapshot(options, taskId);
  // Never swallow upstream failures here: silently returning `{}` would drop the
  // caller's answers and leave the child stuck in `input_required`.
  const pending = await fetchPendingQuestionInteractions(options, taskId, false);
  const pendingById = new Map(pending.map(item => [item.id, item]));

  for (const [key, response] of Object.entries(inputResponses)) {
    const interaction = pendingById.get(key);
    if (!interaction) continue;
    const action = response.action ?? 'accept';
    if (action === 'decline' || action === 'cancel') {
      await fetchChildProcedure(options, 'rejectQuestion', {
        sessionId: taskId,
        questionId: interaction.id,
      });
      continue;
    }
    const content = response.content ?? {};
    const answers: string[][] = interaction.questions.map((_q, idx) => {
      const val = content[`q_${idx}`];
      const customVal = content[`q_${idx}_custom`];
      const selected = Array.isArray(val)
        ? val.map(v => String(v)).filter(v => v.length > 0)
        : typeof val === 'string' && val.trim().length > 0
          ? [val.trim()]
          : [];
      if (typeof customVal === 'string' && customVal.trim().length > 0) {
        selected.push(customVal.trim());
      }
      return selected;
    });
    await fetchChildProcedure(options, 'answerQuestion', {
      sessionId: taskId,
      questionId: interaction.id,
      answers,
    });
  }

  return {};
}

/** Interrupt a child session and return the upstream success message. */
async function interruptTaskSession(
  options: TaskExecOptions,
  taskId: string
): Promise<string | undefined> {
  const raw = await fetchChildProcedure(options, 'interruptSession', { sessionId: taskId });
  const parsed = CloudAgentTaskInterruptSessionOutputSchema.safeParse(raw);
  if (!parsed.success || parsed.data.success !== true) {
    throw new JsonRpcFailure(
      JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      (parsed.success ? parsed.data.message : undefined) ??
        `Could not interrupt child session "${taskId}".`
    );
  }
  return parsed.data.message;
}

/** Legacy SEP-1686 `tasks/cancel`. */
export async function cancelMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  const current = await getMcpTask(options, taskId);
  if (isTerminalTaskStatus(current.status)) {
    throw new JsonRpcFailure(
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      `Cannot cancel task "${taskId}" because it is already in terminal status "${current.status}".`
    );
  }
  const message = await interruptTaskSession(options, taskId);
  return {
    ...current,
    status: 'cancelled',
    statusMessage: message ?? 'Child session interrupted.',
    lastUpdatedAt: new Date().toISOString(),
    pollInterval: undefined,
  };
}

/** Modern SEP-2663 (`2026-07-28`) cooperative `tasks/cancel` returning an empty acknowledgement. */
export async function cancelMcpTaskModern(
  options: TaskExecOptions,
  taskId: string
): Promise<Record<string, never>> {
  const current = await getMcpTask(options, taskId);
  if (!isTerminalTaskStatus(current.status)) {
    await interruptTaskSession(options, taskId);
  }
  return {};
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          'Request cancelled while waiting for task result.'
        )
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
        new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          'Request cancelled while waiting for task result.'
        )
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Legacy SEP-1686 `tasks/result`: polls `getMessageResult` until terminal within
 * the Worker wait budget.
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
  const maxPollMs = Math.max(pollMs, RESULT_WAIT_MAX_BACKOFF_MS);
  const deadline = Date.now() + maxWaitMs;
  let knownMessageId: string | undefined;
  let attempt = 0;
  const historyDiscovery: HistoryDiscoveryState = { clear: () => undefined };
  const clearHistoryDiscovery = () => {
    historyDiscovery.entry = undefined;
  };
  historyDiscovery.clear = clearHistoryDiscovery;
  const onAbort = () => clearHistoryDiscovery();
  if (options.signal?.aborted) {
    clearHistoryDiscovery();
  } else {
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      let snapshot: ResolvedTaskSnapshot;
      try {
        snapshot = await resolveTaskSnapshot(options, taskId, knownMessageId, historyDiscovery);
      } catch (error) {
        clearHistoryDiscovery();
        throw error;
      }
      knownMessageId = snapshot.messageResult?.messageId ?? snapshot.session?.initialMessageId;
      if (knownMessageId !== undefined) {
        clearHistoryDiscovery();
      }
      if (isTerminalTaskStatus(snapshot.task.status)) {
        return {
          content: [{ type: 'text', text: formatTerminalTaskText(snapshot, taskId) }],
          ...(snapshot.task.status === 'failed' ? { isError: true } : {}),
          _meta: { [RELATED_TASK_META_KEY]: { taskId } },
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new JsonRpcFailure(
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          `Task "${taskId}" is still "${snapshot.task.status}" after waiting. Retry tasks/result or poll tasks/get.`,
          { taskId, status: snapshot.task.status, retryable: true }
        );
      }
      const backoffMs = Math.min(pollMs * 2 ** Math.min(attempt, 30), maxPollMs);
      attempt += 1;
      try {
        await delayMs(Math.min(backoffMs, remaining), options.signal);
      } catch (error) {
        clearHistoryDiscovery();
        throw error;
      }
    }
  } finally {
    clearHistoryDiscovery();
    options.signal?.removeEventListener('abort', onAbort);
  }
}
