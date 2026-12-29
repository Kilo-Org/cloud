import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { KeyRound, ShieldAlert } from '@/components/ui/icons';
import { IconTile } from '@/components/ui/icon-tile';
import { Text } from '@/components/ui/text';
import { NEUTRAL_TINT } from '@/lib/agent-color';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { useSideInsetStyle } from '@/lib/screen-insets';

const FIXTURE_STATES = ['admin', 'member'] as const;
const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

type OrgServiceAccountsFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgServiceAccountsFixtureState(
  value: string | undefined
): value is OrgServiceAccountsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only route for the design gate: the organization service
 * accounts hand-off entry for an owner/admin and the member restriction. The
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

  const fixtureState = isOrgServiceAccountsFixtureState(state) ? state : 'admin';
  const title = t('organization.settingsOnWeb.serviceAccounts');

  if (fixtureState === 'member') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} />
        <EmptyState
          placement="center"
          icon={ShieldAlert}
          title={t('common.accessDenied')}
          description={t('organization.serviceAccounts.memberDescription')}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} />
      <View className="flex-1" style={sideInsetStyle}>
        <View className="gap-4 px-4 pt-3">
          <View className="gap-1">
            <Text variant="heading">{title}</Text>
            <Text variant="caption">{t('organization.settingsOnWeb.title')}</Text>
          </View>
          <Card className="flex-row items-center gap-3">
            <IconTile icon={KeyRound} tint={NEUTRAL_TINT} />
            <Text className="min-w-0 flex-1 text-sm text-foreground">
              {t('organization.serviceAccounts.adminDescription')}
            </Text>
          </Card>
          <Button
            onPress={() => {
              void openAppShellHandoff(
                { page: 'organization-service-accounts', organizationId: FIXTURE_ORGANIZATION_ID },
                { label: title, retryOnError: true }
              );
            }}
          >
            <Text>{t('common.manageOnWeb')}</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}
