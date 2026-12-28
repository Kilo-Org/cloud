import { describe, expect, it } from 'vitest';
import {
  SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES,
  SecurityAnalysisResultRequestSchema,
  SecurityAnalysisResultResponseSchema,
} from './security-analysis-result';

function request(overrides: Record<string, unknown> = {}) {
  return {
    findingId: crypto.randomUUID(),
    claim: crypto.randomUUID(),
    cloudAgentSessionId: 'workspace_0123456789abcdef',
    kiloSessionId: `ses_${'a'.repeat(26)}`,
    ...overrides,
  };
}

describe('SecurityAnalysisResultRequestSchema', () => {
  it('accepts the canonical session id shapes', () => {
    expect(SecurityAnalysisResultRequestSchema.safeParse(request()).success).toBe(true);
  });

  it('rejects a session id that violates the canonical shape', () => {
    expect(
      SecurityAnalysisResultRequestSchema.safeParse(request({ kiloSessionId: 'ses_short' })).success
    ).toBe(false);
    expect(
      SecurityAnalysisResultRequestSchema.safeParse(
        request({ cloudAgentSessionId: 'a'.repeat(257) })
      ).success
    ).toBe(false);
  });
});

describe('SecurityAnalysisResultResponseSchema', () => {
  it('bounds the result text and allows a missing text', () => {
    expect(SecurityAnalysisResultResponseSchema.safeParse({ text: null }).success).toBe(true);
    expect(
      SecurityAnalysisResultResponseSchema.safeParse({
        text: 'a'.repeat(SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES),
      }).success
    ).toBe(true);
    expect(
      SecurityAnalysisResultResponseSchema.safeParse({
        text: 'a'.repeat(SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES + 1),
      }).success
    ).toBe(false);
  });
});
