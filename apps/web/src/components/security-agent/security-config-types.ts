import type { Repository } from '@/components/code-reviews/RepositoryMultiSelect';
import {
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  DEFAULT_SECURITY_AGENT_CONFIG,
  DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
} from '@/lib/security-agent/core/constants';
import type {
  AutoAnalysisMinSeverity,
  AutoRemediationMinSeverity,
  DependabotAlertsAvailability,
} from '@/lib/security-agent/core/types';
import type { SecuritySeverity } from '@kilocode/app-shared/security-agent';
import type {
  AnalysisMode,
  AutoDismissConfidenceThreshold,
  RepositorySelectionMode,
} from '@kilocode/worker-utils/security-auto-analysis-policy';

export type {
  AnalysisMode,
  AutoDismissConfidenceThreshold,
  AutoAnalysisMinSeverity,
  AutoRemediationMinSeverity,
  RepositorySelectionMode,
};

export type SlaConfig = Record<SecuritySeverity, number>;

export type NotificationMinSeverity = SecuritySeverity;

export type SecurityRepository = {
  id: number;
  fullName: string;
  name: string;
  private: boolean;
  dependabotAlerts: DependabotAlertsAvailability;
};

export type SecurityConfigFormState = {
  slaConfig: SlaConfig;
  slaEnabled: boolean;
  repositorySelectionMode: RepositorySelectionMode;
  selectedRepositoryIds: number[];
  triageModelSlug: string;
  analysisModelSlug: string;
  analysisMode: AnalysisMode;
  autoDismissEnabled: boolean;
  autoDismissConfidenceThreshold: AutoDismissConfidenceThreshold;
  autoAnalysisEnabled: boolean;
  autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
  autoAnalysisIncludeExisting: boolean;
  autoRemediationEnabled: boolean;
  autoRemediationMinSeverity: AutoRemediationMinSeverity;
  autoRemediationIncludeExisting: boolean;
  autoRemediationRequireApproval: boolean;
  remediationModelSlug: string;
  slaNotificationsEnabled: boolean;
  slaNotificationMinSeverity: NotificationMinSeverity;
  slaNotificationWarningDays: number;
  newFindingNotificationsEnabled: boolean;
  newFindingNotificationMinSeverity: NotificationMinSeverity;
};

export type SecurityConfigSavePayload = SlaConfig &
  Omit<SecurityConfigFormState, 'slaConfig'> & {
    modelSlug?: string;
  };

export type SecurityConfigSaveMutationInput = Omit<SecurityConfigSavePayload, keyof SlaConfig> & {
  expectedRevision: number | null;
  slaCriticalDays: number;
  slaHighDays: number;
  slaMediumDays: number;
  slaLowDays: number;
};

/** The server-side config shape consumed when hydrating the settings form. */
export type SecurityConfigFormSource = {
  slaCriticalDays?: number;
  slaHighDays?: number;
  slaMediumDays?: number;
  slaLowDays?: number;
  slaEnabled?: boolean;
  repositorySelectionMode?: RepositorySelectionMode;
  selectedRepositoryIds?: number[];
  triageModelSlug?: string;
  analysisModelSlug?: string;
  modelSlug?: string;
  analysisMode?: AnalysisMode;
  autoDismissEnabled?: boolean;
  autoDismissConfidenceThreshold?: AutoDismissConfidenceThreshold;
  autoAnalysisEnabled?: boolean;
  autoAnalysisMinSeverity?: AutoAnalysisMinSeverity;
  autoAnalysisIncludeExisting?: boolean;
  autoRemediationEnabled?: boolean;
  autoRemediationMinSeverity?: AutoRemediationMinSeverity;
  autoRemediationIncludeExisting?: boolean;
  autoRemediationRequireApproval?: boolean;
  remediationModelSlug?: string;
  slaNotificationsEnabled?: boolean;
  slaNotificationMinSeverity?: NotificationMinSeverity;
  slaNotificationWarningDays?: number;
  newFindingNotificationsEnabled?: boolean;
  newFindingNotificationMinSeverity?: NotificationMinSeverity;
};

/**
 * Canonical default values for Security Agent UI config fields.
 *
 * Shared defaults come from DEFAULT_SECURITY_AGENT_CONFIG. The two UI-specific
 * overrides preserve historical defaults: repository selection starts on
 * 'selected' and auto-remediation requires approval by default.
 */
export const DEFAULT_SECURITY_CONFIG_VALUES = {
  slaCriticalDays: DEFAULT_SECURITY_AGENT_CONFIG.sla_critical_days,
  slaHighDays: DEFAULT_SECURITY_AGENT_CONFIG.sla_high_days,
  slaMediumDays: DEFAULT_SECURITY_AGENT_CONFIG.sla_medium_days,
  slaLowDays: DEFAULT_SECURITY_AGENT_CONFIG.sla_low_days,
  slaEnabled: DEFAULT_SECURITY_AGENT_CONFIG.sla_enabled,
  repositorySelectionMode: 'selected',
  triageModelSlug:
    DEFAULT_SECURITY_AGENT_CONFIG.triage_model_slug ?? DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
  analysisModelSlug:
    DEFAULT_SECURITY_AGENT_CONFIG.analysis_model_slug ?? DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  analysisMode: DEFAULT_SECURITY_AGENT_CONFIG.analysis_mode,
  autoDismissEnabled: DEFAULT_SECURITY_AGENT_CONFIG.auto_dismiss_enabled,
  autoDismissConfidenceThreshold: DEFAULT_SECURITY_AGENT_CONFIG.auto_dismiss_confidence_threshold,
  autoAnalysisEnabled: DEFAULT_SECURITY_AGENT_CONFIG.auto_analysis_enabled,
  autoAnalysisMinSeverity: DEFAULT_SECURITY_AGENT_CONFIG.auto_analysis_min_severity,
  autoAnalysisIncludeExisting: DEFAULT_SECURITY_AGENT_CONFIG.auto_analysis_include_existing,
  autoRemediationEnabled: DEFAULT_SECURITY_AGENT_CONFIG.auto_remediation_enabled,
  autoRemediationMinSeverity: DEFAULT_SECURITY_AGENT_CONFIG.auto_remediation_min_severity,
  autoRemediationIncludeExisting: DEFAULT_SECURITY_AGENT_CONFIG.auto_remediation_include_existing,
  autoRemediationRequireApproval: true,
  remediationModelSlug:
    DEFAULT_SECURITY_AGENT_CONFIG.remediation_model_slug ??
    DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  slaNotificationsEnabled: DEFAULT_SECURITY_AGENT_CONFIG.sla_notifications_enabled,
  slaNotificationMinSeverity: DEFAULT_SECURITY_AGENT_CONFIG.sla_notification_min_severity,
  slaNotificationWarningDays: DEFAULT_SECURITY_AGENT_CONFIG.sla_notification_warning_days,
  newFindingNotificationsEnabled: DEFAULT_SECURITY_AGENT_CONFIG.new_finding_notifications_enabled,
  newFindingNotificationMinSeverity:
    DEFAULT_SECURITY_AGENT_CONFIG.new_finding_notification_min_severity,
} as const;

function getOptionalStringField(source: unknown, key: string): string | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  const value = Reflect.get(source, key);
  return typeof value === 'string' ? value : undefined;
}

export function normalizeSecurityConfigFields(
  configData: SecurityConfigFormSource | undefined
): SecurityConfigFormState {
  const defaults = DEFAULT_SECURITY_CONFIG_VALUES;
  const modelSlug = getOptionalStringField(configData, 'modelSlug');
  return {
    slaConfig: {
      critical: configData?.slaCriticalDays ?? defaults.slaCriticalDays,
      high: configData?.slaHighDays ?? defaults.slaHighDays,
      medium: configData?.slaMediumDays ?? defaults.slaMediumDays,
      low: configData?.slaLowDays ?? defaults.slaLowDays,
    },
    slaEnabled: configData?.slaEnabled ?? defaults.slaEnabled,
    repositorySelectionMode:
      configData?.repositorySelectionMode ?? defaults.repositorySelectionMode,
    selectedRepositoryIds: configData?.selectedRepositoryIds ?? [],
    triageModelSlug:
      getOptionalStringField(configData, 'triageModelSlug') ??
      modelSlug ??
      defaults.triageModelSlug,
    analysisModelSlug:
      getOptionalStringField(configData, 'analysisModelSlug') ??
      modelSlug ??
      defaults.analysisModelSlug,
    analysisMode: configData?.analysisMode ?? defaults.analysisMode,
    autoDismissEnabled: configData?.autoDismissEnabled ?? defaults.autoDismissEnabled,
    autoDismissConfidenceThreshold:
      configData?.autoDismissConfidenceThreshold ?? defaults.autoDismissConfidenceThreshold,
    autoAnalysisEnabled: configData?.autoAnalysisEnabled ?? defaults.autoAnalysisEnabled,
    autoAnalysisMinSeverity:
      configData?.autoAnalysisMinSeverity ?? defaults.autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting:
      configData?.autoAnalysisIncludeExisting ?? defaults.autoAnalysisIncludeExisting,
    autoRemediationEnabled: configData?.autoRemediationEnabled ?? defaults.autoRemediationEnabled,
    autoRemediationMinSeverity:
      configData?.autoRemediationMinSeverity ?? defaults.autoRemediationMinSeverity,
    autoRemediationIncludeExisting:
      configData?.autoRemediationIncludeExisting ?? defaults.autoRemediationIncludeExisting,
    autoRemediationRequireApproval:
      configData?.autoRemediationRequireApproval ?? defaults.autoRemediationRequireApproval,
    remediationModelSlug:
      getOptionalStringField(configData, 'remediationModelSlug') ??
      getOptionalStringField(configData, 'analysisModelSlug') ??
      modelSlug ??
      defaults.remediationModelSlug,
    slaNotificationsEnabled:
      configData?.slaNotificationsEnabled ?? defaults.slaNotificationsEnabled,
    slaNotificationMinSeverity:
      configData?.slaNotificationMinSeverity ?? defaults.slaNotificationMinSeverity,
    slaNotificationWarningDays:
      configData?.slaNotificationWarningDays ?? defaults.slaNotificationWarningDays,
    newFindingNotificationsEnabled:
      configData?.newFindingNotificationsEnabled ?? defaults.newFindingNotificationsEnabled,
    newFindingNotificationMinSeverity:
      configData?.newFindingNotificationMinSeverity ?? defaults.newFindingNotificationMinSeverity,
  };
}

type NormalizedSecurityAgentConfigData = Omit<SecurityConfigFormState, 'slaConfig'> & {
  slaCriticalDays: number;
  slaHighDays: number;
  slaMediumDays: number;
  slaLowDays: number;
  autoRemediationEnabledAt: string | null;
};

export function normalizeSecurityAgentConfigData<
  T extends SecurityConfigFormSource & { autoRemediationEnabledAt?: string | null },
>(configData: T): T & NormalizedSecurityAgentConfigData {
  const { slaConfig, ...fields } = normalizeSecurityConfigFields(configData);
  return {
    ...configData,
    ...fields,
    slaCriticalDays: slaConfig.critical,
    slaHighDays: slaConfig.high,
    slaMediumDays: slaConfig.medium,
    slaLowDays: slaConfig.low,
    autoRemediationEnabledAt: configData.autoRemediationEnabledAt ?? null,
  };
}

export function buildSecurityConfigFormState(
  configData: SecurityConfigFormSource | undefined
): SecurityConfigFormState {
  return normalizeSecurityConfigFields(configData);
}

export function getSecurityConfigFingerprint(config: SecurityConfigFormState): string {
  return JSON.stringify(
    Object.keys(config)
      .sort()
      .map(key => {
        if (key === 'selectedRepositoryIds') {
          return [key, config.selectedRepositoryIds.toSorted((left, right) => left - right)];
        }
        return [key, config[key as keyof SecurityConfigFormState]];
      })
  );
}

export function buildSecurityConfigSavePayload(
  state: SecurityConfigFormState
): SecurityConfigSavePayload {
  return {
    ...state.slaConfig,
    slaEnabled: state.slaEnabled,
    repositorySelectionMode: state.repositorySelectionMode,
    selectedRepositoryIds: state.selectedRepositoryIds,
    triageModelSlug: state.triageModelSlug,
    analysisModelSlug: state.analysisModelSlug,
    modelSlug: state.analysisModelSlug,
    analysisMode: state.analysisMode,
    autoDismissEnabled: state.autoDismissEnabled,
    autoDismissConfidenceThreshold: state.autoDismissConfidenceThreshold,
    autoAnalysisEnabled: state.autoAnalysisEnabled,
    autoAnalysisMinSeverity: state.autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting: state.autoAnalysisIncludeExisting,
    autoRemediationEnabled: state.autoRemediationEnabled,
    autoRemediationMinSeverity: state.autoRemediationMinSeverity,
    autoRemediationIncludeExisting: state.autoRemediationIncludeExisting,
    autoRemediationRequireApproval: state.autoRemediationRequireApproval,
    remediationModelSlug: state.remediationModelSlug,
    slaNotificationsEnabled: state.slaNotificationsEnabled,
    slaNotificationMinSeverity: state.slaNotificationMinSeverity,
    slaNotificationWarningDays: state.slaNotificationWarningDays,
    newFindingNotificationsEnabled: state.newFindingNotificationsEnabled,
    newFindingNotificationMinSeverity: state.newFindingNotificationMinSeverity,
  };
}

export function buildSecurityConfigSaveMutationInput(
  config: SecurityConfigSavePayload,
  expectedRevision: number | null
): SecurityConfigSaveMutationInput {
  const { critical, high, medium, low, ...rest } = config;
  return {
    expectedRevision,
    slaCriticalDays: critical,
    slaHighDays: high,
    slaMediumDays: medium,
    slaLowDays: low,
    ...rest,
  };
}

export function toRepositoryOptions(repositories: SecurityRepository[]): Repository[] {
  return repositories.map(repository => ({
    id: repository.id,
    name: repository.name,
    full_name: repository.fullName,
    private: repository.private,
  }));
}
