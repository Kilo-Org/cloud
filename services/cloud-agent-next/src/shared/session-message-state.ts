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
