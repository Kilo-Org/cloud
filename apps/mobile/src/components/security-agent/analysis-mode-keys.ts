import { type SecurityAgentConfig } from '@/lib/security-agent';
export type AnalysisMode = SecurityAgentConfig['analysisMode'];
export const ANALYSIS_MODE_LABEL_KEYS = {
  auto: 'securityAgent.analysisMode.auto',
  shallow: 'securityAgent.analysisMode.shallow',
  deep: 'securityAgent.analysisMode.deep',
} as const satisfies Record<AnalysisMode, string>;
export const ANALYSIS_MODE_OPTIONS = (Object.keys(ANALYSIS_MODE_LABEL_KEYS) as AnalysisMode[]).map(
  value => ({
    value,
    labelKey: ANALYSIS_MODE_LABEL_KEYS[value],
  })
);
