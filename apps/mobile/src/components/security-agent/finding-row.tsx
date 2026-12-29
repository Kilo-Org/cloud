/* eslint-disable max-lines -- the row keeps its flat layout, status geometry, and inline quick actions together so the whole row reads in one component. */
import {
  getSecurityAnalysisPresentation,
  getSecurityDeadlinePresentation,
  getSecurityFindingAnalysisState,
  getSecurityFindingNextAction,
  type SecurityFindingNextAction,
  type SecuritySeverity,
} from '@kilocode/app-shared/security-agent';
import { useRouter } from 'expo-router';
import {
  Brain,
  ExternalLink,
  GitPullRequest,
  Loader2,
  RefreshCw,
  XCircle,
} from '@/components/ui/icons';
import { I18nManager, Pressable, type TextStyle, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { FINDING_ICONS } from '@/components/security-agent/finding-tone';
import { SECURITY_SEVERITY_LABEL_KEYS } from '@/components/security-agent/finding-label-keys';
import { Button } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { RowChevron } from '@/components/ui/row-chevron';
import { SpinningIcon } from '@/components/ui/spinning-icon';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { getSecurityAgentPath, type SecurityFinding } from '@/lib/security-agent';
import {
  getAnalysisCapacityBlockedHint,
  getDeadlineCopy,
  getSecurityAnalysisLabel,
} from '@/lib/security-agent-copy';
import { openFindingLink } from '@/lib/security-agent-link';
import { type SecurityAnalysisCapacityState } from '@/lib/security-analysis-capacity';
import { cn, lookup } from '@/lib/utils';

/**
 * A finding is a flat list row (`apps/mobile/AGENTS.md`, "Flat list rows"):
 * full-bleed, content from the 14pt gutter, a 0.5pt hairline under every row
 * but the last, and the disclosure mark at the row's trailing edge. It is the
 * one row the primitives cannot express — a severity eyebrow, a two-line title,
 * a repository caption, a state line and its own inline action — so it keeps
 * the contract's geometry rather than a card of its own.
 */
const FINDING_ROW_CLASS = 'gap-1 px-4 py-3 border-b-[0.5px] border-hair-soft';

// Server-authored titles keep their own reading direction (`direction="auto"`)
// but still align to the interface's start edge, so an English title in an
// Arabic screen sits with the rest of the row's copy instead of jumping to the
// far side next to the disclosure chevron.
const RTL_CONTENT_ALIGNMENT: TextStyle = { textAlign: 'right' };

const SEVERITY_TEXT_CLASS = {
  critical: 'text-destructive',
  high: 'text-warn',
  medium: 'text-muted-foreground',
  low: 'text-muted-foreground',
} satisfies Record<SecuritySeverity, string>;

const NEXT_ACTION_LABEL_KEYS = {
  'view-pr': 'securityAgent.findingRow.nextRemediationPrOpen',
  'cancel-remediation': 'securityAgent.findingRow.nextRemediationInProgress',
  'retry-remediation': 'securityAgent.findingRow.nextRetryRemediation',
  'start-remediation': 'securityAgent.findingRow.nextRemediationAvailable',
  'retry-analysis': 'securityAgent.analysis.retryAnalysis',
  'start-analysis': 'securityAgent.findingRow.runAnalysis',
  'manual-review': 'securityAgent.analysisState.manualReviewTitle',
  'view-details': 'securityAgent.findingRow.nextViewDetails',
} satisfies Record<SecurityFindingNextAction['kind'], string>;

// Clearest next action for this finding, from the shared precedence selector —
// rendered here as a read-only summary label when no inline action handles it.
function getNextActionLabel(action: SecurityFindingNextAction | null): string | null {
  return action ? i18n.t(NEXT_ACTION_LABEL_KEYS[action.kind]) : null;
}

type FindingRowQuickActionProps = {
  finding: SecurityFinding;
  nextAction: SecurityFindingNextAction | null;
  nextActionLabel: string | null;
  capacityState: SecurityAnalysisCapacityState;
  isStartingAnalysis: boolean;
  onStartAnalysis: (finding: SecurityFinding) => void;
  isStartingRemediation: boolean;
  isCancellingRemediation: boolean;
  onStartRemediation?: (finding: SecurityFinding) => void;
  onRetryRemediation?: (finding: SecurityFinding) => void;
  onCancelRemediation?: (finding: SecurityFinding) => void;
};

// Extracted to avoid a nested ternary (nextAction / nextActionLabel fallback)
// while keeping FindingRow's render body flat. Analysis eligibility and
// `capacityState` are separate so the button's presence never depends on
// capacity still loading — only its state does, avoiding a button/text layout
// shift once capacity resolves.
//
// Every quick action is `outline`, not `secondary`: the row they sit on is
// itself `bg-secondary`, so a secondary action painted the card's own fill and,
// with the shadow invisible on the dark card, read as plain text instead of a
// control. `outline` is the app's control-on-a-card surface — a `bg-card` chip
// in light and the `dark:border-neutral-700` hairline in dark.
function FindingRowQuickAction({
  finding,
  nextAction,
  nextActionLabel,
  capacityState,
  isStartingAnalysis,
  onStartAnalysis,
  isStartingRemediation,
  isCancellingRemediation,
  onStartRemediation,
  onRetryRemediation,
  onCancelRemediation,
}: Readonly<FindingRowQuickActionProps>) {
  const colors = useThemeColors();
  const router = useRouter();
  const { t } = useTranslation();
  const analysisFailed = finding.analysis_status === 'failed';
  const analysisBusy = isStartingAnalysis || capacityState === 'loading';
  const analysisIconColor =
    capacityState !== 'available' && !analysisBusy
      ? colors.mutedForeground
      : colors.primaryForeground;

  if (nextAction?.kind === 'view-pr') {
    return (
      <Button
        variant="outline"
        size="sm"
        className="mt-1 self-start px-3"
        onPress={() => {
          openFindingLink(router, nextAction.prUrl, t('common.pullRequest'));
        }}
      >
        <ExternalLink size={13} color={colors.foreground} />
        <Text className="text-xs font-medium">{t('securityAgent.findingRow.viewPr')}</Text>
      </Button>
    );
  }

  if (nextAction?.kind === 'cancel-remediation') {
    return (
      <Button
        variant="outline"
        size="sm"
        className="mt-1 self-start px-3"
        disabled={isCancellingRemediation}
        accessibilityState={isCancellingRemediation ? { busy: true } : undefined}
        onPress={() => {
          onCancelRemediation?.(finding);
        }}
      >
        {/* The spinner keeps the label beside it: a blank width-preserving
            button reads as an empty control in a still frame and hides what is
            actually in flight. */}
        {isCancellingRemediation ? (
          <SpinningIcon icon={Loader2} size={13} color={colors.foreground} />
        ) : (
          <XCircle size={13} color={colors.foreground} />
        )}
        <Text className="text-xs font-medium">{t('common.cancel')}</Text>
      </Button>
    );
  }

  if (nextAction?.kind === 'retry-remediation') {
    return (
      <Button
        variant="outline"
        size="sm"
        className="mt-1 self-start px-3"
        disabled={isStartingRemediation}
        accessibilityState={isStartingRemediation ? { busy: true } : undefined}
        onPress={() => {
          onRetryRemediation?.(finding);
        }}
      >
        {isStartingRemediation ? (
          <SpinningIcon icon={Loader2} size={13} color={colors.foreground} />
        ) : (
          <RefreshCw size={13} color={colors.foreground} />
        )}
        <Text className="text-xs font-medium">{t('securityAgent.findingRow.retryFix')}</Text>
      </Button>
    );
  }

  if (nextAction?.kind === 'start-remediation') {
    return (
      <Button
        variant="outline"
        size="sm"
        className="mt-1 self-start px-3"
        disabled={isStartingRemediation}
        accessibilityState={isStartingRemediation ? { busy: true } : undefined}
        onPress={() => {
          onStartRemediation?.(finding);
        }}
      >
        {isStartingRemediation ? (
          <SpinningIcon icon={Loader2} size={13} color={colors.foreground} />
        ) : (
          <GitPullRequest size={13} color={colors.foreground} />
        )}
        <Text className="text-xs font-medium">{t('securityAgent.findingRow.fix')}</Text>
      </Button>
    );
  }

  if (nextAction?.kind === 'retry-analysis' || nextAction?.kind === 'start-analysis') {
    return (
      <Button
        variant="default"
        size="sm"
        className="mt-1 self-start px-3"
        // The busy state covers both the in-flight start and the capacity read,
        // so the control never looks idle while the action cannot run yet. The
        // busy style keeps the primary fill instead of looking unavailable.
        disabled={isStartingAnalysis || capacityState !== 'available'}
        accessibilityState={analysisBusy ? { busy: true } : undefined}
        accessibilityHint={getAnalysisCapacityBlockedHint(capacityState)}
        onPress={() => {
          onStartAnalysis(finding);
        }}
      >
        {analysisBusy ? (
          <SpinningIcon icon={Loader2} size={13} color={analysisIconColor} />
        ) : (
          <Brain size={13} color={analysisIconColor} />
        )}
        <Text className="text-xs font-medium">
          {analysisFailed
            ? t('securityAgent.analysis.retryAnalysis')
            : t('securityAgent.findingRow.analyze')}
        </Text>
      </Button>
    );
  }

  if (!nextActionLabel) {
    return null;
  }

  return (
    <Text variant="muted" className="text-xs">
      {nextActionLabel}
    </Text>
  );
}

type FindingRowProps = {
  finding: SecurityFinding;
  scope: string;
  slaEnabled: boolean;
  /** From useSecurityAnalysisCapacity(scope) — disables (not hides) the row's quick Analyze action. */
  capacityState: SecurityAnalysisCapacityState;
  /** Whether the list screen has an in-flight analysis start for this finding. */
  isStartingAnalysis: boolean;
  /** Starts analysis for this finding; the list screen owns the mutation. */
  onStartAnalysis: (finding: SecurityFinding) => void;
  /** Whether the list screen has an in-flight remediation start or retry for this finding. */
  isStartingRemediation?: boolean;
  /** Whether the list screen has an in-flight remediation cancel for this finding. */
  isCancellingRemediation?: boolean;
  /** Starts remediation for this finding; the list screen owns the mutation. */
  onStartRemediation?: (finding: SecurityFinding) => void;
  /** Retries remediation for this finding; the list screen owns the mutation. */
  onRetryRemediation?: (finding: SecurityFinding) => void;
  /** Confirms and cancels remediation for this finding; the list screen owns the mutation. */
  onCancelRemediation?: (finding: SecurityFinding) => void;
  /** Last row of the list, which drops the hairline under it. */
  last?: boolean;
};

export function FindingRow({
  finding,
  scope,
  slaEnabled,
  capacityState,
  isStartingAnalysis,
  onStartAnalysis,
  isStartingRemediation = false,
  isCancellingRemediation = false,
  onStartRemediation,
  onRetryRemediation,
  onCancelRemediation,
  last = false,
}: Readonly<FindingRowProps>) {
  const pushOnce = useSinglePushRoute();
  const colors = useThemeColors();
  const { t } = useTranslation();

  const analysis = getSecurityAnalysisPresentation(finding);
  const analysisState = getSecurityFindingAnalysisState(finding.analysis_status, finding.analysis);
  const analysisLabel = getSecurityAnalysisLabel(analysisState);
  const deadline = slaEnabled ? getSecurityDeadlinePresentation(finding) : null;
  const deadlineLabel = deadline ? getDeadlineCopy(deadline.state).label : '';
  const remediationAttemptId =
    finding.remediationCapability.cancelAttemptId ?? finding.remediationSummary?.latestAttemptId;
  const nextAction = getSecurityFindingNextAction(finding, {
    canCancelRemediation: Boolean(remediationAttemptId && onCancelRemediation),
    canRetryRemediation: Boolean(onRetryRemediation),
    canStartRemediation: Boolean(onStartRemediation),
    canStartAnalysis: Boolean(onStartAnalysis),
  });
  const nextActionLabel = getNextActionLabel(nextAction ?? getSecurityFindingNextAction(finding));
  const severityKey = lookup(SECURITY_SEVERITY_LABEL_KEYS, finding.severity);
  const severityLabel = severityKey ? t(severityKey) : finding.severity;
  const contentAlignment = I18nManager.isRTL ? RTL_CONTENT_ALIGNMENT : undefined;

  const AnalysisIcon = FINDING_ICONS[analysis.icon];
  const DeadlineIcon = deadline ? FINDING_ICONS[deadline.icon] : null;

  const accessibilityLabel = deadline
    ? t('securityAgent.findingRow.a11yWithDeadline', {
        severity: severityLabel,
        title: finding.title,
        repo: finding.repo_full_name,
        analysis: analysisLabel,
        deadline: deadlineLabel,
      })
    : t('securityAgent.findingRow.a11y', {
        severity: severityLabel,
        title: finding.title,
        repo: finding.repo_full_name,
        analysis: analysisLabel,
      });

  return (
    <View className={cn(FINDING_ROW_CLASS, last && 'border-b-0')}>
      <Pressable
        // The row is one block, so its disclosure mark centres on the row's
        // height instead of sitting level with the severity eyebrow: every
        // other chevron in the app is centred in the row it ends.
        className="flex-row items-center gap-3 active:opacity-70"
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={() => {
          pushOnce(getSecurityAgentPath(scope, `findings/${finding.id}`));
        }}
      >
        <View className="min-w-0 flex-1 gap-1">
          <Eyebrow className={lookup(SEVERITY_TEXT_CLASS, finding.severity) ?? undefined}>
            {severityLabel}
          </Eyebrow>
          <Text
            className="text-sm font-medium"
            numberOfLines={2}
            direction="auto"
            style={contentAlignment}
          >
            {finding.title}
          </Text>
          <Text variant="caption" numberOfLines={1}>
            {finding.repo_full_name}
          </Text>
          <View className="flex-row flex-wrap items-center gap-3 pt-0.5">
            {/* One saturated colour per row: the severity eyebrow owns it, so
                the state line reads in the muted ink with its own icon. Three
                coloured tokens on one row (severity, analysis state, deadline)
                competed for the same glance and none of them won. */}
            <View className="flex-row items-center gap-1">
              <SpinningIcon
                icon={AnalysisIcon}
                size={13}
                color={colors.mutedForeground}
                spinning={Boolean(analysis.spinning)}
              />
              <Text className="text-xs text-muted-foreground">{analysisLabel}</Text>
            </View>
            {deadline && DeadlineIcon && (
              <View className="flex-row items-center gap-1">
                <SpinningIcon
                  icon={DeadlineIcon}
                  size={13}
                  color={colors.mutedForeground}
                  spinning={Boolean(deadline.spinning)}
                />
                <Text className="text-xs text-muted-foreground">{deadlineLabel}</Text>
              </View>
            )}
          </View>
        </View>
        <RowChevron />
      </Pressable>
      {/* The quick action sits beside the row's control, never inside it: a
          nested button is unreachable for assistive technology and a disabled
          Analyze would otherwise fall through to the row's own press. */}
      <FindingRowQuickAction
        finding={finding}
        nextAction={nextAction}
        nextActionLabel={nextActionLabel}
        capacityState={capacityState}
        isStartingAnalysis={isStartingAnalysis}
        onStartAnalysis={onStartAnalysis}
        isStartingRemediation={isStartingRemediation}
        isCancellingRemediation={isCancellingRemediation}
        onStartRemediation={onStartRemediation}
        onRetryRemediation={onRetryRemediation}
        onCancelRemediation={onCancelRemediation}
      />
    </View>
  );
}
