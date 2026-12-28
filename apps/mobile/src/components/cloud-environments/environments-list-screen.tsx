import { type TFunction } from 'i18next';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Server } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { isolateBidiText } from '@/lib/bidi';
import {
  type CloudEnvironmentSummary,
  type EnvironmentCountItem,
  environmentCountItems,
  environmentRepositorySummary,
} from '@/lib/cloud-environments/environment-routes';
import { useCloudEnvironments } from '@/lib/cloud-environments/use-cloud-environments';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const SKELETON_ROWS = [0, 1];

/** The pending band keeps the height of its two skeleton rows so the list does not jump. */
const BODY_BAND_CLASS = 'min-h-32';

type EnvironmentsListScreenProps = Readonly<{
  /** Organization scope from the route; absent is the caller's own environments. */
  organizationId?: string;
}>;

const COUNT_KEYS = {
  plainVars: 'profiles.counts.vars',
  secrets: 'profiles.mcp.secretCount',
  commands: 'profiles.counts.setupCommands',
} satisfies Record<EnvironmentCountItem['kind'], string>;

function formatCount(t: TFunction, item: EnvironmentCountItem): string {
  return t(COUNT_KEYS[item.kind], { count: item.count });
}

function environmentRowSubtitle(t: TFunction, environment: CloudEnvironmentSummary): string {
  const repositories =
    environmentRepositorySummary(environment) || t('cloudAgent.environments.noRepositories');
  // Each segment is its own bidi run, so a right-to-left subtitle keeps the
  // repository name and every count label together instead of letting the
  // neutral separators merge the digits into the left-to-right repository run.
  return [repositories, ...environmentCountItems(environment).map(item => formatCount(t, item))]
    .map(segment => isolateBidiText(segment))
    .join(' · ');
}

export function EnvironmentsListScreen({ organizationId }: EnvironmentsListScreenProps) {
  const { t } = useTranslation();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  // A deep link can name an organization the viewer is not a member of, so the
  // list read waits until the boundary confirms the membership.
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  const list = useCloudEnvironments(organizationId, scopeResolved);

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.environments.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  const isEmpty = !list.isPending && !list.isError && list.data.length === 0;
  const wholeSurface = isEmpty || list.isError;

  let body: ReactNode = null;
  if (list.isPending) {
    body = (
      <View testID="environments-list-skeleton">
        <RowGroup leadingTile>
          {SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} tile subtitle />
          ))}
        </RowGroup>
      </View>
    );
  } else if (list.isError) {
    body = (
      <QueryError
        variant="server"
        title={t('agentChat.environment.couldNotLoadEnvironments')}
        message={t('cloudAgent.environments.loadFailedDescription')}
        onRetry={() => void list.refetch()}
        isRetrying={list.isFetching}
      />
    );
  } else if (isEmpty) {
    body = (
      <EmptyState
        icon={Server}
        title={t('cloudAgent.environments.emptyTitle')}
        description={t('cloudAgent.environments.emptyDescription')}
      />
    );
  } else {
    body = (
      <RowGroup leadingTile>
        {list.data.map(environment => (
          <ConfigureRow
            key={environment.id}
            icon={Server}
            title={environment.name}
            subtitle={environmentRowSubtitle(t, environment)}
            subtitleNumberOfLines={2}
            hue="honey"
          />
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
