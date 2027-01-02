/**
 * The most sessions one batched widget approval-key request may name.
 *
 * Shared by the Web internal client and the Cloud Agent Worker's
 * `/internal/widgets/approval-keys` endpoint so both enforce the same batch
 * boundary without redeclaring the limit.
 */
export const WIDGET_APPROVAL_KEY_BATCH_LIMIT = 100;
