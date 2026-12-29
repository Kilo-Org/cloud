import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { ScreenHeader } from '@/components/screen-header';
import { OrgFeatureAdoptionSection } from '@/components/usage/feature-adoption-section';
import { UsageContent } from '@/components/usage/usage-content';
import {
  UsageScopeIndicator,
  UsageScopePicker,
  type UsageScopePickerOption,
} from '@/components/usage/usage-scope-picker';
import {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  orgScopeOptions,
  orgUsageScopeForSelection,
  resolveOrgUsageScope,
  type ResolveOrgUsageScopeOptions,
  type UsageScope,
  type UsageScopeOrganization,
} from '@/components/usage/usage-scope';
import { buildUsageBreakdownHref } from '@/components/usage/usage-table';
import {
  isMoneyRole,
  type OrgListEntry,
  useOrgBoundary,
} from '@/lib/hooks/use-organization-queries';
import { useOrgDeepLinkSelection } from '@/lib/hooks/use-org-deep-link-selection';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const EMPTY_CHILDREN: readonly UsageScopeOrganization[] = [];

type FeatureAdoptionAccess = 'enterprise' | 'hidden' | 'unconfirmed';

type MaybeInheritedParent = Readonly<{
  inheritedChildren?: readonly { readonly organizationId: string }[] | null;
}>;

function isInheritedChild(parent: MaybeInheritedParent, organizationId: string): boolean {
  return parent.inheritedChildren?.some(child => child.organizationId === organizationId) ?? false;
}

/**
 * Whether feature adoption applies to an organization scope. A direct
 * membership carries its own plan, which is the plan the backend checks. An
 * inherited child carries no plan in the organization list, so the client waits
 * for the backend read rather than borrowing its parent's plan.
 */
function featureAdoptionAccess(
  organizationId: string,
  orgs: readonly OrgListEntry[] | undefined
): FeatureAdoptionAccess {
  if (orgs === undefined) {
    return 'hidden';
  }
  const direct = orgs.find(entry => entry.organizationId === organizationId);
  if (direct !== undefined) {
    return direct.plan === 'enterprise' ? 'enterprise' : 'hidden';
  }
  const inherited = orgs.some(parent => isInheritedChild(parent, organizationId));
  return inherited ? 'unconfirmed' : 'hidden';
}

type OrganizationUsageScreenProps = Readonly<{
  /** Explicit org id from a deep link; absent uses the persisted selection. */
  organizationIdOverride?: string;
}>;

/**
 * One organization's usage. Web's dashboard lets owner and billing_manager read
 * the whole organization (and its inherited children or the all-organizations
 * aggregate) and shows every other role only their own usage inside it, and the
 * server enforces the same split, so the scope and picker follow the role.
 */
export function OrganizationUsageScreen({
  organizationIdOverride,
}: OrganizationUsageScreenProps = {}) {
  const { t } = useTranslation();
  const router = useRouter();
  const { organizationId, role, org, isResolving, contextOrganizationId, orgs, isLoading } =
    useOrgBoundary(organizationIdOverride);
  // The link's organization becomes the selection once it resolves to a
  // membership; a foreign id writes nothing and stays on the boundary's state.
  useOrgDeepLinkSelection({
    orgParam: organizationIdOverride,
    contextOrganizationId,
    orgs,
    isOrgListLoading: isLoading,
  });
  const isOrgAdmin = isMoneyRole(role);
  const [selection, setSelection] = useState<string | undefined>(undefined);
  const children = org?.inheritedChildren ?? EMPTY_CHILDREN;
  const resolutionOptions = useMemo<ResolveOrgUsageScopeOptions | null>(
    () =>
      organizationId == null || org == null
        ? null
        : {
            pageOrganizationId: organizationId,
            pageOrganizationName: org.organizationName,
            children,
            isOrgAdmin,
          },
    [organizationId, org, children, isOrgAdmin]
  );
  const resolvedSelection =
    resolutionOptions == null ? undefined : resolveOrgUsageScope(selection, resolutionOptions);
  if (resolvedSelection !== undefined && resolvedSelection !== selection) {
    setSelection(resolvedSelection);
  }
  const scope = useMemo<UsageScope | null>(
    () =>
      resolutionOptions == null || resolvedSelection === undefined
        ? null
        : orgUsageScopeForSelection(resolvedSelection, resolutionOptions),
    [resolutionOptions, resolvedSelection]
  );

  if (isResolving || organizationId == null || org == null || scope == null) {
    return (
      <OrganizationBoundary
        title={t('usage.orgTitle')}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={organizationIdOverride}
      />
    );
  }

  const optionLabel = (option: { value: string; organizationName?: string }): string => {
    if (option.organizationName !== undefined) {
      return option.organizationName;
    }
    if (option.value === ORG_SCOPE_SELF) {
      return t('usage.scope.myUsage');
    }
    if (option.value === ORG_SCOPE_ALL_ORGS) {
      return t('usage.scope.allOrganizations');
    }
    return t('common.organization');
  };
  const pickerOptions: UsageScopePickerOption[] =
    resolutionOptions == null
      ? []
      : orgScopeOptions(resolutionOptions).map(option => ({
          value: option.value,
          label: optionLabel(option),
        }));
  const adoptionAccess =
    scope.kind === 'organization' ? featureAdoptionAccess(scope.organizationId, orgs) : 'hidden';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.orgTitle')} backFallback={ORGANIZATION_HUB_PATH} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {resolvedSelection === ORG_SCOPE_SELF && (
          <UsageScopeIndicator
            organizationName={org.organizationName}
            canSwitchToOrganization={isOrgAdmin}
            onSwitchToOrganization={
              isOrgAdmin
                ? () => {
                    setSelection(organizationId);
                  }
                : undefined
            }
          />
        )}
        {isOrgAdmin && pickerOptions.length > 0 && (
          <UsageScopePicker
            value={resolvedSelection ?? ORG_SCOPE_SELF}
            options={pickerOptions}
            onChange={setSelection}
          />
        )}
        {scope.kind === 'organization' && adoptionAccess !== 'hidden' && (
          <OrgFeatureAdoptionSection
            organizationId={scope.organizationId}
            hideUntilEnterpriseConfirmed={adoptionAccess === 'unconfirmed'}
          />
        )}
        <UsageContent
          scope={scope}
          onOpenBreakdown={({ range, filters }) => {
            router.push(
              buildUsageBreakdownHref(
                scope,
                { range, dimension: 'none', filters },
                { pageOrganizationId: organizationId }
              )
            );
          }}
        />
      </DetailScreenScrollView>
    </View>
  );
}
