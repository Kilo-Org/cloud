import { z } from 'zod';

/** Internal heartbeat route that renews the Web authority's readiness fence. */
export const UTS_AUTHORITY_READINESS_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
/** Internal route that checks whether the Web authority's readiness fence is fresh. */
export const UTS_AUTHORITY_READINESS_CHECK_PATH = '/internal/authority/readiness/check';
/**
 * Nominal heartbeat window budget before subtracting `UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS` on each
 * side; the sender publishes its primary DB clock plus the reduced window (14,500 ms).
 */
export const UTS_WEB_HEARTBEAT_MAX_WINDOW_MS = 15_000;
/** Allowed clock skew added to the nominal window when the receiver judges a heartbeat. */
export const UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS = 250;
/**
 * Receiver's upper acceptance ceiling for `accept_by`, not a granted lifetime: a cutoff is live
 * only while `clock < cutoff <= clock + 15_250 ms` on the receiver's primary clock. The actual
 * freshness granted ends at the absolute `accept_by` cutoff, which may be much shorter.
 */
export const UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS =
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;
/**
 * Request to renew the Web authority readiness fence.
 *
 * `accept_by` is an absolute UTC epoch-millisecond cutoff, stored directly as `fresh_until`
 * (`to_timestamp(accept_by / 1000.0)`), so a transaction that commits late cannot extend
 * freshness past it. `generation` is the sender's observed generation and must advance
 * monotonically: a higher generation replaces the stored cutoff and generation when the cutoff
 * is live; a lower generation is always refused; an equal generation is accepted only as an
 * idempotent replay when the cutoff is live and exactly equals the stored `fresh_until`.
 */
export const WebAuthorityHeartbeatRequestSchema = z.strictObject({
  accept_by: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type WebAuthorityHeartbeatRequest = z.infer<typeof WebAuthorityHeartbeatRequestSchema>;
/**
 * Answer to a heartbeat request. HTTP 200 echoes `{ ready: true, accept_by, generation }` only
 * after the committed row is verified fresh on the primary's clock post-commit; refusals return
 * HTTP 409 with `{ ready: false }`.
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
