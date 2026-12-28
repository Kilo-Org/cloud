import {
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
  type StripeDisputeCaseStatus as DisputeCaseStatus,
  type StripeDisputeOwnerClassification as DisputeOwnerClassification,
} from '@kilocode/db/schema-types';

export const DISPUTE_ACTION_RETRY_DELAY_MS = 5 * 60 * 1000;

export const ACCEPTABLE_DISPUTE_CASE_STATUSES = [
  StripeDisputeCaseStatus.NeedsAction,
  StripeDisputeCaseStatus.AcceptanceFailed,
  StripeDisputeCaseStatus.EnforcementFailed,
] as const;

export const DISPUTE_STATUS_FILTER_VALUES = [
  'all',
  ...Object.values(StripeDisputeCaseStatus),
] as const;

export type DisputeStatusFilter = (typeof DISPUTE_STATUS_FILTER_VALUES)[number];

export const DISPUTE_OWNER_FILTER_VALUES = [
  'all',
  ...Object.values(StripeDisputeOwnerClassification),
] as const;

export type DisputeOwnerFilter = (typeof DISPUTE_OWNER_FILTER_VALUES)[number];

const disputeStatusFilterSet = new Set<string>(DISPUTE_STATUS_FILTER_VALUES);
const disputeOwnerFilterSet = new Set<string>(DISPUTE_OWNER_FILTER_VALUES);

export function parseDisputeStatusFilter(value: string | null): DisputeStatusFilter {
  return value !== null && disputeStatusFilterSet.has(value)
    ? (value as DisputeStatusFilter)
    : StripeDisputeCaseStatus.NeedsAction;
}

export function parseDisputeOwnerFilter(value: string | null): DisputeOwnerFilter {
  return value !== null && disputeOwnerFilterSet.has(value) ? (value as DisputeOwnerFilter) : 'all';
}

type DisputeRetryFields = {
  nextRetryAt: string | null;
  acceptanceStartedAt: string | null;
};

type DisputeAcceptanceFields = DisputeRetryFields & {
  status: DisputeCaseStatus;
  ownerClassification: DisputeOwnerClassification;
  user: { id: string } | null;
  organization: { id: string } | null;
};

function timestampMillis(value: string | null): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

export function isProcessingDisputeRetryable(
  fields: DisputeRetryFields,
  now: number = Date.now()
): boolean {
  const retryAt = timestampMillis(fields.nextRetryAt);
  if (retryAt !== null && retryAt < now) {
    return true;
  }

  const acceptanceStartedAt = timestampMillis(fields.acceptanceStartedAt);
  return acceptanceStartedAt !== null && acceptanceStartedAt < now - DISPUTE_ACTION_RETRY_DELAY_MS;
}

export function canAcceptDisputeCase(
  fields: DisputeAcceptanceFields,
  now: number = Date.now()
): boolean {
  const ownerCanBeAccepted =
    (fields.ownerClassification === StripeDisputeOwnerClassification.Personal &&
      fields.user !== null) ||
    (fields.ownerClassification === StripeDisputeOwnerClassification.Organization &&
      fields.organization !== null);
  if (!ownerCanBeAccepted) {
    return false;
  }

  if (fields.status === StripeDisputeCaseStatus.Processing) {
    return isProcessingDisputeRetryable(fields, now);
  }

  return (ACCEPTABLE_DISPUTE_CASE_STATUSES as readonly string[]).includes(fields.status);
}
