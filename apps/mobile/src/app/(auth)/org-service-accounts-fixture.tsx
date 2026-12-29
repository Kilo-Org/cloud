import { type OrganizationRole } from '@kilocode/app-shared/organizations';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { visibleOrgSettingsRows } from '@/components/organization/organization-settings-rows';
import { ScreenHeader } from '@/components/screen-header';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { useSideInsetStyle } from '@/lib/screen-insets';

const FIXTURE_STATES = ['teams-owner', 'enterprise-admin', 'teams-member'] as const;
const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

type OrgServiceAccountsFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgServiceAccountsFixtureState(
  value: string | undefined
): value is OrgServiceAccountsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

type FixtureGate = Readonly<{
  role: OrganizationRole;
  plan: 'teams' | 'enterprise';
}>;

function fixtureGate(state: OrgServiceAccountsFixtureState): FixtureGate {
  switch (state) {
    case 'enterprise-admin': {
      return { role: 'admin', plan: 'enterprise' };
    }
    case 'teams-member': {
      return { role: 'member', plan: 'teams' };
    }
    case 'teams-owner': {
      return { role: 'owner', plan: 'teams' };
    }
    default: {
      return { role: 'owner', plan: 'teams' };
    }
  }
}

/**
 * Development-only route for the design gate: the organization hub's settings
 * rows for a teams owner, an enterprise admin, and a teams member, so the
 * service-accounts row's owner/admin gate is visible on the design surface.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it, and
 * a release build refuses the path outright while signed out.
 */
export default function OrgServiceAccountsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isOrgServiceAccountsFixtureState(state) ? state : 'teams-owner';
  const gate = fixtureGate(fixtureState);
  const rows = visibleOrgSettingsRows(gate, FIXTURE_ORGANIZATION_ID);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.organization')} />
      <View style={sideInsetStyle}>
        <View className="gap-3 px-4 pt-3">
          <Section label={t('organization.settingsOnWeb.title')}>
            <RowGroup leadingTile>
              {rows.map(row => (
                <ConfigureRow
                  key={row.area}
                  icon={row.icon}
                  title={row.title}
                  onPress={() => {
                    if (row.target.kind === 'app-shell') {
                      void openAppShellHandoff(row.target.target, { label: row.title });
                    }
                  }}
                />
              ))}
            </RowGroup>
          </Section>
        </View>
      </View>
    </View>
  );
}
