/* eslint-disable max-lines -- the triggers list keeps its filter bar, filtered-empty reset, and row controls together in one screen. */
/**
 * The Cloud Agent triggers list: the caller's own triggers, or an
 * organization's when the route names one.
 *
 * Every row is one trigger: what it is called, what fires it, the URL an
 * inbound call posts to, and the switch that pauses it. Opening a row is the
 * way into its configuration and its deliveries.
 */

import { type Href, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { type ReactNode, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Copy, Plus, RotateCcw, Workflow } from '@/components/ui/icons';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Section } from '@/components/ui/section';
import { SEGMENTED_FRAME_HEIGHT_CLASS, SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { ICON_TARGET_BOX_CLASS, TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { copyWebhookUrl } from '@/lib/cloud-triggers/copy-webhook-url';
import { useCloudTriggers, useTriggerMutations } from '@/lib/cloud-triggers/use-cloud-triggers';
import { type CloudTriggerListRow } from '@/lib/cloud-triggers/trigger-draft';
import { triggerCreateHref, triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { formatNumber } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

const SKELETON_ROWS = [0, 1];

/**
 * The floor the pending band already occupies: two skeleton rows. Every state
 * that is not the list keeps it, so the list never moves when the two
 * placeholders are replaced by the settled state.
 */
const BODY_BAND_CLASS = 'min-h-32';

type TriggersListScreenProps = Readonly<{
  /** Organization scope from the route; absent is the caller's own triggers. */
  organizationId?: string;
}>;

export type TriggersStatusFilter = 'all' | 'active' | 'inactive';

export type TriggersListState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; isRetrying: boolean }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'rows'; triggers: readonly CloudTriggerListRow[] }>;

type TriggersListViewProps = Readonly<{
  state: TriggersListState;
  initialFilter?: TriggersStatusFilter;
  busyTriggerId?: string;
  onNew: () => void;
  onOpen: (trigger: CloudTriggerListRow) => void;
  onToggle: (trigger: CloudTriggerListRow, next: boolean) => void;
  onRetry: () => void;
}>;

function TriggerRow({
  trigger,
  busy,
  onOpen,
  onToggle,
}: Readonly<{
  trigger: CloudTriggerListRow;
  busy: boolean;
  onOpen: () => void;
  onToggle: (next: boolean) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const activation =
    trigger.activationMode === 'scheduled'
      ? t('common.scheduled')
      : t('cloudAgent.triggers.activationWebhook');
  const details =
    trigger.githubRepo === null ? activation : `${trigger.githubRepo} · ${activation}`;
  // A scheduled trigger has no inbound URL, and a row this viewer may not write
  // (another member's run-as-creator trigger, or a role outside the write
  // roles) keeps its saved state but not a control the server would refuse.
  const showsInboundUrl = trigger.activationMode === 'webhook';
  const canToggle = trigger.canEdit === true;
  // The row hosts a switch, so the press covers the leading tile and the text
  // only: the switch owns its own touch and its own accessible node instead of
  // sitting inside a button. The content press needs a name of its own, and the
  // switch and the copy control each name their trigger through a catalog
  // string with the trigger id interpolated, so a reader hears which trigger
  // either control acts on.
  return (
    <View>
      <ConfigureRow
        icon={Workflow}
        title={trigger.triggerId}
        subtitle={details}
        pressTarget="content"
        contentAccessibilityLabel={trigger.triggerId}
        onPress={onOpen}
        trailing={renderRowTrailing({
          kind: 'switch',
          accessibilityLabel: t('cloudAgent.triggers.activeSwitchA11y', {
            name: trigger.triggerId,
          }),
          value: trigger.isActive,
          onValueChange: onToggle,
          disabled: busy || !canToggle,
        })}
      />
      {showsInboundUrl ? (
        // The inbound URL is a value of its own rather than the row's subtitle:
        // it is copied, and a subtitle truncates it past the first line. The
        // line itself is the copy control rather than the glyph beside it.
        // React Native confines a touch to every ancestor view's bounds, so a
        // control on this one-text-line row can never deliver a taller target
        // and one that declares `hitSlop` loses it at the line's edge. The line
        // carries the platform target on its own node — the shared
        // `TOUCH_TARGET_CLASS` floor, which the icon box's 34 dp contribution
        // plus `pb-3` already meets — so the target is real, the glyph keeps
        // the place it has always had, and the URL stays closer to its own
        // trigger row than to the next one. Sibling triggers in one scope share
        // the URL except the trailing trigger id, so the tail, not the middle,
        // is what tells rows apart.
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('cloudAgent.triggers.copyLinkA11y', {
            name: trigger.triggerId,
          })}
          onPress={() => {
            void copyWebhookUrl(trigger.inboundUrl);
          }}
          className={cn(
            'flex-row items-center gap-2 px-4 pb-3 active:opacity-70',
            TOUCH_TARGET_CLASS
          )}
        >
          <Text
            variant="mono"
            className="min-w-0 flex-1 text-xs"
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {trigger.inboundUrl}
          </Text>
          <View className={cn(ICON_TARGET_BOX_CLASS, '-my-2 shrink-0')}>
            <Copy size={16} color={colors.mutedForeground} />
          </View>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * The presentational Cloud Agent triggers list. It renders the loading
 * skeletons, the server error, the true empty state, and the status-filtered
 * rows. The filter bar and count appear only once at least one trigger exists,
 * so loading, error, and true empty states remain whole-surface.
 */
export function TriggersListView({
  state,
  initialFilter = 'all',
  busyTriggerId,
  onNew,
  onOpen,
  onToggle,
  onRetry,
}: TriggersListViewProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const [statusFilter, setStatusFilter] = useState<TriggersStatusFilter>(initialFilter);

  // The filter bar hides in the true-empty state, so a filter selected before
  // the last trigger disappeared cannot outlive it and hide the next one.
  useEffect(() => {
    if (state.kind === 'empty') {
      setStatusFilter(initialFilter);
    }
  }, [initialFilter, state.kind]);

  const filterOptions = [
    { value: 'all', label: t('common.all'), testID: 'triggers-filter-all' },
    {
      value: 'active',
      label: t('cloudAgent.triggers.filterActive'),
      testID: 'triggers-filter-active',
    },
    {
      value: 'inactive',
      label: t('cloudAgent.triggers.filterInactive'),
      testID: 'triggers-filter-inactive',
    },
  ] as const;

  const wholeSurface = state.kind === 'empty' || state.kind === 'error';
  let body: ReactNode = null;
  let filteredCountLabel: string | null = null;
  if (state.kind === 'loading') {
    body = (
      <RowGroup leadingTile>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle />
        ))}
      </RowGroup>
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        variant="server"
        title={t('cloudAgent.triggers.loadFailedTitle')}
        message={t('cloudAgent.triggers.loadFailedDescription')}
        onRetry={onRetry}
        isRetrying={state.isRetrying}
      />
    );
  } else if (state.kind === 'empty') {
    body = (
      <EmptyState
        icon={Workflow}
        title={t('cloudAgent.triggers.emptyTitle')}
        description={t('cloudAgent.triggers.emptyDescription')}
      />
    );
  } else {
    const totalCount = state.triggers.length;
    const filteredTriggers = state.triggers.filter(
      trigger => statusFilter === 'all' || trigger.isActive === (statusFilter === 'active')
    );
    filteredCountLabel = t('cloudAgent.triggers.filteredCount', {
      count: totalCount,
      displayFiltered: formatNumber(filteredTriggers.length, i18n.language),
      displayTotal: formatNumber(totalCount, i18n.language),
    });
    body =
      filteredTriggers.length === 0 ? (
        <EmptyState
          placement="top"
          icon={Workflow}
          title={
            statusFilter === 'active'
              ? t('cloudAgent.triggers.filteredEmptyActiveTitle')
              : t('cloudAgent.triggers.filteredEmptyInactiveTitle')
          }
          action={
            <StateAction
              emphasis="quiet"
              icon={RotateCcw}
              label={t('cloudAgent.triggers.showAllTriggers')}
              testID="triggers-filter-reset"
              onPress={() => {
                setStatusFilter('all');
              }}
            />
          }
        />
      ) : (
        <RowGroup leadingTile>
          {filteredTriggers.map(trigger => (
            <TriggerRow
              key={trigger.id}
              trigger={trigger}
              busy={busyTriggerId === trigger.triggerId}
              onOpen={() => {
                onOpen(trigger);
              }}
              onToggle={isActive => {
                onToggle(trigger, isActive);
              }}
            />
          ))}
        </RowGroup>
      );
  }

  let filterBar: ReactNode = null;
  if (state.kind === 'loading') {
    filterBar = (
      <View className="gap-2">
        <Skeleton className={cn(SEGMENTED_FRAME_HEIGHT_CLASS, 'w-full rounded-lg')} />
        <Skeleton className="h-4 w-24" />
      </View>
    );
  } else if (filteredCountLabel !== null) {
    filterBar = (
      <View className="gap-2">
        <SegmentedControl
          options={filterOptions}
          value={statusFilter}
          onChange={setStatusFilter}
          accessibilityLabel={t('cloudAgent.triggers.filterA11y')}
          semantics="tabs"
        />
        <Text variant="caption">{filteredCountLabel}</Text>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('cloudAgent.triggers.title')}
        headerRight={
          <IconButton accessibilityLabel={t('cloudAgent.triggers.new')} onPress={onNew}>
            <Plus size={20} color={colors.foreground} />
          </IconButton>
        }
      />
      {wholeSurface ? (
        body
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <Section>
            <Text variant="muted">{t('cloudAgent.triggers.subtitle')}</Text>
            {filterBar}
            <View className={BODY_BAND_CLASS} testID="triggers-list-body">
              {body}
            </View>
          </Section>
        </TabScreenScrollView>
      )}
    </View>
  );
}

export function TriggersListScreen({ organizationId }: TriggersListScreenProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  // A push or a deep link can name an organization the viewer is not a member
  // of: the boundary owns that case, so the list read never fires until the
  // membership is confirmed.
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  useRouteForegroundRefresh([[['webhookTriggers']]]);
  const list = useCloudTriggers(organizationId, scopeResolved);
  const { setActive } = useTriggerMutations(null, organizationId);

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.triggers.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  let state: TriggersListState = { kind: 'loading' };
  if (list.isError) {
    state = { kind: 'error', isRetrying: list.isFetching };
  } else if (!list.isPending) {
    state = list.data.length === 0 ? { kind: 'empty' } : { kind: 'rows', triggers: list.data };
  }

  return (
    <TriggersListView
      state={state}
      busyTriggerId={setActive.isPending ? setActive.variables.triggerId : undefined}
      onNew={() => {
        router.push(triggerCreateHref(organizationId) as Href);
      }}
      onOpen={trigger => {
        router.push(triggerDetailHref(trigger.triggerId, organizationId) as Href);
      }}
      onToggle={(trigger, isActive) => {
        setActive.mutate({
          triggerId: trigger.triggerId,
          isActive,
          ...(organizationId === undefined ? {} : { organizationId }),
        });
      }}
      onRetry={() => {
        void list.refetch();
      }}
    />
  );
}
