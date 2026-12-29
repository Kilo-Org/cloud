import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { visibleOrgSettingsRows } from '@/components/organization/organization-settings-rows';
import { ScreenHeader } from '@/components/screen-header';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'enterprise-owner',
  'teams-owner',
  'enterprise-member',
  'teams-member',
] as const;
const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

type OrgServiceAccountsFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgServiceAccountsFixtureState(
  value: string | undefined
): value is OrgServiceAccountsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only route for the design gate: the organization settings-on-the-
 * web group for owner and member roles on enterprise and teams plans. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright so the fixture is never reachable
 * while signed out.
 */
export default function OrgServiceAccountsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isOrgServiceAccountsFixtureState(state) ? state : 'enterprise-owner';
  const plan = fixtureState.startsWith('teams') ? 'teams' : 'enterprise';
  const role = fixtureState.endsWith('owner') ? 'owner' : 'member';
  const rows = visibleOrgSettingsRows({ plan, role }, FIXTURE_ORGANIZATION_ID);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.title')} />
      <View className={SCREEN_BODY_CLASS}>
        <Section label={t('organization.settingsOnWeb.title')}>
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
        </Section>
      </View>
    </View>
  );
}
