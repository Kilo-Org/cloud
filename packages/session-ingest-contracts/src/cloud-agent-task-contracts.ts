import { z } from 'zod';

/**
 * Canonical Cloud Agent execution statuses, shared by the Cloud Agent worker
 * and web routers.
 */
export const CLOUD_AGENT_EXECUTION_STATUSES = [
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
] as const;

export const CloudAgentExecutionStatusSchema = z.enum(CLOUD_AGENT_EXECUTION_STATUSES);

export type CloudAgentExecutionStatus = z.infer<typeof CloudAgentExecutionStatusSchema>;

/**
 * Canonical message-result statuses, shared by the Cloud Agent worker,
 * web routers, and the MCP Tasks bridge.
 */
export const CLOUD_AGENT_MESSAGE_RESULT_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'interrupted',
] as const;

export const CloudAgentMessageResultStatusSchema = z.enum(CLOUD_AGENT_MESSAGE_RESULT_STATUSES);

export type CloudAgentMessageResultStatus = z.infer<typeof CloudAgentMessageResultStatusSchema>;

/**
 * Runtime-neutral Cloud Agent task read contracts consumed by the MCP Tasks
 * bridge. Loose object schemas preserve forward compatibility with fields
 * added by newer Cloud Agent deployments.
 */
export const CloudAgentTaskListChildSessionsOutputSchema = z.looseObject({
  sessions: z.array(
    z.looseObject({
      cloudAgentSessionId: z.string().min(1),
      initialMessageId: z.string().optional(),
      worktreeId: z.string().optional(),
    })
  ),
  nextCursor: z.string().optional(),
});

export const CloudAgentTaskGetSessionOutputSchema = z.looseObject({
  sessionId: z.string().min(1),
  title: z.string().nullable().optional(),
  initialMessageId: z.string().optional(),
  execution: z
    .looseObject({
      id: z.string(),
      status: CloudAgentExecutionStatusSchema,
      startedAt: z.number(),
      lastHeartbeat: z.number().nullable(),
      error: z.string().nullable(),
    })
    .nullable()
    .optional(),
});

export const CloudAgentTaskGetMessageResultOutputSchema = z.looseObject({
  cloudAgentSessionId: z.string().min(1),
  messageId: z.string().min(1),
  status: CloudAgentMessageResultStatusSchema,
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

export const CloudAgentTaskInterruptSessionOutputSchema = z.looseObject({
  success: z.boolean().optional(),
  message: z.string().optional(),
});

export const CloudAgentTaskGetSessionMessagesPageOutputSchema = z.looseObject({
  messages: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const CloudAgentPendingQuestionItemSchema = z.looseObject({
  question: z.string().optional(),
  header: z.string().optional(),
  multiple: z.boolean().optional(),
  custom: z.boolean().optional(),
  options: z
    .array(
      z.looseObject({
        label: z.string(),
        description: z.string().optional(),
      })
    )
    .optional(),
});

export const CloudAgentPendingInteractionEntrySchema = z.looseObject({
  id: z.string().min(1).optional(),
  questionId: z.string().min(1).optional(),
  interactionId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  kind: z.string().optional(),
  type: z.string().optional(),
  questions: z.array(CloudAgentPendingQuestionItemSchema).optional(),
});
