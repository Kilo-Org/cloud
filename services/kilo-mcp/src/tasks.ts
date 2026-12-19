import { z } from 'zod';
import { runChildSessionTool } from './child-session-tools';
import { JsonRpcFailure, type Catalog, type ForwardedAuth } from './types';
import type { TraceContext } from './trace';

/**
 * MCP Tasks (`io.modelcontextprotocol/tasks`, SEP-1686) backed directly by
 * Cloud Agent child sessions (`child-session-tools.ts`).
 *
 * Advertised only on parent-scoped Cloud Agent connections (`auth.cloudAgentAuthority`)
 * so every task maps 1:1 onto a real persistent child session with zero in-memory
 * stubs or duplicate state.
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
    cursor: z.string().min(1).max(512).optional(),
  })
  .passthrough()
  .optional();

export const taskIdParamsSchema = z
  .object({
    taskId: z.string().trim().min(1).max(256),
  })
  .passthrough();

const DEFAULT_POLL_INTERVAL_MS = 5_000;

const ChildSessionWireSchema = z.looseObject({
  sessionId: z.string().optional(),
  id: z.string().optional(),
  status: z.unknown().optional(),
  state: z.unknown().optional(),
  statusMessage: z.string().optional(),
  error: z.string().optional(),
  title: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  lastUpdatedAt: z.string().optional(),
});

const ChildSessionEnvelopeSchema = z.looseObject({
  session: ChildSessionWireSchema.optional(),
});

const ChildSessionListWireSchema = z.union([
  z.array(ChildSessionWireSchema),
  z.looseObject({
    sessions: z.array(ChildSessionWireSchema).optional(),
    items: z.array(ChildSessionWireSchema).optional(),
    nextCursor: z.string().optional(),
  }),
]);

/** Map a Cloud Agent child session status string onto the SEP-1686 TaskStatus enum. */
export function mapChildSessionStatus(raw: unknown): McpTaskStatus {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  switch (normalized) {
    case 'waiting_for_input':
    case 'input_required':
    case 'pending_question':
    case 'needs_input':
    case 'awaiting_input':
      return 'input_required';
    case 'completed':
    case 'complete':
    case 'succeeded':
    case 'finished':
    case 'done':
    case 'idle':
      return 'completed';
    case 'failed':
    case 'error':
    case 'errored':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'stopped':
    case 'aborted':
      return 'cancelled';
    default:
      return 'working';
  }
}

function sessionObjectToTask(
  raw: z.infer<typeof ChildSessionWireSchema>,
  fallbackId?: string
): McpTask | null {
  const id = raw.sessionId ?? raw.id ?? fallbackId;
  if (!id) return null;
  const status = mapChildSessionStatus(raw.status ?? raw.state);
  const statusMessage = raw.statusMessage ?? raw.error ?? raw.title;
  const createdAt = raw.createdAt;
  const lastUpdatedAt = raw.updatedAt ?? raw.lastUpdatedAt ?? createdAt;
  return {
    taskId: id,
    status,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
    ttl: null,
    ...(status === 'working' || status === 'input_required'
      ? { pollInterval: DEFAULT_POLL_INTERVAL_MS }
      : {}),
  };
}

type TaskExecOptions = {
  auth: ForwardedAuth;
  catalog: Catalog;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  trace?: TraceContext;
};

export async function listMcpTasks(
  options: TaskExecOptions,
  cursor?: string
): Promise<{ tasks: McpTask[]; nextCursor?: string }> {
  const rawResult = await runChildSessionTool({
    ...options,
    name: 'list_child_sessions',
    args: cursor !== undefined ? { cursor } : {},
  });
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawResult.text);
  } catch {
    throw new JsonRpcFailure(-32000, 'Could not parse child sessions list.');
  }
  const validated = ChildSessionListWireSchema.safeParse(rawJson);
  const items = !validated.success
    ? []
    : Array.isArray(validated.data)
      ? validated.data
      : (validated.data.sessions ?? validated.data.items ?? []);
  const tasks: McpTask[] = [];
  for (const item of items) {
    const task = sessionObjectToTask(item);
    if (task) tasks.push(task);
  }
  const nextCursor =
    validated.success && !Array.isArray(validated.data) ? validated.data.nextCursor : undefined;
  return {
    tasks,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

export async function getMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  const rawResult = await runChildSessionTool({
    ...options,
    name: 'get_session',
    args: { cloudAgentSessionId: taskId },
  });
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawResult.text);
  } catch {
    throw new JsonRpcFailure(-32000, 'Could not parse child session status.');
  }
  const envelope = ChildSessionEnvelopeSchema.safeParse(rawJson);
  const direct = ChildSessionWireSchema.safeParse(rawJson);
  const record =
    envelope.success && envelope.data.session
      ? envelope.data.session
      : direct.success
        ? direct.data
        : {};
  const task = sessionObjectToTask(record, taskId);
  if (!task) {
    throw new JsonRpcFailure(-32602, `Task not found: "${taskId}".`);
  }
  return task;
}

export async function cancelMcpTask(options: TaskExecOptions, taskId: string): Promise<McpTask> {
  await runChildSessionTool({
    ...options,
    name: 'interrupt_session',
    args: { sessionId: taskId },
  });
  return {
    taskId,
    status: 'cancelled',
    statusMessage: 'Child session interrupted.',
    lastUpdatedAt: new Date().toISOString(),
    ttl: null,
  };
}

export async function getMcpTaskResult(
  options: TaskExecOptions,
  taskId: string
): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  _meta: { [RELATED_TASK_META_KEY]: { taskId: string } };
}> {
  const rawResult = await runChildSessionTool({
    ...options,
    name: 'get_session',
    args: { cloudAgentSessionId: taskId },
  });
  let status: McpTaskStatus = 'working';
  try {
    const rawJson: unknown = JSON.parse(rawResult.text);
    const envelope = ChildSessionEnvelopeSchema.safeParse(rawJson);
    const direct = ChildSessionWireSchema.safeParse(rawJson);
    const record =
      envelope.success && envelope.data.session
        ? envelope.data.session
        : direct.success
          ? direct.data
          : {};
    status = mapChildSessionStatus(record.status ?? record.state);
  } catch {
    // Keep raw text payload below.
  }
  return {
    content: [{ type: 'text', text: rawResult.text }],
    ...(status === 'failed' ? { isError: true } : {}),
    _meta: { [RELATED_TASK_META_KEY]: { taskId } },
  };
}
