import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AutoRoutingHandoffSection } from '@/components/organization/auto-routing-handoff-section';
import { ScreenHeader } from '@/components/screen-header';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useSideInsetStyle } from '@/lib/screen-insets';

const FIXTURE_STATES = ['non-enterprise-admin', 'non-enterprise-member', 'enterprise-tab'] as const;
const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

type OrgAutoRoutingFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgAutoRoutingFixtureState(
  value: string | undefined
): value is OrgAutoRoutingFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only route for the design gate: the organization Auto routing
 * hand-off as a non-enterprise admin, a non-enterprise member, and the
 * enterprise Auto routing tab. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright so the fixture is never reachable while signed out.
 */
export default function OrgAutoRoutingFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isOrgAutoRoutingFixtureState(state) ? state : 'non-enterprise-admin';

  if (fixtureState === 'enterprise-tab') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
        <View style={sideInsetStyle}>
          <View className="gap-3 px-4 pt-3">
            <SegmentedControl
              options={[
                { value: 'models', label: t('organizationModelAccess.tabModels') },
                { value: 'providers', label: t('organizationModelAccess.tabProviders') },
                { value: 'gateways', label: t('organizationModelAccess.tabGateways') },
                { value: 'auto-routing', label: t('organizationModelAccess.autoRouting') },
              ]}
              value="auto-routing"
              onChange={() => undefined}
              accessibilityLabel={t('organization.settingsOnWeb.providersAndModels')}
              semantics="tabs"
            />
          </View>
        </View>
        <AutoRoutingHandoffSection organizationId={FIXTURE_ORGANIZATION_ID} canEditBilling />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organizationModelAccess.autoRouting')} />
      <AutoRoutingHandoffSection
        organizationId={FIXTURE_ORGANIZATION_ID}
        canEditBilling={fixtureState === 'non-enterprise-admin'}
      />
    </View>
  );
}
