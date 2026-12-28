import { describe, expect, it } from 'vitest';

import {
  canRetryLatestRun,
  getOrgKiloPassDetailPresentation,
  type OrgKiloPassDetail,
} from '@/components/organization/org-kilo-pass-detail-model';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatDate, UNMEASURED_VALUE } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

const PARENT_ID = '00000000-0000-4000-8000-000000000001';
const CHILD_ID = '00000000-0000-4000-8000-000000000002';
const RUN_ID = '00000000-0000-4000-8000-000000000003';

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  numberingSystem: 'latn',
};

function detail(overrides: Partial<OrgKiloPassDetail> = {}): OrgKiloPassDetail {
  return {
    state: 'active',
    commercialState: 'active',
    processingCondition: 'ready',
    tier: 'tier_49',
    cadence: 'monthly',
    terms: {
      tier: 'tier_49',
      tierName: 'Pro',
      pricePerPassUsd: 49,
      baseCreditsPerPassUsd: 49,
      bonusCreditsPerPassUsd: 19.6,
      unlockSpendPerPassUsd: 100,
      bonusMode: 'after_base',
    },
    paidSeatCount: 3,
    nextPaidSeatCount: 3,
    planVersion: 1,
    paidThrough: '2026-02-28 12:00:00+00',
    currentWindow: {
      startsAt: '2026-02-01 12:00:00+00',
      endsAt: '2026-02-28 12:00:00+00',
    },
    nextWindowStartsAt: '2026-03-01 12:00:00+00',
    latestRun: {
      id: RUN_ID,
      state: 'succeeded',
      window: {
        startsAt: '2026-02-01 12:00:00+00',
        endsAt: '2026-02-28 12:00:00+00',
      },
      failureCode: null,
      attemptCount: 1,
    },
    currentAllocations: [
      {
        organizationId: PARENT_ID,
        organizationName: 'Acme',
        passCount: 1,
        kind: 'parent',
        hasProratedCredits: false,
        baseCreditsMicrodollars: 49_000_000,
        qualifyingSpendMicrodollars: 0,
        unlockTargetMicrodollars: 100_000_000,
        bonusCreditsMicrodollars: 0,
        bonusState: 'locked',
      },
      {
        organizationId: CHILD_ID,
        organizationName: 'Acme West',
        passCount: 2,
        kind: 'child',
        hasProratedCredits: false,
        baseCreditsMicrodollars: 98_000_000,
        qualifyingSpendMicrodollars: 0,
        unlockTargetMicrodollars: 200_000_000,
        bonusCreditsMicrodollars: 0,
        bonusState: 'locked',
      },
    ],
    nextAllocations: [
      {
        organizationId: PARENT_ID,
        organizationName: 'Acme',
        passCount: 1,
        kind: 'parent',
      },
      {
        organizationId: CHILD_ID,
        organizationName: 'Acme West',
        passCount: 2,
        kind: 'child',
      },
    ],
    ...overrides,
  };
}

describe('getOrgKiloPassDetailPresentation', () => {
  it('renders the agreed terms and server timestamps directly', () => {
    const paidThrough = '2026-02-28 12:00:00+00';
    const startsAt = '2026-02-01 12:00:00+00';
    const presentation = getOrgKiloPassDetailPresentation(
      detail({
        tier: 'tier_19',
        cadence: 'yearly',
        terms: {
          ...detail().terms,
          tier: 'tier_19',
          tierName: 'Legacy Team',
          baseCreditsPerPassUsd: 37.5,
        },
        paidSeatCount: 2,
        nextPaidSeatCount: 2,
        paidThrough,
        currentWindow: { startsAt, endsAt: paidThrough },
      })
    );

    expect(presentation.tierName).toBe('Legacy Team');
    expect(presentation.creditsPerPassLabel).toBe(isolateLtrBidiText('$37.5'));
    expect(presentation.creditsPerPassLabel).not.toBe('$19');
    expect(presentation.paidSeatsValue).toBe('2');
    expect(presentation.cadenceLabel).toBe(i18n.t('kiloPass.cadenceYearly'));
    expect(presentation.paidThroughLabel).toBe(
      formatDate(parseTimestamp(paidThrough), i18n.language, DATE_OPTIONS)
    );
    expect(presentation.paidThroughLabel).not.toBe(UNMEASURED_VALUE);
    expect(presentation.currentWindowLabel).toContain(
      formatDate(parseTimestamp(startsAt), i18n.language, DATE_OPTIONS)
    );
    expect(presentation.currentWindowLabel).toContain(
      formatDate(parseTimestamp(paidThrough), i18n.language, DATE_OPTIONS)
    );
  });

  it('prefers an unparseable or absent timestamp fallback', () => {
    const presentation = getOrgKiloPassDetailPresentation(
      detail({ paidThrough: null, currentWindow: null, nextWindowStartsAt: null })
    );
    expect(presentation.paidThroughLabel).toBe(UNMEASURED_VALUE);
    expect(presentation.currentWindowLabel).toBe(
      i18n.t('organization.kiloPass.detail.noCurrentPeriod')
    );
    expect(presentation.nextWindowStartsLabel).toBe(
      i18n.t('organization.kiloPass.detail.notScheduled')
    );
  });

  it('formats current allocations from microdollars and flags upcoming changes', () => {
    const unchanged = getOrgKiloPassDetailPresentation(detail());
    expect(unchanged.currentAllocations.map(row => row.creditsLabel)).toEqual([
      isolateLtrBidiText('$49'),
      isolateLtrBidiText('$98'),
    ]);
    expect(unchanged.currentAllocations.map(row => row.passCountLabel)).toEqual([
      '1 pass',
      '2 passes',
    ]);
    expect(unchanged.hasUpcomingChanges).toBe(false);

    const changed = getOrgKiloPassDetailPresentation(
      detail({
        nextAllocations: [
          { organizationId: PARENT_ID, organizationName: 'Acme', passCount: 0, kind: 'parent' },
          { organizationId: CHILD_ID, organizationName: 'Acme West', passCount: 3, kind: 'child' },
        ],
      })
    );
    expect(changed.hasUpcomingChanges).toBe(true);
    expect(changed.nextAllocations.map(row => row.passCountLabel)).toEqual([
      '0 passes',
      '3 passes',
    ]);
  });

  it('drops the redundant numeral beside the Arabic dual pass noun and keeps dates on one digit system', async () => {
    await i18n.changeLanguage('ar');
    try {
      const presentation = getOrgKiloPassDetailPresentation(detail());
      expect(presentation.currentAllocations.map(row => row.passCountLabel)).toEqual([
        '1 تمريرة',
        'تمريرتان',
      ]);
      expect(presentation.paidThroughLabel).toMatch(/[0-9]/);
      expect(presentation.paidSeatsValue).toBe('3');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('exposes cancel and resume availability from the commercial state', () => {
    const active = getOrgKiloPassDetailPresentation(detail());
    expect(active.isCancelable).toBe(true);
    expect(active.isResumable).toBe(false);

    const canceling = getOrgKiloPassDetailPresentation(
      detail({
        state: 'cancel_at_period_end',
        commercialState: 'cancel_at_period_end',
      })
    );
    expect(canceling.isCancelable).toBe(false);
    expect(canceling.isResumable).toBe(true);
    expect(canceling.statusTone).toBe('warn');
    expect(canceling.statusLabel).toContain(canceling.paidThroughLabel);

    const ended = getOrgKiloPassDetailPresentation(
      detail({ state: 'ended', commercialState: 'ended' })
    );
    expect(ended.showEnded).toBe(true);
    expect(ended.hasUpcomingChanges).toBe(false);
  });
});

describe('canRetryLatestRun', () => {
  it('allows retry only for failed or blocked runs', () => {
    const run = detail().latestRun;
    if (run === null) {
      throw new Error('fixture run missing');
    }
    expect(canRetryLatestRun({ ...run, state: 'failed' })).toBe(true);
    expect(canRetryLatestRun({ ...run, state: 'blocked' })).toBe(true);
    expect(canRetryLatestRun({ ...run, state: 'succeeded' })).toBe(false);
    expect(canRetryLatestRun({ ...run, state: 'pending' })).toBe(false);
    expect(canRetryLatestRun({ ...run, state: 'running' })).toBe(false);
    expect(canRetryLatestRun(null)).toBe(false);
  });

  it('offers the retry action only on failed processing with a retryable run', () => {
    const run = detail().latestRun;
    if (run === null) {
      throw new Error('fixture run missing');
    }
    const failed = getOrgKiloPassDetailPresentation(
      detail({
        state: 'failed',
        processingCondition: 'failed',
        latestRun: { ...run, state: 'failed' },
      })
    );
    expect(failed.condition?.kind).toBe('failed');
    expect(failed.condition?.retryableRunId).toBe(RUN_ID);

    const notRetryable = getOrgKiloPassDetailPresentation(
      detail({
        state: 'failed',
        processingCondition: 'failed',
        latestRun: { ...run, state: 'succeeded' },
      })
    );
    expect(notRetryable.condition?.kind).toBe('failed');
    expect(notRetryable.condition?.retryableRunId).toBeNull();
  });
});

describe('getOrgKiloPassDetailPresentation conditions', () => {
  it('classifies each processing condition without external actions', () => {
    const kinds = [
      ['manual', 'manual'],
      ['blocked', 'blocked'],
      ['overallocated', 'overallocated'],
      ['suspended_for_review', 'payment_review'],
      ['failed', 'failed'],
    ] as const;
    for (const [condition, kind] of kinds) {
      const presentation = getOrgKiloPassDetailPresentation(
        detail({ processingCondition: condition })
      );
      expect(presentation.condition?.kind).toBe(kind);
      expect(presentation.condition?.title.length).toBeGreaterThan(0);
      expect(presentation.condition?.description.length).toBeGreaterThan(0);
      expect(presentation.condition?.retryableRunId).toBeNull();
    }
    expect(
      getOrgKiloPassDetailPresentation(detail({ processingCondition: 'ready' })).condition
    ).toBeNull();
  });
});
