import { describe, expect, it } from 'vitest';

import { type SecurityFinding } from '@/lib/security-agent';
import { getDismissFindingDefaults, MAX_DISMISS_COMMENT_LENGTH } from './dismissal-reasons';

type Analysis = NonNullable<SecurityFinding['analysis']>;

const triageDismissAnalysis = {
  analyzedAt: '2026-06-16T12:00:00.000Z',
  triage: {
    needsSandboxAnalysis: false,
    needsSandboxReasoning: 'Package is only used by an inactive development tool.',
    suggestedAction: 'dismiss',
    confidence: 'high',
    triageAt: '2026-06-16T12:00:00.000Z',
  },
} satisfies Analysis;

const sandboxNotExploitableAnalysis = {
  ...triageDismissAnalysis,
  analyzedAt: '2026-06-16T12:05:00.000Z',
  sandboxAnalysis: {
    isExploitable: false,
    exploitabilityReasoning: 'No vulnerable code path is reachable in this repository.',
    usageLocations: [],
    suggestedFix: 'No change needed.',
    suggestedAction: 'open_pr',
    summary: 'Dependency is not used by application code.',
    rawMarkdown: 'Analysis details',
    analysisAt: '2026-06-16T12:05:00.000Z',
  },
} satisfies Analysis;

describe('getDismissFindingDefaults', () => {
  it('leaves the reason unselected when analysis is unavailable', () => {
    expect(getDismissFindingDefaults(undefined)).toBeNull();
    expect(getDismissFindingDefaults(null)).toBeNull();
    expect(getDismissFindingDefaults('legacy analysis' as unknown as Analysis)).toBeNull();
  });

  it('suggests not_used with non-exploitable sandbox reasoning even when a PR was suggested', () => {
    expect(getDismissFindingDefaults(sandboxNotExploitableAnalysis)).toEqual({
      reason: 'not_used',
      comment: 'No vulnerable code path is reachable in this repository.',
    });
  });

  it('suggests not_used with triage reasoning when sandbox analysis is unavailable', () => {
    expect(getDismissFindingDefaults(triageDismissAnalysis)).toEqual({
      reason: 'not_used',
      comment: 'Package is only used by an inactive development tool.',
    });
  });

  it('suppresses stale triage reasoning when sandbox analysis is exploitable or unknown', () => {
    const exploitableAnalysis = {
      ...sandboxNotExploitableAnalysis,
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        isExploitable: true,
        suggestedAction: 'open_pr',
      },
    } satisfies Analysis;
    const unknownAnalysis = {
      ...sandboxNotExploitableAnalysis,
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        isExploitable: 'unknown',
      },
    } satisfies Analysis;

    expect(getDismissFindingDefaults(exploitableAnalysis)).toBeNull();
    expect(getDismissFindingDefaults(unknownAnalysis)).toBeNull();
  });

  it('returns null when triage does not recommend dismissing', () => {
    const needsSandboxAnalysis = {
      ...triageDismissAnalysis,
      triage: { ...triageDismissAnalysis.triage, needsSandboxAnalysis: true },
    } satisfies Analysis;
    const openPrTriage = {
      ...triageDismissAnalysis,
      triage: { ...triageDismissAnalysis.triage, suggestedAction: 'manual_review' },
    } satisfies Analysis;

    expect(getDismissFindingDefaults(needsSandboxAnalysis)).toBeNull();
    expect(getDismissFindingDefaults(openPrTriage)).toBeNull();
  });

  it('limits generated comments to GitHub dismissal constraints', () => {
    const longReasoningAnalysis = {
      ...sandboxNotExploitableAnalysis,
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        exploitabilityReasoning: 'x'.repeat(300),
      },
    } satisfies Analysis;

    const defaults = getDismissFindingDefaults(longReasoningAnalysis);

    expect(MAX_DISMISS_COMMENT_LENGTH).toBe(280);
    expect(defaults?.comment).toHaveLength(280);
    expect(defaults?.comment).toBe(`${'x'.repeat(279)}…`);
  });

  it('decodes blank, missing and non-string legacy reasoning without throwing', () => {
    const malformedSandbox = {
      analyzedAt: '2026-06-16T12:05:00.000Z',
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        exploitabilityReasoning: 42,
      },
    } as unknown as Analysis;
    const blankSandbox = {
      ...sandboxNotExploitableAnalysis,
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        exploitabilityReasoning: '   ',
      },
    } satisfies Analysis;
    const missingTriageReasoning = {
      ...triageDismissAnalysis,
      triage: { ...triageDismissAnalysis.triage, needsSandboxReasoning: null },
    } as unknown as Analysis;

    expect(getDismissFindingDefaults(malformedSandbox)).toEqual({
      reason: 'not_used',
      comment: '',
    });
    expect(getDismissFindingDefaults(blankSandbox)).toEqual({
      reason: 'not_used',
      comment: '',
    });
    expect(getDismissFindingDefaults(missingTriageReasoning)).toEqual({
      reason: 'not_used',
      comment: '',
    });
  });
});
