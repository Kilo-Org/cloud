import { describe, expect, it } from 'vitest';

import { getSecurityAnalysisDetailDescription } from './security-agent-copy';

describe('getSecurityAnalysisDetailDescription', () => {
  it('uses the sandbox summary when present for exploitable and not-exploitable', () => {
    expect(
      getSecurityAnalysisDetailDescription('exploitable', {
        sandboxSummary: 'confirmed exploitable',
        sandboxReasoning: 'reasoning',
      })
    ).toBe('confirmed exploitable');
  });

  it('prefers sandbox summary then reasoning for sandbox-driven states', () => {
    for (const state of ['exploitable', 'not-exploitable', 'unknown'] as const) {
      expect(
        getSecurityAnalysisDetailDescription(state, {
          sandboxSummary: 'summary',
          sandboxReasoning: 'reasoning',
        })
      ).toBe('summary');
      expect(
        getSecurityAnalysisDetailDescription(state, {
          sandboxReasoning: 'reasoning',
        })
      ).toBe('reasoning');
      expect(getSecurityAnalysisDetailDescription(state)).not.toBe('reasoning');
    }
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
