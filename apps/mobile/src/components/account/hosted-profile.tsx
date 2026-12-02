import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ContextControl } from '@/components/context-control';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';

export function HostedProfile() {
  const { t } = useTranslation();
  const { signOut } = useAuth();
  const { email } = useCurrentUserId();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.profile')} inlineActions={<ContextControl />} />
      <View className="gap-4 px-4 py-4">
        {email ? <Text>{email}</Text> : null}
        <Button
          variant="destructive"
          onPress={() => {
            void signOut();
          }}
        >
          <Text>{t('common.signOut')}</Text>
        </Button>
      </View>
    </View>
  );
}
