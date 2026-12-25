import { parseSecurityAgentConfig } from './constants';
import {
  AnalysisModeSchema,
  AnalysisResponseSchema,
  AnalysisStatusSchema,
  AutoDismissConfidenceThresholdSchema,
  ListFindingsInputSchema,
  RepositorySelectionModeSchema,
  SandboxSuggestedActionSchema,
  SaveSecurityConfigInputSchema,
  SecurityFindingSandboxAnalysisSchema,
  SecurityFindingTriageSchema,
  SetEnabledInputSchema,
  TriageConfidenceSchema,
  TriageSuggestedActionSchema,
} from './schemas';
import {
  AnalysisModeSchema as CanonicalAnalysisModeSchema,
  AutoDismissConfidenceThresholdSchema as CanonicalAutoDismissConfidenceThresholdSchema,
  RepositorySelectionModeSchema as CanonicalRepositorySelectionModeSchema,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { SECURITY_FINDING_ANALYSIS_STATUSES } from './types';
import {
  SandboxSuggestedActionSchema as CanonicalSandboxSuggestedActionSchema,
  SecurityFindingAnalysisSchema as CanonicalSecurityFindingAnalysisSchema,
  SecurityFindingSandboxAnalysisSchema as CanonicalSecurityFindingSandboxAnalysisSchema,
  SecurityFindingTriageSchema as CanonicalSecurityFindingTriageSchema,
  TriageConfidenceSchema as CanonicalTriageConfidenceSchema,
  TriageSuggestedActionSchema as CanonicalTriageSuggestedActionSchema,
} from '@kilocode/db/schema-types';

const SLA_FIELDS = ['slaCriticalDays', 'slaHighDays', 'slaMediumDays', 'slaLowDays'] as const;

const STORED_SLA_FIELDS = {
  slaCriticalDays: 'sla_critical_days',
  slaHighDays: 'sla_high_days',
  slaMediumDays: 'sla_medium_days',
  slaLowDays: 'sla_low_days',
} as const;

describe('canonical security-agent schema identity', () => {
  it('reuses the canonical config enum schemas by reference', () => {
    expect(RepositorySelectionModeSchema).toBe(CanonicalRepositorySelectionModeSchema);
    expect(AutoDismissConfidenceThresholdSchema).toBe(
      CanonicalAutoDismissConfidenceThresholdSchema
    );
    expect(AnalysisModeSchema).toBe(CanonicalAnalysisModeSchema);
  });

  it('reuses the canonical stored analysis schemas by reference', () => {
    expect(SecurityFindingTriageSchema).toBe(CanonicalSecurityFindingTriageSchema);
    expect(SecurityFindingSandboxAnalysisSchema).toBe(
      CanonicalSecurityFindingSandboxAnalysisSchema
    );
    expect(TriageSuggestedActionSchema).toBe(CanonicalTriageSuggestedActionSchema);
    expect(TriageConfidenceSchema).toBe(CanonicalTriageConfidenceSchema);
    expect(SandboxSuggestedActionSchema).toBe(CanonicalSandboxSuggestedActionSchema);
    expect(AnalysisResponseSchema).toBe(CanonicalSecurityFindingAnalysisSchema);
  });

  it('preserves optional stored analysis fields when parsing responses', () => {
    const stored = {
      triage: {
        needsSandboxAnalysis: false,
        needsSandboxReasoning: 'dev only',
        suggestedAction: 'dismiss' as const,
        confidence: 'high' as const,
        triageAt: '2026-01-01T00:00:00.000Z',
      },
      sandboxAnalysis: {
        isExploitable: false as const,
        extractionStatus: 'succeeded' as const,
        exploitabilityReasoning: 'unused',
        usageLocations: [],
        suggestedFix: 'remove',
        suggestedAction: 'dismiss' as const,
        summary: 'summary',
        rawMarkdown: '# report',
        analysisAt: '2026-01-01T00:00:00.000Z',
        modelUsed: 'model',
      },
      findingDataSnapshot: {
        schemaVersion: 1 as const,
        source: 'dependabot',
        sourceId: 'source-id',
        sourceUpdatedAt: null,
        repoFullName: 'org/repo',
        status: 'open',
        severity: 'low',
        packageName: 'pkg',
        packageEcosystem: 'npm',
        dependencyScope: 'development',
        cveId: null,
        ghsaId: 'GHSA-1',
        cweIds: [],
        cvssScore: null,
        title: 'title',
        description: null,
        vulnerableVersionRange: '<2.0.0',
        patchedVersion: '2.0.0',
        manifestPath: 'package.json',
      },
      analyzedAt: '2026-01-01T00:00:00.000Z',
      manualTriageCommandId: 'command-id',
      resultReadAuth: 'sts' as const,
      correlationId: 'correlation-id',
    };

    expect(AnalysisResponseSchema.parse(stored)).toEqual(stored);
  });
});

describe('SaveSecurityConfigInputSchema SLA days', () => {
  it.each(SLA_FIELDS)('rejects a fractional %s with the field path', field => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({ expectedRevision: 1, [field]: 1.5 });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(issue => issue.path)).toEqual([[field]]);
  });

  it('accepts whole days at both bounds', () => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({
      expectedRevision: 1,
      slaCriticalDays: 1,
      slaHighDays: 365,
      slaMediumDays: 45,
      slaLowDays: 90,
    });

    expect(parsed.success).toBe(true);
  });

  it.each(SLA_FIELDS)('rejects %s outside whole days 1 through 365', field => {
    expect(
      SaveSecurityConfigInputSchema.safeParse({ expectedRevision: 1, [field]: 0 }).success
    ).toBe(false);
    expect(
      SaveSecurityConfigInputSchema.safeParse({ expectedRevision: 1, [field]: 366 }).success
    ).toBe(false);
  });

  it('keeps every SLA day optional', () => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({ expectedRevision: null });

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ expectedRevision: null });
  });

  it.each(SLA_FIELDS)('refuses the fractional %s before config parsing sees it', field => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({ expectedRevision: 1, [field]: 1.5 });

    expect(parsed.success).toBe(false);
    // The stored config schema refuses the same value, so an input that passes
    // here but fails there would surface as an internal error instead of a
    // field-level validation error.
    expect(() => parseSecurityAgentConfig({ [STORED_SLA_FIELDS[field]]: 1.5 })).toThrow();
  });

  it('accepts every whole day value the stored config schema accepts', () => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({
      expectedRevision: 1,
      slaLowDays: 365,
    });

    expect(parsed.success).toBe(true);
    expect(parseSecurityAgentConfig({ sla_low_days: 365 }).sla_low_days).toBe(365);
  });

  it.each(SLA_FIELDS)('rejects the out-of-range %s before config parsing sees it', field => {
    expect(
      SaveSecurityConfigInputSchema.safeParse({ expectedRevision: 1, [field]: 366 }).success
    ).toBe(false);
    expect(() => parseSecurityAgentConfig({ [STORED_SLA_FIELDS[field]]: 366 })).toThrow();
  });
});

describe('SaveSecurityConfigInputSchema repository selection', () => {
  it('rejects a fractional selected repository id', () => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({
      expectedRevision: 1,
      selectedRepositoryIds: [1, 2.5],
    });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(issue => issue.path)).toEqual([['selectedRepositoryIds', 1]]);
  });

  it('accepts whole repository ids', () => {
    const parsed = SaveSecurityConfigInputSchema.safeParse({
      expectedRevision: 1,
      selectedRepositoryIds: [1, 42],
    });

    expect(parsed.success).toBe(true);
  });
});

describe('SetEnabledInputSchema repository selection', () => {
  it('rejects a fractional selected repository id', () => {
    const parsed = SetEnabledInputSchema.safeParse({
      isEnabled: true,
      selectedRepositoryIds: [3.5],
    });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(issue => issue.path)).toEqual([['selectedRepositoryIds', 0]]);
  });

  it('accepts whole repository ids', () => {
    const parsed = SetEnabledInputSchema.safeParse({
      isEnabled: true,
      selectedRepositoryIds: [3],
    });

    expect(parsed.success).toBe(true);
  });
});

describe('ListFindingsInputSchema page window', () => {
  it('rejects a fractional limit with the field path', () => {
    const parsed = ListFindingsInputSchema.safeParse({ limit: 50.5 });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(issue => issue.path)).toEqual([['limit']]);
  });

  it('rejects a fractional offset with the field path', () => {
    const parsed = ListFindingsInputSchema.safeParse({ offset: 10.5 });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(issue => issue.path)).toEqual([['offset']]);
  });

  it('defaults limit and offset when the window is omitted', () => {
    const parsed = ListFindingsInputSchema.safeParse({});

    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ limit: 50, offset: 0 });
  });

  it('accepts whole page bounds at both ends', () => {
    const first = ListFindingsInputSchema.safeParse({ limit: 1, offset: 0 });
    const last = ListFindingsInputSchema.safeParse({ limit: 100, offset: 1000 });

    expect(first.success).toBe(true);
    expect(first.data).toMatchObject({ limit: 1, offset: 0 });
    expect(last.success).toBe(true);
    expect(last.data).toMatchObject({ limit: 100, offset: 1000 });
  });

  it('still rejects out-of-range page bounds', () => {
    expect(ListFindingsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(ListFindingsInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(ListFindingsInputSchema.safeParse({ offset: -1 }).success).toBe(false);
  });
});

describe('AnalysisStatusSchema', () => {
  it('derives its literals from the canonical analysis status list', () => {
    expect(AnalysisStatusSchema.options).toEqual([...SECURITY_FINDING_ANALYSIS_STATUSES]);
    expect(AnalysisStatusSchema.safeParse('unknown').success).toBe(false);
  });
});
