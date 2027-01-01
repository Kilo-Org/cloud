import {
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  SECURITY_SEVERITIES,
} from '@kilocode/app-shared/security-agent';
import { type TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  eventEvidenceLines,
  SEVERITY_LABEL_KEYS,
  SEVERITY_ORDER,
  summaryCountLabel,
} from './audit-report-copy';
import { SECURITY_CONFIDENCE_LABEL_KEYS } from './finding-label-keys';

const t = i18n.t as TFunction;

function auditEvent(overrides: {
  action: string;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}) {
  return { beforeState: null, afterState: null, metadata: null, ...overrides };
}

describe('severity contract', () => {
  it('renders the severities in the shared contract order', () => {
    expect(SEVERITY_ORDER).toBe(SECURITY_SEVERITIES);
  });

  it('keeps a label key for every shared severity and the unknown fallback', () => {
    expect(Object.keys(SEVERITY_LABEL_KEYS)).toEqual([...SECURITY_SEVERITIES, 'unknown']);
  });

  it('keeps a label key for every shared confidence threshold', () => {
    expect(Object.keys(SECURITY_CONFIDENCE_LABEL_KEYS)).toEqual([
      ...AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
    ]);
  });
});

describe('eventEvidenceLines', () => {
  it('names the reason a dismissal recorded in its after-state', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.dismissed',
          afterState: { status: 'ignored', reason_code: 'not_used' },
        }),
        t
      )
    ).toEqual(['Reason: Vulnerable code is not used']);
  });

  it('reads the reason from the metadata when the after-state omits it', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.dismissed',
          afterState: { status: 'ignored' },
          metadata: { reason_code: 'inaccurate' },
        }),
        t
      )
    ).toEqual(['Reason: The finding is inaccurate']);
  });

  it('keeps the after-state reason when both record one', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.auto_dismissed',
          afterState: { status: 'ignored', reason_code: 'not_used' },
          metadata: { reason_code: 'inaccurate' },
        }),
        t
      )
    ).toEqual(['Reason: Vulnerable code is not used']);
  });

  it('labels a reason code this app has no copy for', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.auto_dismissed',
          metadata: { reason_code: 'compensating_control' },
        }),
        t
      )
    ).toEqual(['Reason: Unrecognized reason']);
  });

  it('adds the confidence an auto-dismissal recorded', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.auto_dismissed',
          afterState: { status: 'ignored', reason_code: 'not_used' },
          metadata: { reason_code: 'not_used', confidence: 'high' },
        }),
        t
      )
    ).toEqual(['Reason: Vulnerable code is not used', 'Confidence: High']);
  });

  it('ignores a confidence that is not a triage word', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.auto_dismissed',
          afterState: { status: 'ignored', reason_code: 'not_used' },
          metadata: { reason_code: 'not_used', confidence: 'certain' },
        }),
        t
      )
    ).toEqual(['Reason: Vulnerable code is not used']);
  });

  it('names the confidence a finished analysis recorded', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.analysis_completed',
          afterState: { analysis_status: 'completed', confidence: 'medium' },
        }),
        t
      )
    ).toEqual(['Confidence: Medium']);
  });

  it.each([
    ['an analysis without a recorded confidence', 'security.finding.analysis_completed', null],
    ['an action that records no dismissal evidence', 'security.finding.created', null],
  ])('adds no line for %s', (_label, action, metadata) => {
    expect(eventEvidenceLines(auditEvent({ action, metadata }), t)).toEqual([]);
  });

  it('does not describe a status change as a dismissal', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.status_change',
          beforeState: { status: 'open' },
          afterState: { status: 'fixed', reason_code: 'fixed_upstream' },
          metadata: { reason_code: 'fixed_upstream' },
        }),
        t
      )
    ).toEqual(['Status: Open → Fixed']);
  });

  it('names the previous and new status of a status change', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.status_change',
          beforeState: { status: 'open' },
          afterState: { status: 'ignored' },
        }),
        t
      )
    ).toEqual(['Status: Open → Dismissed']);
  });

  it('names the previous and new severity of a severity change', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.severity_changed',
          beforeState: { severity: 'critical' },
          afterState: { severity: 'high' },
        }),
        t
      )
    ).toEqual(['Severity: Critical → High']);
  });

  it.each([
    ['a status change without a recorded previous status', 'security.finding.status_change'],
    ['a status change without a recorded new status', 'security.finding.status_change'],
    ['a severity change without a recorded previous severity', 'security.finding.severity_changed'],
    ['a severity change without a recorded new severity', 'security.finding.severity_changed'],
  ])('leaves the row unchanged for %s', (_label, action) => {
    const valueKey = action === 'security.finding.status_change' ? 'status' : 'severity';
    const known = action === 'security.finding.status_change' ? 'open' : 'critical';

    expect(
      eventEvidenceLines(auditEvent({ action, afterState: { [valueKey]: known } }), t)
    ).toEqual([]);
    expect(
      eventEvidenceLines(auditEvent({ action, beforeState: { [valueKey]: known } }), t)
    ).toEqual([]);
  });

  it('leaves a change the app has no words for unchanged, without the raw code', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.status_change',
          beforeState: { status: 'open' },
          afterState: { status: 'reopened_by_provider' },
        }),
        t
      )
    ).toEqual([]);
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.severity_changed',
          beforeState: { severity: 'critical' },
          afterState: { severity: 'blocker' },
        }),
        t
      )
    ).toEqual([]);
  });

  const EVIDENCE_KEYS = ['reason_code', 'confidence', 'status', 'severity'] as const;

  function trackedRecord(fields: Record<string, unknown>) {
    const reads: Record<string, number> = {};
    const record: Record<string, unknown> = {};
    for (const key of EVIDENCE_KEYS) {
      Object.defineProperty(record, key, {
        enumerable: true,
        configurable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return fields[key];
        },
      });
    }
    return { record, reads };
  }

  it('reads evidence fields for an action that renders none', () => {
    const before = trackedRecord({ status: 'open', severity: 'critical' });
    const after = trackedRecord({ status: 'fixed', confidence: 'high' });
    const metadata = trackedRecord({ reason_code: 'not_used', confidence: 'high' });

    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.created',
          beforeState: before.record,
          afterState: after.record,
          metadata: metadata.record,
        },
        t
      )
    ).toEqual([]);
    expect(before.reads).toEqual({});
    expect(after.reads).toEqual({});
    expect(metadata.reads).toEqual({});
  });

  it('reads only the dismissal fields for a dismissal', () => {
    const before = trackedRecord({ status: 'open', reason_code: 'inaccurate' });
    const after = trackedRecord({ reason_code: 'not_used', status: 'ignored' });
    const metadata = trackedRecord({ reason_code: 'inaccurate', confidence: 'high' });

    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.auto_dismissed',
          beforeState: before.record,
          afterState: after.record,
          metadata: metadata.record,
        },
        t
      )
    ).toEqual(['Reason: Vulnerable code is not used', 'Confidence: High']);
    expect(before.reads).toEqual({});
    expect(after.reads).toEqual({ reason_code: 1 });
    expect(metadata.reads).toEqual({ confidence: 1 });
  });

  it('falls back to the metadata dismissal reason only when the after-state lacks a string', () => {
    const afterMissing = trackedRecord({ status: 'ignored' });
    const metadata = trackedRecord({ reason_code: 'inaccurate' });
    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.dismissed',
          beforeState: null,
          afterState: afterMissing.record,
          metadata: metadata.record,
        },
        t
      )
    ).toEqual(['Reason: The finding is inaccurate']);
    expect(metadata.reads).toEqual({ reason_code: 1, confidence: 1 });

    const afterNonString = trackedRecord({ reason_code: 42 });
    const metadataFallback = trackedRecord({ reason_code: 'inaccurate' });
    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.dismissed',
          beforeState: null,
          afterState: afterNonString.record,
          metadata: metadataFallback.record,
        },
        t
      )
    ).toEqual(['Reason: The finding is inaccurate']);
    expect(metadataFallback.reads).toEqual({ reason_code: 1, confidence: 1 });

    const afterEmpty = trackedRecord({ reason_code: '' });
    const metadataUnused = trackedRecord({ reason_code: 'inaccurate' });
    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.dismissed',
          beforeState: null,
          afterState: afterEmpty.record,
          metadata: metadataUnused.record,
        },
        t
      )
    ).toEqual([]);
    expect(metadataUnused.reads).toEqual({ confidence: 1 });
  });

  it('reads only the matching status fields for a status change', () => {
    const before = trackedRecord({ status: 'open' });
    const after = trackedRecord({ status: 'fixed', reason_code: 'fixed_upstream' });
    const metadata = trackedRecord({ reason_code: 'fixed_upstream', confidence: 'high' });

    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.status_change',
          beforeState: before.record,
          afterState: after.record,
          metadata: metadata.record,
        },
        t
      )
    ).toEqual(['Status: Open → Fixed']);
    expect(before.reads).toEqual({ status: 1 });
    expect(after.reads).toEqual({ status: 1 });
    expect(metadata.reads).toEqual({});
  });

  it('skips the after-state when the previous status is missing or unknown', () => {
    for (const beforeFields of [{}, { status: 'mystery' }]) {
      const before = trackedRecord(beforeFields);
      const after = trackedRecord({ status: 'fixed' });
      const metadata = trackedRecord({ reason_code: 'not_used', confidence: 'high' });

      expect(
        eventEvidenceLines(
          {
            action: 'security.finding.status_change',
            beforeState: before.record,
            afterState: after.record,
            metadata: metadata.record,
          },
          t
        )
      ).toEqual([]);
      expect(after.reads).toEqual({});
      expect(metadata.reads).toEqual({});
    }
  });

  it('reads only the matching severity fields for a severity change', () => {
    const before = trackedRecord({ severity: 'critical' });
    const after = trackedRecord({ severity: 'high', status: 'open' });
    const metadata = trackedRecord({ reason_code: 'not_used', confidence: 'high' });

    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.severity_changed',
          beforeState: before.record,
          afterState: after.record,
          metadata: metadata.record,
        },
        t
      )
    ).toEqual(['Severity: Critical → High']);
    expect(before.reads).toEqual({ severity: 1 });
    expect(after.reads).toEqual({ severity: 1 });
    expect(metadata.reads).toEqual({});
  });

  it('skips the after-state when the previous severity is missing or unknown', () => {
    for (const beforeFields of [{}, { severity: 'blocker' }]) {
      const before = trackedRecord(beforeFields);
      const after = trackedRecord({ severity: 'high' });
      const metadata = trackedRecord({ reason_code: 'not_used', confidence: 'high' });

      expect(
        eventEvidenceLines(
          {
            action: 'security.finding.severity_changed',
            beforeState: before.record,
            afterState: after.record,
            metadata: metadata.record,
          },
          t
        )
      ).toEqual([]);
      expect(after.reads).toEqual({});
      expect(metadata.reads).toEqual({});
    }
  });

  it('reads only after-state confidence for a finished analysis', () => {
    const before = trackedRecord({ status: 'open', confidence: 'low' });
    const after = trackedRecord({ confidence: 'medium', analysis_status: 'completed' });
    const metadata = trackedRecord({ confidence: 'high', reason_code: 'not_used' });

    expect(
      eventEvidenceLines(
        {
          action: 'security.finding.analysis_completed',
          beforeState: before.record,
          afterState: after.record,
          metadata: metadata.record,
        },
        t
      )
    ).toEqual(['Confidence: Medium']);
    expect(before.reads).toEqual({});
    expect(after.reads).toEqual({ confidence: 1 });
    expect(metadata.reads).toEqual({});
  });

  it('rejects non-string required fields without rejecting unrelated valid fields', () => {
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.status_change',
          beforeState: { status: 123 },
          afterState: { status: 'fixed' },
        }),
        t
      )
    ).toEqual([]);
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.severity_changed',
          beforeState: { severity: 'critical' },
          afterState: { severity: 7 },
        }),
        t
      )
    ).toEqual([]);
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.analysis_completed',
          afterState: { confidence: 5 },
        }),
        t
      )
    ).toEqual([]);
    expect(
      eventEvidenceLines(
        auditEvent({
          action: 'security.finding.dismissed',
          afterState: { status: 123, reason_code: 'not_used' },
        }),
        t
      )
    ).toEqual(['Reason: Vulnerable code is not used']);
  });
});

describe('summaryCountLabel', () => {
  it('keeps the formatted count in front of the severity word', () => {
    expect(
      summaryCountLabel({ kind: 'severity', value: 2, displayCount: '2', label: 'Critical' })
    ).toBe('2 Critical');
  });

  it('selects the Lithuanian counted form the number requires', async () => {
    // The catalog loads on `changeLanguage`; the `lng` option alone only
    // selects among the catalogs the instance already holds.
    await i18n.changeLanguage('lt');
    try {
      const cases = [
        [1, '1', '1 radinys, Kritinis'],
        [2, '2', '2 radiniai, Kritinis'],
        [11, '11', '11 radinių, Kritinis'],
        [1.5, '1,5', '1,5 radinio, Kritinis'],
      ] as const;

      for (const [count, displayCount, expected] of cases) {
        expect(
          i18n.t('securityAgent.auditReport.severityCount', {
            lng: 'lt',
            count,
            displayCount,
            label: 'Kritinis',
          }),
          `${count}`
        ).toBe(expected);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
