import {
  classifyKiloPassOrgProcessingCondition,
  type KiloPassCadenceValue,
  type KiloPassOrgAgreementState,
  type KiloPassOrgBonusState,
  type KiloPassOrgConditionKind,
  type KiloPassOrgProcessingCondition,
  type KiloPassOrgSummaryState,
  type KiloPassTierValue,
} from '@kilocode/app-shared/commerce';
import { fromMicrodollars } from '@kilocode/app-shared/utils';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatDate, formatNumber, formatPrefixedUsd, UNMEASURED_VALUE } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/**
 * Minimal structural shape of the `organizations.kiloPass.detail` output needed
 * here, following `org-kilo-pass-row-state.ts`: the model stays free of
 * tRPC/React Native imports and the real query result passes structurally.
 */
export type OrgKiloPassDetail = {
  state: KiloPassOrgSummaryState;
  commercialState: KiloPassOrgAgreementState;
  processingCondition: KiloPassOrgProcessingCondition;
  tier: KiloPassTierValue;
  cadence: KiloPassCadenceValue;
  terms: {
    tier: KiloPassTierValue;
    tierName: string;
    pricePerPassUsd: number;
    baseCreditsPerPassUsd: number;
    bonusCreditsPerPassUsd: number;
    unlockSpendPerPassUsd: number;
    bonusMode: 'after_base' | 'upfront';
  };
  paidSeatCount: number;
  nextPaidSeatCount: number;
  planVersion: number;
  paidThrough: string | null;
  currentWindow: { startsAt: string; endsAt: string } | null;
  nextWindowStartsAt: string | null;
  latestRun: {
    id: string;
    state: 'pending' | 'running' | 'succeeded' | 'blocked' | 'failed';
    window: { startsAt: string; endsAt: string };
    failureCode: string | null;
    attemptCount: number;
  } | null;
  currentAllocations: {
    organizationId: string;
    organizationName: string;
    passCount: number;
    kind: 'parent' | 'child';
    hasProratedCredits: boolean;
    baseCreditsMicrodollars: number;
    qualifyingSpendMicrodollars: number;
    unlockTargetMicrodollars: number;
    bonusCreditsMicrodollars: number;
    bonusState: KiloPassOrgBonusState;
  }[];
  nextAllocations: {
    organizationId: string;
    organizationName: string;
    passCount: number;
    kind: 'parent' | 'child';
  }[];
};

type DetailTone = 'default' | 'warn' | 'danger' | 'muted';

type StatusPresentation = {
  label: string;
  tone: DetailTone;
};

type AllocationRow = {
  organizationId: string;
  organizationName: string;
  kind: 'parent' | 'child';
  passCount: number;
  passCountLabel: string;
  creditsLabel: string;
};

type ConditionSummary = {
  kind: KiloPassOrgConditionKind;
  title: string;
  description: string;
  retryableRunId: string | null;
};

type DetailPresentation = {
  statusLabel: string;
  statusTone: DetailTone;
  tierName: string;
  creditsPerPassLabel: string;
  paidSeatsValue: string;
  cadenceLabel: string;
  paidThroughLabel: string;
  currentWindowLabel: string;
  nextWindowStartsLabel: string;
  currentAllocations: AllocationRow[];
  nextAllocations: AllocationRow[];
  hasUpcomingChanges: boolean;
  condition: ConditionSummary | null;
  showCurrentIssuance: boolean;
  showEnded: boolean;
  isCancelable: boolean;
  isResumable: boolean;
};

// The detail readout prints counts and prices through the locale number
// formatter, which resolves to Western digits for Arabic in this runtime. Pin
// the date digits to the same system so one screen never mixes script digits.
const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  numberingSystem: 'latn',
};

function formatUsd(value: number): string {
  return isolateLtrBidiText(
    formatPrefixedUsd(value, i18n.language, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    })
  );
}

/** Backend timestamps are PostgreSQL instants; Hermes needs `parseTimestamp`. */
function formatDetailDate(value: string | null, fallback = UNMEASURED_VALUE): string {
  if (value === null || value.length === 0) {
    return fallback;
  }
  const date = parseTimestamp(value);
  if (Number.isNaN(date.getTime())) {
    return fallback;
  }
  return formatDate(date, i18n.language, DATE_OPTIONS);
}

function passCountLabel(count: number): string {
  // An Arabic dual noun already names two, so printing the numeral beside it
  // ("2 تمريرتان") reads double-counted; the other plural categories keep it.
  const displayCount =
    i18n.language === 'ar' && count === 2 ? '' : formatNumber(count, i18n.language);
  return i18n.t('organization.kiloPass.detail.passCount', { count, displayCount }).trim();
}

function statusPresentation(
  detail: OrgKiloPassDetail,
  paidThroughLabel: string
): StatusPresentation {
  if (detail.commercialState === 'active') {
    return { label: i18n.t('kiloPass.statusActive'), tone: 'default' };
  }
  if (detail.commercialState === 'cancel_at_period_end') {
    return detail.paidThrough === null
      ? { label: i18n.t('organization.kiloPass.canceling'), tone: 'warn' }
      : {
          label: i18n.t('kiloPass.manage.cancelScheduled', { date: paidThroughLabel }),
          tone: 'warn',
        };
  }
  if (detail.commercialState === 'pending_payment') {
    return { label: i18n.t('organization.kiloPass.paymentPending'), tone: 'warn' };
  }
  return { label: i18n.t('organization.kiloPass.ended'), tone: 'muted' };
}

const CONDITION_TITLE_KEYS = {
  manual: 'organization.kiloPass.processingNeedsReview',
  blocked: 'organization.kiloPass.processingBlocked',
  overallocated: 'organization.kiloPass.overallocated',
  failed: 'organization.kiloPass.creditProcessingDelayed',
  payment_review: 'organization.kiloPass.paymentNeedsAttention',
} satisfies Record<KiloPassOrgConditionKind, string>;

const CONDITION_DESCRIPTION_KEYS = {
  manual: 'organization.kiloPass.detail.condition.manual',
  blocked: 'organization.kiloPass.detail.condition.blocked',
  overallocated: 'organization.kiloPass.detail.condition.overallocated',
  failed: 'organization.kiloPass.detail.condition.failed',
  payment_review: 'organization.kiloPass.detail.condition.payment_review',
} satisfies Record<KiloPassOrgConditionKind, string>;

/**
 * The failure copy a Kilo Pass detail mutation shows. The server sends the
 * actionable explanation for a refused cancellation, resume or retry; a
 * non-Error rejection falls back to the localized generic line.
 */
export function orgKiloPassErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : i18n.t('common.somethingWentWrong');
}

export function canRetryLatestRun(latestRun: OrgKiloPassDetail['latestRun']): boolean {
  return latestRun !== null && (latestRun.state === 'failed' || latestRun.state === 'blocked');
}

function conditionSummary(detail: OrgKiloPassDetail): ConditionSummary | null {
  const kind = classifyKiloPassOrgProcessingCondition(detail.processingCondition);
  if (kind === null) {
    return null;
  }
  const latestRun = detail.latestRun;
  const retryableRunId =
    kind === 'failed' && latestRun !== null && canRetryLatestRun(latestRun) ? latestRun.id : null;
  return {
    kind,
    title: i18n.t(CONDITION_TITLE_KEYS[kind]),
    description: i18n.t(CONDITION_DESCRIPTION_KEYS[kind]),
    retryableRunId,
  };
}

type CurrentAllocation = OrgKiloPassDetail['currentAllocations'][number];
type NextAllocation = OrgKiloPassDetail['nextAllocations'][number];

function allocationRows(allocations: readonly CurrentAllocation[]): AllocationRow[] {
  return allocations.map(allocation => ({
    organizationId: allocation.organizationId,
    organizationName: allocation.organizationName,
    kind: allocation.kind,
    passCount: allocation.passCount,
    passCountLabel: passCountLabel(allocation.passCount),
    creditsLabel: formatUsd(fromMicrodollars(allocation.baseCreditsMicrodollars)),
  }));
}

function nextAllocationRows(allocations: readonly NextAllocation[]): AllocationRow[] {
  return allocations.map(allocation => ({
    organizationId: allocation.organizationId,
    organizationName: allocation.organizationName,
    kind: allocation.kind,
    passCount: allocation.passCount,
    passCountLabel: passCountLabel(allocation.passCount),
    creditsLabel: formatUsd(0),
  }));
}

function hasUpcomingChanges(detail: OrgKiloPassDetail): boolean {
  if (detail.commercialState === 'pending_payment' || detail.commercialState === 'ended') {
    return false;
  }
  if (detail.nextPaidSeatCount !== detail.paidSeatCount) {
    return true;
  }
  const current = new Map(
    detail.currentAllocations.map(allocation => [allocation.organizationId, allocation.passCount])
  );
  const next = new Map(
    detail.nextAllocations.map(allocation => [allocation.organizationId, allocation.passCount])
  );
  const ids = new Set([...current.keys(), ...next.keys()]);
  return [...ids].some(id => (current.get(id) ?? 0) !== (next.get(id) ?? 0));
}

export function getOrgKiloPassDetailPresentation(detail: OrgKiloPassDetail): DetailPresentation {
  const paidThroughLabel = formatDetailDate(detail.paidThrough);
  const status = statusPresentation(detail, paidThroughLabel);
  const currentWindowLabel =
    detail.currentWindow === null
      ? i18n.t('organization.kiloPass.detail.noCurrentPeriod')
      : i18n.t('common.timeRange', {
          start: formatDetailDate(detail.currentWindow.startsAt),
          end: formatDetailDate(detail.currentWindow.endsAt),
        });
  const nextWindowStartsLabel =
    detail.nextWindowStartsAt === null
      ? i18n.t('organization.kiloPass.detail.notScheduled')
      : i18n.t('organization.kiloPass.detail.startsOn', {
          date: formatDetailDate(detail.nextWindowStartsAt),
        });

  return {
    statusLabel: status.label,
    statusTone: status.tone,
    tierName: detail.terms.tierName,
    creditsPerPassLabel: formatUsd(detail.terms.baseCreditsPerPassUsd),
    paidSeatsValue: formatNumber(detail.paidSeatCount, i18n.language),
    cadenceLabel:
      detail.cadence === 'yearly'
        ? i18n.t('kiloPass.cadenceYearly')
        : i18n.t('kiloPass.cadenceMonthly'),
    paidThroughLabel,
    currentWindowLabel,
    nextWindowStartsLabel,
    currentAllocations: allocationRows(detail.currentAllocations),
    nextAllocations: nextAllocationRows(detail.nextAllocations),
    hasUpcomingChanges: hasUpcomingChanges(detail),
    condition: conditionSummary(detail),
    showCurrentIssuance: detail.commercialState !== 'pending_payment',
    showEnded: detail.commercialState === 'ended',
    isCancelable: detail.commercialState === 'active',
    isResumable: detail.commercialState === 'cancel_at_period_end',
  };
}
