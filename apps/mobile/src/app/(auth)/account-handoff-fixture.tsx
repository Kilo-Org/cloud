import { Redirect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { SettingsSearchScrollView } from '@/components/settings-search/settings-target';
import { ConfigureRow } from '@/components/ui/configure-row';
import { KeyRound, Monitor } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { ACCOUNT_SETTINGS } from '@/lib/settings-search/preference-sources';

function AccountHandoffFixture() {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('preferences.account')} backFallback={PROFILE_TAB_HREF} />
      <SettingsSearchScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RowGroup leadingTile>
          <ConfigureRow
            icon={KeyRound}
            title={t(ACCOUNT_SETTINGS.personalAccessTokens.label)}
            subtitle={t('profile.personalAccessTokens.rowSubtitle')}
            onPress={() => undefined}
          />
          <ConfigureRow
            icon={Monitor}
            title={t(ACCOUNT_SETTINGS.signedInDevices.label)}
            subtitle={t('profile.signedInDevices.rowSubtitle')}
            onPress={() => undefined}
          />
        </RowGroup>
      </SettingsSearchScrollView>
    </View>
  );
}

/**
 * Development-only route for the design gate: the two app-shell handoff rows
 * on Account settings against fixed copy. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function AccountHandoffFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AccountHandoffFixture />;
}
