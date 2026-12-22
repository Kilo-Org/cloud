import {
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
  KiloPassTier,
  type KiloPassTierValue,
} from '@kilocode/app-shared/commerce';
import { i18n } from '@/i18n';
import { formatDate, formatNumber, formatPrefixedUsd } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/**
 * Minimal structural shape of the `trpc.organizations.kiloPass.summary`
 * output needed here (the pattern `lib/kilo-pass/state.ts` follows for the
 * personal pass): a narrow local input type keeps the pure mapper free of
 * tRPC/RN imports and testable in a node environment. The screen passes the
 * real tRPC result; structural typing keeps the two in lockstep.
 */
export type OrgKiloPassSummary = {
  state:
    | 'unavailable'
    | KiloPassOrgAgreementState
    | 'requires_action'
    | 'activating'
    | 'blocked'
    | 'failed';
  commercialState: KiloPassOrgAgreementState | null;
  processingCondition: KiloPassOrgProcessingCondition | null;
  agreement: {
    tier: KiloPassTierValue;
    paidSeatCount: number;
    planVersion: number;
    paidThrough: string | null;
  } | null;
};

type OrgKiloPassTone = 'default' | 'muted' | 'warn';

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

const TIER_PRICES = {
  [KiloPassTier.Tier19]: 19,
  [KiloPassTier.Tier49]: 49,
  [KiloPassTier.Tier199]: 199,
} as const satisfies Record<KiloPassTierValue, number>;

function paidSeatsLabel(count: number): string {
  return i18n.t('organization.kiloPass.paidSeat', {
    count,
    displayCount: formatNumber(count, i18n.language),
  });
}

function activeSubtitle(agreement: NonNullable<OrgKiloPassSummary['agreement']>): string {
  const tierPrice = formatPrefixedUsd(TIER_PRICES[agreement.tier], i18n.language, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
  return `${tierPrice} · ${paidSeatsLabel(agreement.paidSeatCount)}`;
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
  if (condition === KiloPassOrgProcessingCondition.SuspendedForReview) {
    return settled(i18n.t('organization.kiloPass.paymentNeedsAttention'), true);
  }
  if (condition === KiloPassOrgProcessingCondition.Manual) {
    return settled(i18n.t('organization.kiloPass.processingNeedsReview'), true);
  }
  if (condition === KiloPassOrgProcessingCondition.Blocked) {
    return settled(i18n.t('organization.kiloPass.processingBlocked'), true);
  }
  if (condition === KiloPassOrgProcessingCondition.Overallocated) {
    return settled(i18n.t('organization.kiloPass.overallocated'), true);
  }
  if (condition === KiloPassOrgProcessingCondition.Failed) {
    return settled(i18n.t('organization.kiloPass.creditProcessingDelayed'), true);
  }
  return null;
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

  if (data.commercialState === KiloPassOrgAgreementState.Active) {
    return held(activeSubtitle(agreement));
  }
  if (data.commercialState === KiloPassOrgAgreementState.CancelAtPeriodEnd) {
    return held(cancelingSubtitle(agreement));
  }
  if (
    data.commercialState === KiloPassOrgAgreementState.PendingPayment ||
    data.state === KiloPassOrgAgreementState.PendingPayment
  ) {
    return held(i18n.t('organization.kiloPass.paymentPending'));
  }
  if (data.state === 'requires_action') {
    return settled(i18n.t('organization.kiloPass.paymentNeedsAttention'), true);
  }
  if (data.state === 'activating') {
    return held(i18n.t('organization.kiloPass.activating'));
  }
  if (
    data.commercialState === KiloPassOrgAgreementState.Ended ||
    data.state === KiloPassOrgAgreementState.Ended
  ) {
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
