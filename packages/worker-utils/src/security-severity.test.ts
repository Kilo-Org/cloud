import { describe, expect, it } from 'vitest';
import { SecuritySeverity } from '@kilocode/db/schema-types';
import {
  SECURITY_SEVERITIES,
  SecurityAutomationMinSeveritySchema,
  SecuritySeveritySchema,
  getSecuritySeverityRank,
  getSecuritySeverityThresholdRank,
  isSecuritySeverity,
} from './security-severity';

describe('security severity rank', () => {
  it.each([
    [SecuritySeverity.CRITICAL, 0],
    [SecuritySeverity.HIGH, 1],
    [SecuritySeverity.MEDIUM, 2],
    [SecuritySeverity.LOW, 3],
  ] as const)('maps %s to rank %i', (severity, rank) => {
    expect(getSecuritySeverityRank(severity)).toBe(rank);
  });

  it.each([null, '', 'unknown', 'toString', 'constructor'] as const)(
    'returns null for non-severity %s',
    severity => {
      expect(getSecuritySeverityRank(severity)).toBeNull();
      expect(isSecuritySeverity(severity ?? '')).toBe(false);
    }
  );

  it.each([
    [SecuritySeverity.CRITICAL, 0],
    [SecuritySeverity.HIGH, 1],
    [SecuritySeverity.MEDIUM, 2],
    [SecuritySeverity.LOW, 3],
    ['all', 3],
  ] as const)('maps threshold %s to rank %i', (threshold, rank) => {
    expect(getSecuritySeverityThresholdRank(threshold)).toBe(rank);
  });
});

describe('security severity vocabularies', () => {
  it('pins the canonical severity schema options in rank order', () => {
    expect(SECURITY_SEVERITIES).toEqual(['critical', 'high', 'medium', 'low']);
    expect(SecuritySeveritySchema.options).toEqual(['critical', 'high', 'medium', 'low']);
  });

  it.each(['critical', 'high', 'medium', 'low'] as const)('accepts severity %s', severity => {
    expect(SecuritySeveritySchema.safeParse(severity).success).toBe(true);
  });

  it('pins the automation threshold schema and rejects low', () => {
    expect(SecurityAutomationMinSeveritySchema.options).toEqual([
      'critical',
      'high',
      'medium',
      'all',
    ]);
    for (const threshold of ['critical', 'high', 'medium', 'all'] as const) {
      expect(SecurityAutomationMinSeveritySchema.safeParse(threshold).success).toBe(true);
    }
    expect(SecurityAutomationMinSeveritySchema.safeParse('low').success).toBe(false);
  });
});
