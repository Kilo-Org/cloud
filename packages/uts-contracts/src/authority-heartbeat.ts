import { z } from 'zod';

export const UTS_AUTHORITY_READINESS_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const UTS_AUTHORITY_READINESS_CHECK_PATH = '/internal/authority/readiness/check';
export const UTS_WEB_HEARTBEAT_MAX_WINDOW_MS = 15_000;
export const UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS = 250;
export const UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS =
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;
export const WebAuthorityHeartbeatRequestSchema = z.strictObject({
  accept_by: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type WebAuthorityHeartbeatRequest = z.infer<typeof WebAuthorityHeartbeatRequestSchema>;
export const WebAuthorityHeartbeatAnswerSchema = z.union([
  WebAuthorityHeartbeatRequestSchema.extend({ ready: z.literal(true) }),
  z.strictObject({ ready: z.literal(false) }),
]);
export const WebAuthorityReadinessCheckRequestSchema = z.strictObject({});
export type WebAuthorityReadinessCheckRequest = z.infer<
  typeof WebAuthorityReadinessCheckRequestSchema
>;
export const WebAuthorityReadinessCheckAnswerSchema = z.strictObject({
  outcome: z.literal('ready'),
});
export type WebAuthorityReadinessCheckAnswer = z.infer<
  typeof WebAuthorityReadinessCheckAnswerSchema
>;
