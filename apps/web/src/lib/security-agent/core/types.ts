export {
  SecurityAgentConfigSchema,
  getSlaForSeverity,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
export type {
  AnalysisMode,
  AutoAnalysisMinSeverity,
  AutoRemediationMinSeverity,
  SecurityAgentConfig,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
export {
  DependabotAlertState,
  SANDBOX_SUGGESTED_ACTIONS,
  SandboxSuggestedAction,
  SandboxSuggestedActionSchema,
  SecuritySeverity,
} from '@kilocode/db/schema-types';
export type {
  DependabotAlertRaw,
  SecurityFindingTriage,
  SecurityFindingSandboxAnalysis,
  SecurityFindingAnalysis,
} from '@kilocode/db/schema-types';
import type { DependabotAlertRaw, SecuritySeverity } from '@kilocode/db/schema-types';
import { SecurityFindingStatus } from '@kilocode/app-shared/security-agent';
export { SecurityFindingStatus };

export const SecurityFindingSource = {
  DEPENDABOT: 'dependabot',
  PNPM_AUDIT: 'pnpm_audit',
  GITHUB_ISSUE: 'github_issue',
} as const;

export type SecurityFindingSource =
  (typeof SecurityFindingSource)[keyof typeof SecurityFindingSource];

export const SecurityFindingAnalysisStatus = {
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
} as const;

export type SecurityFindingAnalysisStatus =
  (typeof SecurityFindingAnalysisStatus)[keyof typeof SecurityFindingAnalysisStatus];

export const SECURITY_FINDING_ANALYSIS_STATUSES = [
  SecurityFindingAnalysisStatus.PENDING,
  SecurityFindingAnalysisStatus.RUNNING,
  SecurityFindingAnalysisStatus.COMPLETED,
  SecurityFindingAnalysisStatus.FAILED,
] as const;

export type DependabotAlertsAvailability = 'enabled' | 'disabled' | 'unknown';

export function calculateSlaDueAt(firstDetectedAt: Date | string, slaDays: number): Date {
  const date = typeof firstDetectedAt === 'string' ? new Date(firstDetectedAt) : firstDetectedAt;
  const dueAt = new Date(date);
  dueAt.setDate(dueAt.getDate() + slaDays);
  return dueAt;
}

export type ParsedSecurityFinding = {
  source: SecurityFindingSource;
  source_id: string;
  severity: (typeof SecuritySeverity)[keyof typeof SecuritySeverity];
  ghsa_id: string | null;
  cve_id: string | null;
  package_name: string;
  package_ecosystem: string;
  vulnerable_version_range: string | null;
  patched_version: string | null;
  manifest_path: string | null;
  title: string;
  description: string | null;
  status: SecurityFindingStatus;
  ignored_reason: string | null;
  ignored_by: string | null;
  fixed_at: string | null;
  dependabot_html_url: string | null;
  first_detected_at: string;
  raw_data: DependabotAlertRaw;
  cwe_ids: string[] | null;
  cvss_score: number | null;
  dependency_scope: 'development' | 'runtime' | null;
};

export type SecurityReviewOwner =
  | { organizationId: string; userId?: never }
  | { userId: string; organizationId?: never };

export type SyncResult = {
  synced: number;
  created: number;
  updated: number;
  errors: number;
  /** Repos where Dependabot alerts are permanently disabled (safe to skip) */
  skipped: number;
  /** Repos where the GitHub App installation auth is invalid and needs reauthorization */
  authInvalid: number;
  /** Names of repos skipped because the installation needs reauthorization */
  authInvalidRepos: string[];
  /** True when the GitHub App installation needs user reauthorization */
  reauthRequired: boolean;
  /** Repos that returned 404 or are access-blocked (deleted/transferred/inaccessible) */
  staleRepos: string[];
};

export type SecurityFindingsSummary = {
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  open: number;
  fixed: number;
  ignored: number;
};

export const EMPTY_SECURITY_FINDINGS_SUMMARY: SecurityFindingsSummary = {
  total: 0,
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  open: 0,
  fixed: 0,
  ignored: 0,
};

/**
 * Legacy analysis format (for backwards compatibility with existing data)
 * @deprecated Use SecurityFindingAnalysis with triage field instead
 */
export type SecurityFindingAnalysisLegacy = {
  rawMarkdown: string;
  analyzedAt: string;
  modelUsed?: string;
};
