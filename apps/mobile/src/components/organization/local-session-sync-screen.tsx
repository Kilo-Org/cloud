import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { LocalSessionSyncForm } from '@/components/organization/local-session-sync-form';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Cloud } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { useOrgBoundary, useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

type LocalSessionSyncScreenPhase =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; onRetry: () => void; isRetrying: boolean }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{
      kind: 'form';
      organizationId: string;
      localSessionSync: unknown;
      canManage: boolean;
      isTrialExpiredForEnforcement: boolean;
    }>;

type LocalSessionSyncScreenViewProps = Readonly<{
  title: string;
  organizationName?: string;
  phase: LocalSessionSyncScreenPhase;
}>;

/**
 * The local session sync screen's presentational states, shared by the
 * production screen and the __DEV__ design-gate fixture.
 */
export function LocalSessionSyncScreenView({
  title,
  organizationName,
  phase,
}: LocalSessionSyncScreenViewProps) {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        subtitle={organizationName}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      {phase.kind === 'loading' ? (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <RowGroup>
            <RowSkeleton trailing="switch" subtitle rowFrame />
          </RowGroup>
        </TabScreenScrollView>
      ) : null}
      {phase.kind === 'error' ? (
        <QueryError
          className="bg-background"
          message={t('organizationLocalSessionSync.loadError')}
          onRetry={() => {
            phase.onRetry();
          }}
          isRetrying={phase.isRetrying}
        />
      ) : null}
      {phase.kind === 'unavailable' ? (
        <EmptyState
          className="bg-background"
          icon={Cloud}
          title={t('organizationLocalSessionSync.unavailableTitle')}
          description={t('organizationLocalSessionSync.unavailable')}
        />
      ) : null}
      {phase.kind === 'form' ? (
        <TabScreenScrollView
          automaticallyAdjustKeyboardInsets
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <LocalSessionSyncForm
            organizationId={phase.organizationId}
            localSessionSync={phase.localSessionSync}
            canManage={phase.canManage}
            isTrialExpiredForEnforcement={phase.isTrialExpiredForEnforcement}
          />
        </TabScreenScrollView>
      ) : null}
    </View>
  );
}

/**
 * The organization's local session sync policy, natively. Every member can
 * open it; owners and admins can change it only while the organization's trial
 * has not expired, and everyone else reads the same stored value read-only.
 */
export function LocalSessionSyncScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);
  const title = t('organizationLocalSessionSync.title');

  if (isResolving || (organizationId != null && membership.isPending)) {
    return <LocalSessionSyncScreenView title={title} phase={{ kind: 'loading' }} />;
  }

  if (organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={title}
        backFallback={ORGANIZATION_HUB_PATH}
        reserveSubtitle={isResolving}
      />
    );
  }

  if (membership.isError && !membership.data) {
    return (
      <LocalSessionSyncScreenView
        title={title}
        organizationName={org.organizationName}
        phase={{
          kind: 'error',
          onRetry: () => void membership.refetch(),
          isRetrying: membership.isFetching,
        }}
      />
    );
  }

  if (!membership.data) {
    return (
      <LocalSessionSyncScreenView
        title={title}
        organizationName={org.organizationName}
        phase={{ kind: 'unavailable' }}
      />
    );
  }

  return (
    <LocalSessionSyncScreenView
      title={title}
      organizationName={org.organizationName}
      phase={{
        kind: 'form',
        organizationId,
        localSessionSync: membership.data.settings.localSessionSync,
        canManage: canManageOrganization(role),
        isTrialExpiredForEnforcement: org.isTrialExpiredForEnforcement,
      }}
    />
  );
}
