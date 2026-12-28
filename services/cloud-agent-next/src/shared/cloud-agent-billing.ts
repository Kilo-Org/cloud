import { z } from 'zod';

/**
 * Cross-boundary wire schema for a billing failure delivered by the cloud
 * agent. Both this schema and its `payer` object are `.strict()` on purpose:
 * a payload carrying any unrecognized field fails parsing, and callers
 * (for example `parseCustomerBillingFailure`) discard the whole failure and
 * fall back to generic error copy instead of rendering partial details.
 *
 * Deploy-skew note: adding or renaming a field is a wire-format change.
 * Readers running older code reject a failure that carries a field they do
 * not recognize, so readers must ship the new shape before producers emit it.
 *
 * Field semantics:
 * - `code`: `INSUFFICIENT_CREDITS` (the payer cannot cover the request),
 *   `COMPUTE_STOPPING` (compute is winding down), or `BILLING_UNAVAILABLE`
 *   (billing state cannot be determined right now).
 * - `payer`: who is responsible for the charge; `type` is `user` or `org`
 *   and `id` is the non-empty identifier of that user or organization.
 * - `retryable`: whether retrying the same request later can succeed.
 * - `remainingMicrodollars`: optional non-negative integer balance in
 *   microdollars; zero is meaningful (a drained balance), not "unknown".
 * - `minimumRequiredMicrodollars`: optional non-negative integer amount in
 *   microdollars needed to proceed.
 */
export const customerBillingFailureSchema = z
  .object({
    code: z.enum(['INSUFFICIENT_CREDITS', 'COMPUTE_STOPPING', 'BILLING_UNAVAILABLE']),
    payer: z.object({ type: z.enum(['user', 'org']), id: z.string().min(1) }).strict(),
    retryable: z.boolean(),
    remainingMicrodollars: z.number().int().nonnegative().optional(),
    minimumRequiredMicrodollars: z.number().int().nonnegative().optional(),
  })
  .strict();

export type CustomerBillingFailure = z.infer<typeof customerBillingFailureSchema>;
