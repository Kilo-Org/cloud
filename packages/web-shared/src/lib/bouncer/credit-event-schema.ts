import * as z from 'zod';

import {
  CHARGE_EVENT_TYPES,
  STORE_ENVIRONMENTS,
  STORE_EVENT_TYPES,
  STORE_PROVIDERS,
  STORE_REASONS,
} from './credit-event-contract';

/**
 * Runtime validator for the persisted credit-event wire body.
 *
 * The outbox stores JSON, which is untrusted at the dispatch boundary: a row may have been written
 * by an older deploy, so the drainer validates it before sending. The schema checks the structural
 * essentials (the discriminant, the dedupe ids, and the store-side provider/reference) and forwards
 * every declared field untouched. Apart from those required fields, the declared fields are
 * optional; string fields are strings and the numeric fields (`amountCents` and, for charge events,
 * `accountUsedMicrodollars`) are numbers. Persisted timestamps are strings because JSON cannot
 * contain a Date. A schema parse failure is a terminal `invalid_payload` with no delivery attempt;
 * bouncer validates the rest, so a body that passes this schema but is rejected by bouncer surfaces
 * as a visible 400 that the outbox retries.
 */
const chargeEventType = z.enum(CHARGE_EVENT_TYPES);

const storeEventType = z.enum(STORE_EVENT_TYPES);

const chargeBodySchema = z
  .object({
    type: chargeEventType,
    eventId: z.string().min(1),
    userId: z.string().min(1),
    orgId: z.string().optional(),
    occurredAt: z.string().optional(),
    cardFingerprint: z.string().optional(),
    ip: z.string().optional(),
    ja4: z.string().optional(),
    flow: z.string().optional(),
    amountCents: z.number().optional(),
    accountCreatedAt: z.string().optional(),
    accountUsedMicrodollars: z.number().optional(),
    ipCountry: z.string().optional(),
    cardCountry: z.string().optional(),
    disputeId: z.string().optional(),
  })
  .passthrough();

const storeBodySchema = z
  .object({
    type: storeEventType,
    eventId: z.string().min(1),
    userId: z.string().min(1),
    orgId: z.string().optional(),
    occurredAt: z.string().optional(),
    provider: z.enum(STORE_PROVIDERS),
    originalTransactionId: z.string().optional(),
    referenceId: z.string().min(1),
    environment: z.enum(STORE_ENVIRONMENTS).optional(),
    amountCents: z.number().optional(),
    reason: z.enum(STORE_REASONS).optional(),
  })
  .passthrough();

const creditEventBodySchema = z.union([storeBodySchema, chargeBodySchema]);

/**
 * Validates a persisted wire body, returning it with all fields preserved, or null when it is not a
 * recognizable credit event.
 */
export function parseBouncerCreditEventBody(value: unknown): Record<string, unknown> | null {
  const parsed = creditEventBodySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
