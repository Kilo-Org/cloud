import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { canStepOlderTo, WINDOW_MS } from '@/components/organization/request-log-window';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { RequestLogRow } from '@/components/organization/request-log-row';
import {
  classifyRequestLogsBody,
  type RequestLogsBody,
  RequestLogsEmptyState,
  RequestLogsList,
  RequestLogsWindowHeader,
} from '@/components/organization/request-logs-shared';
import { RequestLogsSkeleton } from '@/components/organization/request-logs-skeleton';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView, useTabBarBottomPadding } from '@/components/tab-screen';
import { RefreshControl } from '@/components/ui/refresh-control';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { type OrgRequestLogEntry, useOrgRequestLogs } from '@/lib/hooks/use-org-billing-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { useSideInsetStyle } from '@/lib/screen-insets';

/**
 * The organization's request logs, read-only.
 *
 * The web page is the same table over `organizations.requestLogs.list`, which
 * answers the newest `REQUEST_LOGS_LIMIT` gateway requests from the shared
 * window before a start time.
 * This screen turns that window into the phone's paging control — one step per
 * hour, backwards from now — and keeps the table's own fields on each row:
 * time, user, model, provider, cost, input and output tokens, and whether the
 * request used the user's own key.
 *
 * It carries the web page's gate, the billing role, and repeats it to itself
 * because a deep link can reach the screen without the row that opens it.
 */
export function OrganizationRequestLogsScreen() {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  // The window's newest end. The anchor is captured once, so "Newer" has a
  // fixed edge to return to instead of sliding with the clock.
  const [anchorMs] = useState(() => Date.now());
  const [windowEndMs, setWindowEndMs] = useState(anchorMs);
  const allowed = canManageOrganizationBilling(role);
  const logs = useOrgRequestLogs(organizationId, new Date(windowEndMs).toISOString(), allowed);
  const paddingBottom = useTabBarBottomPadding();
  const body = classifyRequestLogsBody(logs.data, logs.error);
  // The screen's own read can be pulled in place, and a failed pull is
  // announced: the inert reduced-motion indicator cannot say it.
  const [refreshing, onRefresh] = useManualRefresh(logs.refetch, t('common.couldNotRefresh'));

  // `RequestLogRow` is memoized at module scope, so one identity across data
  // updates keeps every unchanged row from re-rendering.
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<OrgRequestLogEntry>) => <RequestLogRow entry={item} />,
    []
  );

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.settingsOnWeb.requestLogs')}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organization.requestLogs.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const windowStart = new Date(windowEndMs - WINDOW_MS);
  const windowEnd = new Date(windowEndMs);
  const canStepOlder = canStepOlderTo(windowEndMs - WINDOW_MS, anchorMs);
  const canStepNewer = windowEndMs < anchorMs;
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  // One body per outcome. Each outcome names its own recovery, and a refusal
  // carries none: asking again returns the same verdict.
  const renderBody = (current: RequestLogsBody<OrgRequestLogEntry>): ReactNode => {
    switch (current.kind) {
      case 'loading': {
        return <RequestLogsSkeleton />;
      }
      case 'failure': {
        const { failure } = current;
        return (
          <QueryError
            placement="top"
            inset="gutter"
            variant={readFailureKindVariant(failure)}
            // A retryable or terminal failure keeps the screen's own sentence:
            // the shared server copy would ask for a retry the terminal state
            // withholds, and the retryable one already points at this read. The
            // other kinds carry the refusal, the missing item, the wait or the
            // connection in their own words.
            message={
              failure === 'retryable' || failure === 'terminal'
                ? t('organization.requestLogs.loadError')
                : undefined
            }
            onRetry={readFailureKindIsRetryable(failure) ? () => void logs.refetch() : undefined}
            isRetrying={logs.isFetching}
          />
        );
      }
      case 'empty': {
        return <RequestLogsEmptyState canStepOlder={canStepOlder} />;
      }
      case 'list': {
        return (
          <RequestLogsList
            rows={current.rows}
            renderItem={renderItem}
            truncated={current.truncated}
            paddingBottom={paddingBottom}
            refreshControl={refreshControl}
          />
        );
      }
      default: {
        const _exhaustive: never = current;
        return _exhaustive;
      }
    }
  };

  // The empty hour and the failure body are `placement="top"` states, which
  // render their own content and no scroller (`empty-state.tsx`), so a
  // `refreshControl` handed to one would be dropped and a pull over it would
  // never reach the read. They ride in a scroller instead — the list keeps its
  // own FlashList pull and is never nested in it — and that scroller's frame
  // applies the side insets itself, so those two bodies are not wrapped in the
  // padded view the list and the skeleton need.
  const bodyPulls = body.kind === 'empty' || body.kind === 'failure';
  const bodyContent = renderBody(body);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      {/* The window the rows below belong to, and the only filter the phone
          needs: the procedure answers one hour at a time, so moving the window
          is both the time range and the paging. The hint states the window's
          one rule in place, and it never changes, so no row moves when a
          window loads. */}
      <RequestLogsWindowHeader
        windowStart={windowStart}
        windowEnd={windowEnd}
        canStepOlder={canStepOlder}
        canStepNewer={canStepNewer}
        onOlder={() => {
          setWindowEndMs(current => current - WINDOW_MS);
        }}
        onNewer={() => {
          setWindowEndMs(current => Math.min(current + WINDOW_MS, anchorMs));
        }}
      />
      {bodyPulls ? (
        // `flex-grow` lets short content still pull: a content box only as tall
        // as the state cannot be dragged far enough to trigger the gesture. The
        // state draws its own gutter through `inset="gutter"`, so this body
        // adds none.
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName="flex-grow"
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {bodyContent}
        </TabScreenScrollView>
      ) : (
        <View className="flex-1" style={sideInsetStyle}>
          {bodyContent}
        </View>
      )}
    </View>
  );
}
