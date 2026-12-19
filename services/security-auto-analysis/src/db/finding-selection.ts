import { security_findings } from '@kilocode/db/schema';

/**
 * Narrow projection for lifecycle, ownership, and queue consumers that never read the wide
 * TOASTable JSONB payloads (`raw_data`, `analysis`) or the long `description` text.
 */
export const securityFindingScalarSelection = {
  id: security_findings.id,
  platform_integration_id: security_findings.platform_integration_id,
  repo_full_name: security_findings.repo_full_name,
  provider_repository_id: security_findings.provider_repository_id,
  source: security_findings.source,
  source_id: security_findings.source_id,
  created_at: security_findings.created_at,
  status: security_findings.status,
  severity: security_findings.severity,
  package_name: security_findings.package_name,
  package_ecosystem: security_findings.package_ecosystem,
  dependency_scope: security_findings.dependency_scope,
  cve_id: security_findings.cve_id,
  ghsa_id: security_findings.ghsa_id,
  cwe_ids: security_findings.cwe_ids,
  cvss_score: security_findings.cvss_score,
  dependabot_html_url: security_findings.dependabot_html_url,
  title: security_findings.title,
  vulnerable_version_range: security_findings.vulnerable_version_range,
  patched_version: security_findings.patched_version,
  manifest_path: security_findings.manifest_path,
  first_detected_at: security_findings.first_detected_at,
  fixed_at: security_findings.fixed_at,
  sla_due_at: security_findings.sla_due_at,
  last_synced_at: security_findings.last_synced_at,
  analysis_status: security_findings.analysis_status,
  analysis_started_at: security_findings.analysis_started_at,
  analysis_completed_at: security_findings.analysis_completed_at,
  session_id: security_findings.session_id,
  cli_session_id: security_findings.cli_session_id,
  ignored_reason: security_findings.ignored_reason,
  owned_by_organization_id: security_findings.owned_by_organization_id,
  owned_by_user_id: security_findings.owned_by_user_id,
};

/** Adds only the parsed analysis JSONB column, still omitting `raw_data` and `description`. */
export const securityFindingAnalysisSelection = {
  ...securityFindingScalarSelection,
  analysis: security_findings.analysis,
};

/** Full projection for the callers that genuinely read `raw_data`, `description`, or both. */
export const securityFindingSelection = {
  ...securityFindingAnalysisSelection,
  description: security_findings.description,
  raw_data: security_findings.raw_data,
};
