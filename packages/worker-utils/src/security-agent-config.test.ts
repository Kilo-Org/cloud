import {
  ANALYSIS_MODES as CANONICAL_ANALYSIS_MODES,
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS as CANONICAL_AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  AnalysisModeSchema as CanonicalAnalysisModeSchema,
  AutoDismissConfidenceThresholdSchema as CanonicalAutoDismissConfidenceThresholdSchema,
} from '@kilocode/app-shared/security-agent';
import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_MODES,
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  AnalysisModeSchema,
  AutoDismissConfidenceThresholdSchema,
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  DEFAULT_SECURITY_AGENT_CONFIG,
  DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
  REPOSITORY_SELECTION_MODES,
  RepositorySelectionModeSchema,
  SECURITY_AGENT_CONFIG_DEFAULTS,
  SECURITY_ANALYSIS_OWNER_CAP,
  SecurityAgentConfigSchema,
  getSlaForSeverity,
  mergeSecurityAgentConfigPatch,
  parseSecurityAgentConfig,
  resolveSecurityAgentModels,
  safeParseSecurityAgentConfig,
} from './security-agent-config.js';

describe('canonical security agent defaults', () => {
  it('resolves every model role to Kilo Efficient', () => {
    const defaultModel = 'kilo-auto/efficient';
    expect(DEFAULT_SECURITY_AGENT_TRIAGE_MODEL).toBe(defaultModel);
    expect(DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL).toBe(defaultModel);
    expect(DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL).toBe(defaultModel);
    expect(DEFAULT_SECURITY_AGENT_CONFIG).toMatchObject({
      model_slug: defaultModel,
      triage_model_slug: defaultModel,
      analysis_model_slug: defaultModel,
      remediation_model_slug: defaultModel,
    });
  });

  it('defines concurrency and retry caps once', () => {
    expect(SECURITY_ANALYSIS_OWNER_CAP).toBe(3);
    expect(AUTO_ANALYSIS_OWNER_CAP).toBe(2);
    expect(AUTO_ANALYSIS_MAX_ATTEMPTS).toBe(5);
  });

  it('derives schema defaults from the single canonical defaults table', () => {
    expect(SecurityAgentConfigSchema.parse({})).toEqual(SECURITY_AGENT_CONFIG_DEFAULTS);
    expect(DEFAULT_SECURITY_AGENT_CONFIG).toMatchObject(SECURITY_AGENT_CONFIG_DEFAULTS);
    expect(parseSecurityAgentConfig({})).toEqual(DEFAULT_SECURITY_AGENT_CONFIG);
  });
});

describe('canonical config enum schemas', () => {
  it('reuses canonical analysis modes from app-shared by reference', () => {
    expect(ANALYSIS_MODES).toBe(CANONICAL_ANALYSIS_MODES);
    expect(AnalysisModeSchema).toBe(CanonicalAnalysisModeSchema);
    expect(ANALYSIS_MODES).toEqual(['auto', 'shallow', 'deep']);
  });

  it('reuses canonical auto-dismiss confidence thresholds from app-shared by reference', () => {
    expect(AUTO_DISMISS_CONFIDENCE_THRESHOLDS).toBe(CANONICAL_AUTO_DISMISS_CONFIDENCE_THRESHOLDS);
    expect(AutoDismissConfidenceThresholdSchema).toBe(
      CanonicalAutoDismissConfidenceThresholdSchema
    );
    expect(AUTO_DISMISS_CONFIDENCE_THRESHOLDS).toEqual(['high', 'medium', 'low']);
  });

  it('derives every schema option list from its canonical tuple', () => {
    expect(RepositorySelectionModeSchema.options).toEqual([...REPOSITORY_SELECTION_MODES]);
    expect(AnalysisModeSchema.options).toEqual([...ANALYSIS_MODES]);
    expect(AutoDismissConfidenceThresholdSchema.options).toEqual([
      ...AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
    ]);
  });

  it('accepts every canonical enum value in the full config schema', () => {
    for (const mode of REPOSITORY_SELECTION_MODES) {
      expect(
        SecurityAgentConfigSchema.parse({ repository_selection_mode: mode })
          .repository_selection_mode
      ).toBe(mode);
    }
    for (const mode of ANALYSIS_MODES) {
      expect(SecurityAgentConfigSchema.parse({ analysis_mode: mode }).analysis_mode).toBe(mode);
    }
    for (const threshold of AUTO_DISMISS_CONFIDENCE_THRESHOLDS) {
      expect(
        SecurityAgentConfigSchema.parse({ auto_dismiss_confidence_threshold: threshold })
          .auto_dismiss_confidence_threshold
      ).toBe(threshold);
    }
  });
});

describe('resolveSecurityAgentModels', () => {
  it('falls back to legacy model_slug for triage and analysis only', () => {
    expect(resolveSecurityAgentModels({ model_slug: 'legacy/model' })).toEqual({
      triageModel: 'legacy/model',
      analysisModel: 'legacy/model',
      remediationModel: DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
    });
  });

  it('keeps remediation independent from the analysis model', () => {
    expect(
      resolveSecurityAgentModels({
        model_slug: 'legacy/model',
        triage_model_slug: 'triage/model',
        analysis_model_slug: 'analysis/model',
      })
    ).toEqual({
      triageModel: 'triage/model',
      analysisModel: 'analysis/model',
      remediationModel: 'kilo-auto/efficient',
    });
  });

  it('prefers an explicit remediation model over every other role', () => {
    expect(
      resolveSecurityAgentModels({
        analysis_model_slug: 'analysis/model',
        remediation_model_slug: 'remediation/model',
      })
    ).toEqual({
      triageModel: DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
      analysisModel: 'analysis/model',
      remediationModel: 'remediation/model',
    });
  });
});

describe('parseSecurityAgentConfig', () => {
  it('applies canonical defaults to partial config', () => {
    expect(parseSecurityAgentConfig({})).toMatchObject({
      model_slug: 'kilo-auto/efficient',
      triage_model_slug: 'kilo-auto/efficient',
      analysis_model_slug: 'kilo-auto/efficient',
      remediation_model_slug: 'kilo-auto/efficient',
      sla_critical_days: 15,
      auto_sync_enabled: true,
      sla_notifications_enabled: false,
    });
  });

  it('throws on invalid SLA day values', () => {
    expect(() => parseSecurityAgentConfig({ sla_low_days: 1.5 })).toThrow();
    expect(() => parseSecurityAgentConfig({ sla_low_days: 0 })).toThrow();
    expect(() => parseSecurityAgentConfig({ sla_low_days: 366 })).toThrow();
    expect(parseSecurityAgentConfig({ sla_low_days: 365 }).sla_low_days).toBe(365);
  });

  it('tolerates malformed notification fields via catch defaults', () => {
    const config = parseSecurityAgentConfig({
      sla_notification_warning_days: 0,
      new_finding_notification_min_severity: 'all',
    });
    expect(config.sla_notification_warning_days).toBe(3);
    expect(config.new_finding_notification_min_severity).toBe('high');
  });

  it('keeps remediation default when only the analysis model changes', () => {
    expect(
      parseSecurityAgentConfig({
        analysis_model_slug: 'analysis-model',
      }).remediation_model_slug
    ).toBe('kilo-auto/efficient');
  });

  it('preserves unknown passthrough fields', () => {
    const parsed = SecurityAgentConfigSchema.parse({ custom_flag: true });
    expect((parsed as Record<string, unknown>).custom_flag).toBe(true);
  });
});

describe('safeParseSecurityAgentConfig', () => {
  it('parses JSON-encoded config strings', () => {
    const config = safeParseSecurityAgentConfig(JSON.stringify({ model_slug: 'legacy/model' }));
    expect(resolveSecurityAgentModels(config)).toEqual({
      triageModel: 'legacy/model',
      analysisModel: 'legacy/model',
      remediationModel: 'kilo-auto/efficient',
    });
  });

  it('falls back to defaults for invalid payloads', () => {
    expect(safeParseSecurityAgentConfig({ sla_low_days: 1.5 })).toEqual(
      DEFAULT_SECURITY_AGENT_CONFIG
    );
    expect(safeParseSecurityAgentConfig('{not-json')).toEqual(DEFAULT_SECURITY_AGENT_CONFIG);
    expect(safeParseSecurityAgentConfig(null)).toEqual(DEFAULT_SECURITY_AGENT_CONFIG);
  });

  it('preserves legacy model fallback for triage and analysis without affecting remediation', () => {
    const config = safeParseSecurityAgentConfig({ model_slug: 'legacy/model' });
    expect(config.triage_model_slug).toBeUndefined();
    expect(config.analysis_model_slug).toBeUndefined();
    expect(config.remediation_model_slug).toBe('kilo-auto/efficient');
  });
});

describe('mergeSecurityAgentConfigPatch', () => {
  it('preserves stored notification settings when patch values are omitted', () => {
    const merged = mergeSecurityAgentConfigPatch(
      {
        sla_notifications_enabled: false,
        sla_notification_min_severity: 'critical',
        sla_notification_warning_days: 7,
        new_finding_notifications_enabled: true,
        new_finding_notification_min_severity: 'medium',
      },
      {
        sla_notification_warning_days: undefined,
        auto_analysis_enabled: true,
      }
    );
    expect(merged).toMatchObject({
      auto_analysis_enabled: true,
      sla_notifications_enabled: false,
      sla_notification_min_severity: 'critical',
      sla_notification_warning_days: 7,
      new_finding_notifications_enabled: true,
      new_finding_notification_min_severity: 'medium',
    });
  });

  it('keeps an explicitly stored remediation model over the analysis model', () => {
    const merged = mergeSecurityAgentConfigPatch(
      { remediation_model_slug: 'stored-remediation-model' },
      { analysis_model_slug: 'next-analysis-model' }
    );
    expect(merged.analysis_model_slug).toBe('next-analysis-model');
    expect(merged.remediation_model_slug).toBe('stored-remediation-model');
  });
});

describe('getSlaForSeverity', () => {
  it('maps each severity to its configured SLA days', () => {
    const config = {
      ...DEFAULT_SECURITY_AGENT_CONFIG,
      sla_critical_days: 1,
      sla_high_days: 2,
      sla_medium_days: 3,
      sla_low_days: 4,
    };
    expect(getSlaForSeverity(config, 'critical')).toBe(1);
    expect(getSlaForSeverity(config, 'high')).toBe(2);
    expect(getSlaForSeverity(config, 'medium')).toBe(3);
    expect(getSlaForSeverity(config, 'low')).toBe(4);
  });
});
