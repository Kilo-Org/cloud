/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { FindingRow } from '@/components/security-agent/finding-row';
import { type SecurityFinding } from '@/lib/security-agent';

export type FindingRowFixtureState = 'happy' | 'busy';

const FIXTURE_STATES = ['happy', 'busy'] as const;

export function isFindingRowFixtureState(
  value: string | undefined
): value is FindingRowFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function remediationCapability(
  overrides: Partial<SecurityFinding['remediationCapability']> = {}
): SecurityFinding['remediationCapability'] {
  const capabilities = {
    canStart: false,
    startReason: 'finding_not_open' as const,
    canRetry: false,
    retryReason: 'finding_not_open' as const,
    canCancel: false,
    cancelAttemptId: null,
    ...overrides,
  };
  return {
    ...capabilities,
    startReason: capabilities.canStart ? 'eligible' : capabilities.startReason,
    retryReason: capabilities.canRetry ? 'eligible' : capabilities.retryReason,
  };
}

function remediationSummary(
  overrides: Partial<NonNullable<SecurityFinding['remediationSummary']>> = {}
): NonNullable<SecurityFinding['remediationSummary']> {
  return {
    id: 'remediation-fixture',
    status: 'pr_opened',
    latestAttemptId: 'attempt-fixture',
    prUrl: null,
    prNumber: null,
    prDraft: null,
    prHeadBranch: null,
    prBaseBranch: null,
    failureCode: null,
    blockedReason: null,
    outcomeSummary: null,
    completedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    latestAttempt: null,
    ...overrides,
  };
}

const BASE_FINDING = {
  id: 'finding-fixture',
  owned_by_organization_id: null,
  owned_by_user_id: 'user-fixture',
  platform_integration_id: null,
  repo_full_name: 'kilo/demo',
  provider_repository_id: null,
  source: 'dependabot',
  source_id: 'source-fixture',
  severity: 'high',
  ghsa_id: null,
  cve_id: null,
  package_name: 'demo-package',
  package_ecosystem: 'npm',
  vulnerable_version_range: null,
  patched_version: null,
  manifest_path: null,
  title: 'Fixture finding',
  description: null,
  status: 'open',
  ignored_reason: null,
  ignored_by: null,
  fixed_at: null,
  sla_due_at: null,
  dependabot_html_url: null,
  cwe_ids: null,
  cvss_score: null,
  dependency_scope: null,
  session_id: null,
  cli_session_id: null,
  analysis_status: 'completed',
  analysis_started_at: null,
  analysis_completed_at: null,
  analysis_error: null,
  analysis: null,
  raw_data: null,
  first_detected_at: '2026-01-01T00:00:00.000Z',
  last_synced_at: '2026-01-01T00:00:00.000Z',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  remediationSummary: null,
  remediationCapability: remediationCapability(),
} satisfies SecurityFinding;

type FixtureFindingOverrides = Partial<
  Pick<SecurityFinding, 'analysis_status' | 'remediationSummary' | 'remediationCapability'>
>;

function fixtureFinding(
  id: string,
  title: string,
  overrides: FixtureFindingOverrides = {}
): SecurityFinding {
  return {
    ...BASE_FINDING,
    id,
    title,
    ...overrides,
  };
}

const FIXTURE_FINDINGS: readonly SecurityFinding[] = [
  fixtureFinding('finding-fix', 'Unsanitized input in webhook handler', {
    remediationCapability: remediationCapability({ canStart: true }),
  }),
  fixtureFinding('finding-retry', 'Outdated dependency with known advisory', {
    remediationCapability: remediationCapability({ canRetry: true }),
  }),
  fixtureFinding('finding-cancel', 'Missing authorization check in export route', {
    remediationCapability: remediationCapability({
      canCancel: true,
      cancelAttemptId: 'attempt-fixture',
    }),
  }),
  fixtureFinding('finding-pr', 'Secret committed in deployment config', {
    remediationSummary: remediationSummary({
      prUrl: 'https://github.com/kilo/demo/pull/1',
    }),
  }),
  fixtureFinding('finding-analyze', 'Unvalidated redirect in login callback', {
    analysis_status: null,
  }),
];

const noop = () => undefined;

/**
 * Development-only renderer for the finding row's inline quick actions. Each
 * design-gate link selects one still state: idle (`happy`) shows Fix, Retry
 * fix, Cancel, View PR, and Analyze; `busy` shows their in-flight controls.
 */
export function FindingRowFixture({ state }: Readonly<{ state: FindingRowFixtureState }>) {
  const { t } = useTranslation();
  const busy = state === 'busy';
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.findings')} />
      <DetailScreenScrollView className="flex-1" showsVerticalScrollIndicator={false}>
        {FIXTURE_FINDINGS.map((finding, index) => (
          <FindingRow
            key={finding.id}
            finding={finding}
            scope="personal"
            slaEnabled={false}
            capacityState="available"
            isStartingAnalysis={busy && finding.id === 'finding-analyze'}
            onStartAnalysis={noop}
            isStartingRemediation={
              busy && (finding.id === 'finding-fix' || finding.id === 'finding-retry')
            }
            isCancellingRemediation={busy && finding.id === 'finding-cancel'}
            onStartRemediation={noop}
            onRetryRemediation={noop}
            onCancelRemediation={noop}
            last={index === FIXTURE_FINDINGS.length - 1}
          />
        ))}
      </DetailScreenScrollView>
    </View>
  );
}
