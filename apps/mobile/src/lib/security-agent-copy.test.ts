import { describe, expect, it } from 'vitest';

import { getSecurityAnalysisDetailDescription } from './security-agent-copy';

describe('getSecurityAnalysisDetailDescription', () => {
  it('does not fall back to sandbox reasoning for exploitable or not-exploitable', () => {
    for (const state of ['exploitable', 'not-exploitable'] as const) {
      const fallback = getSecurityAnalysisDetailDescription(state);
      expect(getSecurityAnalysisDetailDescription(state, { sandboxReasoning: 'reasoning' })).toBe(
        fallback
      );
      expect(fallback).not.toBe('reasoning');
    }
  });

  it('uses the sandbox summary when present for exploitable and not-exploitable', () => {
    expect(
      getSecurityAnalysisDetailDescription('exploitable', {
        sandboxSummary: 'confirmed exploitable',
        sandboxReasoning: 'reasoning',
      })
    ).toBe('confirmed exploitable');
  });

  it('prefers sandbox summary then reasoning for unknown', () => {
    expect(
      getSecurityAnalysisDetailDescription('unknown', {
        sandboxSummary: 'summary',
        sandboxReasoning: 'reasoning',
      })
    ).toBe('summary');
    expect(
      getSecurityAnalysisDetailDescription('unknown', {
        sandboxReasoning: 'reasoning',
      })
    ).toBe('reasoning');
  });

  it('uses analysis error and triage reasoning where applicable', () => {
    expect(getSecurityAnalysisDetailDescription('failed', { analysisError: 'timed out' })).toBe(
      'timed out'
    );
    for (const state of ['safe-to-dismiss', 'manual-review', 'analysis-required'] as const) {
      expect(getSecurityAnalysisDetailDescription(state, { triageReasoning: 'triage' })).toBe(
        'triage'
      );
    }
  });
});
