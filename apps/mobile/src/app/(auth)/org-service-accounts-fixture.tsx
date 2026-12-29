import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { visibleOrgSettingsRows } from '@/components/organization/organization-settings-rows';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RowGroup } from '@/components/ui/row-group';
import { useSideInsetStyle } from '@/lib/screen-insets';

const FIXTURE_STATES = ['enterprise-admin', 'teams-admin', 'member'] as const;
const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

type OrgServiceAccountsFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgServiceAccountsFixtureState(
  value: string | undefined
): value is OrgServiceAccountsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function fixtureGate(state: OrgServiceAccountsFixtureState) {
  if (state === 'enterprise-admin') {
    return { plan: 'enterprise' as const, role: 'owner' as const };
  }
  if (state === 'teams-admin') {
    return { plan: 'teams' as const, role: 'admin' as const };
  }
  return { plan: 'enterprise' as const, role: 'member' as const };
}

/**
 * Development-only route for the design gate: the organization settings
 * hand-off rows for an enterprise owner, a teams admin and a member. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright so the fixture is never reachable
 * while signed out.
 */
export default function OrgServiceAccountsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isOrgServiceAccountsFixtureState(state) ? state : 'enterprise-admin';
  const rows = visibleOrgSettingsRows(fixtureGate(fixtureState), FIXTURE_ORGANIZATION_ID);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.title')} />
      <View style={sideInsetStyle}>
        <View className="px-4 pt-3">
          <RowGroup leadingTile>
            {rows.map(row => (
              <ConfigureRow
                key={row.area}
                icon={row.icon}
                title={row.title}
                onPress={() => undefined}
              />
            ))}
          </RowGroup>
        </View>
      </View>
    </View>
  );
}
