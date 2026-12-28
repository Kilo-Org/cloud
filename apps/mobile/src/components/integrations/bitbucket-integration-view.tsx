import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import {
  BitbucketControlsSection,
  BitbucketRepositoryCacheSection,
  BitbucketWorkspaceSection,
} from '@/components/integrations/bitbucket-integration-sections';
import {
  BitbucketReadOnlyNotice,
  BitbucketStatusCard,
  BitbucketWorkspaceSelectionNotice,
} from '@/components/integrations/bitbucket-integration-summary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { GitCommit } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { useNowTicker } from '@/lib/hooks/use-now-ticker';
import {
  type BitbucketIntegrationViewState,
  isBitbucketReadOnly,
} from '@/lib/integrations/bitbucket-details';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';

type BitbucketIntegrationViewProps = Readonly<{
  organizationName?: string;
  state: BitbucketIntegrationViewState;
  onRetry: () => void;
  onConnect: () => void;
  onReplaceToken: () => void;
  onRefreshRepositories: () => void;
  onDisconnect: () => void;
  onRevokeToken: () => void;
}>;

export function BitbucketIntegrationView(props: BitbucketIntegrationViewProps) {
  const {
    organizationName,
    state,
    onRetry,
    onConnect,
    onReplaceToken,
    onRefreshRepositories,
    onDisconnect,
    onRevokeToken,
  } = props;
  const { t } = useTranslation();
  const now = useNowTicker(10_000);
  const title = t('integrations.bitbucket.title');
  const header = (
    <ScreenHeader title={title} subtitle={organizationName} backFallback={PROFILE_TAB_HREF} />
  );
  if (state.kind === 'loading') {
    return (
      <View className="flex-1 bg-background">
        {header}
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          <SectionHeaderSkeleton />
          <Card>
            <Skeleton className="h-5 w-40 rounded" />
            <Skeleton className="h-4 w-full rounded" />
          </Card>
          <RowGroup>
            <RowSkeleton lines={2} />
            <RowSkeleton lines={2} />
          </RowGroup>
        </TabScreenScrollView>
      </View>
    );
  }
  if (state.kind === 'error') {
    return (
      <View className="flex-1 bg-background">
        {header}
        {state.permissionDenied ? (
          <PermissionDenied description={t('integrations.permissionDenied')} showBack={false} />
        ) : (
          <QueryError
            variant={state.variant}
            title={t('integrations.bitbucket.loadFailed')}
            onRetry={onRetry}
            isRetrying={state.isRetrying}
          />
        )}
      </View>
    );
  }

  const { status } = state;
  if (status.integrationId === null) {
    return (
      <View className="flex-1 bg-background">
        {header}
        <EmptyState
          icon={GitCommit}
          iconSize={28}
          title={t('integrations.bitbucket.notConnectedTitle')}
          description={t('integrations.bitbucket.notConnectedDescription')}
          action={
            status.canManage ? (
              <StateAction
                label={t('common.connectBitbucket')}
                icon={GitCommit}
                onPress={onConnect}
              />
            ) : undefined
          }
        />
      </View>
    );
  }

  const selectionRequired =
    status.method === 'oauth' && status.status === 'workspace_selection_required';
  return (
    <View className="flex-1 bg-background">
      {header}
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <BitbucketStatusCard status={status} statusRefetchFailed={state.statusRefetchFailed} />
        {selectionRequired ? (
          <BitbucketWorkspaceSelectionNotice status={status} />
        ) : (
          <>
            <BitbucketWorkspaceSection status={status} now={now} />
            <BitbucketRepositoryCacheSection
              status={status}
              now={now}
              refreshing={state.refreshing}
              refreshFeedback={state.refreshFeedback}
              refreshFailureMessage={state.refreshFailureMessage}
              onRefresh={onRefreshRepositories}
            />
          </>
        )}
        {isBitbucketReadOnly(status) ? (
          <BitbucketReadOnlyNotice status={status} />
        ) : (
          <BitbucketControlsSection
            status={status}
            onReplaceToken={onReplaceToken}
            onDisconnect={onDisconnect}
            onRevokeToken={onRevokeToken}
          />
        )}
      </TabScreenScrollView>
    </View>
  );
}
