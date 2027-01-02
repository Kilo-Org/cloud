import { Download } from '@/components/ui/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking, Platform, View } from 'react-native';

import { CenteredState } from '@/components/centered-state';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { openExternalUrl } from '@/lib/external-link';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { storeUrlForPlatform } from '@/lib/store-links';
import { i18n } from '@/i18n';

const STORE_URL = storeUrlForPlatform(Platform.OS);

export function ForceUpdateScreen() {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const [storeOpenFailed, setStoreOpenFailed] = useState(false);

  const openStore = async () => {
    try {
      await Linking.openURL(STORE_URL);
      setStoreOpenFailed(false);
    } catch {
      setStoreOpenFailed(true);
    }
  };

  return (
    <CenteredState>
      <View className="items-center px-4">
        <Download size={48} color={colors.foreground} />
        <Text variant="large" className="mt-6 text-center">
          {t('forceUpdate.title')}
        </Text>
        <Text variant="muted" className="mt-3 text-center">
          {t('forceUpdate.description')}
        </Text>
        <Button className="mt-8 w-full" size="lg" onPress={() => void openStore()}>
          <Text>{t('forceUpdate.updateNow')}</Text>
        </Button>

        {storeOpenFailed && (
          <View className="mt-4 w-full gap-3">
            <AccessibleStatus
              tone="error"
              className="text-center text-sm"
              message={t('forceUpdate.couldNotOpenStore')}
            />
            <Button variant="outline" className="w-full" onPress={() => void openStore()}>
              <Text>{t('common.tryAgain')}</Text>
            </Button>
            <Button
              variant="outline"
              className="w-full"
              onPress={() => {
                void openExternalUrl(STORE_URL, { label: i18n.t('forceUpdate.appStorePage') });
              }}
            >
              <Text>{t('common.openInBrowser')}</Text>
            </Button>
          </View>
        )}
      </View>
    </CenteredState>
  );
}
