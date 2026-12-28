import type { Repository } from '@/components/code-reviews/RepositoryMultiSelect';
import {
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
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

/** Single source of truth for defaulted Security Agent config fields in the web UI. */
export const SECURITY_CONFIG_DEFAULTS = {
  slaCriticalDays: 15,
  slaHighDays: 30,
  slaMediumDays: 45,
  slaLowDays: 90,
  slaEnabled: true,
  repositorySelectionMode: 'selected' as RepositorySelectionMode,
  selectedRepositoryIds: [] as number[],
  analysisMode: 'auto' as AnalysisMode,
  autoDismissEnabled: false,
  autoDismissConfidenceThreshold: 'high' as AutoDismissConfidenceThreshold,
  autoAnalysisEnabled: false,
  autoAnalysisMinSeverity: 'high' as AutoAnalysisMinSeverity,
  autoAnalysisIncludeExisting: false,
  autoRemediationEnabled: false,
  autoRemediationMinSeverity: 'high' as AutoRemediationMinSeverity,
  autoRemediationIncludeExisting: false,
  autoRemediationRequireApproval: true,
  slaNotificationsEnabled: false,
  slaNotificationMinSeverity: 'high' as NotificationMinSeverity,
  slaNotificationWarningDays: 3,
  newFindingNotificationsEnabled: false,
  newFindingNotificationMinSeverity: 'high' as NotificationMinSeverity,
};

export type NormalizedSecurityConfigFields = {
  slaCriticalDays: number;
  slaHighDays: number;
  slaMediumDays: number;
  slaLowDays: number;
  slaEnabled: boolean;
  repositorySelectionMode: RepositorySelectionMode;
  selectedRepositoryIds: number[];
  triageModelSlug: string | undefined;
  analysisModelSlug: string | undefined;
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
  remediationModelSlug: string | undefined;
  slaNotificationsEnabled: boolean;
  slaNotificationMinSeverity: NotificationMinSeverity;
  slaNotificationWarningDays: number;
  newFindingNotificationsEnabled: boolean;
  newFindingNotificationMinSeverity: NotificationMinSeverity;
};

export type NormalizedSecurityConfigData<T extends SecurityConfigFormSource> = Omit<
  T,
  keyof NormalizedSecurityConfigFields
> &
  NormalizedSecurityConfigFields;

function getOptionalStringField(source: unknown, key: string): string | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  const value = Reflect.get(source, key);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Fills in defaulted config fields while preserving extra server fields.
 * Model slugs stay optional strings so raw context config data does not get
 * fallback model values baked in.
 */
export function normalizeSecurityConfigData<T extends SecurityConfigFormSource>(
  configData: T
): NormalizedSecurityConfigData<T>;
export function normalizeSecurityConfigData<T extends SecurityConfigFormSource>(
  configData: T | undefined
): NormalizedSecurityConfigData<T> | undefined;
export function normalizeSecurityConfigData<T extends SecurityConfigFormSource>(
  configData: T | undefined
): NormalizedSecurityConfigData<T> | undefined {
  if (!configData) return undefined;

  const normalized = {
    ...configData,
    slaCriticalDays: configData.slaCriticalDays ?? SECURITY_CONFIG_DEFAULTS.slaCriticalDays,
    slaHighDays: configData.slaHighDays ?? SECURITY_CONFIG_DEFAULTS.slaHighDays,
    slaMediumDays: configData.slaMediumDays ?? SECURITY_CONFIG_DEFAULTS.slaMediumDays,
    slaLowDays: configData.slaLowDays ?? SECURITY_CONFIG_DEFAULTS.slaLowDays,
    slaEnabled: configData.slaEnabled ?? SECURITY_CONFIG_DEFAULTS.slaEnabled,
    repositorySelectionMode:
      configData.repositorySelectionMode ?? SECURITY_CONFIG_DEFAULTS.repositorySelectionMode,
    selectedRepositoryIds: configData.selectedRepositoryIds ?? [
      ...SECURITY_CONFIG_DEFAULTS.selectedRepositoryIds,
    ],
    triageModelSlug: getOptionalStringField(configData, 'triageModelSlug'),
    analysisModelSlug: getOptionalStringField(configData, 'analysisModelSlug'),
    analysisMode: configData.analysisMode ?? SECURITY_CONFIG_DEFAULTS.analysisMode,
    autoDismissEnabled:
      configData.autoDismissEnabled ?? SECURITY_CONFIG_DEFAULTS.autoDismissEnabled,
    autoDismissConfidenceThreshold:
      configData.autoDismissConfidenceThreshold ??
      SECURITY_CONFIG_DEFAULTS.autoDismissConfidenceThreshold,
    autoAnalysisEnabled:
      configData.autoAnalysisEnabled ?? SECURITY_CONFIG_DEFAULTS.autoAnalysisEnabled,
    autoAnalysisMinSeverity:
      configData.autoAnalysisMinSeverity ?? SECURITY_CONFIG_DEFAULTS.autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting:
      configData.autoAnalysisIncludeExisting ??
      SECURITY_CONFIG_DEFAULTS.autoAnalysisIncludeExisting,
    autoRemediationEnabled:
      configData.autoRemediationEnabled ?? SECURITY_CONFIG_DEFAULTS.autoRemediationEnabled,
    autoRemediationMinSeverity:
      configData.autoRemediationMinSeverity ?? SECURITY_CONFIG_DEFAULTS.autoRemediationMinSeverity,
    autoRemediationIncludeExisting:
      configData.autoRemediationIncludeExisting ??
      SECURITY_CONFIG_DEFAULTS.autoRemediationIncludeExisting,
    autoRemediationRequireApproval:
      configData.autoRemediationRequireApproval ??
      SECURITY_CONFIG_DEFAULTS.autoRemediationRequireApproval,
    remediationModelSlug: getOptionalStringField(configData, 'remediationModelSlug'),
    slaNotificationsEnabled:
      configData.slaNotificationsEnabled ?? SECURITY_CONFIG_DEFAULTS.slaNotificationsEnabled,
    slaNotificationMinSeverity:
      configData.slaNotificationMinSeverity ?? SECURITY_CONFIG_DEFAULTS.slaNotificationMinSeverity,
    slaNotificationWarningDays:
      configData.slaNotificationWarningDays ?? SECURITY_CONFIG_DEFAULTS.slaNotificationWarningDays,
    newFindingNotificationsEnabled:
      configData.newFindingNotificationsEnabled ??
      SECURITY_CONFIG_DEFAULTS.newFindingNotificationsEnabled,
    newFindingNotificationMinSeverity:
      configData.newFindingNotificationMinSeverity ??
      SECURITY_CONFIG_DEFAULTS.newFindingNotificationMinSeverity,
  };

  return normalized as NormalizedSecurityConfigData<T>;
}

export function buildSecurityConfigFormState(
  configData: SecurityConfigFormSource | undefined
): SecurityConfigFormState {
  const normalized = normalizeSecurityConfigData(configData ?? {});

  return {
    slaConfig: {
      critical: normalized.slaCriticalDays,
      high: normalized.slaHighDays,
      medium: normalized.slaMediumDays,
      low: normalized.slaLowDays,
    },
    slaEnabled: normalized.slaEnabled,
    repositorySelectionMode: normalized.repositorySelectionMode,
    selectedRepositoryIds: normalized.selectedRepositoryIds,
    triageModelSlug:
      normalized.triageModelSlug ?? configData?.modelSlug ?? DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
    analysisModelSlug:
      normalized.analysisModelSlug ??
      configData?.modelSlug ??
      DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
    analysisMode: normalized.analysisMode,
    autoDismissEnabled: normalized.autoDismissEnabled,
    autoDismissConfidenceThreshold: normalized.autoDismissConfidenceThreshold,
    autoAnalysisEnabled: normalized.autoAnalysisEnabled,
    autoAnalysisMinSeverity: normalized.autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting: normalized.autoAnalysisIncludeExisting,
    autoRemediationEnabled: normalized.autoRemediationEnabled,
    autoRemediationMinSeverity: normalized.autoRemediationMinSeverity,
    autoRemediationIncludeExisting: normalized.autoRemediationIncludeExisting,
    autoRemediationRequireApproval: normalized.autoRemediationRequireApproval,
    remediationModelSlug:
      normalized.remediationModelSlug ??
      normalized.analysisModelSlug ??
      configData?.modelSlug ??
      DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
    slaNotificationsEnabled: normalized.slaNotificationsEnabled,
    slaNotificationMinSeverity: normalized.slaNotificationMinSeverity,
    slaNotificationWarningDays: normalized.slaNotificationWarningDays,
    newFindingNotificationsEnabled: normalized.newFindingNotificationsEnabled,
    newFindingNotificationMinSeverity: normalized.newFindingNotificationMinSeverity,
  };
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
