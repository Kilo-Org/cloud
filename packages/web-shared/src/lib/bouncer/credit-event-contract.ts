/**
 * Runtime-neutral credit-event contract shared by the bouncer client and the persisted-body
 * validator. This module must not import server-only, zod, database, or client code, so both the
 * server client and the outbox schema can consume the same canonical tuples.
 */

/** Charge event discriminants bouncer accepts. */
export const CHARGE_EVENT_TYPES = [
  'charge.attempted',
  'charge.succeeded',
  'charge.failed',
  'charge.disputed',
  'charge.dispute_won',
  'charge.early_fraud_warning',
] as const;

export type ChargeEventType = (typeof CHARGE_EVENT_TYPES)[number];

/** Store event discriminants bouncer accepts. */
export const STORE_EVENT_TYPES = [
  'store.purchase',
  'store.refund',
  'store.refund_requested',
  'store.refund_declined',
  'store.refund_reversed',
  'store.revoked',
] as const;

export type StoreEventType = (typeof STORE_EVENT_TYPES)[number];

/** The store that sent a money event. */
export const STORE_PROVIDERS = ['apple', 'google'] as const;

export type StoreProvider = (typeof STORE_PROVIDERS)[number];

/** The store environment reported to bouncer. */
export const STORE_ENVIRONMENTS = ['production', 'sandbox'] as const;

export type StoreEnvironment = (typeof STORE_ENVIRONMENTS)[number];

/** The reason a store refunded, as the caller classified it from the store payload. */
export const STORE_REASONS = ['requested', 'issue', 'other'] as const;

export type StoreReason = (typeof STORE_REASONS)[number];
