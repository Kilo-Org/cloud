import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AutoRoutingHandoffSection } from '@/components/organization/auto-routing-handoff-section';
import { DefaultModelSheet } from '@/components/organization/default-model-sheet';
import { ModelAccessForm } from '@/components/organization/model-access-form';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { SettingsValueRow } from '@/components/organization/settings-form-sections';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SEGMENTED_FRAME_HEIGHT_CLASS } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { modelLabelFromCatalogue } from '@/lib/auto-model-name';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';
import { useSideInsetStyle } from '@/lib/screen-insets';
import {
  useOrgAvailableModels,
  useOrgGatewaySettings,
  useOrgModelCatalog,
  useProviderDisplayNames,
} from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';

const TITLE_KEY = 'organization.settingsOnWeb.providersAndModels';
const AUTO_ROUTING_TITLE_KEY = 'organizationModelAccess.autoRouting';

/**
 * The form's own loading frame: the segmented control's reserved height, the
 * save row's buttons and the grouped rows the first tab lists, in the body's
 * own spacing, so the swap to the form moves nothing.
 */
function ModelAccessSkeleton() {
  // The form's own frame sits inside the window's side insets; the placeholder
  // that stands in for it takes the same ones, so the swap moves nothing.
  const sideInsetStyle = useSideInsetStyle();
  return (
    <View style={sideInsetStyle}>
      <View className="gap-3 px-4 pt-3">
        <Skeleton className={cn(SEGMENTED_FRAME_HEIGHT_CLASS, 'w-full rounded-lg bg-muted-soft')} />
        <View className="flex-row items-center justify-end gap-2">
          <Skeleton className="h-9 w-20 rounded-md bg-muted-soft" />
          <Skeleton className="h-9 w-16 rounded-md bg-muted-soft" />
        </View>
        <RowGroup>
          {[0, 1, 2, 3, 4].map(index => (
            <RowSkeleton key={index} subtitle trailing="switch" />
          ))}
        </RowGroup>
      </View>
    </View>
  );
}

/**
 * The organization's providers and models, natively: the model allow/deny
 * policy the web page's Models and Providers tabs edit, plus the gateway
 * settings its Gateways tab owns. Auto routing is a hand-off to the app shell
 * for every plan: on non-enterprise organizations it replaces the old
 * enterprise-only empty state, and on enterprise organizations it sits beside
 * the existing tabs.
 */
export function OrganizationProvidersAndModelsScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const sideInsetStyle = useSideInsetStyle();
  const enterprise = org?.plan === 'enterprise';
  const membership = useOrgWithMembers(organizationId);
  const models = useOrgAvailableModels(organizationId, enterprise);
  const catalog = useOrgModelCatalog(enterprise);
  const gateway = useOrgGatewaySettings(organizationId, enterprise);
  const providerNameRows = useProviderDisplayNames(enterprise);
  // The Providers tab titles each row with the gateway's display name, so the
  // rows look their name up by the slug they store.
  const providerNames = useMemo(
    () => Object.fromEntries((providerNameRows.data ?? []).map(row => [row.slug, row.displayName])),
    [providerNameRows.data]
  );
  const [defaultModelOpen, setDefaultModelOpen] = useState(false);
  // The catalog query has no cached data when it fails, so TanStack Query flips
  // it back to pending while its retry runs. Remember the failure for this
  // organization so the form keeps the retry notice and its loading state up.
  const catalogFailureRef = useRef<{ organizationId: string | null; failed: boolean }>({
    organizationId,
    failed: false,
  });
  if (catalogFailureRef.current.organizationId !== organizationId) {
    catalogFailureRef.current = { organizationId, failed: false };
  }
  if (catalog.data != null) {
    catalogFailureRef.current.failed = false;
  } else if (catalog.isError) {
    catalogFailureRef.current.failed = true;
  }

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(TITLE_KEY)} />;
  }

  const titleKey = enterprise ? TITLE_KEY : AUTO_ROUTING_TITLE_KEY;

  if (!enterprise) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t(titleKey)} />
        <AutoRoutingHandoffSection
          organizationId={organizationId}
          canEditBilling={isMoneyRole(role)}
        />
      </View>
    );
  }

  if (membership.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t(titleKey)} />
        {membership.isError ? (
          <QueryError
            className="bg-background"
            message={t('organizationModelAccess.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        ) : (
          <ModelAccessSkeleton />
        )}
      </View>
    );
  }

  // The saved lists and organization models come from the membership and
  // available-models payloads, so the form can paint before the heavy catalog
  // query settles: it receives `catalogIsPending` and keeps provider switches
  // read-only until the catalog arrives. The names query stays in the guard so
  // the Providers tab never paints slug titles and then swaps them for display
  // names. An error is not: the form renders the slugs it already holds.
  if (models.isPending || providerNameRows.isPending) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t(titleKey)} />
        <ModelAccessSkeleton />
      </View>
    );
  }

  const retry = () => {
    void membership.refetch();
    void models.refetch();
    void catalog.refetch();
    void gateway.refetch();
    void providerNameRows.refetch();
  };

  if (models.isError && models.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t(titleKey)} />
        <QueryError
          className="bg-background"
          message={t('organizationModelAccess.loadError')}
          onRetry={retry}
          isRetrying={models.isFetching}
        />
      </View>
    );
  }

  // The catalog is the heaviest call on the screen and the one the saved lists
  // do not need: the organization's own models and both saved lists come from
  // the membership and available-models payloads. When it fails, the form still
  // opens on what the phone already has and offers a retry for the rest.
  const canEdit = canManageOrganization(role);
  const currentDefaultModel = membership.data.settings.default_model ?? null;
  const allModels = [...(catalog.data ?? []), ...models.data.data];
  const defaultModelLabel =
    currentDefaultModel === null
      ? t('organizationModelAccess.defaultModel.globalDefault')
      : modelLabelFromCatalogue(allModels, currentDefaultModel);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t(titleKey)} />
      <View style={sideInsetStyle}>
        <View className={cn(SCREEN_GUTTER_CLASS, 'pt-3')}>
          <RowGroup>
            <SettingsValueRow
              label={t('organizationModelAccess.defaultModel.title')}
              value={defaultModelLabel}
              onPress={
                canEdit
                  ? () => {
                      setDefaultModelOpen(true);
                    }
                  : undefined
              }
            />
          </RowGroup>
        </View>
      </View>
      <DefaultModelSheet
        visible={defaultModelOpen}
        organizationId={organizationId}
        currentDefaultModel={currentDefaultModel}
        options={models.data.data}
        canEdit={canEdit}
        canManageBilling={isMoneyRole(role)}
        onClose={() => {
          setDefaultModelOpen(false);
        }}
      />
      <ModelAccessForm
        key={organizationId}
        organizationId={organizationId}
        canEdit={canEdit}
        canManageBilling={isMoneyRole(role)}
        models={models.data.data}
        catalog={catalog.data ?? []}
        catalogIsPending={catalog.isPending}
        catalogUnavailable={
          catalog.data == null && (catalog.isError || catalogFailureRef.current.failed)
        }
        catalogIsFetching={catalog.isFetching}
        onRetryCatalog={() => void catalog.refetch()}
        providerAllowList={membership.data.settings.provider_allow_list}
        modelAllowList={membership.data.settings.model_allow_list}
        modelDenyList={membership.data.settings.model_deny_list}
        disableNewModels={membership.data.settings.disable_new_models}
        providerNames={providerNames}
        gateway={gateway.data}
        gatewayIsError={gateway.isError}
        gatewayIsFetching={gateway.isFetching}
        onRetryGateway={() => void gateway.refetch()}
      />
    </View>
  );
}
