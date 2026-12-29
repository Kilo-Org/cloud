/**
 * The Cloud Agent environments list: the caller's own environments, or an
 * organization's when the route names one.
 *
 * Every row is one saved repository environment: its name and the repository or
 * repositories it applies to. The list is the way into the environment settings
 * for the scope in view.
 */

import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Cloud } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  type CloudEnvironmentSummaryRow,
  environmentRepositoryLabel,
  useCloudEnvironments,
} from '@/lib/cloud-environments/use-cloud-environments';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const SKELETON_ROWS = [0, 1];

/**
 * The floor the pending band already occupies: two skeleton rows. Every state
 * that is not the list keeps it, so the list never moves when the two
 * placeholders are replaced by the settled state.
 */
const BODY_BAND_CLASS = 'min-h-32';

type EnvironmentsListScreenProps = Readonly<{
  /** Organization scope from the route; absent is the caller's own environments. */
  organizationId?: string;
}>;

export type EnvironmentsListPhase =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; isRetrying: boolean; onRetry: () => void }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'rows'; environments: readonly CloudEnvironmentSummaryRow[] }>;

function EnvironmentRow({ environment }: Readonly<{ environment: CloudEnvironmentSummaryRow }>) {
  return (
    <ConfigureRow
      icon={Cloud}
      title={environment.name}
      subtitle={environmentRepositoryLabel(environment)}
      subtitleNumberOfLines={2}
      hue="honey"
    />
  );
}

/**
 * The list screen's rendered states without the query, so the design-gate
 * fixture can show every state without a backend.
 */
export function EnvironmentsListView({ phase }: Readonly<{ phase: EnvironmentsListPhase }>) {
  const { t } = useTranslation();
  const wholeSurface = phase.kind === 'empty' || phase.kind === 'error';

  let body: ReactNode = null;
  if (phase.kind === 'loading') {
    body = (
      <RowGroup leadingTile>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle />
        ))}
      </RowGroup>
    );
  } else if (phase.kind === 'error') {
    body = (
      <QueryError
        variant="server"
        title={t('agentChat.environment.couldNotLoadEnvironments')}
        message={t('cloudAgent.triggers.loadFailedDescription')}
        onRetry={() => {
          phase.onRetry();
        }}
        isRetrying={phase.isRetrying}
      />
    );
  } else if (phase.kind === 'empty') {
    body = (
      <EmptyState
        icon={Cloud}
        title={t('cloudAgent.environments.emptyTitle')}
        description={t('cloudAgent.environments.emptyDescription')}
      />
    );
  } else {
    body = (
      <RowGroup leadingTile>
        {phase.environments.map(environment => (
          <EnvironmentRow key={environment.id} environment={environment} />
        ))}
      </RowGroup>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.environments.title')} />
      {wholeSurface ? (
        body
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <Section>
            <Text variant="muted">{t('cloudAgent.environments.subtitle')}</Text>
            <View className={BODY_BAND_CLASS} testID="environments-list-body">
              {body}
            </View>
          </Section>
        </TabScreenScrollView>
      )}
    </View>
  );
}

export function EnvironmentsListScreen({ organizationId }: EnvironmentsListScreenProps) {
  const { t } = useTranslation();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  // A push or a deep link can name an organization the viewer is not a member
  // of: the boundary owns that case, so the list read never fires until the
  // membership is confirmed.
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  useRouteForegroundRefresh([[['cloudEnvironments']]]);
  const list = useCloudEnvironments(organizationId, scopeResolved);

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.environments.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  let phase: EnvironmentsListPhase = { kind: 'loading' };
  if (list.isPending) {
    phase = { kind: 'loading' };
  } else if (list.isError) {
    phase = {
      kind: 'error',
      isRetrying: list.isFetching,
      onRetry: () => {
        void list.refetch();
      },
    };
  } else if (list.data.length === 0) {
    phase = { kind: 'empty' };
  } else {
    phase = { kind: 'rows', environments: list.data };
  }
  return <EnvironmentsListView phase={phase} />;
}
