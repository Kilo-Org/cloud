/* eslint-disable max-lines -- the overview keeps the config body, the connect state and the OAuth connection cards together */
import { type Href } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Animated, { FadeIn, LinearTransition } from 'react-native-reanimated';

import { EmptyState, StateAction } from '@/components/empty-state';
import { openModelPicker } from '@/components/agents/model-selector';
import { BitbucketSetupRecovery } from '@/components/code-reviewer/bitbucket-setup-recovery';
import { ComputeAllocationSection } from '@/components/code-reviewer/compute-allocation-section';
import {
  CodeReviewComputeNoticeCard,
  useCodeReviewComputeNotice,
} from '@/components/code-reviewer/code-review-compute-notice';
import { BitbucketOAuthSheet } from '@/components/code-reviewer/bitbucket-oauth-management';
import {
  buildOverviewRows,
  resolveRowOnPress,
} from '@/components/code-reviewer/platform-overview-rows';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { QueryError } from '@/components/query-error';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { GitMerge } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import { PlatformOverviewSkeleton } from '@/components/code-reviewer/platform-overview-skeleton';
import { TabScreenScrollView } from '@/components/tab-screen';
import {
  bitbucketRepair,
  classifyBitbucketConnection,
  isBitbucketOAuthAttentionStatus,
} from '@/lib/code-reviewer-bitbucket';
import { bitbucketConnectHref } from '@/lib/bitbucket-connect-navigation';
import { useBitbucketIntegrationStatus } from '@/lib/hooks/use-bitbucket';
import { PLATFORM_CAPABILITIES } from '@/lib/code-reviewer-config';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { encodeRouteSegment } from '@/lib/route-params';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';
import { useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import {
  useBitbucketReadiness,
  type useReviewConfig,
  useSaveReviewConfig,
  type useToggleReviewer,
} from '@/lib/hooks/use-code-reviewer';
import { useReviewerModels } from '@/lib/hooks/use-reviewer-models';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';

const capabilities = PLATFORM_CAPABILITIES.bitbucket;

export function BitbucketOverview({
  scope,
  config,
  toggle,
  canEdit,
  permissionLoading,
}: Readonly<{
  scope: string;
  config: ReturnType<typeof useReviewConfig>;
  toggle: ReturnType<typeof useToggleReviewer>;
  canEdit: boolean;
  permissionLoading: boolean;
}>) {
  const pushOnce = useSinglePushRoute();
  const { t } = useTranslation();
  const [oauthSheetOpen, setOauthSheetOpen] = useState(false);
  const readiness = useBitbucketReadiness(scope);
  // The readiness read describes workspace access tokens only, so the
  // integration status beside it is what tells a Bitbucket OAuth connection
  // apart from a workspace with none.
  const integrationStatus = useBitbucketIntegrationStatus(scope);
  // Bitbucket is org-only, so the scope always names an organization, and the
  // header subtitle names it from this one read while the connect copy leaves
  // the name to that subtitle. Until the membership list resolves the name, the
  // screen keeps its skeleton rather than painting an unfilled placeholder, and
  // the subtitle holds the generic stand-in so the header keeps its line.
  const orgBoundary = useOrgBoundary(scope);
  const organizationName = orgBoundary.org?.organizationName;
  const scopeTitle = organizationName ?? t('common.organization');
  const save = useSaveReviewConfig(scope, 'bitbucket');
  const { models, isLoading: modelsLoading } = useReviewerModels(scope);
  const { reducedMotion } = useMotionPolicy();
  // The body of the config read has exactly one surface: rows from cache, an
  // error with retry, or a loading state -- never the header over an empty
  // scroll area.
  const configBody = useQueryBodyState(config);
  const connection = classifyBitbucketConnection({ readiness, status: integrationStatus });
  const data = config.data;
  const noticeEnabled =
    connection.kind === 'token-connected' &&
    !permissionLoading &&
    !orgBoundary.isResolving &&
    data != null;
  const computeNotice = useCodeReviewComputeNotice({
    organizationId: scope,
    repositoryType: 'bitbucket',
    allocation: data?.sandboxAllocation ?? null,
    enabled: noticeEnabled,
  });

  useEffect(() => {
    if (connection.kind !== 'oauth-attention') {
      setOauthSheetOpen(false);
    }
  }, [connection.kind]);

  if (connection.kind === 'error') {
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={capabilities.label} subtitle={scopeTitle} />
        <QueryError
          variant={connection.variant}
          onRetry={
            connection.permanent
              ? undefined
              : () => {
                  connection.refetch();
                }
          }
          isRetrying={connection.isRetrying}
        />
      </View>
    );
  }

  // An organization connected through Bitbucket OAuth reads as one with no
  // token integration: the connection lives on the web page that ran its
  // consent, so this surface renders read-only — no connect action, no toggle,
  // no config rows, and no repositories button. The card still states the
  // connection itself: the workspace it authorized at row-title size, or
  // "Connected" when the authorization has not named one, over the muted line
  // that says where the connection is managed. The footnote alone left a reader
  // unable to tell whether Bitbucket was connected at all. It waits for the
  // membership read that decides whether the header can paint at all.
  if (connection.kind === 'oauth-connected') {
    const workspaceName = connection.workspace;
    // The authorization's own verdict, at row-title size: the workspace it
    // granted or "Connected" while it has not named one. A name that is
    // empty or only spaces names no workspace: the status read passes the
    // server's `displayName` through, and a blank title reads as a broken card.
    const workspaceLabel = workspaceName.displayName?.trim();
    const statusLabel =
      workspaceLabel && workspaceLabel.length > 0 ? workspaceLabel : t('common.connected');
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={capabilities.label} subtitle={scopeTitle} />
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          {orgBoundary.isResolving ? (
            <PlatformOverviewSkeleton />
          ) : (
            <Card>
              <Text className="text-sm font-medium">{statusLabel}</Text>
              <Text variant="muted">{t('codeReviewer.bitbucketConnect.managedOnWebShort')}</Text>
            </Card>
          )}
        </TabScreenScrollView>
      </View>
    );
  }

  if (connection.kind === 'oauth-attention') {
    const attentionStatus = integrationStatus.data;
    const canOpenSheet = isBitbucketOAuthAttentionStatus(attentionStatus);
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={capabilities.label} subtitle={scopeTitle} />
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          {orgBoundary.isResolving ? (
            <PlatformOverviewSkeleton />
          ) : (
            <Card>
              <Text className="text-sm font-medium">
                {t('codeReviewer.platformList.needsAttention')}
              </Text>
              <Text variant="muted">
                {t('codeReviewer.bitbucketOAuth.attentionOverviewDescription')}
              </Text>
              {canOpenSheet ? (
                <Button
                  variant="outline"
                  size="sm"
                  onPress={() => {
                    setOauthSheetOpen(true);
                  }}
                >
                  <Text>{t('codeReviewer.bitbucketOAuth.manageConnection')}</Text>
                </Button>
              ) : null}
            </Card>
          )}
        </TabScreenScrollView>
        {canOpenSheet ? (
          <BitbucketOAuthSheet
            visible={oauthSheetOpen}
            onClose={() => {
              setOauthSheetOpen(false);
            }}
            scope={scope}
            status={attentionStatus}
          />
        ) : null}
      </View>
    );
  }

  const isLoading = connection.kind === 'loading' || permissionLoading || orgBoundary.isResolving;
  const connected = connection.kind === 'token-connected';

  // A connected workspace whose config read failed (no cache to fall back on),
  // or whose idle read could not be restarted, has nothing to show: surface a
  // retry instead. Cached config keeps the rows through a background refetch
  // failure, and an unsettled connectivity still waits on the skeleton.
  if (!isLoading && connected && (configBody.body.status === 'error' || configBody.exhausted)) {
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={capabilities.label} subtitle={scopeTitle} />
        <QueryError
          variant={configBody.body.status === 'error' ? configBody.body.variant : 'server'}
          onRetry={configBody.body.status === 'error' ? configBody.body.refetch : configBody.retry}
          isRetrying={config.isFetching}
        />
      </View>
    );
  }

  if (!isLoading && !connected) {
    const readinessData = readiness.data;
    // The state is the screen's whole surface, so its action carries the repair
    // the readiness read names: a first connection or a replaced token. A reader
    // the role rule refuses gets the sentence naming who can connect instead of
    // a press it cannot finish.
    const repair = readinessData === undefined ? null : bitbucketRepair(readinessData);
    // An organization the membership list cannot resolve leaves the header with
    // no name to paint, so the screen shows who can connect and offers no action
    // that would contradict that sentence.
    const canConnect = canEdit && organizationName !== undefined;
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={capabilities.label} subtitle={scopeTitle} />
        <EmptyState
          icon={GitMerge}
          iconSize={28}
          title={t('prReview.connect.bitbucketNotConnectedTitle')}
          description={
            canConnect && readinessData
              ? t('codeReviewer.bitbucketConnect.descriptionOverview')
              : t('prReview.connect.adminOnlyConnectDescription')
          }
          action={
            canConnect && repair !== null ? (
              <StateAction
                label={
                  repair.kind === 'replace-token'
                    ? t('prReview.connect.reconnectTitleBitbucket')
                    : t('common.connectBitbucket')
                }
                icon={GitMerge}
                onPress={() => {
                  pushOnce(bitbucketConnectHref(scope));
                }}
              />
            ) : undefined
          }
        />
      </View>
    );
  }

  const pushField = (field: string) => {
    pushOnce(
      `/(app)/code-reviewer/${encodeRouteSegment(scope)}/bitbucket/${encodeRouteSegment(field)}` as Href
    );
  };

  // Same gating as GitHub/GitLab (T5.5): a workspace that isn't fully ready,
  // or has no repositories in scope, must not be flipped on blind. Only
  // blocks turning the toggle ON.
  const hasRepoSelection =
    data != null &&
    (data.repositorySelectionMode === 'all' || data.selectedRepositoryIds.length > 0);
  const isReady = readiness.data?.ready !== false;
  const canEnableAutoReview = hasRepoSelection && isReady;
  // The workspace line under the Automatic reviews label is optional: a
  // readiness read without a workspace slug paints the label alone, so the row
  // keeps one line and matches the sibling Follow REVIEW.md row.
  const autoReviewsWorkspace = readiness.data?.workspace?.slug;
  const rows =
    data == null
      ? null
      : buildOverviewRows({
          data,
          capabilities,
          models,
          modelsLoading,
          onOpenModelPicker: () => {
            openModelPicker(pushOnce, {
              options: models,
              value: data.modelSlug,
              variant: data.thinkingEffort ?? '',
              acceptsVariant: true,
              onSelect: (modelSlug, variant) => {
                save.mutate({ modelSlug, thinkingEffort: variant || null });
              },
            });
          },
        });

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={capabilities.label} subtitle={scopeTitle} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
      >
        <Animated.View layout={LinearTransition}>
          {/* Every read state paints something: while connectivity is unsettled a
             paused read keeps the skeleton, and a pending read that nothing is
             fetching also keeps it until its restart runs. */}
          {(isLoading || configBody.body.status === 'loading' || computeNotice.isLoading) && (
            <PlatformOverviewSkeleton />
          )}

          {!isLoading && !computeNotice.isLoading && data != null && rows != null && (
            <Animated.View
              entering={selectReducedMotionEntrance(reducedMotion, FadeIn.duration(200))}
              className="gap-6"
            >
              {/* The card's role sentence names the same organization the
                  header does, including the header's stand-in, so an
                  unresolved membership name still reads as one sentence. */}
              {readiness.data?.ready === false && (
                <BitbucketSetupRecovery
                  scope={scope}
                  readiness={readiness.data}
                  organizationName={scopeTitle}
                  message={t('common.couldNotLoadRepositories')}
                />
              )}

              {computeNotice.state !== null && (
                <CodeReviewComputeNoticeCard
                  state={computeNotice.state}
                  onRetry={() => {
                    computeNotice.onRetry();
                  }}
                />
              )}

              <Card>
                <View className="flex-row items-center justify-between">
                  <View className="flex-1 pe-3">
                    <Text className="text-sm font-medium">{t('codeReviewer.autoReviews')}</Text>
                    {autoReviewsWorkspace ? (
                      <Text variant="muted" className="text-xs">
                        {autoReviewsWorkspace}
                      </Text>
                    ) : null}
                  </View>
                  {renderRowTrailing({
                    kind: 'switch',
                    accessibilityLabel: t('codeReviewer.autoReviews'),
                    value: config.data.isEnabled,
                    disabled:
                      !canEdit ||
                      toggle.isPending ||
                      (!canEnableAutoReview && !config.data.isEnabled),
                    onValueChange: value => {
                      toggle.mutate({ isEnabled: value });
                    },
                  })}
                </View>
                {isReady && !hasRepoSelection && (
                  <View className="gap-2 border-t-[0.5px] border-hair-soft pt-3">
                    <Text variant="muted" className="text-xs">
                      {t('codeReviewer.selectRepository')}
                    </Text>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canEdit}
                      onPress={() => {
                        pushField('repos');
                      }}
                    >
                      <Text>{t('common.selectRepositories')}</Text>
                    </Button>
                  </View>
                )}
              </Card>

              <RowGroup leadingTile>
                {rows.map(row => (
                  <ConfigureRow
                    key={row.field}
                    icon={row.icon}
                    title={row.title}
                    subtitle={row.subtitle}
                    // Focus areas is a comma list; short values like "Set" stay on one line.
                    subtitleNumberOfLines={2}
                    onPress={resolveRowOnPress(row, canEdit, pushField)}
                  />
                ))}
              </RowGroup>

              <ComputeAllocationSection
                scope={scope}
                repositoryType="bitbucket"
                savedAllocation={data.sandboxAllocation}
                canEdit={canEdit}
                isSaving={save.isPending}
                onSelect={allocation => {
                  save.mutate({ sandboxAllocation: allocation });
                }}
              />

              {!canEdit && (
                <Text className="text-xs text-muted-foreground">
                  {t('securityAgent.sla.permissionNote')}
                </Text>
              )}
            </Animated.View>
          )}
        </Animated.View>
      </TabScreenScrollView>
    </View>
  );
}
