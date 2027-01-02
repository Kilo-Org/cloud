/* eslint-disable max-lines -- the panel composes the status card, remediation controls, summary PR button, timeline, and attempt history; each is a small rendered surface that mirrors the shared remediation pattern. Splitting would re-encode the same hooks. */
import {
  formatRemediationOrigin,
  formatValidationEvidenceEntry,
  getRemediationStatusKind,
  getRemediationStatusPresentation,
  remediationNeedsAnalysisRefresh,
  type RemediationStatusKind,
  SecurityAuditLogAction,
  type SecurityRemediationOrigin,
} from '@kilocode/app-shared/security-agent';
import { Wrench } from '@/components/ui/icons';
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { useTranslation } from 'react-i18next';

import { CenteredState } from '@/components/centered-state';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AnalysisRerunAction } from '@/components/security-agent/analysis-rerun-action';
import { CollapsibleSection } from '@/components/security-agent/collapsible-section';
import { FindingStatusBadge } from '@/components/security-agent/finding-status-badge';
import { storedText } from '@/components/security-agent/stored-text';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_CLASS } from '@/lib/layout';
import {
  useCancelSecurityRemediation,
  useRetrySecurityRemediation,
  useStartSecurityRemediation,
} from '@/lib/hooks/use-security-remediation';
import { useRelativeTimeNow } from '@/lib/hooks/use-now-ticker';
import { useRetrySecurityAnalysis } from '@/lib/hooks/use-security-findings';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { isReadPausedBeforeData } from '@/lib/query/read-failure-variant';
import { type SecurityAnalysis } from '@/lib/security-agent';
import { getRemediationUnavailableKey } from '@/lib/security-agent-copy';
import { openFindingLink } from '@/lib/security-agent-link';
import { firstNonEmpty, lookup, parseTimestamp, timeAgo } from '@/lib/utils';

type FindingRemediationPanelProps = {
  scope: string;
  findingId: string;
  analysis: SecurityAnalysis | undefined;
  isLoading: boolean;
  isError: boolean;
  isPending: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  connectivity: 'online' | 'offline' | 'unknown';
  onRetry: () => void;
};

// Local label map for the remediation timeline events, keyed on the audit
// action values (same labels as the web audit report ACTION_LABELS).
const REMEDIATION_TIMELINE_LABELS = {
  [SecurityAuditLogAction.RemediationQueued]: 'securityAgent.remediation.timeline.queued',
  [SecurityAuditLogAction.RemediationPrOpened]: 'securityAgent.remediationStatus.prOpened',
  [SecurityAuditLogAction.RemediationFailed]: 'securityAgent.remediation.timeline.failed',
  [SecurityAuditLogAction.RemediationBlocked]: 'securityAgent.remediation.timeline.blocked',
  [SecurityAuditLogAction.RemediationNoChangesNeeded]:
    'securityAgent.remediationStatus.noChangesNeeded',
  [SecurityAuditLogAction.RemediationCancelled]: 'common.cancelled',
} as const satisfies Record<string, string>;

// Catalog keys for every remediation status kind, mapped exhaustively from
// getRemediationStatusKind in packages/app-shared. Icon, tone, and spinning
// still come from getRemediationStatusPresentation; unknown statuses fall back
// to its formatted label.
const REMEDIATION_STATUS_KEYS = {
  cancellation_requested: 'securityAgent.remediation.cancellationRequested',
  not_started: 'securityAgent.remediationStatus.notStarted',
  queued: 'common.queued',
  launching: 'securityAgent.remediationStatus.starting',
  running: 'securityAgent.remediationStatus.inProgress',
  draft_pr_opened: 'securityAgent.remediationStatus.draftPrOpened',
  pr_opened: 'securityAgent.remediationStatus.prOpened',
  blocked: 'securityAgent.remediationStatus.blocked',
  failed: 'common.failed',
  no_changes_needed: 'securityAgent.remediationStatus.noChangesNeeded',
  cancelled: 'common.cancelled',
  unknown: null,
} as const satisfies Record<RemediationStatusKind, string | null>;

// Catalog keys for every remediation origin, mapped exhaustively from
// SecurityRemediationOrigin; unknown origins use formatRemediationOrigin.
const REMEDIATION_ORIGIN_KEYS = {
  auto_policy: 'securityAgent.remediationStatus.originAutomaticPolicy',
  bulk_existing: 'securityAgent.remediationStatus.originIncludeExistingPolicy',
  manual: 'securityAgent.remediationStatus.originManual',
} as const satisfies Record<SecurityRemediationOrigin, string>;

// Ported from FindingDetailDialog.tsx:1849 (getRemediationPresentation) and
// remediation-unavailable-copy.ts — capability/blocker, current summary, and
// attempt history (already newest-first from the server) as plain facts.
// Start/retry/cancel buttons are driven entirely by the server-computed
// remediationCapability — no eligibility rules are re-derived here.
export function FindingRemediationPanel({
  scope,
  findingId,
  analysis,
  isLoading,
  isError,
  isPending,
  fetchStatus,
  connectivity,
  onRetry,
}: Readonly<FindingRemediationPanelProps>) {
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const mutedDisabledInk = useMutedDisabledInk();
  const router = useRouter();
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const now = useRelativeTimeNow();
  const startRemediation = useStartSecurityRemediation(scope);
  const retryRemediation = useRetrySecurityRemediation(scope);
  const cancelRemediation = useCancelSecurityRemediation(scope);
  const analysisRetry = useRetrySecurityAnalysis(scope, findingId);

  const openPullRequest = (url: string) => {
    openFindingLink(router, url, t('common.pullRequest'));
  };

  // A paused first read never reaches the loading gate: name the connection and
  // offer the deliberate retry, which retires the paused promise a plain
  // `refetch` would only join.
  if (!analysis && isReadPausedBeforeData({ isPending, fetchStatus, connectivity })) {
    return (
      <>
        <QueryError
          variant="offline"
          message={t('securityAgent.remediation.couldNotLoad')}
          onRetry={() => void analysisRetry.retry()}
          isRetrying={analysisRetry.isRetrying}
        />
        {dialog}
      </>
    );
  }

  if (isLoading && !analysis) {
    return (
      <View style={sideInsetStyle}>
        <View className={SCREEN_BODY_CLASS}>
          <Skeleton className="h-16 w-full rounded-xl" />
          <Skeleton className="h-32 w-full rounded-xl" />
          {dialog}
        </View>
      </View>
    );
  }

  if (isError && !analysis) {
    return (
      <>
        <QueryError message={t('securityAgent.remediation.couldNotLoad')} onRetry={onRetry} />
        {dialog}
      </>
    );
  }

  if (!analysis) {
    return (
      <>
        <EmptyState
          icon={Wrench}
          title={t('securityAgent.analysis.noAnalysisYet')}
          description={t('securityAgent.analysis.noAnalysisYetDescription')}
        />
        {dialog}
      </>
    );
  }

  const { remediationCapability, remediationSummary, remediationAttempts } = analysis;
  // A separately released client can talk to an old backend that omits the new
  // history metadata and timeline fields, so the non-nullable types are not
  // runtime guarantees.
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  const remediationAttemptsHasMore = analysis.remediationAttemptsHasMore ?? false;
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition
  const remediationTimeline = analysis.remediationTimeline ?? [];
  const latestAttempt = remediationAttempts[0] ?? null;
  const summaryPrUrl = remediationSummary?.prUrl;
  const summaryStatusOptions = {
    cancellationRequestedAt: latestAttempt?.cancellationRequestedAt,
    prDraft: remediationSummary?.prDraft,
  };
  const presentation = getRemediationStatusPresentation(
    remediationSummary?.status ?? null,
    summaryStatusOptions
  );
  const statusKey =
    REMEDIATION_STATUS_KEYS[
      getRemediationStatusKind(remediationSummary?.status ?? null, summaryStatusOptions)
    ];
  const statusLabel = statusKey ? t(statusKey) : presentation.label;
  const blockerKey = !remediationCapability.canStart
    ? getRemediationUnavailableKey(remediationCapability.startReason)
    : null;
  const retryBlockerKey =
    !remediationCapability.canRetry &&
    remediationCapability.retryReason !== remediationCapability.startReason
      ? getRemediationUnavailableKey(remediationCapability.retryReason)
      : null;
  // The blocker copy tells the admin to rerun the analysis; the action that
  // does it belongs next to that copy, not on another tab.
  const needsAnalysisRefresh = remediationNeedsAnalysisRefresh(analysis);

  const hasContent =
    Boolean(remediationSummary) || remediationAttempts.length > 0 || remediationTimeline.length > 0;

  // The action column exists only when one of its controls does: an empty
  // wrapper would still claim its place in the stack and leave a gap.
  const hasActions =
    needsAnalysisRefresh ||
    remediationCapability.canStart ||
    remediationCapability.canRetry ||
    (remediationCapability.canCancel && Boolean(remediationCapability.cancelAttemptId)) ||
    Boolean(summaryPrUrl);

  const content = (
    <View className="gap-6">
      <Card>
        <FindingStatusBadge
          icon={presentation.icon}
          label={statusLabel}
          tone={presentation.tone}
          spinning={presentation.spinning}
        />
        {remediationSummary?.outcomeSummary ? (
          <Text variant="muted" className="text-sm" selectable>
            {remediationSummary.outcomeSummary}
          </Text>
        ) : null}
        {blockerKey ? (
          <Text variant="muted" className="text-xs" selectable>
            {t(blockerKey)}
          </Text>
        ) : null}
        {retryBlockerKey ? (
          <Text variant="muted" className="text-xs" selectable>
            {t(retryBlockerKey)}
          </Text>
        ) : null}
      </Card>

      {hasActions ? (
        <View className="gap-3">
          {needsAnalysisRefresh ? (
            <AnalysisRerunAction scope={scope} findingId={findingId} />
          ) : null}

          {remediationCapability.canStart ? (
            <Button
              disabled={startRemediation.isPending}
              onPress={() => {
                startRemediation.mutate({ findingId });
              }}
            >
              {startRemediation.isPending ? (
                <ActivityIndicator size="small" color={mutedDisabledInk} />
              ) : null}
              <Text>{t('securityAgent.remediation.start')}</Text>
            </Button>
          ) : null}

          {remediationCapability.canRetry ? (
            <Button
              variant="outline"
              disabled={retryRemediation.isPending}
              onPress={() => {
                retryRemediation.mutate({ findingId });
              }}
            >
              {retryRemediation.isPending ? (
                <ActivityIndicator size="small" color={colors.foreground} />
              ) : null}
              <Text>{t('securityAgent.remediation.retry')}</Text>
            </Button>
          ) : null}

          {remediationCapability.canCancel && remediationCapability.cancelAttemptId ? (
            <Button
              variant="destructive"
              disabled={cancelRemediation.isPending}
              onPress={() => {
                const attemptId = remediationCapability.cancelAttemptId;
                if (!attemptId) {
                  return;
                }
                confirm({
                  title: t('securityAgent.remediation.cancelTitle'),
                  message: t('securityAgent.remediation.cancelMessage'),
                  confirmLabel: t('securityAgent.remediation.cancelRemediation'),
                  cancelLabel: t('common.keepRunning'),
                  onConfirm: () => {
                    cancelRemediation.mutate({ attemptId, findingId });
                  },
                });
              }}
            >
              {cancelRemediation.isPending ? (
                <ActivityIndicator size="small" color={colors.primaryForeground} />
              ) : null}
              <Text>{t('securityAgent.remediation.cancelRemediation')}</Text>
            </Button>
          ) : null}

          {summaryPrUrl ? (
            <Button
              variant="outline"
              onPress={() => {
                openPullRequest(summaryPrUrl);
              }}
            >
              <Text>
                {t(
                  remediationSummary.prDraft
                    ? 'securityAgent.remediation.openDraftPullRequest'
                    : 'securityAgent.remediation.openPullRequest',
                  { number: remediationSummary.prNumber ? ` #${remediationSummary.prNumber}` : '' }
                )}
              </Text>
            </Button>
          ) : null}
        </View>
      ) : null}

      {remediationTimeline.length > 0 ? (
        <Card>
          <Text variant="heading">{t('securityAgent.remediation.progress')}</Text>
          <View className="gap-1">
            {remediationTimeline.map((event, index) => {
              const labelKey = lookup(REMEDIATION_TIMELINE_LABELS, event.action);
              return (
                <View
                  key={`${event.action}-${event.occurredAt}-${index}`}
                  className="flex-row items-center justify-between gap-3"
                >
                  <Text className="text-xs">{labelKey ? t(labelKey) : event.action}</Text>
                  <Text variant="muted" className="text-xs">
                    {timeAgo(parseTimestamp(event.occurredAt), undefined, now)}
                  </Text>
                </View>
              );
            })}
          </View>
        </Card>
      ) : null}

      {remediationAttempts.length > 0 ? (
        <CollapsibleSection
          title={t('securityAgent.remediation.attemptHistory', {
            count: remediationAttempts.length,
            displayCount: `${formatNumber(remediationAttempts.length, i18n.language)}${
              remediationAttemptsHasMore ? '+' : ''
            }`,
          })}
          defaultExpanded={remediationAttempts.length <= 2}
        >
          {remediationAttempts.map(attempt => {
            const attemptStatusOptions = {
              cancellationRequestedAt: attempt.cancellationRequestedAt,
              prDraft: attempt.prDraft,
            };
            const attemptPresentation = getRemediationStatusPresentation(
              attempt.status,
              attemptStatusOptions
            );
            const attemptStatusKey =
              REMEDIATION_STATUS_KEYS[
                getRemediationStatusKind(attempt.status, attemptStatusOptions)
              ];
            const attemptStatusLabel = attemptStatusKey
              ? t(attemptStatusKey)
              : attemptPresentation.label;
            const originText = storedText(attempt.origin);
            const originKey = originText ? lookup(REMEDIATION_ORIGIN_KEYS, originText) : null;
            let originLabel = t('common.unknown');
            if (originKey) {
              originLabel = t(originKey);
            } else if (originText) {
              originLabel = formatRemediationOrigin(originText);
            }
            const validation =
              attempt.validationEvidence?.map((record, index) =>
                formatValidationEvidenceEntry(
                  record,
                  index,
                  t('securityAgent.remediationStatus.validationCheck', { number: index + 1 })
                )
              ) ?? [];
            const note = firstNonEmpty(attempt.riskNotes, attempt.draftReason);
            const outcome = firstNonEmpty(attempt.blockedReason, attempt.lastErrorRedacted);
            const attemptUrl = attempt.prUrl;

            return (
              <Section
                key={attempt.id}
                label={t('securityAgent.remediation.attemptNumber', {
                  number: attempt.attemptNumber,
                })}
                notice={
                  <Text variant="mono" className="text-xs">
                    {timeAgo(parseTimestamp(attempt.updatedAt), undefined, now)}
                  </Text>
                }
              >
                <FindingStatusBadge
                  icon={attemptPresentation.icon}
                  label={attemptStatusLabel}
                  tone={attemptPresentation.tone}
                  spinning={attemptPresentation.spinning}
                />
                <RowGroup>
                  <KvRow
                    label={t('securityAgent.remediation.startedBy')}
                    value={originLabel}
                    valueFace="text"
                  />
                  <KvRow
                    label={t('common.model')}
                    value={attempt.remediationModelSlug}
                    valueDirection="ltr"
                    selectable
                  />
                  <KvRow
                    label={t('common.branch')}
                    value={attempt.branchName}
                    valueDirection="ltr"
                    selectable
                  />
                </RowGroup>
                {outcome ? (
                  <Text variant="muted" className="text-xs" selectable>
                    {outcome}
                  </Text>
                ) : null}
                {validation.length > 0 ? (
                  <View className="gap-0.5">
                    {validation.map(item => (
                      <Text key={item} variant="muted" className="text-xs" selectable>
                        {item}
                      </Text>
                    ))}
                  </View>
                ) : null}
                {note ? (
                  <Text variant="muted" className="text-xs" selectable>
                    {note}
                  </Text>
                ) : null}
                {attemptUrl ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      openPullRequest(attemptUrl);
                    }}
                  >
                    <Text>
                      {t('securityAgent.remediation.openPullRequest', {
                        number: attempt.prNumber ? ` #${attempt.prNumber}` : '',
                      })}
                    </Text>
                  </Button>
                ) : null}
              </Section>
            );
          })}
        </CollapsibleSection>
      ) : null}
    </View>
  );

  return (
    <>
      {hasContent ? (
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          {content}
        </TabScreenScrollView>
      ) : (
        <CenteredState contentContainerClassName={SCREEN_GUTTER_CLASS}>{content}</CenteredState>
      )}
      {dialog}
    </>
  );
}
