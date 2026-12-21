import { z } from 'zod';

// prettier-ignore
export const cloudAgentMessageStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'interrupted']);
export type CloudAgentMessageStatus = z.infer<typeof cloudAgentMessageStatusSchema>;

// prettier-ignore
export const cloudAgentExecutionStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'interrupted']);

export const cloudAgentMessageCompletionSourceSchema = z.enum([
  'assistant_message_event',
  'manual_compact_summarize',
  'idle_reconciliation',
  'wrapper_failure',
  'interrupt',
  'delivery_failure',
  'canceled',
]);
export type CloudAgentMessageCompletionSource = z.infer<
  typeof cloudAgentMessageCompletionSourceSchema
>;
