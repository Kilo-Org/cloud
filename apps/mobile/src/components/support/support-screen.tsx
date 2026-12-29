import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Code, Globe, Mail, MessageCircle, Monitor, Terminal } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { openExternalUrl } from '@/lib/external-link';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';

/**
 * Support and install options, matching the web SupportCard: a support email
 * action and links to the desktop, editor, and CLI installs.
 */
export function SupportScreen() {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('support.title')} backFallback={PROFILE_TAB_HREF} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section>
          <Card>
            <Text variant="muted">{t('support.helpDescription')}</Text>
          </Card>
          <RowGroup leadingTile>
            <ConfigureRow
              icon={MessageCircle}
              title={t('support.liveChat')}
              subtitle={t('support.liveChatSubtitle')}
              hue="sage"
              onPress={() => {
                void openAppShellHandoff(
                  { page: 'support-chat' },
                  { label: t('support.liveChat'), retryOnError: true }
                );
              }}
            />
            <ConfigureRow
              icon={Mail}
              title={t('support.email')}
              subtitle={t('support.emailAddress', { email: SUPPORT_EMAIL })}
              hue="sage"
              onPress={() => {
                void openExternalUrl(`mailto:${SUPPORT_EMAIL}`, { label: SUPPORT_EMAIL });
              }}
            />
          </RowGroup>
        </Section>

        <Section label={t('support.installTitle')}>
          <RowGroup leadingTile>
            <ConfigureRow
              icon={Monitor}
              title={t('support.desktop')}
              subtitle={t('support.desktopSubtitle')}
              subtitleNumberOfLines={2}
              hue="sage"
              onPress={() => {
                void openExternalUrl('https://kilo.ai/install#desktop-downloads', {
                  label: t('support.desktop'),
                });
              }}
            />
            <ConfigureRow
              icon={Code}
              title={t('support.vscode')}
              subtitle={t('support.vscodeSubtitle')}
              subtitleNumberOfLines={2}
              hue="sage"
              onPress={() => {
                void openExternalUrl(
                  'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
                  { label: t('support.vscode') }
                );
              }}
            />
            <ConfigureRow
              icon={Code}
              title={t('support.jetbrains')}
              subtitle={t('support.jetbrainsSubtitle')}
              subtitleNumberOfLines={2}
              hue="sage"
              onPress={() => {
                void openExternalUrl('https://plugins.jetbrains.com/plugin/28350-kilo-code', {
                  label: t('support.jetbrains'),
                });
              }}
            />
            <ConfigureRow
              icon={Terminal}
              title={t('agentChat.sessionFilter.platformCli')}
              subtitle={t('support.cliSubtitle')}
              hue="sage"
              onPress={() => {
                void openExternalUrl('https://kilo.ai/install#cli', {
                  label: t('agentChat.sessionFilter.platformCli'),
                });
              }}
            />
            <ConfigureRow
              icon={Globe}
              title={t('support.allOptions')}
              hue="sage"
              onPress={() => {
                void openExternalUrl('https://kilo.ai/install', {
                  label: t('support.allOptions'),
                });
              }}
            />
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    </View>
  );
}
