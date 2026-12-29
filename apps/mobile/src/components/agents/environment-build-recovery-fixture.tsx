/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Wrench } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  buildFailureText,
  buildSummaryLabel,
  environmentBuildAction,
  type EnvironmentBuildStatusRow,
  type EnvironmentBuildSummaryRow,
} from '@/lib/cloud-environments/environment-build-copy';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { BuildControl, BuildStatusPending } from './environment-build-detail-parts';

const STATES = ['action', 'loading', 'error', 'failed', 'ready', 'non-manager'] as const;
type FixtureState = (typeof STATES)[number];

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000101';
const BUILD_ID = '00000000-0000-4000-8000-000000000102';
const NOW = 1_767_225_600_000;

const READY_BUILD: EnvironmentBuildSummaryRow = {
  buildId: BUILD_ID,
  revision: 1,
  trigger: 'manual',
  state: 'succeeded',
  outcome: null,
  step: null,
  failureReason: null,
  failureDetail: null,
  sourceCommit: null,
  sourceBranch: null,
  setupDurationMs: 1_000,
  createdAt: NOW,
  finishedAt: NOW + 1_000,
  cleanup: 'not_started',
  logTruncated: false,
};

const FAILED_BUILD: EnvironmentBuildSummaryRow = {
  ...READY_BUILD,
  state: 'failed',
  failureReason: 'setup_failed',
};

function fixtureStatus(latestBuild: EnvironmentBuildSummaryRow): EnvironmentBuildStatusRow {
  return {
    environmentId: ENVIRONMENT_ID,
    supported: true,
    unsupportedReason: null,
    configurationRevision: 1,
    activeBuild: null,
    latestBuild,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 600_000,
  };
}

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'action';
}

function FixtureBuildDetail({
  status,
  failed,
  canManage,
}: Readonly<{
  status: EnvironmentBuildStatusRow | undefined;
  failed: boolean;
  canManage: boolean;
}>) {
  const { t } = useTranslation();
  if (status === undefined) {
    return <BuildStatusPending failed={failed} onRetry={() => undefined} />;
  }
  const action = environmentBuildAction(status, { canManage }, t);
  const endedBuild = status.activeBuild === null ? status.latestBuild : null;
  const failure =
    endedBuild !== null && (endedBuild.state === 'failed' || endedBuild.state === 'obsolete')
      ? buildFailureText(endedBuild.failureReason, t)
      : null;
  return (
    <View className="gap-3">
      <Text className="text-sm font-medium text-foreground">{buildSummaryLabel(status, t)}</Text>
      {failure === null ? null : <Text className="text-sm text-destructive">{failure}</Text>}
      <BuildControl
        action={action}
        isSubmitting={false}
        onBuild={() => undefined}
        onCancel={() => undefined}
      />
    </View>
  );
}

/**
 * Development-only renderer for the failed-start environment build recovery
 * surface. Each design-gate link selects one still state (`action`, `loading`,
 * `error`, `failed`, `ready`, `non-manager`) without touching a backend.
 */
export function EnvironmentBuildRecoveryFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.environment.buildTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {active === 'action' ? (
          <View className="items-start gap-3">
            <Button
              variant="outline"
              size="sm"
              accessibilityLabel={t('agentChat.environment.viewBuild')}
              onPress={() => undefined}
            >
              <Wrench size={16} color={colors.foreground} />
              <Text>{t('agentChat.environment.viewBuild')}</Text>
            </Button>
            <Text className="text-sm text-muted-foreground">
              {t('agentChat.environment.recoveryHint')}
            </Text>
          </View>
        ) : null}
        {active === 'loading' ? (
          <FixtureBuildDetail status={undefined} failed={false} canManage />
        ) : null}
        {active === 'error' ? <FixtureBuildDetail status={undefined} failed canManage /> : null}
        {active === 'failed' ? (
          <FixtureBuildDetail status={fixtureStatus(FAILED_BUILD)} failed={false} canManage />
        ) : null}
        {active === 'ready' ? (
          <FixtureBuildDetail status={fixtureStatus(READY_BUILD)} failed={false} canManage />
        ) : null}
        {active === 'non-manager' ? (
          <FixtureBuildDetail
            status={fixtureStatus(READY_BUILD)}
            failed={false}
            canManage={false}
          />
        ) : null}
      </DetailScreenScrollView>
    </View>
  );
}
