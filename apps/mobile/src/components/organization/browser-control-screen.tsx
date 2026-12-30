import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { BrowserControlForm } from '@/components/organization/browser-control-form';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { useSaveOrgBrowserControl } from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { inspectBrowserControlPolicy } from '@/lib/organization/browser-control';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const TITLE_KEY = 'organization.browserControl.title';

/**
 * The browser control editor's loading frame: the intro lines, the three mode
 * rows, the origins field and the inline actions in the body's own rhythm, so
 * the swap to the loaded form moves nothing.
 */
export function BrowserControlSkeleton() {
  return (
    <>
      <View className="gap-1.5">
        <Skeleton className="h-4 w-full rounded bg-muted-soft" />
        <Skeleton className="h-4 w-2/3 rounded bg-muted-soft" />
      </View>
      <View className="gap-1.5">
        <Skeleton className="h-3.5 w-28 rounded bg-muted-soft" />
        <RowGroup>
          {[0, 1, 2].map(index => (
            <RowSkeleton key={index} subtitle rowFrame />
          ))}
        </RowGroup>
      </View>
      <View className="gap-1.5">
        <Skeleton className="h-3.5 w-28 rounded bg-muted-soft" />
        <Skeleton className="min-h-28 w-full rounded-md bg-muted-soft" />
        <Skeleton className="h-3 w-2/3 rounded bg-muted-soft" />
      </View>
      <View className="flex-row justify-end gap-2">
        <Skeleton className="h-9 w-20 rounded-md bg-muted-soft" />
        <Skeleton className="h-9 w-16 rounded-md bg-muted-soft" />
      </View>
    </>
  );
}

/**
 * The organization's browser access policy, natively: every member can inspect
 * the enforced policy, while owners and admins edit the mode and allowed
 * origins. The form itself lives in `browser-control-form.tsx`; this screen
 * resolves the organization boundary, the membership payload and the save.
 */
export function OrganizationBrowserControlScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);
  const save = useSaveOrgBrowserControl(organizationId, isMoneyRole(role));

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(TITLE_KEY)} />;
  }

  if (membership.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t(TITLE_KEY)}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        {membership.isError ? (
          <QueryError
            className="bg-background"
            message={t('organization.browserControl.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        ) : (
          <TabScreenScrollView
            className="flex-1"
            contentContainerClassName={SCREEN_BODY_CLASS}
            showsVerticalScrollIndicator={false}
          >
            <BrowserControlSkeleton />
          </TabScreenScrollView>
        )}
      </View>
    );
  }

  const policy = inspectBrowserControlPolicy(membership.data.settings);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t(TITLE_KEY)}
        subtitle={org.organizationName}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      <TabScreenScrollView
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <BrowserControlForm
          key={`${policy.browserControl}:${policy.controlUnreadable ? 'unreadable' : 'readable'}:${policy.browserAllowedOrigins.join(',')}`}
          savedControl={policy.browserControl}
          savedOrigins={policy.browserAllowedOrigins}
          controlUnreadable={policy.controlUnreadable}
          canEdit={canManageOrganization(role)}
          saving={save.isPending}
          onSave={async input => {
            await save.mutateAsync({
              organizationId,
              browserControl: input.browserControl,
              browserAllowedOrigins: input.browserAllowedOrigins,
            });
          }}
        />
      </TabScreenScrollView>
    </View>
  );
}
