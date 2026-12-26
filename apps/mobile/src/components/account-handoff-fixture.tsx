import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  PersonalAccessTokensRow,
  SignedInDevicesRow,
} from '@/components/account/app-shell-handoff-rows';
import { ScreenHeader } from '@/components/screen-header';
import { SettingsSearchScrollView } from '@/components/settings-search/settings-target';
import { RowGroup } from '@/components/ui/row-group';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';

/**
 * Development-only design-gate screen: the two app-shell handoff rows on
 * Account settings against fixed copy. It renders the same rows component as
 * `AccountSettingsScreen`, so the captured surface matches the production rows.
 */
export function AccountHandoffFixture() {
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
          <PersonalAccessTokensRow />
          <SignedInDevicesRow />
        </RowGroup>
      </SettingsSearchScrollView>
    </View>
  );
}
