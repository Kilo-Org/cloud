import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GuardrailsForm } from '@/components/organization/guardrails-form';
import { McpSkillGuardrailsSection } from '@/components/organization/mcp-skill-guardrails-section';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import { Lock, Mail } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { openExternalUrl } from '@/lib/external-link';
import { useOrgGuardrails } from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const TITLE_KEY = 'organizationGuardrails.title';

/**
 * The organization's AI guardrails, natively: the input guardrail the web page
 * configures, with the same detectors and options. The form itself lives in
 * `guardrails-form.tsx`; this screen resolves the organization boundary and the
 * payloads it needs.
 */
export function OrganizationGuardrailsScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);
  const allowed = canManageOrganization(role);
  const guardrailsAvailable = membership.data?.settings.kilo_encrypt === true;
  const query = useOrgGuardrails(organizationId, allowed && guardrailsAvailable);

  if (isResolving || organizationId == null || org == null) {
    // Only the transient membership read reserves the subtitle line: the
    // header that replaces this boundary fills it with the organization's
    // name, so the swap keeps the header's height. A settled boundary state
    // (no membership, no selection, access denied, unavailable) never fills
    // that line, so it keeps its own header height.
    return <OrganizationBoundary title={t(TITLE_KEY)} reserveSubtitle={isResolving} />;
  }

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t(TITLE_KEY)}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organizationGuardrails.permissionDenied')}
          showBack={false}
        />
      </View>
    );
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
            message={t('organizationGuardrails.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        ) : (
          <View className="gap-3 px-4 pt-3">
            <Skeleton className="h-40 w-full rounded-lg bg-muted-soft" />
            <Skeleton className="h-64 w-full rounded-lg bg-muted-soft" />
          </View>
        )}
      </View>
    );
  }

  if (!guardrailsAvailable) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t(TITLE_KEY)}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <EmptyState
          className="bg-background"
          icon={Lock}
          title={t('organizationGuardrails.unavailableTitle')}
          description={t('organizationGuardrails.unavailable')}
          action={
            <StateAction
              label={t('organizationGuardrails.contactSupport')}
              icon={Mail}
              onPress={() => {
                void openExternalUrl(`mailto:${SUPPORT_EMAIL}`, {
                  label: t('organizationGuardrails.contactSupport'),
                });
              }}
            />
          }
        />
      </View>
    );
  }

  if (query.isPending) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t(TITLE_KEY)}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <View className="gap-3 px-4 pt-3">
          <Skeleton className="h-40 w-full rounded-lg bg-muted-soft" />
          <Skeleton className="h-64 w-full rounded-lg bg-muted-soft" />
        </View>
      </View>
    );
  }

  if (query.isError && query.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t(TITLE_KEY)}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <QueryError
          className="bg-background"
          message={t('organizationGuardrails.loadError')}
          onRetry={() => void query.refetch()}
          isRetrying={query.isFetching}
        />
      </View>
    );
  }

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
        <GuardrailsForm
          organizationId={organizationId}
          canManageBilling={isMoneyRole(role)}
          data={query.data}
        />
        <McpSkillGuardrailsSection organizationId={organizationId} />
      </TabScreenScrollView>
    </View>
  );
}
