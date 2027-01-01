import { z } from 'zod';

export const UTS_AUTHORITY_READINESS_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const UTS_AUTHORITY_READINESS_CHECK_PATH = '/internal/authority/readiness/check';
export const UTS_WEB_HEARTBEAT_MAX_WINDOW_MS = 15_000;
export const UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS = 250;
/**
 * Upper bound on how far in the future a receiver accepts an `accept_by` cutoff
 * (15,250 ms = max window + clock skew). This is an acceptance ceiling, not a
 * granted lifetime: the receiver only accepts a heartbeat while
 * `clock_timestamp() < accept_by <= clock_timestamp() + 15_250 ms`.
 */
export const UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS =
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;
/**
 * Request payload for a web authority readiness heartbeat.
 *
 * `accept_by` is an absolute UTC epoch-millisecond cutoff (not a duration). The
 * receiver stores it directly as `fresh_until`, so a transaction that commits
 * late cannot extend freshness past the sender's requested cutoff.
 *
 * `generation` is a strictly monotone positive safe integer (for example
 * `txid_current()`) used to order heartbeats:
 * - `generation < prior.generation` is rejected (`ready: false`).
 * - `generation === prior.generation` succeeds only as an idempotent replay,
 *   when the cutoff is still within the live acceptance window and matches the
 *   stored `fresh_until` exactly.
 * - `generation > prior.generation` advances both `generation` and
 *   `fresh_until` when the cutoff is within the live acceptance window.
 */
export const WebAuthorityHeartbeatRequestSchema = z.strictObject({
  accept_by: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type WebAuthorityHeartbeatRequest = z.infer<typeof WebAuthorityHeartbeatRequestSchema>;
/**
 * Response to a heartbeat request. When `ready: true`, the answer echoes the
 * exact accepted `accept_by` and `generation` so callers can verify the receipt
 * against their request.
 */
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
