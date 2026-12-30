/* eslint-disable max-lines -- keeps the hub row and full billing readout agreement mapping together. */
import {
  classifyKiloPassOrgProcessingCondition,
  type KiloPassOrgAgreementState,
  type KiloPassOrgConditionKind,
  type KiloPassOrgProcessingCondition,
  type KiloPassOrgSummaryState,
  type KiloPassTierValue,
} from '@kilocode/app-shared/commerce';
import { i18n } from '@/i18n';
import { formatDate, formatNumber, formatPrefixedUsd } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/**
 * Summary states the shared contract does not name. The row renders them as
 * before so a payload carrying one does not fall through to "Not subscribed".
 */
type LegacyOrgKiloPassSummaryState = 'requires_action' | 'activating';

/** Versioned display terms stored on the agreement; the UI renders these rather than the tier catalog. */
export type OrgKiloPassSummaryTerms = {
  tier: KiloPassTierValue;
  tierName: string;
  pricePerPassUsd: number;
  baseCreditsPerPassUsd: number;
  bonusCreditsPerPassUsd: number;
  unlockSpendPerPassUsd: number;
  bonusMode: 'after_base' | 'upfront';
};

/**
 * Minimal structural shape of the `trpc.organizations.kiloPass.summary`
 * output needed here (the pattern `lib/kilo-pass/state.ts` follows for the
 * personal pass): a narrow local input type keeps the pure mapper free of
 * tRPC/RN imports and testable in a node environment. The screen passes the
 * real tRPC result; structural typing keeps the two in lockstep.
 */
export type OrgKiloPassSummary = {
  state: KiloPassOrgSummaryState | LegacyOrgKiloPassSummaryState;
  commercialState: KiloPassOrgAgreementState | null;
  processingCondition: KiloPassOrgProcessingCondition | null;
  agreement: {
    tier: KiloPassTierValue;
    cadence: 'monthly' | 'yearly';
    paidSeatCount: number;
    planVersion: number;
    paidThrough: string | null;
    terms: OrgKiloPassSummaryTerms;
  } | null;
};

type OrgKiloPassTone = 'default' | 'muted' | 'warn';

type OrgKiloPassBillingStatus = Readonly<{
  statusLabel: string;
  statusTone: OrgKiloPassTone;
}>;

export type OrgKiloPassRowState = {
  /** One-line state summary under the "Kilo Pass" title. */
  subtitle: string;
  /** Warn-tint the icon tile for states needing org-admin attention or action. */
  attention: boolean;
  /**
   * The ink of the billing row's value: `warn` for a state that needs
   * attention, `default` for a pass that is held or being set up, and `muted`
   * for a state that says no pass is in effect. The muted ink matches the
   * screen's other inert values ("No subscription", "Disabled").
   */
  tone: OrgKiloPassTone;
  /**
   * What pressing the row does. `retry` refetches the payload that could not
   * load (the summary, or the membership payload that decides whether this
   * organization has one). `none` opens the organization's billing page, the
   * surface that reads the pass's plan, seats and scheduled change; Kilo Pass
   * is no longer sold in either store, so that page states the pass and sells
   * nothing.
   */
  action: 'none' | 'retry';
  /** Trailing action label (only for `retry`). */
  actionLabel: string | null;
  /** Accessibility hint for the `retry` press; null on the billing destination. */
  accessibilityHint: string | null;
  /** True only while the summary loads — drives `accessibilityState.busy`. */
  loading: boolean;
};

export type OrgKiloPassConditionNotice = {
  kind: KiloPassOrgConditionKind;
  title: string;
  description: string;
};

export type OrgKiloPassBillingReadout =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error' }>
  | Readonly<{ kind: 'none' }>
  | Readonly<{
      kind: 'agreement';
      statusLabel: string;
      statusTone: OrgKiloPassTone;
      condition?: OrgKiloPassConditionNotice;
      planLabel: string;
      priceLabel: string;
      cadenceLabel: string;
      creditsLabel: string;
      dateLabel: string;
      dateValue: string | null;
    }>;

function paidSeatsLabel(count: number): string {
  return i18n.t('organization.kiloPass.paidSeat', {
    count,
    displayCount: formatNumber(count, i18n.language),
  });
}

/** Stored per-pass prices keep whole dollars whole and show cents otherwise. */
function formatAgreedUsd(amount: number): string {
  return formatPrefixedUsd(amount, i18n.language, {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function activeSubtitle(agreement: NonNullable<OrgKiloPassSummary['agreement']>): string {
  const price = formatAgreedUsd(agreement.terms.pricePerPassUsd);
  return `${price} · ${paidSeatsLabel(agreement.paidSeatCount)}`;
}

/** `paidThrough` arrives as a PostgreSQL timestamp; Hermes needs `parseTimestamp`. */
function formatPeriodEnd(iso: string | null): string | null {
  if (!iso) {
    return null;
  }
  const date = parseTimestamp(iso);
  return Number.isNaN(date.getTime()) ? null : formatDate(date, i18n.language);
}

function cancelingSubtitle(agreement: NonNullable<OrgKiloPassSummary['agreement']>): string {
  const ends = formatPeriodEnd(agreement.paidThrough);
  return ends
    ? `${i18n.t('common.ends', { date: ends })} · ${activeSubtitle(agreement)}`
    : `${i18n.t('organization.kiloPass.canceling')} · ${activeSubtitle(agreement)}`;
}

/**
 * A settled state with no pass in effect, or one that needs attention. The
 * states that name a held pass go through `held` instead.
 */
function settled(subtitle: string, attention = false): OrgKiloPassRowState {
  return {
    subtitle,
    attention,
    tone: attention ? 'warn' : 'muted',
    action: 'none',
    actionLabel: null,
    accessibilityHint: null,
    loading: false,
  };
}

/** A settled state that names a pass the organization holds or is setting up. */
function held(subtitle: string): OrgKiloPassRowState {
  return { ...settled(subtitle), tone: 'default' };
}

/** Conditions needing admin attention, checked before commercial state (mirrors web `toCondition`). */
function conditionRow(
  condition: OrgKiloPassSummary['processingCondition']
): OrgKiloPassRowState | null {
  const kind = classifyKiloPassOrgProcessingCondition(condition);
  if (kind == null) {
    return null;
  }
  const subtitles = {
    payment_review: i18n.t('organization.kiloPass.paymentNeedsAttention'),
    manual: i18n.t('organization.kiloPass.processingNeedsReview'),
    blocked: i18n.t('organization.kiloPass.processingBlocked'),
    overallocated: i18n.t('organization.kiloPass.overallocated'),
    failed: i18n.t('organization.kiloPass.creditProcessingDelayed'),
  } satisfies Record<KiloPassOrgConditionKind, string>;
  return settled(subtitles[kind], true);
}

/** The full condition notice copy, matching the web summary readout. */
function conditionNotice(
  condition: OrgKiloPassSummary['processingCondition']
): OrgKiloPassConditionNotice | undefined {
  const kind = classifyKiloPassOrgProcessingCondition(condition);
  if (kind == null) {
    return undefined;
  }
  const copy = {
    manual: {
      title: i18n.t('organization.kiloPass.condition.manual.title'),
      description: i18n.t('organization.kiloPass.condition.manual.description'),
    },
    overallocated: {
      title: i18n.t('organization.kiloPass.condition.overallocated.title'),
      description: i18n.t('organization.kiloPass.condition.overallocated.description'),
    },
    blocked: {
      title: i18n.t('organization.kiloPass.condition.blocked.title'),
      description: i18n.t('organization.kiloPass.condition.blocked.description'),
    },
    failed: {
      title: i18n.t('organization.kiloPass.condition.failed.title'),
      description: i18n.t('organization.kiloPass.condition.failed.description'),
    },
    payment_review: {
      title: i18n.t('organization.kiloPass.condition.paymentReview.title'),
      description: i18n.t('organization.kiloPass.condition.paymentReview.description'),
    },
  } satisfies Record<KiloPassOrgConditionKind, { title: string; description: string }>;
  return { kind, ...copy[kind] };
}

function billingStatus(data: OrgKiloPassSummary): OrgKiloPassBillingStatus {
  if (data.commercialState === 'active') {
    return { statusLabel: i18n.t('kiloPass.statusActive'), statusTone: 'default' };
  }
  if (data.commercialState === 'cancel_at_period_end') {
    return { statusLabel: i18n.t('organization.kiloPass.canceling'), statusTone: 'default' };
  }
  if (data.commercialState === 'pending_payment' || data.state === 'pending_payment') {
    return { statusLabel: i18n.t('organization.kiloPass.paymentPending'), statusTone: 'default' };
  }
  if (data.commercialState === 'ended' || data.state === 'ended') {
    return { statusLabel: i18n.t('organization.kiloPass.ended'), statusTone: 'muted' };
  }
  if (data.state === 'requires_action') {
    return {
      statusLabel: i18n.t('organization.kiloPass.paymentNeedsAttention'),
      statusTone: 'warn',
    };
  }
  if (data.state === 'activating') {
    return { statusLabel: i18n.t('organization.kiloPass.activating'), statusTone: 'default' };
  }
  if (data.state === 'blocked') {
    return { statusLabel: i18n.t('organization.kiloPass.processingBlocked'), statusTone: 'warn' };
  }
  if (data.state === 'failed') {
    return {
      statusLabel: i18n.t('organization.kiloPass.creditProcessingDelayed'),
      statusTone: 'warn',
    };
  }
  return { statusLabel: i18n.t('organization.kiloPass.notSubscribed'), statusTone: 'muted' };
}

function agreementReadout(
  data: OrgKiloPassSummary,
  agreement: NonNullable<OrgKiloPassSummary['agreement']>
): OrgKiloPassBillingReadout {
  const { terms } = agreement;
  const condition = conditionNotice(data.processingCondition);
  const status = billingStatus(data);
  const ended = data.commercialState === 'ended' || data.state === 'ended';
  const totalPrice = formatAgreedUsd(terms.pricePerPassUsd * agreement.paidSeatCount);
  const priceLabel =
    agreement.cadence === 'yearly'
      ? i18n.t('organization.kiloPass.priceYearly', { price: totalPrice })
      : i18n.t('organization.kiloPass.priceMonthly', { price: totalPrice });
  const cadenceLabel =
    agreement.cadence === 'yearly'
      ? `${i18n.t('kiloPass.cadenceYearly')} · ${i18n.t('organization.kiloPass.billedAnnually')}`
      : i18n.t('kiloPass.cadenceMonthly');
  const baseCredits = formatAgreedUsd(terms.baseCreditsPerPassUsd);
  const creditsLabel =
    terms.bonusCreditsPerPassUsd > 0
      ? i18n.t('organization.kiloPass.creditsPerPassWithBonus', {
          base: baseCredits,
          bonus: formatAgreedUsd(terms.bonusCreditsPerPassUsd),
        })
      : i18n.t('organization.kiloPass.creditsPerPass', { amount: baseCredits });
  const dateValue = formatPeriodEnd(agreement.paidThrough);
  return {
    kind: 'agreement',
    statusLabel: status.statusLabel,
    statusTone: condition ? 'warn' : status.statusTone,
    ...(condition ? { condition } : {}),
    planLabel: `${terms.tierName} · ${paidSeatsLabel(agreement.paidSeatCount)}`,
    priceLabel,
    cadenceLabel,
    creditsLabel,
    dateLabel:
      data.commercialState === 'cancel_at_period_end' || ended
        ? i18n.t('organization.kiloPass.ends')
        : i18n.t('organization.kiloPass.coveredThrough'),
    dateValue: dateValue ?? (ended ? null : i18n.t('organization.kiloPass.waitingForPayment')),
  };
}

export function getOrgKiloPassBillingReadout(params: {
  data: OrgKiloPassSummary | undefined;
  isError: boolean;
}): OrgKiloPassBillingReadout {
  const { data } = params;
  if (data == null) {
    return { kind: params.isError ? 'error' : 'loading' };
  }
  // Stale data beats a background refetch error: only the no-data case above
  // reports the error state.
  const { agreement } = data;
  if (agreement == null) {
    return { kind: 'none' };
  }
  return agreementReadout(data, agreement);
}

export function getOrgKiloPassRowState(params: {
  data: OrgKiloPassSummary | undefined;
  isError: boolean;
}): OrgKiloPassRowState {
  const { data } = params;
  if (data == null) {
    if (params.isError) {
      return {
        subtitle: i18n.t('organization.kiloPass.couldNotLoadStatus'),
        attention: true,
        tone: 'warn',
        action: 'retry',
        actionLabel: i18n.t('common.retry'),
        accessibilityHint: i18n.t('organization.kiloPass.retryHint'),
        loading: false,
      };
    }
    return {
      subtitle: i18n.t('common.loading'),
      attention: false,
      tone: 'default',
      action: 'none',
      actionLabel: null,
      accessibilityHint: null,
      loading: true,
    };
  }

  // Stale data beats a background refetch error: only the no-data case above
  // surfaces the retryable error row.
  const { agreement } = data;
  if (agreement == null) {
    // `getSummary` returns a null agreement only when no agreement row exists
    // at all (`state: 'unavailable'`). Kilo Pass is no longer sold in either
    // store, so the row states that and offers nothing to open.
    return settled(i18n.t('organization.kiloPass.notSubscribed'));
  }

  const condition = conditionRow(data.processingCondition);
  if (condition) {
    return condition;
  }

  if (data.commercialState === 'active') {
    return held(activeSubtitle(agreement));
  }
  if (data.commercialState === 'cancel_at_period_end') {
    return held(cancelingSubtitle(agreement));
  }
  if (data.commercialState === 'pending_payment' || data.state === 'pending_payment') {
    return held(i18n.t('organization.kiloPass.paymentPending'));
  }
  if (data.state === 'requires_action') {
    return settled(i18n.t('organization.kiloPass.paymentNeedsAttention'), true);
  }
  if (data.state === 'activating') {
    return held(i18n.t('organization.kiloPass.activating'));
  }
  if (data.commercialState === 'ended' || data.state === 'ended') {
    return settled(i18n.t('organization.kiloPass.ended'));
  }
  if (data.state === 'blocked') {
    return settled(i18n.t('organization.kiloPass.processingBlocked'), true);
  }
  if (data.state === 'failed') {
    return settled(i18n.t('organization.kiloPass.creditProcessingDelayed'), true);
  }
  // Remainder with an agreement row: no commercial state is reported, so the
  // row states that; pressing it opens billing like every other settled state.
  return settled(i18n.t('organization.kiloPass.notSubscribed'));
}
