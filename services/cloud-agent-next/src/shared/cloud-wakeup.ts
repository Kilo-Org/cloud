import { z } from 'zod';

export const CLOUD_WAKEUP_MIN_SLEEP_MS = 10 * 60_000;
export const CLOUD_WAKEUP_MIN_DELAY_MS = 10_000;
export const CLOUD_WAKEUP_HOLD_MARGIN_MS = 30_000;
export const CLOUD_WAKEUP_RETRY_MS = 5_000;
export const CLOUD_WAKEUP_RETRY_LIMIT_MS = 2 * 60_000;
export const CLOUD_WAKEUP_HEADER = 'x-kilo-cloud-wakeup';
export const CLOUD_WAKEUP_CAPABILITY = '1';
// Advertised on the upgrade by wrappers that can reconcile their pending wakeup
// ID from the canonical Session DO state in route metadata.
export const CLOUD_WAKEUP_STATE_HEADER = 'x-kilo-cloud-wakeup-state';
export const CLOUD_WAKEUP_STATE_CAPABILITY = '1';

export const cloudWakeupCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('schedule'),
      callId: z.string().min(1).max(512),
      delay: z.string().min(1).max(32),
      prompt: z.string().trim().min(1).max(8000),
    })
    .strict(),
  z.object({ action: z.literal('cancel'), id: z.string().min(1).max(128) }).strict(),
]);
export type CloudWakeupCommand = z.infer<typeof cloudWakeupCommandSchema>;

export const CLOUD_WAKEUP_MODES = ['stay-awake', 'sleep'] as const;
export const CLOUD_WAKEUP_STATES = ['pending', 'fired', 'cancelled', 'failed'] as const;

export const cloudWakeupSchema = z.object({
  id: z.string(),
  dueAt: z.number().int(),
  prompt: z.string(),
  mode: z.enum(CLOUD_WAKEUP_MODES),
  state: z.enum(CLOUD_WAKEUP_STATES),
  failure: z.string().nullable(),
});
export type CloudWakeup = z.infer<typeof cloudWakeupSchema>;

export const cloudWakeupReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), wakeup: cloudWakeupSchema }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type CloudWakeupReply = z.infer<typeof cloudWakeupReplySchema>;

/**
 * Bounded canonical wakeup identity and lifecycle state passed to capable
 * wrappers during route preparation. It never carries the prompt or failure.
 */
export const cloudWakeupStateSchema = z
  .object({
    id: z.string().min(1).max(128),
    state: z.enum(CLOUD_WAKEUP_STATES),
  })
  .strict();
export type CloudWakeupState = z.infer<typeof cloudWakeupStateSchema>;

export const CLOUD_WAKEUP_INSTRUCTION_KEY = 'cloud-wakeup';
export const CLOUD_WAKEUP_EXPIRED = 'Runtime authorization expired. Send a message to continue.';

export function cloudWakeupInstruction(wakeup: CloudWakeup): string {
  const mode =
    wakeup.mode === 'sleep'
      ? 'Sleep. A snapshot preserves files and chat state, not running processes, terminals, or memory.'
      : 'Stay awake.';
  return `${wakeup.id}: due ${new Date(wakeup.dueAt).toISOString()}. Mode: ${mode}`;
}
