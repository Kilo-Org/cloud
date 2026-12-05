import { z } from 'zod';

// Web renews readiness from a one-minute cron, so the lease must outlive a missed run.
// The receiver refuses a cutoff past this window plus one clock-skew margin.
export const UTS_WEB_HEARTBEAT_MAX_WINDOW_MS = 150_000;
export const UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS = 250;
export const WebAuthorityHeartbeatRequestSchema = z.strictObject({
  accept_by: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type WebAuthorityHeartbeatRequest = z.infer<typeof WebAuthorityHeartbeatRequestSchema>;
export const WebAuthorityHeartbeatAnswerSchema = z.union([
  WebAuthorityHeartbeatRequestSchema.extend({ ready: z.literal(true) }),
  z.strictObject({ ready: z.literal(false) }),
]);
