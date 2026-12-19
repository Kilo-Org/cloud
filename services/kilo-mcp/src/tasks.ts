import { z } from 'zod';
import { fetchCatalogCall } from './call';
import {
  JsonRpcFailure,
  ProtocolAuthorityFailure,
  type Catalog,
  type ForwardedAuth,
} from './types';
import type { TraceContext } from './trace';

/**
 * MCP Tasks (`io.modelcontextprotocol/tasks`, SEP-1686) backed directly by
 * Cloud Agent child sessions (`cloudAgentNext` / `organizations.cloudAgentNext`).
 *
 * Advertised only on parent-scoped Cloud Agent connections (`auth.cloudAgentAuthority`)
 * so every task maps 1:1 onto a real persistent child session using the exact
 * upstream tRPC output schemas (`listChildSessionsOutput`, `baseGetSessionNextOutputSchema`,
 * and `interruptSession`). Calls `fetchCatalogCall` directly (bypassing the 16 KiB text
 * truncation cap) so sessions with large prompts always parse reliably.
 */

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

/** Matches `baseGetSessionNextOutputSchema` in `apps/web/src/routers/cloud-agent-next-schemas.ts`. */
const GetSessionOutputSchema = z.looseObject({
  sessionId: z.string().min(1),
  title: z.string().nullable().optional(),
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

/** Matches `interruptSession` output `{ success, message, processesFound }`. */
const InterruptSessionOutputSchema = z.looseObject({
  success: z.boolean().optional(),
  message: z.string().optional(),
});

export function isTerminalTaskStatus(status: McpTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Map a Cloud Agent `execution.status` onto the SEP-1686 `TaskStatus` enum. */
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

function epochMsToIso(value: number | null | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(value).toISOString();
}

function getSessionToTask(session: z.infer<typeof GetSessionOutputSchema>): McpTask {
  const exec = session.execution ?? null;
  const status = mapExecutionStatus(exec?.status);
  const statusMessage =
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
  if (
    !authority ||
    authority.ownerId !== auth.kiloUserId ||
    authority.organizationId !== (auth.organizationId ?? null) ||
    authority.expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    throw new ProtocolAuthorityFailure('Cloud Agent authority does not permit this request');
  }
  return authority;
}

async function fetchChildProcedure(
  options: TaskExecOptions,
  procedure: 'listChildSessions' | 'getSession' | 'interruptSession',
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
    throw new JsonRpcFailure(-32000, `Child session procedure "${path}" is unavailable.`);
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
    ...(options.trace ? { trace: options.trace } : {}),
  });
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
    throw new JsonRpcFailure(-32000, 'Unexpected response shape from listChildSessions.');
  }
  // `listChildSessions` returns IDs only (no status), so hydrate each child's real
  // `execution.status` from `getSession` in parallel. Drop children whose lookup fails
  // as deleted/not-found instead of fabricating a `working` status; rethrow authority or
  // retryable upstream failures.
  const hydrated = await Promise.all(
    parsed.data.sessions.map(async entry => {
      try {
        return await getMcpTask(options, entry.cloudAgentSessionId);
      } catch (error) {
        if (
          error instanceof JsonRpcFailure &&
          (error.data?.['trpcCode'] === 'NOT_FOUND' || error.data?.['httpStatus'] === 404)
        ) {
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
  const raw = await fetchChildProcedure(options, 'getSession', { cloudAgentSessionId: taskId });
  const parsed = GetSessionOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new JsonRpcFailure(-32000, 'Unexpected response shape from getSession.');
  }
  return getSessionToTask(parsed.data);
}

export async function cancelMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  // SEP-1686: cancelling an already-terminal task MUST be rejected with -32602.
  const current = await getMcpTask(options, taskId);
  if (isTerminalTaskStatus(current.status)) {
    throw new JsonRpcFailure(
      -32602,
      `Cannot cancel task "${taskId}" because it is already in terminal status "${current.status}".`
    );
  }
  const raw = await fetchChildProcedure(options, 'interruptSession', { sessionId: taskId });
  const parsed = InterruptSessionOutputSchema.safeParse(raw);
  if (parsed.success && parsed.data.success === false) {
    throw new JsonRpcFailure(
      -32000,
      parsed.data.message ?? `Could not interrupt child session "${taskId}".`
    );
  }
  return {
    ...current,
    status: 'cancelled',
    statusMessage:
      parsed.success && parsed.data.message ? parsed.data.message : 'Child session interrupted.',
    lastUpdatedAt: new Date().toISOString(),
    pollInterval: undefined,
  };
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new JsonRpcFailure(-32000, 'Request cancelled while waiting for task result.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new JsonRpcFailure(-32000, 'Request cancelled while waiting for task result.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * SEP-1686 `tasks/result`: blocks until the child session reaches a terminal status
 * (`completed`, `failed`, or `cancelled`) within the Worker request wait budget.
 * If the task is still running when the wait budget expires, raises a retryable
 * `-32000` transport timeout (never `-32602` and never a non-terminal snapshot).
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

  while (true) {
    const raw = await fetchChildProcedure(options, 'getSession', { cloudAgentSessionId: taskId });
    const parsed = GetSessionOutputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new JsonRpcFailure(-32000, 'Unexpected response shape from getSession.');
    }
    const task = getSessionToTask(parsed.data);
    if (isTerminalTaskStatus(task.status)) {
      const summaryPayload = {
        sessionId: parsed.data.sessionId,
        title: parsed.data.title ?? null,
        status: task.status,
        execution: parsed.data.execution ?? null,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(summaryPayload) }],
        ...(task.status === 'failed' ? { isError: true } : {}),
        _meta: { [RELATED_TASK_META_KEY]: { taskId } },
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new JsonRpcFailure(
        -32000,
        `Task "${taskId}" is still "${task.status}" after waiting. Retry tasks/result or poll tasks/get.`,
        { taskId, status: task.status, retryable: true }
      );
    }
    await delayMs(Math.min(pollMs, remaining), options.signal);
  }
}
