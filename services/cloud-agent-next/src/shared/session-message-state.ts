import { z } from 'zod';

export const SessionMessageCompletionSourceSchema = z.enum([
  'assistant_message_event',
  'manual_compact_summarize',
  'idle_reconciliation',
  'wrapper_failure',
  'interrupt',
  'delivery_failure',
  'canceled',
]);
export type SessionMessageCompletionSource = z.infer<typeof SessionMessageCompletionSourceSchema>;

export const SessionMessageStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'interrupted',
]);
export type SessionMessageStatus = z.infer<typeof SessionMessageStatusSchema>;

export const ExecutionLifecycleStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
]);
export type ExecutionLifecycleStatus = z.infer<typeof ExecutionLifecycleStatusSchema>;
