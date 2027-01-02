export function createEligibleSecurityFinding(opts: {
  id: string;
  title?: string;
  platformIntegrationId?: string;
  ownedByUserId?: string;
  ownedByOrganizationId?: string | null;
  suggestedAction?: string;
}) {
  return {
    id: opts.id,
    ...(opts.platformIntegrationId === undefined
      ? {}
      : { platform_integration_id: opts.platformIntegrationId }),
    owned_by_user_id: opts.ownedByUserId ?? 'user-1',
    owned_by_organization_id: opts.ownedByOrganizationId ?? null,
    repo_full_name: 'kilo/repo',
    source: 'dependabot',
    source_id: '42',
    status: 'open',
    severity: 'high',
    package_name: 'lodash',
    package_ecosystem: 'npm',
    dependency_scope: 'runtime',
    cve_id: null,
    ghsa_id: null,
    cwe_ids: null,
    cvss_score: null,
    title: opts.title ?? 'Command Injection in lodash',
    description: null,
    vulnerable_version_range: '< 4.17.21',
    patched_version: '4.17.21',
    manifest_path: 'package.json',
    raw_data: { updated_at: '2026-01-01T00:00:00.000Z' },
    last_synced_at: '2026-01-02T00:00:00.000Z',
    analysis_status: 'completed',
    analysis_completed_at: '2026-01-02T00:05:00.000Z',
    analysis: {
      analyzedAt: '2026-01-02T00:05:00.000Z',
      sandboxAnalysis: {
        isExploitable: true,
        suggestedAction: opts.suggestedAction ?? 'open_pr',
        suggestedFix: 'Upgrade lodash to 4.17.21',
        usageLocations: [],
        summary: 'Reachable vulnerable lodash usage',
        rawMarkdown: '',
        analysisAt: '2026-01-02T00:05:00.000Z',
      },
    },
  };
}
