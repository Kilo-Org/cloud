/* eslint-disable max-lines -- one screen draws the three automation sections from one draft, and the include-existing rows and severity pickers join their section heading to their accessible name */
import {
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  getSettingsDirtyState,
  SECURITY_AUTOMATION_MIN_SEVERITIES,
} from '@kilocode/app-shared/security-agent';
import { CircleCheck, Clock, GitPullRequest, ScanSearch, Trash2 } from '@/components/ui/icons';
import { useEffect, useRef, useState } from 'react';
import { Alert, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { announcingToast } from '@/lib/a11y/announcing-toast';

import { PillGroup } from '@/components/security-agent/settings-pill-group';
import { SettingsRecoveryStatus } from '@/components/security-agent/settings-recovery-status';
import { SettingsSaveButton } from '@/components/security-agent/settings-save-button';
import { useSettingsSaveFeedback } from '@/components/security-agent/settings-save-feedback';
import { PlatformErrorScreen } from '@/components/platform-error-screen';
import { ScreenHeader } from '@/components/screen-header';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { TabScreenScrollView } from '@/components/tab-screen';
import { i18n } from '@/i18n';
import { formatList, formatNumber } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  classifyReadFailureVariant,
  isReadPausedBeforeData,
} from '@/lib/query/read-failure-variant';
import {
  useSecurityAgentSettingsRedirect,
  useSettingsBackGuard,
} from '@/lib/hooks/use-settings-back-guard';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import {
  useRetrySecurityAgentConfig,
  useRetrySecurityAgentSettings,
  useSaveSecurityAgentConfig,
  useSecurityAgentCapability,
  useSecurityAgentConfig,
  useTrackSecurityAgentInteraction,
} from '@/lib/hooks/use-security-agent';
import { type FlattenedSecurityAgentConfig, type SecurityAgentConfig } from '@/lib/security-agent';

type MinSeverity = SecurityAgentConfig['autoAnalysisMinSeverity'];
type ConfidenceThreshold = SecurityAgentConfig['autoDismissConfidenceThreshold'];

// Labels mirror apps/web/src/components/security-agent/SecurityConfigSections.tsx
// so the mobile and web copy for these enums stay in sync.
const MIN_SEVERITY_LABEL_KEYS = {
  critical: 'securityAgent.automation.severityCriticalOnly',
  high: 'securityAgent.automation.severityHighAndAbove',
  medium: 'securityAgent.automation.severityMediumAndAbove',
  all: 'securityAgent.automation.severityAll',
} satisfies Record<MinSeverity, string>;

const MIN_SEVERITY_OPTIONS = SECURITY_AUTOMATION_MIN_SEVERITIES.map(value => ({
  value,
  labelKey: MIN_SEVERITY_LABEL_KEYS[value],
})) satisfies readonly { value: MinSeverity; labelKey: string }[];

const CONFIDENCE_LABEL_KEYS = {
  high: 'securityAgent.automation.confidenceHighOnly',
  medium: 'securityAgent.automation.confidenceMediumOrHigher',
  low: 'securityAgent.automation.confidenceAny',
} satisfies Record<ConfidenceThreshold, string>;

const CONFIDENCE_OPTIONS = AUTO_DISMISS_CONFIDENCE_THRESHOLDS.map(value => ({
  value,
  labelKey: CONFIDENCE_LABEL_KEYS[value],
})) satisfies readonly { value: ConfidenceThreshold; labelKey: string }[];

function AutomationSettingsSkeleton() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('securityAgent.automation.title')} />
      <View className={SCREEN_BODY_CLASS}>
        <RowGroup leadingTile>
          <RowSkeleton tile subtitle />
          <RowSkeleton tile subtitle />
          <RowSkeleton tile subtitle />
        </RowGroup>
      </View>
    </View>
  );
}

export function AutomationSettingsScreen({ scope }: Readonly<{ scope: string }>) {
  const { t } = useTranslation();
  const minSeverityOptions = MIN_SEVERITY_OPTIONS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const confidenceOptions = CONFIDENCE_OPTIONS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const analysisSection = t('securityAgent.automation.autoAnalysis');
  const remediationSection = t('securityAgent.automation.autoRemediation');
  const capability = useSecurityAgentCapability(scope);
  // Only a settled denial disables the controls: a failed or still-unanswered role
  // read is not evidence that the viewer cannot manage the settings.
  const readOnly = capability.status === 'denied';
  const settingsRecovery = useRetrySecurityAgentSettings(scope);
  const config = useSecurityAgentConfig(scope);
  const connectivity = useCommittedConnectivityStatus();
  const capabilityPaused = isReadPausedBeforeData({ ...capability, connectivity });
  // This screen announces the outcome itself: the queued count when the save
  // schedules existing findings, the generic confirmation otherwise.
  const save = useSaveSecurityAgentConfig(scope, { announceSaved: false, announceFailed: false });
  const feedback = useSettingsSaveFeedback();
  const trackInteraction = useTrackSecurityAgentInteraction(scope);
  const pausedRetry = useRetrySecurityAgentConfig(scope);

  const [autoAnalysisEnabled, setAutoAnalysisEnabled] = useState(false);
  const [autoAnalysisMinSeverity, setAutoAnalysisMinSeverity] = useState<MinSeverity>('all');
  const [autoAnalysisIncludeExisting, setAutoAnalysisIncludeExisting] = useState(false);
  const [autoRemediationEnabled, setAutoRemediationEnabled] = useState(false);
  const [autoRemediationMinSeverity, setAutoRemediationMinSeverity] = useState<MinSeverity>('all');
  const [autoRemediationIncludeExisting, setAutoRemediationIncludeExisting] = useState(false);
  const [autoRemediationRequireApproval, setAutoRemediationRequireApproval] = useState(true);
  const [autoDismissEnabled, setAutoDismissEnabled] = useState(false);
  const [autoDismissConfidenceThreshold, setAutoDismissConfidenceThreshold] =
    useState<ConfidenceThreshold>('high');
  // The saved baseline the draft is compared against. State rather than a ref:
  // a successful save must re-render, so `dirty` (and the back guard that
  // reads it) reflects the saved values by the time the header action leaves.
  const [baseline, setBaseline] = useState<Partial<FlattenedSecurityAgentConfig> | null>(null);

  // Local state initialized from the loaded config exactly once — later
  // config refetches (e.g. after this screen's own save) shouldn't clobber
  // in-progress edits.
  useEffect(() => {
    if (baseline !== null || !config.data) {
      return;
    }
    setBaseline(config.data);
    setAutoAnalysisEnabled(config.data.autoAnalysisEnabled);
    setAutoAnalysisMinSeverity(config.data.autoAnalysisMinSeverity);
    setAutoAnalysisIncludeExisting(config.data.autoAnalysisIncludeExisting);
    setAutoRemediationEnabled(config.data.autoRemediationEnabled);
    setAutoRemediationMinSeverity(config.data.autoRemediationMinSeverity);
    setAutoRemediationIncludeExisting(config.data.autoRemediationIncludeExisting);
    setAutoRemediationRequireApproval(config.data.autoRemediationRequireApproval);
    setAutoDismissEnabled(config.data.autoDismissEnabled);
    setAutoDismissConfidenceThreshold(config.data.autoDismissConfidenceThreshold);
  }, [baseline, config.data]);

  // Ref indirection keeps the tracking effect independent of the mutation
  // object's identity (a new object every render) — fires once per mount,
  // mirroring finding-detail-screen.tsx's tracked-once pattern.
  const trackRef = useRef(trackInteraction.mutate);
  trackRef.current = trackInteraction.mutate;
  const trackedRef = useRef(false);
  useEffect(() => {
    if (trackedRef.current) {
      return;
    }
    trackedRef.current = true;
    trackRef.current({ interaction: 'settings_automation_viewed' });
  }, []);

  // Every field here is a boolean or a fixed enum option — there is no
  // invalid combination once hydrated, unlike the notification/SLA screens.
  const valid = true;
  const patch = {
    autoAnalysisEnabled,
    autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting,
    autoRemediationEnabled,
    autoRemediationMinSeverity,
    autoRemediationIncludeExisting,
    autoRemediationRequireApproval,
    autoDismissEnabled,
    autoDismissConfidenceThreshold,
  };
  const dirty = baseline !== null && getSettingsDirtyState(baseline, patch, valid) !== 'clean';
  useSecurityAgentSettingsRedirect(scope, config.data?.isEnabled, { dirty });

  const handleSave = () =>
    feedback.run(async () => {
      const result = await save.mutateAsync(patch);
      setBaseline(previous => ({ ...previous, ...patch }));
      const queuedCount = result.existingFindingsQueuedCount;
      announcingToast.success(
        queuedCount
          ? t('securityAgent.automation.queued', {
              count: queuedCount,
              displayCount: formatNumber(queuedCount, i18n.language),
            })
          : t('securityAgent.settingsSave.saved')
      );
    });

  // Enabling auto-remediation is destructive: it opens PRs without a human in
  // the loop, so confirm before committing (apps/mobile/AGENTS.md rule).
  const handleAutoRemediationToggle = (next: boolean) => {
    if (!next) {
      setAutoRemediationEnabled(false);
      return;
    }
    Alert.alert(
      t('securityAgent.automation.enableAutoRemediationConfirmTitle'),
      t('securityAgent.automation.enableAutoRemediationConfirmMessage'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('securityAgent.automation.enable'),
          onPress: () => {
            setAutoRemediationEnabled(true);
          },
        },
      ],
      // Android back dismisses, which equals Cancel: auto-remediation stays off.
      { cancelable: true }
    );
  };

  const { onBack, skipNextGuardRef, dialog } = useSettingsBackGuard({
    dirty,
    valid,
    // These screens never ask a destructive question of their own: a save
    // here always persists.
    onSave: async () => {
      await handleSave();
      return 'saved';
    },
  });

  if (config.isError && !config.data) {
    // The error title names what failed and the classified variant supplies the
    // cause and next step; naming the failed action in both said neither.
    return (
      <PlatformErrorScreen
        title={t('securityAgent.automation.title')}
        errorTitle={t('securityAgent.automation.couldNotLoad')}
        variant={classifyReadFailureVariant({
          errors: [config.error],
          isPaused: config.fetchStatus === 'paused',
          connectivity,
        })}
        onRetry={() => void config.refetch()}
      />
    );
  }
  // A first read the online manager paused (the app's connectivity is known,
  // offline or online) can never finish: the loading gate would hold the
  // skeleton until connectivity returns. Name the connection and offer Retry,
  // like the findings filter sheet's paused branch does.
  if (isReadPausedBeforeData({ ...config, connectivity })) {
    return (
      <PlatformErrorScreen
        title={t('securityAgent.automation.title')}
        errorTitle={t('securityAgent.automation.couldNotLoad')}
        variant="offline"
        onRetry={() => {
          void pausedRetry.retry();
        }}
        isRetrying={pausedRetry.isRetrying}
      />
    );
  }
  if (config.isLoading || !config.data) {
    return <AutomationSettingsSkeleton />;
  }
  if (!config.data.isEnabled && !dirty) {
    // Keep a dirty draft and its controls usable if the redirect is cancelled.
    return <>{dialog}</>;
  }
  // The draft hydrates from the config in an effect; painting the body first
  // would show the default toggles and then push every control below them down
  // when their pickers appear.
  if (baseline === null) {
    return <AutomationSettingsSkeleton />;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('securityAgent.automation.title')}
        onBack={onBack}
        headerRight={
          readOnly ? undefined : (
            <SettingsSaveButton
              dirty={dirty}
              valid={valid}
              pending={save.isPending}
              onSave={handleSave}
              skipNextGuardRef={skipNextGuardRef}
            />
          )
        }
      />
      {feedback.node}
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        {capability.status === 'error' || capabilityPaused ? (
          <SettingsRecoveryStatus
            message={t('securityAgent.settingsOverview.couldNotLoadPermissions')}
            isRetrying={settingsRecovery.isRetrying}
            onRetry={() => {
              void settingsRecovery.retry();
            }}
          />
        ) : null}
        <Section label={analysisSection}>
          <RowGroup leadingTile>
            <PreferenceRow
              icon={ScanSearch}
              title={t('securityAgent.automation.analyzeNewFindings')}
              subtitle={t('securityAgent.automation.autoAnalysisDescription')}
              value={autoAnalysisEnabled}
              disabled={readOnly}
              onValueChange={setAutoAnalysisEnabled}
            />
          </RowGroup>
          {autoAnalysisEnabled && (
            <>
              <PillGroup
                // Both sections repeat this title, so the section joins the
                // accessible name while the visible label stays the same.
                accessibilityLabel={formatList(
                  [t('securityAgent.automation.minimumSeverity'), analysisSection],
                  i18n.language
                )}
                label={t('securityAgent.automation.minimumSeverity')}
                options={minSeverityOptions}
                value={autoAnalysisMinSeverity}
                disabled={readOnly}
                onChange={setAutoAnalysisMinSeverity}
              />
              <RowGroup leadingTile>
                <PreferenceRow
                  icon={Clock}
                  title={t('securityAgent.automation.includeExistingFindings')}
                  accessibilityLabel={formatList(
                    [t('securityAgent.automation.includeExistingFindings'), analysisSection],
                    i18n.language
                  )}
                  subtitle={t('securityAgent.automation.includeExistingFindingsAnalysisSubtitle')}
                  value={autoAnalysisIncludeExisting}
                  disabled={readOnly}
                  onValueChange={setAutoAnalysisIncludeExisting}
                />
              </RowGroup>
            </>
          )}
        </Section>

        <Section label={remediationSection}>
          <RowGroup leadingTile>
            <PreferenceRow
              icon={GitPullRequest}
              title={t('securityAgent.automation.openFixPrs')}
              subtitle={t('securityAgent.automation.autoRemediationDescription')}
              value={autoRemediationEnabled}
              disabled={readOnly}
              onValueChange={handleAutoRemediationToggle}
            />
          </RowGroup>
          {autoRemediationEnabled && (
            <>
              <PillGroup
                accessibilityLabel={formatList(
                  [t('securityAgent.automation.minimumSeverity'), remediationSection],
                  i18n.language
                )}
                label={t('securityAgent.automation.minimumSeverity')}
                options={minSeverityOptions}
                value={autoRemediationMinSeverity}
                disabled={readOnly}
                onChange={setAutoRemediationMinSeverity}
              />
              <RowGroup leadingTile>
                <PreferenceRow
                  icon={Clock}
                  title={t('securityAgent.automation.includeExistingFindings')}
                  accessibilityLabel={formatList(
                    [t('securityAgent.automation.includeExistingFindings'), remediationSection],
                    i18n.language
                  )}
                  subtitle={t(
                    'securityAgent.automation.includeExistingFindingsRemediationSubtitle'
                  )}
                  value={autoRemediationIncludeExisting}
                  disabled={readOnly}
                  onValueChange={setAutoRemediationIncludeExisting}
                />
                <PreferenceRow
                  icon={CircleCheck}
                  title={t('securityAgent.automation.requireApproval')}
                  subtitle={t('securityAgent.automation.requireApprovalSubtitle')}
                  value={autoRemediationRequireApproval}
                  disabled={readOnly}
                  onValueChange={setAutoRemediationRequireApproval}
                />
              </RowGroup>
            </>
          )}
        </Section>

        <Section label={t('securityAgent.automation.autoDismiss')}>
          <RowGroup leadingTile>
            <PreferenceRow
              icon={Trash2}
              title={t('securityAgent.automation.dismissNonExploitable')}
              subtitle={t('securityAgent.automation.autoDismissDescription')}
              value={autoDismissEnabled}
              disabled={readOnly}
              onValueChange={setAutoDismissEnabled}
            />
          </RowGroup>
          {autoDismissEnabled && (
            <PillGroup
              label={t('securityAgent.automation.confidenceThreshold')}
              options={confidenceOptions}
              value={autoDismissConfidenceThreshold}
              disabled={readOnly}
              onChange={setAutoDismissConfidenceThreshold}
            />
          )}
        </Section>

        {readOnly && (
          <Text className="text-center text-xs text-muted-foreground">
            {t('securityAgent.sla.permissionNote')}
          </Text>
        )}
      </TabScreenScrollView>
      {dialog}
    </View>
  );
}
