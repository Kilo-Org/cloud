/* eslint-disable max-lines -- one file testing the whole ported security-agent
   presentation module (list/deadline + details/analysis/remediation); the
   coverage is the point, splitting by describe block would just scatter it. */
import { describe, expect, it, vi } from 'vitest';

import {
  canRestartSecurityAnalysis,
  canStartSecurityAnalysis,
  formatRemediationOrigin,
  formatValidationEvidenceEntry,
  getDismissalReasonLabel,
  getFindingLifecycleStatusPresentation,
  getFindingSeverityPresentation,
  getFindingSourceLabel,
  getOpenRemediationPrUrl,
  getRemediationStatusKind,
  getRemediationStatusPresentation,
  getRemediationUnavailableCopy,
  getSecurityAnalysisDetailPresentation,
  getSecurityAnalysisPresentation,
  getSecurityDeadlinePresentation,
  getSecurityFindingAnalysisState,
  getSecurityFindingNextAction,
  getSupersedingFindingId,
  hasRegisteredRemediationAttempt,
  isActiveRemediationStatus,
  isSupersededFinding,
  remediationNeedsAnalysisRefresh,
  resolveSecurityAnalysisDynamicText,
  SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS,
  SECURITY_REMEDIATION_ORIGINS,
  type SecurityFinding,
  type SecurityFindingAnalysis,
  type SecurityRemediationSignal,
} from './presentation';
import {
  ACTIVE_ANALYSIS_STATUSES,
  ACTIVE_REMEDIATION_ATTEMPT_STATUSES,
  AUTOMATIC_REMEDIATION_DEDUPE_STATUSES,
  RETRYABLE_REMEDIATION_TERMINAL_STATUSES,
  getEffectiveRemediationStatus,
  isActiveAnalysisStatus,
  isAutomaticRemediationDedupeStatus,
  isRetryableRemediationTerminalStatus,
} from './remediation-status';
import {
  SECURITY_FINDING_SUPERSEDED_REASON_PREFIX,
  buildSecurityFindingSupersededReason,
  hasSupersededFindingIgnoredReason,
  parseSupersededFindingId,
} from './supersession';

type SandboxAnalysis = NonNullable<SecurityFindingAnalysis['sandboxAnalysis']>;
type Triage = NonNullable<SecurityFindingAnalysis['triage']>;

// Minimal fixture for the structural SecurityFinding type — only the fields
// the list-scoped presentation helpers read are meaningful here.
function makeFinding(overrides: Partial<SecurityFinding> = {}): SecurityFinding {
  return {
    status: 'open',
    ignored_reason: null,
    analysis_status: null,
    analysis_error: null,
    analysis: null,
    sla_due_at: null,
    fixed_at: null,
    updated_at: '2026-07-01 00:00:00+00',
    ...overrides,
  };
}

function makeSandbox(overrides: Partial<SandboxAnalysis> = {}): SandboxAnalysis {
  return {
    isExploitable: false,
    exploitabilityReasoning: '',
    summary: '',
    ...overrides,
  };
}
function makeTriage(overrides: Partial<Triage> = {}): Triage {
  return {
    needsSandboxReasoning: '',
    suggestedAction: 'analyze_codebase',
    ...overrides,
  };
}
function makeAnalysis(overrides: Partial<SecurityFindingAnalysis> = {}): SecurityFindingAnalysis {
  return { ...overrides };
}

describe('getSecurityFindingAnalysisState', () => {
  it.each<[string, string | null, SecurityFindingAnalysis | null]>([
    ['queued', 'pending', null],
    ['analyzing', 'running', null],
    ['failed', 'failed', null],
    [
      'extraction-failed',
      'completed',
      makeAnalysis({ sandboxAnalysis: makeSandbox({ extractionStatus: 'failed' }) }),
    ],
    [
      'exploitable',
      'completed',
      makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: true }) }),
    ],
    [
      'not-exploitable',
      'completed',
      makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: false }) }),
    ],
    [
      'unknown',
      'completed',
      makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: 'unknown' }) }),
    ],
    [
      'safe-to-dismiss',
      'completed',
      makeAnalysis({ triage: makeTriage({ suggestedAction: 'dismiss' }) }),
    ],
    [
      'manual-review',
      'completed',
      makeAnalysis({ triage: makeTriage({ suggestedAction: 'manual_review' }) }),
    ],
    [
      'analysis-required',
      'completed',
      makeAnalysis({ triage: makeTriage({ suggestedAction: 'analyze_codebase' }) }),
    ],
    ['completed', 'completed', null],
    ['not-analyzed', null, null],
  ])('reports %s as the analysis state', (expected, analysisStatus, analysis) => {
    expect(getSecurityFindingAnalysisState(analysisStatus, analysis)).toBe(expected);
  });
});

describe('resolveSecurityAnalysisDynamicText', () => {
  const states = [
    'queued',
    'analyzing',
    'failed',
    'extraction-failed',
    'exploitable',
    'not-exploitable',
    'unknown',
    'safe-to-dismiss',
    'manual-review',
    'analysis-required',
    'completed',
    'not-analyzed',
  ] as const;

  it.each(['exploitable', 'not-exploitable', 'unknown'] as const)(
    'prefers sandbox summary then reasoning for %s',
    state => {
      expect(
        resolveSecurityAnalysisDynamicText(state, {
          sandboxSummary: 'summary',
          sandboxReasoning: 'reasoning',
        })
      ).toBe('summary');
      expect(
        resolveSecurityAnalysisDynamicText(state, {
          sandboxSummary: '',
          sandboxReasoning: 'reasoning',
        })
      ).toBe('reasoning');
      expect(resolveSecurityAnalysisDynamicText(state, {})).toBe('');
    }
  );

  it.each(['safe-to-dismiss', 'manual-review', 'analysis-required'] as const)(
    'uses triage reasoning for %s',
    state => {
      expect(resolveSecurityAnalysisDynamicText(state, { triageReasoning: 'triage' })).toBe(
        'triage'
      );
      expect(resolveSecurityAnalysisDynamicText(state, {})).toBe('');
    }
  );

  it('uses the analysis error for failed', () => {
    expect(resolveSecurityAnalysisDynamicText('failed', { analysisError: 'boom' })).toBe('boom');
    expect(resolveSecurityAnalysisDynamicText('failed', {})).toBe('');
  });

  it.each(
    states.filter(
      state =>
        ![
          'failed',
          'exploitable',
          'not-exploitable',
          'unknown',
          'safe-to-dismiss',
          'manual-review',
          'analysis-required',
        ].includes(state)
    )
  )('returns empty dynamic text for %s', state => {
    expect(
      resolveSecurityAnalysisDynamicText(state, {
        analysisError: 'boom',
        sandboxSummary: 'summary',
        sandboxReasoning: 'reasoning',
        triageReasoning: 'triage',
      })
    ).toBe('');
  });
});

describe('getSecurityAnalysisPresentation', () => {
  it('presents a queued analysis as a spinning warning', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({ analysis_status: 'pending' })
    );
    expect(presentation).toMatchObject({
      label: 'Analysis queued',
      tone: 'warning',
      icon: 'loader',
      spinning: true,
    });
  });

  it('presents an in-progress analysis as a spinning warning', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({ analysis_status: 'running' })
    );
    expect(presentation).toMatchObject({
      label: 'Analyzing',
      tone: 'warning',
      icon: 'loader',
      spinning: true,
    });
  });

  it('presents a failed analysis as danger with the error as tooltip', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({ analysis_status: 'failed', analysis_error: 'sandbox timed out' })
    );
    expect(presentation).toMatchObject({
      label: 'Analysis failed',
      tone: 'danger',
      icon: 'x-circle',
      tooltip: 'sandbox timed out',
    });
  });

  it('presents extraction failures as a warning needing review', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({ sandboxAnalysis: makeSandbox({ extractionStatus: 'failed' }) }),
      })
    );
    expect(presentation).toMatchObject({ label: 'Needs review', tone: 'warning', icon: 'eye' });
  });

  it('presents confirmed exploitability as danger', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({
          sandboxAnalysis: makeSandbox({
            isExploitable: true,
            summary: 'Reachable from public API',
          }),
        }),
      })
    );
    expect(presentation).toMatchObject({
      label: 'Exploitable',
      tone: 'danger',
      icon: 'shield-alert',
      tooltip: 'Reachable from public API',
    });
  });
  it.each<
    [
      'exploitable' | 'not-exploitable' | 'unknown',
      NonNullable<SecurityFindingAnalysis['sandboxAnalysis']>['isExploitable'],
    ]
  >([
    ['exploitable', true],
    ['not-exploitable', false],
    ['unknown', 'unknown'],
  ])('falls back to sandbox reasoning for %s when summary is empty', (expectedState, value) => {
    const finding = makeFinding({
      analysis_status: 'completed',
      analysis: makeAnalysis({
        sandboxAnalysis: makeSandbox({
          isExploitable: value,
          summary: '',
          exploitabilityReasoning: 'reasoning detail',
        }),
      }),
    });
    expect(getSecurityFindingAnalysisState('completed', finding.analysis)).toBe(expectedState);
    expect(getSecurityAnalysisPresentation(finding).tooltip).toBe('reasoning detail');
  });

  it('presents ruled-out exploitability as success', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: false }) }),
      })
    );
    expect(presentation).toMatchObject({
      label: 'Unreachable',
      tone: 'success',
      icon: 'shield-check',
    });
  });

  it('presents unresolved exploitability as a warning needing review', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: 'unknown' }) }),
      })
    );
    expect(presentation).toMatchObject({ label: 'Needs review', tone: 'warning', icon: 'eye' });
  });

  it('presents a safe-to-dismiss triage as success', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({ triage: makeTriage({ suggestedAction: 'dismiss' }) }),
      })
    );
    expect(presentation).toMatchObject({
      label: 'Safe to dismiss',
      tone: 'success',
      icon: 'shield-check',
    });
  });

  it('presents a manual-review triage as a warning', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({ triage: makeTriage({ suggestedAction: 'manual_review' }) }),
      })
    );
    expect(presentation).toMatchObject({ label: 'Needs review', tone: 'warning', icon: 'eye' });
  });

  it('presents a triage requiring codebase analysis as a warning', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({
        analysis_status: 'completed',
        analysis: makeAnalysis({ triage: makeTriage({ suggestedAction: 'analyze_codebase' }) }),
      })
    );
    expect(presentation).toMatchObject({
      label: 'Analysis required',
      tone: 'warning',
      icon: 'brain',
    });
  });

  it('presents a finished analysis with no outcome as neutral', () => {
    const presentation = getSecurityAnalysisPresentation(
      makeFinding({ analysis_status: 'completed', analysis: null })
    );
    expect(presentation).toMatchObject({ label: 'Analyzed', tone: 'neutral', icon: 'shield' });
  });

  it('presents an unanalyzed finding as neutral', () => {
    const presentation = getSecurityAnalysisPresentation(makeFinding({ analysis_status: null }));
    expect(presentation).toMatchObject({ label: 'Not analyzed', tone: 'neutral', icon: 'brain' });
  });
});

describe('getSecurityDeadlinePresentation', () => {
  // Build fixtures from local calendar components so the calendar-day branches
  // (startOfDay/calendarDaysDiff in presentation.ts) hold in every host timezone.
  function localTimestamp(year: number, monthIndex: number, day: number, hour = 12): string {
    return new Date(year, monthIndex, day, hour, 0, 0, 0).toISOString();
  }

  const now = new Date(2026, 6, 8, 12, 0, 0, 0);

  it('marks a finding fixed before its deadline as success', () => {
    const finding = makeFinding({
      status: 'fixed',
      fixed_at: '2026-07-01 12:00:00+00',
      sla_due_at: '2026-07-05 12:00:00+00',
    });
    expect(getSecurityDeadlinePresentation(finding, now)).toMatchObject({
      label: 'Fixed before deadline',
      tone: 'success',
      icon: 'check-circle',
    });
  });

  it('marks a finding fixed after its deadline as neutral', () => {
    const finding = makeFinding({
      status: 'fixed',
      fixed_at: '2026-07-06 12:00:00+00',
      sla_due_at: '2026-07-05 12:00:00+00',
    });
    expect(getSecurityDeadlinePresentation(finding, now)).toMatchObject({
      label: 'Fixed',
      tone: 'neutral',
      icon: 'clock',
    });
  });

  it('labels a superseded ignored finding distinctly from a dismissed one', () => {
    const superseded = makeFinding({
      status: 'ignored',
      ignored_reason: 'superseded:new-finding-id',
    });
    const dismissed = makeFinding({ status: 'ignored', ignored_reason: 'not_exploitable' });
    expect(getSecurityDeadlinePresentation(superseded, now)).toMatchObject({ label: 'Superseded' });
    expect(getSecurityDeadlinePresentation(dismissed, now)).toMatchObject({ label: 'Dismissed' });
  });

  it('renders the dismissed detail with an Invalid Date label for an unparseable timestamp', () => {
    const dismissed = makeFinding({ status: 'ignored', updated_at: '' });
    expect(getSecurityDeadlinePresentation(dismissed, now)).toMatchObject({
      label: 'Dismissed',
      detail: 'Dismissed Invalid Date',
    });
  });

  it('reports no deadline set when sla_due_at is null', () => {
    const finding = makeFinding({ status: 'open', sla_due_at: null });
    expect(getSecurityDeadlinePresentation(finding, now)).toMatchObject({
      label: 'Deadline not set',
      tone: 'neutral',
    });
  });

  it('writes the deadline detail with the reused short-date formatter', () => {
    // formatFindingDate is a memoized short-date formatter reused across rows.
    // The reference string comes from the same zone and options, so this holds
    // in every host timezone, like the local-component fixtures above.
    const finding = makeFinding({ status: 'fixed', fixed_at: '2026-07-01 12:00:00+00' });
    const expected = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date('2026-07-01T12:00:00Z'));
    expect(getSecurityDeadlinePresentation(finding, now).detail).toBe(`Fixed ${expected}`);
  });

  it('rebuilds the memoized date formatter after a device zone move', () => {
    // The memoized formatter resolves its zone when built; a device that moves
    // zones must rebuild it or keep writing the old wall clock (the same guard
    // the mobile intl-cache describes). Drive the probe inputs the helper
    // reads — the wall clock and the zone the no-argument probe resolves —
    // then flip the zone between two renders of the same fixed date.
    const finding = makeFinding({ status: 'fixed', fixed_at: '2026-07-01 12:00:00+00' });
    const RealDateTimeFormat = Intl.DateTimeFormat;
    // Zones whose wall clock puts the Jul 1 noon-UTC fixed date on a different
    // calendar day: UTC-11 midday reads Jul 1, UTC+14 midnight reads Jul 2.
    const zoneAt = { value: 'Pacific/Midway' };
    const formatIn = (at: Date): string =>
      `Fixed ${new RealDateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: zoneAt.value,
      }).format(at)}`;
    const mock = vi
      .spyOn(Intl, 'DateTimeFormat')
      // The zone probe constructs with an undefined locale; every other call
      // keeps the real behavior so the memoized formatter renders real bits.
      // Bound through Reflect.construct so the mock stays constructible.
      .mockImplementation(function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        // A real device resolves its zone inside every unzoned construction:
        // both the guard's probe `(undefined, {})` and the memoized rebuild
        // `(en-US, FINDING_DATE_OPTIONS)` must read `zoneAt.value`, or the
        // rebuilt formatter would render the host zone, not the moved zone.
        return Reflect.construct(RealDateTimeFormat, [
          args[0],
          { ...(args[1] as Intl.DateTimeFormatOptions), timeZone: zoneAt.value },
        ]);
      } as unknown as typeof Intl.DateTimeFormat);
    // Module state from the preceding tests is live: a formatter built in the
    // host zone is cached and the probe clock is fresh. Own the wall clock for
    // the whole test and stage it past the probe window between renders, so
    // each render re-probes and the zone move is really observed.
    const t0 = Date.now();
    const advance = vi.spyOn(Date, 'now').mockReturnValue(t0 + 2000);
    try {
      // The fixed-at instant is noon UTC; Pacific/Midway (UTC-11) reads Jul 1.
      expect(getSecurityDeadlinePresentation(finding, now).detail).toBe(
        formatIn(new Date('2026-07-01T12:00:00Z'))
      );

      // Move the device zone to UTC+14, whose midnight already reads Jul 2,
      // and step the clock past the one-second probe window again; the next
      // call must rebuild and re-render the day boundary.
      advance.mockReturnValue(t0 + 4000);
      zoneAt.value = 'Pacific/Kiritimati';
      expect(getSecurityDeadlinePresentation(finding, now).detail).toBe(
        formatIn(new Date('2026-07-01T12:00:00Z'))
      );
    } finally {
      advance.mockRestore();
      mock.mockRestore();
    }
  });

  it.each<[string, string, string, string, number?]>([
    ['1 day overdue', localTimestamp(2026, 6, 7), '1 day overdue', 'overdue', 1],
    ['plural days overdue', localTimestamp(2026, 6, 4), '4 days overdue', 'overdue', 4],
    ['overdue earlier today', localTimestamp(2026, 6, 8, 9), 'Overdue', 'overdue', 0],
    ['due today', localTimestamp(2026, 6, 8, 20), 'Due today', 'due-today'],
    ['due tomorrow', localTimestamp(2026, 6, 9), 'Due tomorrow', 'due-tomorrow'],
    [
      'due in 3 days (within warning window)',
      localTimestamp(2026, 6, 11),
      'Due in 3 days',
      'due-in',
      3,
    ],
    [
      'due in 12 days (beyond warning window)',
      localTimestamp(2026, 6, 20),
      'Due in 12 days',
      'due-in',
      12,
    ],
  ])('reports %s', (_description, slaDueAt, expectedLabel, expectedKind, expectedDays) => {
    const finding = makeFinding({ status: 'open', sla_due_at: slaDueAt });
    const presentation = getSecurityDeadlinePresentation(finding, now);
    expect(presentation.label).toBe(expectedLabel);
    expect(presentation.state.kind).toBe(expectedKind);
    expect('days' in presentation.state ? presentation.state.days : undefined).toBe(expectedDays);
  });

  it('tones overdue findings as danger and near-term deadlines as warning', () => {
    const overdue = makeFinding({ status: 'open', sla_due_at: localTimestamp(2026, 6, 7) });
    const dueToday = makeFinding({ status: 'open', sla_due_at: localTimestamp(2026, 6, 8, 20) });
    const farOut = makeFinding({ status: 'open', sla_due_at: localTimestamp(2026, 6, 20) });
    expect(getSecurityDeadlinePresentation(overdue, now)).toMatchObject({
      tone: 'danger',
      icon: 'alert-triangle',
    });
    expect(getSecurityDeadlinePresentation(dueToday, now)).toMatchObject({ tone: 'warning' });
    expect(getSecurityDeadlinePresentation(farOut, now)).toMatchObject({ tone: 'neutral' });
  });
});

// Ported from FindingDetailDialog.tsx:552 (getFindingDetailsPresentation) and
// its small formatting helpers — condensed to text/tone data for the mobile
// details panel rather than the web hero/action/facts narrative structure.
describe('getFindingSeverityPresentation', () => {
  it.each<[string, string, string]>([
    ['critical', 'Critical', 'danger'],
    ['high', 'High', 'warning'],
    ['medium', 'Medium', 'warning'],
    ['low', 'Low', 'neutral'],
    ['unknown-severity', 'unknown-severity', 'neutral'],
  ])('presents %s severity', (severity, label, tone) => {
    expect(getFindingSeverityPresentation(severity)).toMatchObject({ label, tone });
  });
});

describe('getFindingLifecycleStatusPresentation', () => {
  it('labels an open finding', () => {
    expect(getFindingLifecycleStatusPresentation(makeFinding({ status: 'open' }))).toMatchObject({
      label: 'Open',
      tone: 'neutral',
    });
  });

  it('labels a fixed finding as success', () => {
    expect(getFindingLifecycleStatusPresentation(makeFinding({ status: 'fixed' }))).toMatchObject({
      label: 'Fixed',
      tone: 'success',
    });
  });

  it('labels a dismissed finding', () => {
    expect(
      getFindingLifecycleStatusPresentation(
        makeFinding({ status: 'ignored', ignored_reason: 'not_exploitable' })
      )
    ).toMatchObject({ label: 'Dismissed', tone: 'neutral' });
  });

  it('labels a superseded finding distinctly from a plain dismissal', () => {
    expect(
      getFindingLifecycleStatusPresentation(
        makeFinding({ status: 'ignored', ignored_reason: 'superseded:finding-2' })
      )
    ).toMatchObject({ label: 'Superseded', tone: 'neutral' });
  });

  it('does not call a non-ignored finding superseded', () => {
    // A superseded reason only means superseded while the row is ignored; a
    // fixed row that kept the reason shows its own status.
    expect(
      getFindingLifecycleStatusPresentation(
        makeFinding({ status: 'fixed', ignored_reason: 'superseded:finding-2' })
      )
    ).toMatchObject({ label: 'Fixed', tone: 'success' });
  });

  it('formats withdrawn as a human-readable dismissal reason', () => {
    expect(getDismissalReasonLabel('withdrawn')).toBe('the Dependabot advisory was withdrawn');
  });
});

describe('getSupersedingFindingId', () => {
  it('extracts the finding id from a superseded ignored_reason', () => {
    expect(
      getSupersedingFindingId(
        makeFinding({ status: 'ignored', ignored_reason: 'superseded:finding-2' })
      )
    ).toBe('finding-2');
  });

  it('returns null for a non-superseded finding', () => {
    expect(
      getSupersedingFindingId(makeFinding({ status: 'ignored', ignored_reason: 'not_exploitable' }))
    ).toBeNull();
    expect(getSupersedingFindingId(makeFinding({ status: 'open' }))).toBeNull();
  });
});

describe('supersession marker', () => {
  it('pins the persisted marker format and matches only the canonical prefix', () => {
    expect(SECURITY_FINDING_SUPERSEDED_REASON_PREFIX).toBe('superseded:');
    expect(buildSecurityFindingSupersededReason('finding-2')).toBe('superseded:finding-2');
    expect(hasSupersededFindingIgnoredReason('superseded:finding-2')).toBe(true);
    expect(parseSupersededFindingId('superseded:finding-2')).toBe('finding-2');
    expect(parseSupersededFindingId('superseded:')).toBeNull();
  });

  it('treats null, undefined, and unrelated reasons as not superseded', () => {
    expect(hasSupersededFindingIgnoredReason(null)).toBe(false);
    expect(hasSupersededFindingIgnoredReason(undefined)).toBe(false);
    expect(hasSupersededFindingIgnoredReason('not_exploitable')).toBe(false);
    expect(parseSupersededFindingId(null)).toBeNull();
    expect(parseSupersededFindingId(undefined)).toBeNull();
  });
});

describe('isSupersededFinding', () => {
  it('is true only for an ignored finding that names its replacement', () => {
    expect(
      isSupersededFinding(
        makeFinding({ status: 'ignored', ignored_reason: 'superseded:finding-2' })
      )
    ).toBe(true);
  });

  it('is false for a dismissed finding without a replacement', () => {
    expect(
      isSupersededFinding(makeFinding({ status: 'ignored', ignored_reason: 'not_used' }))
    ).toBe(false);
  });

  it('is false when a row kept the replacement reference after leaving ignored', () => {
    // Both surfaces derive their superseding id through this predicate, so a
    // stale reference on a fixed row must not read as superseded.
    expect(
      isSupersededFinding(makeFinding({ status: 'fixed', ignored_reason: 'superseded:finding-2' }))
    ).toBe(false);
    expect(isSupersededFinding(makeFinding({ status: 'open' }))).toBe(false);
  });
});

describe('getDismissalReasonLabel', () => {
  it.each<[string | null, string]>([
    ['fix_started', 'a fix has already started'],
    ['not_used', 'vulnerable code is not used'],
    ['some_custom_reason', 'some custom reason'],
    [null, 'after review'],
  ])('labels %s', (reason, label) => {
    expect(getDismissalReasonLabel(reason)).toBe(label);
  });

  it('humanizes inherited object names instead of returning a prototype member', () => {
    // A bare table index returns `Object.prototype.constructor` (a function)
    // or `Object.prototype` itself for these stored values.
    expect(getDismissalReasonLabel('constructor')).toBe('constructor');
    expect(getDismissalReasonLabel('toString')).toBe('toString');
    expect(getDismissalReasonLabel('hasOwnProperty')).toBe('hasOwnProperty');
    // No letter touches the underscores, so the generic humanizer leaves the
    // padding; what matters is that it is a string, not Object.prototype.
    expect(getDismissalReasonLabel('__proto__')).toBe('  proto  ');
  });
});

describe('getFindingSourceLabel', () => {
  it('renames dependabot to its display name', () => {
    expect(getFindingSourceLabel('dependabot')).toBe('GitHub Dependabot');
  });

  it('humanizes other source identifiers', () => {
    expect(getFindingSourceLabel('pnpm_audit')).toBe('pnpm audit');
  });
});

// Ported from FindingDetailDialog.tsx:985 (getAnalysisPresentation) — the
// visual fields per analysis state; each surface supplies its own copy.
describe('getSecurityAnalysisDetailPresentation', () => {
  it('presents queued analysis', () => {
    expect(getSecurityAnalysisDetailPresentation('pending', null)).toMatchObject({
      tone: 'warning',
      icon: 'loader',
      spinning: true,
    });
  });

  it('presents running analysis', () => {
    expect(getSecurityAnalysisDetailPresentation('running', null)).toMatchObject({
      tone: 'warning',
      icon: 'loader',
      spinning: true,
    });
  });

  it('presents a failed analysis', () => {
    expect(getSecurityAnalysisDetailPresentation('failed', null)).toMatchObject({
      tone: 'danger',
      icon: 'x-circle',
    });
  });

  it('presents an extraction failure', () => {
    const analysis = makeAnalysis({ sandboxAnalysis: makeSandbox({ extractionStatus: 'failed' }) });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'warning',
      icon: 'eye',
    });
  });

  it('presents confirmed exploitability', () => {
    const analysis = makeAnalysis({
      sandboxAnalysis: makeSandbox({ isExploitable: true, summary: 'Reachable from public API' }),
    });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'danger',
      icon: 'shield-alert',
    });
  });

  it('presents ruled-out exploitability', () => {
    const analysis = makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: false }) });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'success',
      icon: 'shield-check',
    });
  });

  it('presents unresolved exploitability', () => {
    const analysis = makeAnalysis({ sandboxAnalysis: makeSandbox({ isExploitable: 'unknown' }) });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'warning',
      icon: 'eye',
    });
  });

  it('presents a safe-to-dismiss triage', () => {
    const analysis = makeAnalysis({ triage: makeTriage({ suggestedAction: 'dismiss' }) });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'success',
      icon: 'shield-check',
    });
  });

  it('presents a manual-review triage', () => {
    const analysis = makeAnalysis({ triage: makeTriage({ suggestedAction: 'manual_review' }) });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'warning',
      icon: 'eye',
    });
  });

  it('presents a triage requiring codebase analysis', () => {
    const analysis = makeAnalysis({ triage: makeTriage({ suggestedAction: 'analyze_codebase' }) });
    expect(getSecurityAnalysisDetailPresentation('completed', analysis)).toMatchObject({
      tone: 'warning',
      icon: 'brain',
    });
  });

  it('presents a finished analysis with no outcome', () => {
    expect(getSecurityAnalysisDetailPresentation('completed', null)).toMatchObject({
      tone: 'neutral',
      icon: 'shield',
    });
  });

  it('presents an unanalyzed finding', () => {
    expect(getSecurityAnalysisDetailPresentation(null, null)).toMatchObject({
      tone: 'neutral',
      icon: 'brain',
    });
  });
});

// Ported from FindingDetailDialog.tsx:1849 (getRemediationPresentation) and
// remediation-unavailable-copy.ts:6 — the single source of remediation
// status/blocker copy shared with use-security-findings.ts.
describe('isActiveAnalysisStatus', () => {
  it('keeps the exact active analysis status members', () => {
    expect([...ACTIVE_ANALYSIS_STATUSES]).toEqual(['pending', 'running']);
  });

  it.each(['pending', 'running'])('treats %s as active', status => {
    expect(isActiveAnalysisStatus(status)).toBe(true);
  });

  it.each([null, undefined, 'completed', 'failed', 'queued', 'cancelled', ''])(
    'treats %s as inactive',
    status => {
      expect(isActiveAnalysisStatus(status)).toBe(false);
    }
  );
});

describe('isActiveRemediationStatus', () => {
  it.each(['queued', 'launching', 'running'])('treats %s as active', status => {
    expect(isActiveRemediationStatus(status)).toBe(true);
  });

  it.each([null, undefined, 'pr_opened', 'blocked', 'failed', 'no_changes_needed', 'cancelled'])(
    'treats %s as inactive',
    status => {
      expect(isActiveRemediationStatus(status)).toBe(false);
    }
  );
});

describe('canonical remediation status groupings', () => {
  it('keeps the exact active, automatic-dedupe, and retryable-terminal members', () => {
    expect([...ACTIVE_REMEDIATION_ATTEMPT_STATUSES]).toEqual(['queued', 'launching', 'running']);
    expect([...AUTOMATIC_REMEDIATION_DEDUPE_STATUSES]).toEqual([
      'queued',
      'launching',
      'running',
      'pr_opened',
      'blocked',
      'no_changes_needed',
    ]);
    expect([...RETRYABLE_REMEDIATION_TERMINAL_STATUSES]).toEqual([
      'failed',
      'blocked',
      'no_changes_needed',
      'cancelled',
    ]);
  });

  it('classifies statuses from the canonical groupings', () => {
    for (const status of ACTIVE_REMEDIATION_ATTEMPT_STATUSES) {
      expect(isActiveRemediationStatus(status)).toBe(true);
    }
    for (const status of AUTOMATIC_REMEDIATION_DEDUPE_STATUSES) {
      expect(isAutomaticRemediationDedupeStatus(status)).toBe(true);
    }
    for (const status of RETRYABLE_REMEDIATION_TERMINAL_STATUSES) {
      expect(isRetryableRemediationTerminalStatus(status)).toBe(true);
    }
    expect(isAutomaticRemediationDedupeStatus('failed')).toBe(false);
    expect(isRetryableRemediationTerminalStatus('pr_opened')).toBe(false);
    expect(isRetryableRemediationTerminalStatus(null)).toBe(false);
  });

  it('resolves the effective status from the latest attempt before the summary', () => {
    expect(
      getEffectiveRemediationStatus({
        status: 'pr_opened',
        latestAttempt: { status: 'running' },
      })
    ).toBe('running');
    expect(getEffectiveRemediationStatus({ status: 'queued', latestAttempt: null })).toBe('queued');
    expect(getEffectiveRemediationStatus({ latestAttempt: {} })).toBeNull();
    expect(getEffectiveRemediationStatus(null)).toBeNull();
  });
});

describe('formatRemediationOrigin', () => {
  it('classifies every canonical origin', () => {
    expect(SECURITY_REMEDIATION_ORIGINS).toEqual(['auto_policy', 'bulk_existing', 'manual']);
  });

  it.each<[string, string]>([
    ['auto_policy', 'Automatic policy'],
    ['bulk_existing', 'Include existing policy'],
    ['manual', 'Manual'],
    ['some_other_origin', 'some other origin'],
  ])('formats %s', (origin, label) => {
    expect(formatRemediationOrigin(origin)).toBe(label);
  });
});

describe('getRemediationStatusKind', () => {
  it.each<[string | null, string]>([
    [null, 'not_started'],
    ['queued', 'queued'],
    ['launching', 'launching'],
    ['running', 'running'],
    ['pr_opened', 'pr_opened'],
    ['blocked', 'blocked'],
    ['failed', 'failed'],
    ['no_changes_needed', 'no_changes_needed'],
    ['cancelled', 'cancelled'],
    ['surprise_status', 'unknown'],
  ])('classifies %s as %s', (status, kind) => {
    expect(getRemediationStatusKind(status)).toBe(kind);
  });

  it('distinguishes cancellation requests and draft PRs', () => {
    expect(
      getRemediationStatusKind('running', { cancellationRequestedAt: '2026-06-01T00:00:00Z' })
    ).toBe('cancellation_requested');
    expect(getRemediationStatusKind('pr_opened', { prDraft: true })).toBe('draft_pr_opened');
    expect(getRemediationStatusKind('pr_opened', { prDraft: false })).toBe('pr_opened');
  });
});

describe('getRemediationStatusPresentation', () => {
  it('reports no attempt as not started', () => {
    expect(getRemediationStatusPresentation(null)).toMatchObject({
      label: 'Not started',
      tone: 'neutral',
    });
  });

  it.each<[string, string, string]>([
    ['queued', 'Queued', 'warning'],
    ['launching', 'Starting', 'warning'],
    ['running', 'In progress', 'warning'],
    ['blocked', 'Blocked', 'warning'],
    ['failed', 'Failed', 'danger'],
    ['no_changes_needed', 'No changes needed', 'neutral'],
    ['cancelled', 'Cancelled', 'neutral'],
  ])('presents %s', (status, label, tone) => {
    expect(getRemediationStatusPresentation(status)).toMatchObject({ label, tone });
  });

  it('presents an opened pull request as success', () => {
    expect(getRemediationStatusPresentation('pr_opened')).toMatchObject({
      label: 'PR opened',
      tone: 'success',
    });
  });

  it('presents a draft pull request as needing attention', () => {
    expect(getRemediationStatusPresentation('pr_opened', { prDraft: true })).toMatchObject({
      label: 'Draft PR opened',
      tone: 'warning',
    });
  });

  it('presents a requested cancellation on an active attempt over its raw status', () => {
    expect(
      getRemediationStatusPresentation('running', {
        cancellationRequestedAt: '2026-07-01T00:00:00Z',
      })
    ).toMatchObject({ label: 'Cancellation requested', tone: 'warning' });
  });

  it('ignores a stale cancellation request once the attempt is terminal', () => {
    expect(
      getRemediationStatusPresentation('failed', {
        cancellationRequestedAt: '2026-07-01T00:00:00Z',
      })
    ).toMatchObject({ label: 'Failed', tone: 'danger' });
  });
});

describe('getRemediationUnavailableCopy', () => {
  it('returns no copy when eligible or absent', () => {
    expect(getRemediationUnavailableCopy('eligible')).toBeNull();
    expect(getRemediationUnavailableCopy(null)).toBeNull();
    expect(getRemediationUnavailableCopy(undefined)).toBeNull();
  });

  it.each<[string, string]>([
    ['analysis_required', 'Run codebase analysis before starting remediation.'],
    [
      'not_exploitable',
      'Analysis found no reachable vulnerable path. Auto Remediation is unavailable.',
    ],
    ['remediation_active', 'A remediation attempt is already active.'],
    ['pr_already_opened', 'A remediation PR is already open.'],
  ])('maps %s to its copy', (reason, copy) => {
    expect(getRemediationUnavailableCopy(reason)).toBe(copy);
  });

  it('has dedicated copy for every admission rejection reason', () => {
    for (const reason of SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS) {
      expect(getRemediationUnavailableCopy(reason)).not.toBe(
        'Remediation is unavailable for this finding.'
      );
    }
  });

  it('falls back to a generic message for an unrecognized reason', () => {
    expect(getRemediationUnavailableCopy('some_future_reason')).toBe(
      'Remediation is unavailable for this finding.'
    );
  });

  it('falls back for inherited object keys instead of leaking prototype members', () => {
    expect(getRemediationUnavailableCopy('constructor')).toBe(
      'Remediation is unavailable for this finding.'
    );
    expect(getRemediationUnavailableCopy('toString')).toBe(
      'Remediation is unavailable for this finding.'
    );
  });
});

// The rule shared with web's FindingDetailDialog and the mobile detail panels.
function makeRemediationSignal(
  overrides: Partial<SecurityRemediationSignal> = {}
): SecurityRemediationSignal {
  return { remediationAttempts: [], ...overrides };
}

function staleCapability(
  reasons: { startReason?: string | null; retryReason?: string | null } = {
    startReason: 'stale_analysis',
  }
) {
  return {
    startReason: reasons.startReason ?? null,
    retryReason: reasons.retryReason ?? null,
  };
}

describe('hasRegisteredRemediationAttempt', () => {
  it('reports no attempt for the empty signal', () => {
    expect(hasRegisteredRemediationAttempt(makeRemediationSignal())).toBe(false);
  });

  it('counts an attempt in the history list', () => {
    expect(
      hasRegisteredRemediationAttempt(makeRemediationSignal({ remediationAttempts: [{}] }))
    ).toBe(true);
  });

  it('counts a summary latest attempt id', () => {
    expect(
      hasRegisteredRemediationAttempt(
        makeRemediationSignal({ remediationSummary: { latestAttemptId: 'attempt-1' } })
      )
    ).toBe(true);
  });

  it('counts a nested latest attempt id', () => {
    expect(
      hasRegisteredRemediationAttempt(
        makeRemediationSignal({ remediationSummary: { latestAttempt: { id: 'attempt-1' } } })
      )
    ).toBe(true);
  });
});

describe('remediationNeedsAnalysisRefresh', () => {
  it('refreshes when a stale start reason has no attempt', () => {
    expect(
      remediationNeedsAnalysisRefresh(
        makeRemediationSignal({ remediationCapability: staleCapability() })
      )
    ).toBe(true);
  });

  it('refreshes on a stale retry reason', () => {
    expect(
      remediationNeedsAnalysisRefresh(
        makeRemediationSignal({
          remediationCapability: staleCapability({ retryReason: 'stale_analysis' }),
        })
      )
    ).toBe(true);
  });

  it('stays quiet once an attempt exists in the history', () => {
    expect(
      remediationNeedsAnalysisRefresh(
        makeRemediationSignal({
          remediationAttempts: [{}],
          remediationCapability: staleCapability(),
        })
      )
    ).toBe(false);
  });

  it('stays quiet when the summary records a latest attempt id', () => {
    expect(
      remediationNeedsAnalysisRefresh(
        makeRemediationSignal({
          remediationCapability: staleCapability(),
          remediationSummary: { latestAttemptId: 'attempt-1' },
        })
      )
    ).toBe(false);
  });

  it('stays quiet when the summary records a nested attempt id', () => {
    expect(
      remediationNeedsAnalysisRefresh(
        makeRemediationSignal({
          remediationCapability: staleCapability(),
          remediationSummary: { latestAttempt: { id: 'attempt-1' } },
        })
      )
    ).toBe(false);
  });

  it('stays quiet for an unrelated rejection reason', () => {
    expect(
      remediationNeedsAnalysisRefresh(
        makeRemediationSignal({
          remediationCapability: staleCapability({ startReason: 'analysis_required' }),
        })
      )
    ).toBe(false);
  });

  it('stays quiet when the capability is missing', () => {
    expect(remediationNeedsAnalysisRefresh(makeRemediationSignal())).toBe(false);
  });
});

function remediationCapability(
  overrides: Partial<NonNullable<SecurityFinding['remediationCapability']>> = {}
): NonNullable<SecurityFinding['remediationCapability']> {
  return { canStart: false, canRetry: false, canCancel: false, ...overrides };
}

describe('getOpenRemediationPrUrl', () => {
  it('returns the prUrl only for an opened remediation PR', () => {
    expect(
      getOpenRemediationPrUrl({
        remediationSummary: { status: 'pr_opened', prUrl: 'https://github.com/kilo/demo/pull/1' },
      })
    ).toBe('https://github.com/kilo/demo/pull/1');
  });

  it('ignores a stale prUrl on a non-opened status', () => {
    expect(
      getOpenRemediationPrUrl({
        remediationSummary: { status: 'failed', prUrl: 'https://github.com/kilo/demo/pull/1' },
      })
    ).toBeNull();
  });

  it('ignores an opened summary without a url or a missing summary', () => {
    expect(
      getOpenRemediationPrUrl({ remediationSummary: { status: 'pr_opened', prUrl: null } })
    ).toBeNull();
    expect(getOpenRemediationPrUrl({ remediationSummary: null })).toBeNull();
    expect(getOpenRemediationPrUrl({})).toBeNull();
  });
});

describe('canStartSecurityAnalysis', () => {
  it('allows an open finding with no analysis yet', () => {
    expect(canStartSecurityAnalysis(makeFinding())).toBe(true);
  });

  it('allows retrying a failed analysis', () => {
    expect(canStartSecurityAnalysis(makeFinding({ analysis_status: 'failed' }))).toBe(true);
  });

  it.each(['pending', 'running', 'completed'])('rejects a %s analysis', status => {
    expect(canStartSecurityAnalysis(makeFinding({ analysis_status: status }))).toBe(false);
  });

  it('rejects a closed finding', () => {
    expect(canStartSecurityAnalysis(makeFinding({ status: 'fixed' }))).toBe(false);
  });

  it('rejects an open finding whose remediation already opened a PR', () => {
    expect(
      canStartSecurityAnalysis(
        makeFinding({
          remediationSummary: {
            status: 'pr_opened',
            prUrl: 'https://github.com/kilo/demo/pull/1',
          },
        })
      )
    ).toBe(false);
  });

  it('allows analysis when the opened summary has no url yet', () => {
    expect(
      canStartSecurityAnalysis(
        makeFinding({ remediationSummary: { status: 'pr_opened', prUrl: null } })
      )
    ).toBe(true);
  });
});

describe('canRestartSecurityAnalysis', () => {
  it('restarts only an open finding whose analysis is running', () => {
    expect(canRestartSecurityAnalysis('open', 'running')).toBe(true);
  });

  it.each([
    ['fixed', 'running'],
    ['ignored', 'running'],
    ['open', 'pending'],
    ['open', 'completed'],
    ['open', null],
  ] as const)('rejects a %s finding with %s analysis', (status, analysisStatus) => {
    expect(canRestartSecurityAnalysis(status, analysisStatus)).toBe(false);
  });
});

describe('getSecurityFindingNextAction', () => {
  const openPrUrl = 'https://github.com/kilo/demo/pull/1';
  const openSummary = { status: 'pr_opened', prUrl: openPrUrl };

  it('prefers viewing an open remediation PR over every other action', () => {
    expect(
      getSecurityFindingNextAction(
        makeFinding({
          analysis_status: null,
          remediationSummary: openSummary,
          remediationCapability: remediationCapability({
            canStart: true,
            canRetry: true,
            canCancel: true,
          }),
        })
      )
    ).toEqual({ kind: 'view-pr', prUrl: openPrUrl });
  });

  it('orders cancel, retry, and start remediation ahead of analysis', () => {
    const finding = makeFinding({ analysis_status: null });
    expect(
      getSecurityFindingNextAction({
        ...finding,
        remediationCapability: remediationCapability({
          canStart: true,
          canRetry: true,
          canCancel: true,
        }),
      })
    ).toEqual({ kind: 'cancel-remediation' });
    expect(
      getSecurityFindingNextAction({
        ...finding,
        remediationCapability: remediationCapability({ canStart: true, canRetry: true }),
      })
    ).toEqual({ kind: 'retry-remediation' });
    expect(
      getSecurityFindingNextAction({
        ...finding,
        remediationCapability: remediationCapability({ canStart: true }),
      })
    ).toEqual({ kind: 'start-remediation' });
  });

  it('returns retry-analysis for a failed analysis and start-analysis otherwise', () => {
    expect(getSecurityFindingNextAction(makeFinding({ analysis_status: 'failed' }))).toEqual({
      kind: 'retry-analysis',
    });
    expect(getSecurityFindingNextAction(makeFinding({ analysis_status: null }))).toEqual({
      kind: 'start-analysis',
    });
  });

  it('suppresses analysis when a remediation PR is already open', () => {
    const finding = makeFinding({ analysis_status: null, remediationSummary: openSummary });
    expect(getSecurityFindingNextAction(finding)).toEqual({
      kind: 'view-pr',
      prUrl: openPrUrl,
    });
    expect(getSecurityFindingNextAction(finding, { canViewRemediationPr: false })).toBeNull();
  });

  it('falls through to manual review and view details', () => {
    expect(
      getSecurityFindingNextAction(
        makeFinding({
          analysis_status: 'completed',
          analysis: { triage: makeTriage({ suggestedAction: 'manual_review' }) },
        })
      )
    ).toEqual({ kind: 'manual-review' });
    expect(
      getSecurityFindingNextAction(makeFinding({ status: 'fixed', analysis_status: 'completed' }))
    ).toEqual({ kind: 'view-details' });
  });

  it('returns null when no action applies', () => {
    expect(getSecurityFindingNextAction(makeFinding({ analysis_status: 'completed' }))).toBeNull();
  });

  it('honors caller-side availability flags', () => {
    const finding = makeFinding({
      analysis_status: null,
      remediationCapability: remediationCapability({
        canStart: true,
        canRetry: true,
        canCancel: true,
      }),
    });

    expect(
      getSecurityFindingNextAction(finding, {
        canCancelRemediation: false,
        canRetryRemediation: false,
        canStartRemediation: false,
      })
    ).toEqual({ kind: 'start-analysis' });
    expect(
      getSecurityFindingNextAction(finding, {
        canCancelRemediation: false,
        canRetryRemediation: false,
        canStartRemediation: false,
        canStartAnalysis: false,
      })
    ).toBeNull();
  });
});

describe('formatValidationEvidenceEntry', () => {
  it('formats a named check with a result', () => {
    expect(formatValidationEvidenceEntry({ name: 'lint', result: 'passed' }, 0)).toBe(
      'lint: passed'
    );
  });

  it('falls back to an index-based label with no identifying field', () => {
    expect(formatValidationEvidenceEntry({}, 2)).toBe('Validation check 3');
  });

  it('prefers command/check/title fields over the index fallback', () => {
    expect(formatValidationEvidenceEntry({ command: 'pnpm test', status: 'ok' }, 0)).toBe(
      'pnpm test: ok'
    );
  });

  it('uses a localized fallback label when no identifying field is present', () => {
    expect(formatValidationEvidenceEntry({}, 2, 'Prüfung')).toBe('Prüfung');
  });
});
