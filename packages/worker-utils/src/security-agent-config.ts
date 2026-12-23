import * as z from 'zod';
import { SecuritySeverity } from '@kilocode/db/schema-types';
import {
  DEFAULT_SECURITY_AUTOMATION_MIN_SEVERITY,
  SecurityAutomationMinSeveritySchema,
  SlaDayCountSchema,
} from '@kilocode/app-shared/security-agent';
import {
  DEFAULT_SECURITY_NOTIFICATION_POLICY,
  SecurityNotificationSeveritySchema,
  SecurityNotificationWarningDaysSchema,
} from './security-notification-policy';

/** Order matters — first entry is the default. */
export const SECURITY_AGENT_MODELS = [
  { id: 'kilo-auto/efficient', name: 'Kilo Efficient', free: false },
  { id: 'anthropic/claude-opus-4.6', name: 'Claude Opus 4.6', free: false },
  { id: 'anthropic/claude-opus-4.5', name: 'Claude Opus 4.5', free: false },
  { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', free: false },
  { id: 'x-ai/grok-code-fast-1', name: 'Grok Code Fast 1 (free)', free: true },
] as const;

export const DEFAULT_SECURITY_AGENT_TRIAGE_MODEL = SECURITY_AGENT_MODELS[0].id;
export const DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL = SECURITY_AGENT_MODELS[0].id;
export const DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL = SECURITY_AGENT_MODELS[0].id;

export const SECURITY_ANALYSIS_OWNER_CAP = 3;
export const AUTO_ANALYSIS_OWNER_CAP = 2;
export const AUTO_ANALYSIS_MAX_ATTEMPTS = 5;

export const REPOSITORY_SELECTION_MODES = ['all', 'selected'] as const;
export const RepositorySelectionModeSchema = z.enum(REPOSITORY_SELECTION_MODES);
export type RepositorySelectionMode = z.infer<typeof RepositorySelectionModeSchema>;

export const ANALYSIS_MODES = ['auto', 'shallow', 'deep'] as const;
export const AnalysisModeSchema = z.enum(ANALYSIS_MODES);
export type AnalysisMode = z.infer<typeof AnalysisModeSchema>;

export const AUTO_DISMISS_CONFIDENCE_THRESHOLDS = ['high', 'medium', 'low'] as const;
export const AutoDismissConfidenceThresholdSchema = z.enum(AUTO_DISMISS_CONFIDENCE_THRESHOLDS);
export type AutoDismissConfidenceThreshold = z.infer<typeof AutoDismissConfidenceThresholdSchema>;

export const SECURITY_AGENT_CONFIG_DEFAULTS = {
  sla_critical_days: 15,
  sla_high_days: 30,
  sla_medium_days: 45,
  sla_low_days: 90,
  auto_sync_enabled: true,
  repository_selection_mode: 'all',
  analysis_mode: 'auto',
  auto_dismiss_enabled: false,
  auto_dismiss_confidence_threshold: 'high',
  auto_analysis_enabled: false,
  auto_analysis_min_severity: DEFAULT_SECURITY_AUTOMATION_MIN_SEVERITY,
  auto_analysis_include_existing: false,
  auto_remediation_enabled: false,
  auto_remediation_min_severity: DEFAULT_SECURITY_AUTOMATION_MIN_SEVERITY,
  auto_remediation_include_existing: false,
  auto_remediation_require_approval: false,
  auto_remediation_enabled_at: null,
  ...DEFAULT_SECURITY_NOTIFICATION_POLICY,
} as const;

export const SecurityAgentConfigSchema = z
  .object({
    sla_critical_days: SlaDayCountSchema.default(SECURITY_AGENT_CONFIG_DEFAULTS.sla_critical_days),
    sla_high_days: SlaDayCountSchema.default(SECURITY_AGENT_CONFIG_DEFAULTS.sla_high_days),
    sla_medium_days: SlaDayCountSchema.default(SECURITY_AGENT_CONFIG_DEFAULTS.sla_medium_days),
    sla_low_days: SlaDayCountSchema.default(SECURITY_AGENT_CONFIG_DEFAULTS.sla_low_days),
    sla_enabled: z.boolean().catch(SECURITY_AGENT_CONFIG_DEFAULTS.sla_enabled),
    auto_sync_enabled: z.boolean().default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_sync_enabled),
    repository_selection_mode: RepositorySelectionModeSchema.default(
      SECURITY_AGENT_CONFIG_DEFAULTS.repository_selection_mode
    ),
    selected_repository_ids: z.array(z.number()).optional(),
    model_slug: z.string().optional(),
    triage_model_slug: z.string().optional(),
    analysis_model_slug: z.string().optional(),
    analysis_mode: AnalysisModeSchema.default(SECURITY_AGENT_CONFIG_DEFAULTS.analysis_mode),
    auto_dismiss_enabled: z.boolean().default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_dismiss_enabled),
    auto_dismiss_confidence_threshold: AutoDismissConfidenceThresholdSchema.default(
      SECURITY_AGENT_CONFIG_DEFAULTS.auto_dismiss_confidence_threshold
    ),
    auto_analysis_enabled: z
      .boolean()
      .default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_analysis_enabled),
    auto_analysis_min_severity: SecurityAutomationMinSeveritySchema.default(
      SECURITY_AGENT_CONFIG_DEFAULTS.auto_analysis_min_severity
    ),
    auto_analysis_include_existing: z
      .boolean()
      .default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_analysis_include_existing),
    auto_remediation_enabled: z
      .boolean()
      .default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_remediation_enabled),
    auto_remediation_min_severity: SecurityAutomationMinSeveritySchema.default(
      SECURITY_AGENT_CONFIG_DEFAULTS.auto_remediation_min_severity
    ),
    auto_remediation_include_existing: z
      .boolean()
      .default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_remediation_include_existing),
    auto_remediation_require_approval: z
      .boolean()
      .default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_remediation_require_approval),
    auto_remediation_enabled_at: z
      .string()
      .nullable()
      .default(SECURITY_AGENT_CONFIG_DEFAULTS.auto_remediation_enabled_at),
    remediation_model_slug: z.string().optional(),
    sla_notifications_enabled: z
      .boolean()
      .catch(SECURITY_AGENT_CONFIG_DEFAULTS.sla_notifications_enabled),
    sla_notification_min_severity: SecurityNotificationSeveritySchema.catch(
      SECURITY_AGENT_CONFIG_DEFAULTS.sla_notification_min_severity
    ),
    sla_notification_warning_days: SecurityNotificationWarningDaysSchema.catch(
      SECURITY_AGENT_CONFIG_DEFAULTS.sla_notification_warning_days
    ),
    new_finding_notifications_enabled: z
      .boolean()
      .catch(SECURITY_AGENT_CONFIG_DEFAULTS.new_finding_notifications_enabled),
    new_finding_notification_min_severity: SecurityNotificationSeveritySchema.catch(
      SECURITY_AGENT_CONFIG_DEFAULTS.new_finding_notification_min_severity
    ),
  })
  .passthrough();

export type SecurityAgentConfig = z.infer<typeof SecurityAgentConfigSchema>;
export type AutoAnalysisMinSeverity = SecurityAgentConfig['auto_analysis_min_severity'];
export type AutoRemediationMinSeverity = SecurityAgentConfig['auto_remediation_min_severity'];

export const DEFAULT_SECURITY_AGENT_CONFIG: SecurityAgentConfig = {
  ...SECURITY_AGENT_CONFIG_DEFAULTS,
  model_slug: DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  triage_model_slug: DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
  analysis_model_slug: DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  remediation_model_slug: DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
};

const SecurityAgentConfigPartialSchema = SecurityAgentConfigSchema.partial().passthrough();

/**
 * Parse a raw (possibly partial) config into a full SecurityAgentConfig.
 *
 * Every model role is independent: a stored `remediation_model_slug` wins, and
 * without one the role keeps `DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL` from
 * `DEFAULT_SECURITY_AGENT_CONFIG`. It never follows the analysis model.
 */
export function parseSecurityAgentConfig(rawConfig: unknown): SecurityAgentConfig {
  const partial = SecurityAgentConfigPartialSchema.parse(rawConfig ?? {});
  return SecurityAgentConfigSchema.parse({
    ...DEFAULT_SECURITY_AGENT_CONFIG,
    ...partial,
  });
}

/**
 * Resilient parse used by workers: accepts JSON-encoded config strings and
 * falls back to the canonical defaults when the payload is invalid.
 */
export function safeParseSecurityAgentConfig(rawConfig: unknown): SecurityAgentConfig {
  let configValue: unknown = rawConfig;

  if (typeof configValue === 'string') {
    try {
      configValue = JSON.parse(configValue);
    } catch {
      configValue = {};
    }
  }

  const parsed = SecurityAgentConfigPartialSchema.safeParse(configValue ?? {});
  if (!parsed.success) {
    return DEFAULT_SECURITY_AGENT_CONFIG;
  }

  const resolvedConfig: SecurityAgentConfig = {
    ...DEFAULT_SECURITY_AGENT_CONFIG,
    ...parsed.data,
  };

  // Preserve legacy unified model fallback instead of masking it with split model defaults.
  if (parsed.data.model_slug !== undefined) {
    if (parsed.data.triage_model_slug === undefined) {
      resolvedConfig.triage_model_slug = undefined;
    }
    if (parsed.data.analysis_model_slug === undefined) {
      resolvedConfig.analysis_model_slug = undefined;
    }
  }

  // Remediation is independent: never inherit analysis_model_slug or model_slug.
  resolvedConfig.remediation_model_slug =
    parsed.data.remediation_model_slug ?? DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL;

  return resolvedConfig;
}

export function mergeSecurityAgentConfigPatch(
  storedConfig: Partial<SecurityAgentConfig> | undefined,
  patch: Partial<SecurityAgentConfig>
): SecurityAgentConfig {
  const definedPatch = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined)
  ) as Partial<SecurityAgentConfig>;
  return parseSecurityAgentConfig({ ...storedConfig, ...definedPatch });
}

export function resolveSecurityAgentModels(
  config: Pick<
    SecurityAgentConfig,
    'model_slug' | 'triage_model_slug' | 'analysis_model_slug' | 'remediation_model_slug'
  >
): { triageModel: string; analysisModel: string; remediationModel: string } {
  return {
    triageModel:
      config.triage_model_slug ?? config.model_slug ?? DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
    analysisModel:
      config.analysis_model_slug ?? config.model_slug ?? DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
    remediationModel: config.remediation_model_slug ?? DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  };
}

export function getSlaForSeverity(
  config: SecurityAgentConfig,
  severity: (typeof SecuritySeverity)[keyof typeof SecuritySeverity]
): number {
  switch (severity) {
    case SecuritySeverity.CRITICAL:
      return config.sla_critical_days;
    case SecuritySeverity.HIGH:
      return config.sla_high_days;
    case SecuritySeverity.MEDIUM:
      return config.sla_medium_days;
    case SecuritySeverity.LOW:
      return config.sla_low_days;
    default:
      return config.sla_low_days;
  }
}
