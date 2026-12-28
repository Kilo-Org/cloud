import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { DirectionalArrowLeft } from '@/components/ui/directional-icons';
import { Terminal } from '@/components/ui/icons';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';

/** The screen a session that is gone leaves behind: the way back to its hosts. */
export function SshTerminalClosed() {
  const { t } = useTranslation();
  const router = useStackSafeReplace();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('ssh.session.closedTitle')} backFallback={SSH_HOSTS_ROUTE} />
      <EmptyState
        icon={Terminal}
        title={t('ssh.session.closedTitle')}
        description={t('ssh.session.closedDescription')}
        action={
          <StateAction
            label={t('ssh.session.backToHosts')}
            icon={DirectionalArrowLeft}
            onPress={() => {
              router.replace(SSH_HOSTS_ROUTE);
            }}
          />
        }
      />
    </View>
  );
}
